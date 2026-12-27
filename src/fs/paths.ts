import { constants, promises as fs, type Dirent, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type { ScanPathIdentity } from "../cleaners/types.js";

export const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
export const PATH_WALK_LIMITS = {
  depth: 128, entries: 100_000, bytes: 2 ** 40, pathBytes: 64 * 1024 * 1024, milliseconds: 30_000
} as const;
const sqliteDatabaseExtensionPattern = "(?:sqlite|db)";
const sqliteSidecarPattern = SQLITE_SIDECAR_SUFFIXES.map(escapeRegExp).join("|");
const sqliteBasePathPattern = new RegExp(
  `^(.*\\.${sqliteDatabaseExtensionPattern})(${sqliteSidecarPattern})?$`,
  "is"
);
const sqliteWildcardPattern = new RegExp(`^(.*\\.${sqliteDatabaseExtensionPattern})\\*$`, "i");

export function expandHome(input: string, home = homedir()): string {
  if (input === "~") return home;
  return path.normalize(input.startsWith("~/") ? path.join(home, input.slice(2)) : input);
}

// 中繼資料使用實際路徑。清理清單的樣式另有限制，不可將星號或換行當作檔名的一部分。
export function sqliteFileParts(file: string): { base: string; suffix?: string } | undefined {
  const match = sqliteBasePathPattern.exec(file);
  return match ? { base: match[1]!, suffix: match[2]?.toLowerCase() } : undefined;
}

export function getSQLiteBasePath(targetPath: string): string | undefined {
  if (/[*\r\n\u2028\u2029]/.test(targetPath)) return undefined;
  return sqliteFileParts(targetPath)?.base;
}

export function withSqliteSidecars(files: string[]): string[] {
  return files.flatMap((file) => sqliteFileParts(file)?.base === file
    ? [file, ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => file + suffix)]
    : [file]);
}

export async function resolvePattern(pattern: string, home = homedir()): Promise<string[]> {
  const expanded = expandHome(pattern, home);

  if (!path.isAbsolute(expanded)) {
    throw new Error(`Refusing to resolve non-absolute path: ${expanded}`);
  }

  if (!expanded.includes("*")) {
    return [expanded];
  }

  const parent = path.dirname(expanded);
  const basenamePattern = path.basename(expanded);
  const matcher = wildcardToRegExp(basenamePattern);

  try {
    const matches: string[] = [];
    for await (const entry of readDirectoryBounded(parent)) {
      if (matcher.test(entry.name)) matches.push(path.join(parent, entry.name));
    }
    matches.sort();

    return matches.length > 0 ? matches : [expanded];
  } catch (error) {
    if (isMissingPath(error)) {
      return [expanded];
    }

    throw error;
  }
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (error) {
    if (isMissingPath(error)) {
      return false;
    }

    throw error;
  }
}

// 開啟的描述元仍可指向已被換走的舊檔。讀完須再核對名稱，才能把結果歸給該路徑。
async function stableRead(handle: FileHandle, file: string, before: Stats): Promise<boolean> {
  const after = await handle.stat();
  const current = await fs.lstat(file);
  for (const info of [after, current]) {
    if (!info.isFile() || info.dev !== before.dev || info.nlink !== before.nlink ||
        (info.ino === before.ino && (info.mode !== before.mode || info.uid !== before.uid))) {
      throw new Error("File type, storage or permissions changed while reading. Try again.");
    }
  }
  return [after, current].every((info) =>
    info.ino === before.ino && info.size === before.size && info.mtimeMs === before.mtimeMs);
}

// 只讀取開檔時的大小加一個位元組，避免持續增長的檔案耗盡記憶體。
export async function readBoundedFile(handle: FileHandle, file: string, limit: number, limitMessage: string): Promise<Buffer> {
  const stat = await handle.stat();
  if (!stat.isFile()) throw new Error("Metadata must be a regular file.");
  if (stat.size > limit) throw new Error(limitMessage);
  const bytes = Buffer.allocUnsafe(stat.size + 1);
  let total = 0;
  while (total < bytes.length) {
    const { bytesRead } = await handle.read(bytes, total, bytes.length - total, null);
    if (!bytesRead) break;
    total += bytesRead;
  }
  if (total !== stat.size) throw new Error("Metadata size changed while reading. Try again.");
  if (!await stableRead(handle, file, stat)) throw new Error("File changed while reading. Try again.");
  return bytes.subarray(0, total);
}

// end 包含結尾位置，多讀一個位元組即可偵測增長；變動中的檔案不回傳摘要。
export async function hashBoundedFile(handle: FileHandle, file: string, stat: Stats): Promise<string | undefined> {
  const hash = createHash("sha256");
  const stream = handle.createReadStream({ start: 0, end: stat.size, autoClose: false });
  for await (const chunk of stream) hash.update(chunk as Buffer);
  if (!await stableRead(handle, file, stat) || stream.bytesRead !== stat.size) return undefined;
  return hash.digest("hex");
}

// 同一次走訪重用固定容量的緩衝區。讀取期間先取出，避免並行的讀取互相覆寫。
const reviewBuffers = new WeakMap<PathWalkBudget, Buffer>();

