import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { containsPath, isMissingPath } from "./paths.js";
import { systemTools, toolEnvironment, trustedToolPath } from "./trusted-tools.js";

const execFileAsync = promisify(execFile);

export interface OpenFileCheck {
  supported: boolean;
  openPaths: string[];
}

export interface LsofResult {
  supported: boolean;
  stdout: string;
  // lsof 無法 stat 的掛載點；只有與查詢路徑互不包含時，結果才算完整。
  unreadableMounts?: string[];
}

export type LsofRunner = (args: string[]) => Promise<LsofResult>;

export async function findOpenPaths(
  paths: string[],
  platform: string = process.platform,
  runLsof: LsofRunner = defaultLsofRunner,
  procRoot = "/proc"
): Promise<OpenFileCheck> {
  if (platform === "linux") return findProcOpenPaths(paths, procRoot);
  if (platform !== "darwin") {
    return { supported: false, openPaths: [] };
  }

  const uniquePaths = [...new Set(paths)];
  if (uniquePaths.length === 0) {
    return { supported: true, openPaths: [] };
  }

  const files: string[] = [];
  const directories: string[] = [];
  for (const targetPath of uniquePaths) {
    try {
      const stat = await fs.lstat(targetPath);
      if (stat.isDirectory()) {
        directories.push(targetPath);
      } else {
        files.push(targetPath);
      }
    } catch (error) {
      if (!isMissingPath(error)) {
        throw error;
      }
    }
  }

  const openPaths: string[] = [];
  if (files.length > 0) {
    for (let offset = 0; offset < files.length; offset += 64) {
      // 不解析主機與連接埠名稱，並限制批次參數量。
      const batch = files.slice(offset, offset + 64);
      const result = await runLsof(["-nP", "-Fn", "--", ...batch]);
      if (!result.supported || await overlapsUnreadableMount(result.unreadableMounts, batch)) {
        return { supported: false, openPaths: [] };
      }
      openPaths.push(...parseLsofOutput(result.stdout));
    }
    // lsof 可能回傳 canonical path；不可用字面比對把仍開啟的檔案濾掉。
    const aliases = new Map<string, string>();
    for (const file of files) {
      try {
        aliases.set(await fs.realpath(file), file);
      } catch (error) {
        if (!isMissingPath(error)) {
          throw error;
        }
      }
    }
    openPaths.splice(0, openPaths.length, ...openPaths.map((file) => aliases.get(file) ?? file));
  }

  for (const directory of directories) {
    const result = await runLsof(["-nP", "-Fn", "+D", directory]);
    if (!result.supported || await overlapsUnreadableMount(result.unreadableMounts, [directory])) {
      return { supported: false, openPaths: [] };
    }
    openPaths.push(...parseLsofOutput(result.stdout));
  }

  return { supported: true, openPaths: [...new Set(openPaths)] };
}

// 許多 Linux 發行版預設沒有 lsof；直接讀 procfs，比對語意與 lsof 版一致。
async function findProcOpenPaths(paths: string[], procRoot: string): Promise<OpenFileCheck> {
  const uniquePaths = [...new Set(paths)];
  const files: string[] = [];
  const directories: string[] = [];
  for (const targetPath of uniquePaths) {
    try {
      if ((await fs.lstat(targetPath)).isDirectory()) directories.push(targetPath);
      else files.push(targetPath);
    } catch (error) {
      if (!isMissingPath(error)) throw error;
    }
  }
  if (files.length === 0 && directories.length === 0) return { supported: true, openPaths: [] };

  const snapshot = await readProcOpenPaths(procRoot);
  if (!snapshot) return { supported: false, openPaths: [] };
  const opened = snapshot.paths;
  const canonical = async (target: string): Promise<string[]> => {
    try {
      return [...new Set([path.resolve(target), await fs.realpath(target)])];
    } catch (error) {
      if (isMissingPath(error)) return [path.resolve(target)];
      throw error;
    }
  };
  const openPaths: string[] = [];
  for (const file of files) {
    const aliases = await canonical(file);
    // 回報呼叫端給的原路徑，避免 canonical path 讓仍開啟的檔案被字面比對濾掉。
    if (aliases.some((alias) => opened.has(alias))) {
      openPaths.push(file);
      continue;
    }
    // bind mount、容器或其他掛載命名空間的別名路徑字串不同，改以裝置與 inode 比對。
    const identity = await fileIdentity(file);
    if (identity !== undefined && snapshot.identities.has(identity)) openPaths.push(file);
  }
  for (const directory of directories) {
    const roots = await canonical(directory);
    for (const item of opened) {
      if (roots.some((root) => containsPath(root, item))) openPaths.push(item);
    }
  }
  return { supported: true, openPaths: [...new Set(openPaths)] };
}

const procMapsLimit = 8 * 1024 * 1024;

class ProcIncomplete extends Error {}

// 行程已結束（ENOENT/ESRCH）或不可檢視（EACCES/EPERM，例如其他使用者）時略過該項目。
function skippableProcError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ESRCH" || code === "EACCES" || code === "EPERM";
}

function openTarget(link: string): string | undefined {
  const target = link.endsWith(" (deleted)") ? link.slice(0, -" (deleted)".length) : link;
  return target.startsWith("/") ? target : undefined;
}