async function reviewFile(handle: FileHandle, file: string, stat: Stats, budget: PathWalkBudget): Promise<string> {
  const buffer = reviewBuffers.get(budget) ?? Buffer.allocUnsafe(256 * 1024);
  reviewBuffers.delete(budget);
  try {
    const hash = createHash("sha256");
    let total = 0;
    while (total <= stat.size) {
      assertWalkBudget(budget, file, 0);
      const size = Math.min(buffer.length, stat.size + 1 - total);
      const { bytesRead } = await handle.read(buffer, 0, size, total);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total !== stat.size || !await stableRead(handle, file, stat)) {
      throw new Error("Conversation file changed while reading. Try again.");
    }
    return hash.digest("hex");
  } finally {
    buffer.fill(0, 0, Math.min(buffer.length, stat.size + 1));
    reviewBuffers.set(budget, buffer);
  }
}

// 先計入整個提供者的走訪用量，通過上限後才讀內容，避免提前讀取巨大的稀疏檔。
export class FileReview {
  private readonly files: { file: string; stat: Stats }[] = [];
  private readonly root: string;
  private readonly budget: PathWalkBudget;

  constructor(root: string, budget = createPathWalkBudget()) {
    this.root = root;
    this.budget = budget;
  }

  add(file: string, stat: Stats): void {
    this.files.push({ file, stat });
  }

  async digest(): Promise<string> {
    const hash = createHash("sha256");
    this.files.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
    for (const { file, stat } of this.files) {
      assertWalkBudget(this.budget, file, 0);
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size ||
            opened.mtimeMs !== stat.mtimeMs) throw new Error("Conversation file changed before reading. Try again.");
        const digest = await reviewFile(handle, file, stat, this.budget);
        hash.update(JSON.stringify(path.relative(this.root, file))).update(digest);
      } finally { await handle.close(); }
    }
    return hash.digest("hex");
  }
}

export async function getPathIdentity(targetPath: string, review = false): Promise<ScanPathIdentity | undefined> {
  return (await getPathSnapshot(targetPath, { review }))?.identity;
}

export async function getPathSnapshot(targetPath: string, options: {
  fileOnly?: boolean; budget?: PathWalkBudget; review?: boolean | FileReview
} = {}): Promise<{
  identity: ScanPathIdentity;
  sizeBytes: number;
} | undefined> {
  let stat: Stats;
  try {
    stat = await fs.lstat(targetPath);
  } catch (error) {
    if (isMissingPath(error)) {
      return undefined;
    }

    throw error;
  }

  if (options.fileOnly && !stat.isFile()) {
    throw new Error(`Cleanup target must be a regular file: ${targetPath}`);
  }
  const kind = stat.isDirectory()
    ? "directory"
    : stat.isFile()
      ? "file"
      : stat.isSymbolicLink()
        ? "symlink"
        : "other";

  if (options.budget) consumePathWalkBudget(options.budget, targetPath);
  const contents = options.review === true ? new FileReview(targetPath, options.budget) : options.review || undefined;
  const tree = kind === "directory" || options.budget || contents
    ? await walkPath(targetPath, createLimiter(32), { device: stat.dev, contents }, stat, options.budget)
    : undefined;
  return {
    identity: {
      device: stat.dev,
      inode: stat.ino,
      modifiedMs: stat.mtimeMs,
      changedMs: stat.ctimeMs,
      reviewDigest: options.review === true ? await contents!.digest() : undefined,
      sizeBytes: stat.size,
      kind,
      treeFingerprint: kind === "directory" ? tree?.fingerprint : undefined
    },
    sizeBytes: tree?.sizeBytes ?? stat.size
  };
}

export async function getCanonicalPath(targetPath: string): Promise<string> {
  try {
    return await fs.realpath(targetPath);
  } catch (error) {
    if (!isMissingPath(error)) {
      throw error;
    }

    const parent = path.dirname(targetPath);
    if (parent === targetPath) {
      return targetPath;
    }

    return path.join(await getCanonicalPath(parent), path.basename(targetPath));
  }
}

export function containsPath(parentPath: string, candidatePath: string): boolean {
  const relative = path.relative(parentPath, candidatePath);
  return relative === "" || (
    relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  );
}

export interface PathSizeOptions {
  concurrency?: number;
  budget?: PathWalkBudget;
}

export async function getPathSize(
  targetPath: string,
  options: PathSizeOptions = {}
): Promise<number> {
  const concurrency = options.concurrency ?? 32;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("Path-size concurrency must be a positive integer.");
  }

  const budget = options.budget ?? createPathWalkBudget();
  if (options.budget) consumePathWalkBudget(budget, targetPath);
  return (await walkPath(targetPath, createLimiter(concurrency), "size", undefined, budget)).sizeBytes;
}

type Limit = <T>(operation: () => Promise<T>) => Promise<T>;
type WalkMode = "size" | { device: number; contents?: FileReview };
export interface PathWalkBudget {
  entries: number;
  bytes: number;
  pathBytes: number;
  deadline: number;
}

export function createPathWalkBudget(): PathWalkBudget {
  return { entries: 1, bytes: 0, pathBytes: 0, deadline: performance.now() + PATH_WALK_LIMITS.milliseconds };
}

export class PathResourceLimitError extends Error {
  constructor(targetPath: string) {
    super(`Filesystem traversal resource limit exceeded; cleanup stopped: ${targetPath}`);
    this.name = "PathResourceLimitError";
  }
}

export function consumePathWalkBudget(budget: PathWalkBudget, targetPath: string): void {
  budget.entries++;
  budget.pathBytes += Buffer.byteLength(targetPath);
  assertWalkBudget(budget, targetPath, 0);
}

function assertWalkBudget(budget: PathWalkBudget, targetPath: string, depth: number): void {
  if (depth > PATH_WALK_LIMITS.depth || budget.entries > PATH_WALK_LIMITS.entries ||
      budget.bytes > PATH_WALK_LIMITS.bytes || budget.pathBytes > PATH_WALK_LIMITS.pathBytes ||
      performance.now() > budget.deadline) {
    throw new PathResourceLimitError(targetPath);
  }
}

export async function* readDirectoryBounded(
  targetPath: string,
  budget = createPathWalkBudget(),
  depth = 0
): AsyncGenerator<Dirent> {
  assertWalkBudget(budget, targetPath, depth);
  const directory = await fs.opendir(targetPath);
  for await (const entry of directory) {
    budget.entries++;
    budget.pathBytes += Buffer.byteLength(path.join(targetPath, entry.name));
    assertWalkBudget(budget, targetPath, depth);
    yield entry;
  }
  assertWalkBudget(budget, targetPath, depth);
}

async function walkPath(
  targetPath: string,
  limit: Limit,
  mode: WalkMode,
  knownStat?: Stats,
  budget = createPathWalkBudget(),
  depth = 0
): Promise<{ fingerprint?: string; sizeBytes: number }> {
  assertWalkBudget(budget, targetPath, depth);
  let stat: Stats;
  try {
    stat = knownStat ?? await limit(() => fs.lstat(targetPath));
  } catch (error) {
    if (mode === "size" && isMissingPath(error)) return { sizeBytes: 0 };
    throw error;
  }

  // 搬移父目錄可能連帶改變掛載位置。讀取子樹前先核對裝置。
  if (mode !== "size" && stat.dev !== mode.device) {
    throw new Error("Cleanup cannot move a directory containing another mounted filesystem.");
  }
  const kind = stat.isDirectory()
    ? "directory"
    : stat.isFile()
      ? "file"
      : stat.isSymbolicLink()
        ? "symlink"
        : "other";
  const hash = mode === "size" ? undefined : createHash("sha256");
  hash?.update(JSON.stringify([
    kind,
    stat.dev,
    stat.ino,
    stat.mode,
    stat.mtimeMs,
    stat.ctimeMs,
    stat.size
  ]));

  let sizeBytes = stat.size;
  if (kind === "directory") {
    const children: string[] = [];
    try {
      for await (const entry of readDirectoryBounded(targetPath, budget, depth)) children.push(entry.name);
    } catch (error) {
      if (mode === "size" && isMissingPath(error)) return { sizeBytes: 0 };
      throw error;
    }
    if (hash) children.sort();
    sizeBytes = 0;
    // 分批建立工作，避免大型單層目錄一次配置所有 Promise 與等待佇列。
    for (let offset = 0; offset < children.length; offset += 64) {
      const childResults = await Promise.all(
        children.slice(offset, offset + 64).map(async (child) => [
          child,
          await walkPath(path.join(targetPath, child), limit, mode, undefined, budget, depth + 1)
        ] as const)
      );
      for (const [child, result] of childResults) {
        if (hash) {
          hash.update(child);
          hash.update("\0");
          hash.update(result.fingerprint!);
        }
        sizeBytes += result.sizeBytes;
      }
    }
  } else {
    budget.bytes += stat.size;
    assertWalkBudget(budget, targetPath, depth);
    if (kind === "file" && mode !== "size") mode.contents?.add(targetPath, stat);
  }

  return { fingerprint: hash?.digest("hex"), sizeBytes };
}

function createLimiter(concurrency: number): Limit {
  let active = 0;
  const queue: Array<() => void> = [];

  return async <T>(operation: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = (): void => {
        active += 1;
        operation()
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            queue.shift()?.();
          });
      };

      if (active < concurrency) {
        run();
      } else {
        queue.push(run);
      }
    });
}

function wildcardToRegExp(pattern: string): RegExp {
  const databaseArtifactPattern = sqliteWildcardPattern.exec(pattern);
  if (databaseArtifactPattern) {
    const databasePath = databaseArtifactPattern[1];
    if (databasePath === undefined) {
      throw new Error(`Invalid database artifact pattern: ${pattern}`);
    }

    return new RegExp(`^${escapeRegExp(databasePath)}(?:${sqliteSidecarPattern})?$`);
  }

  const escaped = pattern
    .split("*")
    .map(escapeRegExp)
    .join(".*");

  return new RegExp(`^${escaped}$`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

export function isMissingPath(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}