async function readLimited(file: string, limit: number): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      size += bytesRead;
      // 超過上限的 maps 無法完整比對，視為結果不完整。
      if (size > limit) throw new ProcIncomplete("Process memory map exceeds the read limit.");
      chunks.push(buffer.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function fileIdentity(file: string): Promise<string | undefined> {
  try {
    const info = await fs.stat(file, { bigint: true });
    return `${info.dev}:${info.ino}`;
  } catch (error) {
    if (isMissingPath(error)) return undefined;
    throw error;
  }
}

interface ProcOpenSnapshot {
  paths: Set<string>;
  // fd 實際指向物件的 dev:ino，涵蓋其他掛載命名空間看到的路徑。
  identities: Set<string>;
}

// 收集所有可檢視行程的 cwd、exe、fd 與 maps 路徑；結果不完整時回傳 undefined。
async function readProcOpenPaths(procRoot: string): Promise<ProcOpenSnapshot | undefined> {
  let entries: string[];
  try {
    entries = await fs.readdir(procRoot);
  } catch {
    return undefined;
  }
  const opened = new Set<string>();
  const identities = new Set<string>();
  const add = (link: string | undefined): void => {
    const target = link === undefined ? undefined : openTarget(link);
    if (target !== undefined) opened.add(target);
  };
  const optional = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (error) {
      if (skippableProcError(error)) return undefined;
      throw error;
    }
  };
  let readableFds = false;
  try {
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const base = path.join(procRoot, name);
      add(await optional(() => fs.readlink(path.join(base, "cwd"))));
      add(await optional(() => fs.readlink(path.join(base, "exe"))));
      // 同使用者但不可傾印的程序（例如瀏覽器沙箱）讀 fd 會得到 EACCES；刻意略過而非回報 unsupported，
      // 否則桌面環境中只要有這類程序，工具就完全無法使用。
      const descriptors = await optional(() => fs.readdir(path.join(base, "fd")));
      if (descriptors) {
        readableFds = true;
        await Promise.all(descriptors.map(async (fd) => {
          const entry = path.join(base, "fd", fd);
          add(await optional(() => fs.readlink(entry)));
          // stat 會跟隨到實際開啟的物件；socket、pipe 等不會與目標檔案相符。
          const info = await optional(() => fs.stat(entry, { bigint: true }));
          if (info) identities.add(`${info.dev}:${info.ino}`);
        }));
      }
      const maps = await optional(() => readLimited(path.join(base, "maps"), procMapsLimit));
      for (const line of maps?.split("\n") ?? []) {
        // 第 6 欄起為路徑，可能含空白。
        const mapped = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\/.*)$/.exec(line)?.[1];
        if (mapped !== undefined) add(mapped);
      }
    }
  } catch {
    // 其他錯誤代表無法確認完整的開檔狀態。
    return undefined;
  }
  return readableFds ? { paths: opened, identities } : undefined;
}

export function parseLsofOutput(output: string): string[] {
  const openPaths = output
    .split("\n")
    .filter((line) => line.startsWith("n"))
    .map((line) => line.slice(1));

  return [...new Set(openPaths)];
}

async function defaultLsofRunner(args: string[]): Promise<LsofResult> {
  try {
    const binary = await trustedToolPath(systemTools.lsof, "executable", true);
    const { stdout, stderr } = await execFileAsync(binary, args, {
      maxBuffer: 4 * 1024 * 1024,
      timeout: 15_000,
      env: toolEnvironment()
    });
    return lsofResult(stdout, stderr);
  } catch (error) {
    const failureResult = getLsofFailureResult(error);
    if (failureResult) {
      return failureResult;
    }

    throw error;
  }
}

export function getLsofFailureResult(error: unknown): LsofResult | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const failure = error as Readonly<Record<string, unknown>>;
  if (failure.code === "ENOENT") {
    return { supported: false, stdout: "" };
  }
  if (failure.code !== 1) return undefined;

  const stderr = typeof failure.stderr === "string" ? failure.stderr : "";
  const stdout = typeof failure.stdout === "string" ? failure.stdout : "";
  return lsofResult(stdout, stderr);
}

function lsofResult(stdout: string, stderr: string): LsofResult {
  const unreadableMounts = parseUnreadableMountWarnings(stderr);
  if (!unreadableMounts) return { supported: false, stdout: "" };
  return unreadableMounts.length ? { supported: true, stdout, unreadableMounts } : { supported: true, stdout };
}

// 其他帳號掛載的磁碟映像等無法 stat 的檔案系統，會讓 lsof 每次都輸出這段警告；
// 只接受完整的警告區塊，其他 stderr 一律視為結果可能不完整。
export function parseUnreadableMountWarnings(stderr: string): string[] | undefined {
  const mounts: string[] = [];
  for (const line of stderr.split("\n")) {
    if (!line.trim()) continue;
    const mount = /^lsof: WARNING: can't stat\(\) [\w.-]+ file system (\/.*)$/.exec(line)?.[1];
    if (mount !== undefined) {
      mounts.push(mount);
      continue;
    }
    if (!mounts.length || !/^\s+(?:Output information may be incomplete\.|assuming "dev=[0-9a-fA-F]+" from mount table)$/.test(line)) {
      return undefined;
    }
  }
  return mounts;
}

// 掛載點與查詢路徑任一方向包含時，該路徑的開檔資訊可能不完整。
async function overlapsUnreadableMount(mounts: string[] | undefined, targets: string[]): Promise<boolean> {
  if (!mounts?.length) return false;
  for (const target of targets) {
    let canonical: string;
    try {
      canonical = await fs.realpath(target);
    } catch {
      return true;
    }
    for (const candidate of new Set([path.resolve(target), canonical])) {
      if (mounts.some((mount) => containsPath(mount, candidate) || containsPath(candidate, mount))) return true;
    }
  }
  return false;
}
