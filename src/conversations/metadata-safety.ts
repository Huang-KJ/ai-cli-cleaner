import { assertOperationActive, recordMetadata, sha256 } from "../recovery/operations.js";
import { assertClaimFilesystem, privateDirectory, readPrivateFile, syncDirectory, syncPrivateFile } from "../recovery/storage.js";
import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  containsPath, getCanonicalPath, hashBoundedFile, pathExists, PATH_WALK_LIMITS, PathResourceLimitError,
  sqliteFileParts, withSqliteSidecars
} from "../fs/paths.js";
import { createTemporaryDirectory, discardTemporary } from "../fs/temporary.js";
import type { TrashFn } from "../cleaners/clean.js";
import { PreflightChangeError, type DeletionError, type DeletionFailureDetails } from "./types.js";
import { claimPaths, snapshotClaimIdentity } from "../fs/claims.js";
import { metadataByteLimit } from "./metadata-json.js";
import { checkpointWal } from "./sqlite.js";

type MetadataKind = "sqlite" | "json" | "jsonl";

interface MetadataEntry {
  path: string;
  canonicalPath: string;
  kind: MetadataKind;
  rollout?: boolean;
  identity?: {
    device: number;
    inode: number;
    modifiedMs: number;
    sizeBytes: number;
    mode: number;
    nlink: number;
  };
  digest?: string;
}

export interface MetadataInventory {
  trustedRoot: string;
  canonicalTrustedRoot: string;
  providerRoot: string;
  canonicalProviderRoot: string;
  entries: MetadataEntry[];
  // 預覽時代理可能仍在寫入；SQLite 只比對檔案身分，不比對內容。
  liveSqlite?: boolean;
  // 僅供唯讀快照與整庫搬移來源使用，原檔重寫維持完整比對。
  allowShmBookkeeping?: boolean;
  privateCopies?: boolean;
}

interface RecoveryBackup {
  directory: string;
  manifestPath: string;
  files: string[];
}

export { withSqliteSidecars };

// 對話檔異動必須重新確認，只有一般索引的預檢變動可由 CLI 自動重試。
function sourceChange(message: string, rollout?: boolean): Error {
  return rollout ? new Error(message) : new PreflightChangeError(message);
}

export async function createMetadataInventory(
  paths: string[],
  providerRoot: string,
  trustedRoot: string,
  options: { liveSqlite?: boolean; allowShmBookkeeping?: boolean; snapshotJsonl?: ReadonlySet<string> } = {}
): Promise<MetadataInventory> {
  if (!path.isAbsolute(providerRoot) || !path.isAbsolute(trustedRoot)) {
    throw new Error(`Metadata provider and trusted roots must be absolute paths: ${providerRoot}`);
  }
  const normalizedRoot = path.resolve(providerRoot);
  const canonicalProviderRoot = await getCanonicalPath(normalizedRoot);
  const normalizedTrustedRoot = path.resolve(trustedRoot);
  const canonicalTrustedRoot = await getCanonicalPath(normalizedTrustedRoot);
  const relativeProviderRoot = path.relative(normalizedTrustedRoot, normalizedRoot);
  const expectedProviderRoot = path.resolve(canonicalTrustedRoot, relativeProviderRoot);
  if (
    relativeProviderRoot === "" || relativeProviderRoot === ".." ||
    relativeProviderRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeProviderRoot) ||
    canonicalProviderRoot !== expectedProviderRoot || !containsPath(canonicalTrustedRoot, canonicalProviderRoot)
  ) {
    throw new Error(`Provider root resolves outside the expected location: ${providerRoot}`);
  }
  try {
    if ((await fs.lstat(normalizedRoot)).isSymbolicLink()) {
      throw new Error(`Refusing a symbolic link provider root: ${normalizedRoot}`);
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const candidates = new Set<string>();
  for (const input of paths) {
    if (!path.isAbsolute(input)) throw new Error(`Metadata path must be absolute: ${input}`);
    const file = path.resolve(input);
    if (!containsPath(normalizedRoot, file) || file === normalizedRoot) {
      throw new Error(`Refusing metadata outside the provider root: ${input}`);
    }
    for (const candidate of withSqliteSidecars([file])) candidates.add(candidate);
  }

  const entries: MetadataEntry[] = [];
  let snapshotBytes = 0;
  for (const file of [...candidates].sort()) {
    const canonicalPath = await getCanonicalPath(file);
    const relativeFile = path.relative(normalizedRoot, file);
    const expectedFile = path.resolve(canonicalProviderRoot, relativeFile);
    if (
      relativeFile === "" || relativeFile === ".." || relativeFile.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativeFile) || canonicalPath !== expectedFile ||
      !containsPath(canonicalProviderRoot, canonicalPath) || canonicalPath === canonicalProviderRoot
    ) {
      throw new Error(`Refusing metadata that resolves outside the provider root: ${file}`);
    }
    const kind = metadataKind(file);
    const rollout = kind === "jsonl" && options.snapshotJsonl?.has(file);
    let identity: MetadataEntry["identity"];
    let digest: string | undefined;
    try {
      const stat = await fs.lstat(file);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link metadata: ${file}`);
      }
      if (!stat.isFile()) throw new Error(`Metadata must be a regular file: ${file}`);
      if (rollout) {
        snapshotBytes += stat.size;
        if (snapshotBytes > PATH_WALK_LIMITS.bytes) throw new PathResourceLimitError(file);
      } else if (kind !== "sqlite" && stat.size > metadataByteLimit) {
        throw new Error(`${kind.toUpperCase()} resource limit exceeded: ${file}`);
      }
      if (kind === "sqlite" && stat.nlink !== 1) throw new Error(`Refusing hard-linked SQLite metadata: ${file}`);
      identity = {
        device: stat.dev,
        inode: stat.ino,
        modifiedMs: stat.mtimeMs,
        sizeBytes: stat.size,
        mode: stat.mode,
        nlink: stat.nlink
      };
      await fs.access(file, constants.R_OK | constants.W_OK);
      // 有主檔時 SHM 可在副本重建。唯讀協調資料持續變動，不以其內容判斷快照是否失效。
      const rebuild = canRebuildShm({ entries, allowShmBookkeeping: options.allowShmBookkeeping }, { path: file });
      if (!rebuild && !(options.liveSqlite && kind === "sqlite")) {
        digest = await hashFile(file, identity, rollout);
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (identity || rollout) throw sourceChange(`Metadata disappeared during inventory; rescan: ${file}`, rollout);
    }
    entries.push({ path: file, canonicalPath, kind, identity, digest, ...(rollout ? { rollout } : {}) });
  }
  return {
    trustedRoot: normalizedTrustedRoot,
    canonicalTrustedRoot,
    providerRoot: normalizedRoot,
    canonicalProviderRoot,
    entries,
    liveSqlite: options.liveSqlite,
    allowShmBookkeeping: options.allowShmBookkeeping
  };
}

export async function assertMetadataInventoryUnchanged(
  inventory: MetadataInventory
): Promise<void> {
  const canonicalTrustedRoot = await getCanonicalPath(inventory.trustedRoot);
  if (canonicalTrustedRoot !== inventory.canonicalTrustedRoot) {
    throw new Error(`Metadata trusted root changed; rescan: ${inventory.trustedRoot}`);
  }
  const currentRoot = await getCanonicalPath(inventory.providerRoot);
  const expectedRoot = path.resolve(
    canonicalTrustedRoot,
    path.relative(inventory.trustedRoot, inventory.providerRoot)
  );
  let rootStat;
  try {
    rootStat = await fs.lstat(inventory.providerRoot);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  if (
    currentRoot !== inventory.canonicalProviderRoot || currentRoot !== expectedRoot ||
    rootStat?.isSymbolicLink()
  ) {
    throw new Error(`Metadata provider root changed; rescan: ${inventory.providerRoot}`);
  }
  for (const entry of inventory.entries) {
    await assertEntryUnchanged(inventory, entry);
  }
}

export async function assertMetadataTargetUnchanged(
  file: string,
  inventory?: MetadataInventory
): Promise<void> {
  const entry = inventory?.entries.find((candidate) => candidate.path === path.resolve(file));
  if (inventory && !entry) throw new Error(`Metadata is not in the preflight inventory: ${file}`);
  if (!inventory || !entry) return;
  const related = inventory.entries.filter((candidate) =>
    candidate.path === entry.path || candidate.path.startsWith(`${entry.path}-`)
  );
  for (const target of related) await assertEntryUnchanged(inventory, target);
}

// 只檢查實際要改寫的來源與同組 SQLite 附屬檔，唯讀參照資料可在其他磁碟區。
async function checkRewriteStorage(inventory: MetadataInventory, changed: string[]): Promise<void> {
  if (!changed.length) return;
  const paths = new Set(withSqliteSidecars(changed));
  await assertClaimFilesystem(inventory.trustedRoot, inventory.entries.filter((entry) => paths.has(entry.path)));
}

export async function rehearseMetadata(
  inventory: MetadataInventory,
  exercise: (copies: Map<string, string>) => Promise<void>
): Promise<string[]> {
  assertOperationActive();
  await assertMetadataInventoryUnchanged(inventory);
  // 沒有可改寫的來源時不建立空暫存目錄。必要的資料庫由呼叫端先確認。
  if (!inventory.entries.some((entry) => entry.identity)) return [];
  const directory = await createTemporaryDirectory(path.join(tmpdir(), "ai-cleaner-preflight-"));
  try {
    const copies = await copyMetadataInventory(inventory, directory);
    await checkpointMetadataCopies(inventory, copies);
    const before = new Map<string, string | undefined>();
    for (const [original, copy] of copies) {
      if (sqliteFileParts(original)?.suffix) continue;
      before.set(original, await pathExists(copy) ? await hashFile(copy) : undefined);
    }
    await exercise(copies);
    const changed: string[] = [];
    await checkpointMetadataCopies(inventory, copies);
    for (const [original, copy] of copies) {
      if (sqliteFileParts(original)?.suffix) continue;
      const after = await pathExists(copy) ? await hashFile(copy) : undefined;
      if (before.get(original) !== after) changed.push(original);
    }
    await assertMetadataInventoryUnchanged(inventory);
    await checkRewriteStorage(inventory, changed);
    return changed;
  } finally {
    await discardTemporary([directory]);
  }
}

async function copyMetadataInventory(
  inventory: MetadataInventory,
  directory: string,
  sources?: Map<string, string>
): Promise<Map<string, string>> {
  const copies = new Map<string, string>();
  const sidecars = new Map<string, string>();
  for (const { path: file } of inventory.entries) {
    const parts = sqliteFileParts(file);
    if (parts?.suffix) sidecars.set(file, parts.base);
    else copies.set(file, path.join(directory, `${String(copies.size).padStart(3, "0")}-${path.basename(file)}`));
  }
  for (const [file, base] of sidecars) {
    const target = copies.get(base);
    if (!target) throw new Error(`SQLite sidecar is missing its database inventory: ${file}`);
    copies.set(file, target + file.slice(base.length));
  }
  for (const entry of inventory.entries) {
    if (!entry.identity) continue;
    // WAL-index 可由私有 DB 與 WAL 重建，不複製會被唯讀連線更新的鎖定狀態。
    if (canRebuildShm(inventory, entry)) continue;
    const source = sources?.get(entry.path) ?? entry.path;
    const input = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const initial = await input.stat();
      const expected = entry.identity;
      const structural = !initial.isFile() || initial.dev !== expected.device || initial.nlink !== expected.nlink ||
        (initial.ino === expected.inode && initial.mode !== expected.mode);
      if (structural || initial.ino !== expected.inode || initial.size !== expected.sizeBytes || initial.mtimeMs !== expected.modifiedMs) {
        const message = `Metadata changed while preparing a private copy: ${entry.path}`;
        throw structural ? new Error(message) : new PreflightChangeError(message);
      }
      const output = await fs.open(copies.get(entry.path)!, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      const digest = entry.digest === undefined ? undefined : createHash("sha256");
      let remaining = initial.size;
      try {
        const chunk = Buffer.alloc(64 * 1024);
        // 持續附加的 WAL 或索引不得擴大預覽時同意複製的範圍。
        while (remaining > 0) {
          const { bytesRead } = await input.read(chunk, 0, Math.min(remaining, chunk.length), null);
          if (!bytesRead) break;
          remaining -= bytesRead;
          const bytes = chunk.subarray(0, bytesRead);
          digest?.update(bytes);
          await output.writeFile(bytes);
        }
        await output.sync();
      } finally { await output.close(); }
      const final = await input.stat();
      const attributesChanged = final.nlink !== initial.nlink || final.mode !== initial.mode;
      if (remaining !== 0 || final.size !== initial.size || final.mtimeMs !== initial.mtimeMs || attributesChanged ||
        (digest && digest.digest("hex") !== entry.digest)) {
        const message = `Metadata contents changed while preparing a private copy: ${entry.path}`;
        throw attributesChanged ? new Error(message) : new PreflightChangeError(message);
      }
    } finally { await input.close(); }
  }
  return copies;
}

async function checkpointMetadataCopies(inventory: MetadataInventory, copies: Map<string, string>): Promise<void> {
  for (const entry of inventory.entries) {
    if (entry.kind !== "sqlite" || sqliteFileParts(entry.path)?.suffix || !entry.identity) continue;
    const file = copies.get(entry.path)!;
    const database = new DatabaseSync(file);
    try {
      checkpointWal(database, "Private metadata WAL could not be checkpointed.");
    } finally { database.close(); }
  }
}

export async function writeStagedMetadata(
  home: string,
  inventory: MetadataInventory,
  recovery: RecoveryBackup,
  write: (copies: Map<string, string>, inventory: MetadataInventory) => Promise<void>,
  publishing: () => void
): Promise<() => Promise<void>> {
  await assertMetadataInventoryUnchanged(inventory);
  // 跨檔驗證仍需完整副本，只有已備份的群組可以替換。保留原生層對缺檔的檢查。
  const selected = new Set(withSqliteSidecars(recovery.files));
  const retained = { ...inventory, entries: inventory.entries.filter((entry) => !selected.has(entry.path)) };
  const targets = inventory.entries.filter((entry) => !entry.identity || selected.has(entry.path));
  const claim = await claimPaths(home, targets.map((entry) => ({ path: entry.path, identity: entry.identity })),
    { directory: recovery.directory });
  let publishStarted = false;
  try {
    const directory = path.join(claim.directory, "work");
    await fs.mkdir(directory, { mode: 0o700 });
    const copies = await copyMetadataInventory(inventory, directory, claim.files);
    await checkpointMetadataCopies(inventory, copies);
    const mainFiles = [...copies.values()].filter((file) => !sqliteFileParts(file)?.suffix);
    const mapped = await createMetadataInventory(mainFiles, directory, await getCanonicalPath(home));
    mapped.privateCopies = true;
    await write(copies, mapped);
    await checkpointMetadataCopies(inventory, copies);
    const completed = await createMetadataInventory(mainFiles, directory, await getCanonicalPath(home));
    const before = new Map(mapped.entries.map((entry) => [entry.path, entry.digest]));
    const after = new Map(completed.entries.map((entry) => [entry.path, entry]));
    const published: MetadataInventory = { ...inventory, liveSqlite: false, privateCopies: false,
      entries: inventory.entries.map((entry) => {
        const copy = after.get(copies.get(entry.path)!);
        if (!copy) throw new Error(`Published metadata mapping is incomplete: ${entry.path}`);
        if (!selected.has(entry.path)) {
          if (!sqliteFileParts(entry.path)?.suffix && before.get(copy.path) !== copy.digest) {
            throw new Error(`Metadata changes exceeded the preview; refresh the list: ${entry.path}`);
          }
          return entry;
        }
        return { ...entry, identity: copy.identity, digest: copy.digest };
      }) };
    const replacements = new Map<string, string>();
    for (const [original, copy] of copies) {
      if (selected.has(original) && await pathExists(copy)) replacements.set(original, copy);
    }
    await assertMetadataInventoryUnchanged(retained);
    publishStarted = true;
    publishing();
    await claim.publish(replacements);
    return () => assertMetadataInventoryUnchanged(published);
  } catch (error) {
    if (!publishStarted) {
      try { await claim.rollback(); }
      catch (rollbackError) { throw attachMetadataFailure(rollbackError, { metadataChanged: true, recoveryPath: recovery.directory }); }
      // 私有副本的寫入不代表原始 metadata 已變動。
      throw new Error(error instanceof Error ? error.message : String(error), { cause: error });
    }
    throw error;
  }
}

export async function withPrivateReadDatabase<T>(
  home: string,
  providerRoot: string,
  file: string,
  read: (database: DatabaseSync) => T | Promise<T>
): Promise<T> {
  const trusted = await getCanonicalPath(home);
  const root = path.resolve(trusted, path.relative(path.resolve(home), path.resolve(providerRoot)));
  const target = containsPath(path.resolve(providerRoot), path.resolve(file))
    ? path.resolve(root, path.relative(providerRoot, file)) : path.resolve(file);
  const inventory = await createMetadataInventory([target], root, trusted, { allowShmBookkeeping: true });
  if (!inventory.entries.some((entry) => entry.path === target && entry.identity)) {
    throw new Error(`SQLite database not found for private inspection: ${target}`);
  }
  let result!: T;
  const changes = await rehearseMetadata(inventory, async (copies) => {
    const database = new DatabaseSync(copies.get(target)!, { readOnly: true });
    try { result = await read(database); }
    finally { database.close(); }
  });
  if (changes.length) throw new PreflightChangeError(`Private SQLite copy changed during inspection; rescan: ${target}`);
  return result;
}

export async function createRecoveryBackup(
  home: string,
  inventory: MetadataInventory,
  files: string[],
  providerId: string,
  conversationIds: string[]
): Promise<RecoveryBackup | undefined> {
  const selected = [...new Set(files)];
  if (selected.length === 0) return undefined;
  const available = new Map(inventory.entries.filter((entry) => entry.identity && !sqliteFileParts(entry.path)?.suffix)
    .map((entry) => [entry.path, entry]));
  if (selected.some((file) => !available.has(file))) {
    throw new Error("A backup source is missing or outside the approved metadata inventory; rescan.");
  }
  await assertMetadataInventoryUnchanged(inventory);
  await checkRewriteStorage(inventory, selected);

  const recoveryRoot = path.join(path.resolve(home), ".ai-cli-cleaner", "recovery");
  const cleanerRoot = path.dirname(recoveryRoot);
  await privateDirectory(home, cleanerRoot, true);
  await privateDirectory(home, recoveryRoot, true);

  const directory = path.join(recoveryRoot, randomUUID());
  await recordMetadata({ providerId, paths: files, stage: "preparing", recoveryPath: directory });
  await privateDirectory(home, directory, true);
  let staging: string | undefined;
  try {
    staging = await createTemporaryDirectory(path.join(tmpdir(), "ai-cleaner-recovery-copy-"));
    await fs.chmod(staging, 0o700);
    const group = new Set(withSqliteSidecars(selected));
    const copies = await copyMetadataInventory({
      ...inventory, entries: inventory.entries.filter((entry) => group.has(entry.path))
    }, staging);
    const backupEntries: Array<{ originalPath: string; backupPath: string; kind: MetadataKind; sha256: string }> = [];
    for (const [index, originalPath] of selected.entries()) {
      const entry = available.get(originalPath)!;
      const backupPath = path.join(directory, `${String(index + 1).padStart(3, "0")}-${path.basename(originalPath)}`);
      if (entry.kind === "sqlite") {
        const source = new DatabaseSync(copies.get(originalPath)!, { readOnly: true });
        try {
          await backup(source, backupPath);
        } finally {
          source.close();
        }
      } else {
        await fs.copyFile(copies.get(originalPath)!, backupPath);
      }
      await fs.chmod(backupPath, 0o600);
      await syncPrivateFile(home, backupPath);
      backupEntries.push({
        originalPath,
        backupPath,
        kind: entry.kind,
        sha256: await hashFile(backupPath)
      });
    }
    await assertMetadataInventoryUnchanged(inventory);
    const manifestPath = path.join(directory, "manifest.json");
    const manifest = {
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      providerId,
      conversationIds,
      recoveryDirectory: directory,
      files: backupEntries,
      recoveryInstructions: [
        "Close agents and CLIs that use this metadata first.",
        "Keep the current originals and this backup. Check the original paths, backup paths, and SHA-256 hashes in the manifest.",
        "Manually select backups to restore only after confirming that the originals still match the state left by this cleanup.",
        "If the originals contain newer data, merge it manually first; do not overwrite new data.",
        "SQLite backups use the online backup API and include WAL contents committed at the time of backup.",
        "Before restoring, fully archive the current database and its -wal, -shm, and -journal sidecars.",
        "Close all database connections before restoring. Do not combine a backup database with existing sidecars."
      ]
    };
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await fs.chmod(manifestPath, 0o600);
    await syncPrivateFile(home, manifestPath);
    await syncDirectory(directory);
    await recordMetadata({ providerId, paths: files, stage: "backed-up", recoveryPath: directory,
      manifestSha256: sha256(await readPrivateFile(home, manifestPath)) });
    return { directory, manifestPath, files: selected };
  } catch (error) {
    throw attachMetadataFailure(error, { metadataChanged: false, recoveryPath: directory });
  } finally {
    if (staging) await discardTemporary([staging]);
  }
}

export async function removeRecoveryBackup(recovery: RecoveryBackup | undefined, trash: TrashFn): Promise<void> {
  if (!recovery) return;
  await trash([recovery.directory], new Map([[recovery.directory, snapshotClaimIdentity(recovery.directory)]]));
  if (await pathExists(recovery.directory)) {
    throw new Error(`Recovery backup remains at its original path; the Trash operation did not complete: ${recovery.directory}`);
  }
}

export function attachMetadataFailure(
  error: unknown,
  details: DeletionFailureDetails = {}
): DeletionError {
  const output = error instanceof Error ? error : new Error(String(error));
  const annotated = output as DeletionError;
  if (details.deletedPaths?.length) {
    annotated.deletedPaths = [...new Set([...(annotated.deletedPaths ?? []), ...details.deletedPaths])];
  }
  if (details.metadataChanged !== undefined && annotated.metadataChanged !== true) {
    annotated.metadataChanged = details.metadataChanged;
  }
  annotated.recoveryPath ??= details.recoveryPath;
  return annotated;
}

async function hashFile(file: string, expected?: MetadataEntry["identity"], rollout?: boolean): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (expected && (stat.dev !== expected.device || stat.nlink !== expected.nlink ||
      (stat.ino === expected.inode && stat.mode !== expected.mode)))) {
      throw new Error(`Metadata identity or permissions changed during hashing; rescan: ${file}`);
    }
    if (expected && stat.ino !== expected.inode) {
      throw sourceChange(`Metadata identity changed during hashing; rescan: ${file}`, rollout);
    }
    if (expected && stat.size !== expected.sizeBytes) {
      throw sourceChange(`Metadata size changed during hashing; rescan: ${file}`, rollout);
    }
    if (expected && stat.mtimeMs !== expected.modifiedMs) {
      throw sourceChange(`Metadata changed during hashing; rescan: ${file}`, rollout);
    }
    const digest = await hashBoundedFile(handle, file, stat);
    if (!digest) throw sourceChange(`Metadata changed during hashing; rescan: ${file}`, rollout);
    return digest;
  } finally { await handle.close(); }
}

function metadataKind(file: string): MetadataKind {
  if (sqliteFileParts(file)) return "sqlite";
  if (/\.jsonl$/i.test(file)) return "jsonl";
  if (/\.json(?:\.bak)?$/i.test(file)) return "json";
  throw new Error(`Unsupported metadata file format: ${file}`);
}

export async function atomicRewrite(
  file: string,
  contents: string | AsyncIterable<string>,
  inventory?: MetadataInventory
): Promise<void> {
  const temporary = `${file}.ai-cleaner-${randomUUID()}.tmp`;
  let created = false;
  let metadataChanged = false;
  try {
    const handle = await fs.open(temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      (await fs.stat(file)).mode & 0o777);
    created = true;
    try {
      if (typeof contents === "string") await handle.writeFile(contents);
      else for await (const chunk of contents) await handle.writeFile(chunk);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await assertMetadataTargetUnchanged(file, inventory);
    await fs.rename(temporary, file);
    metadataChanged = true;
    await syncDirectory(path.dirname(file));
  } catch (error) {
    throw attachMetadataFailure(error, { metadataChanged });
  } finally {
    // 只清理本次成功建立且尚未搬移的暫存檔；碰撞檔案不屬於本次操作。
    if (created && !metadataChanged) await discardTemporary([temporary]);
  }
}

async function assertEntryUnchanged(
  inventory: MetadataInventory,
  entry: MetadataEntry
): Promise<void> {
  const canonicalPath = await getCanonicalPath(entry.path);
  const expectedPath = path.resolve(
    inventory.canonicalProviderRoot,
    path.relative(inventory.providerRoot, entry.path)
  );
  if (
    canonicalPath !== entry.canonicalPath ||
    canonicalPath !== expectedPath ||
    !containsPath(inventory.canonicalProviderRoot, canonicalPath)
  ) {
    throw new Error(`Metadata path changed or escaped its allowed scope; rescan: ${entry.path}`);
  }
  let stat;
  try {
    stat = await fs.lstat(entry.path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  if (entry.kind === "sqlite" && stat && (stat.nlink !== 1 ||
      (entry.identity && stat.nlink !== entry.identity.nlink))) {
    throw new Error(`SQLite metadata link count changed or is hard-linked; rescan: ${entry.path}`);
  }
  if (entry.identity && stat?.isFile() && (stat.nlink !== entry.identity.nlink ||
    (stat.dev === entry.identity.device && stat.ino === entry.identity.inode && stat.mode !== entry.identity.mode))) {
    if (canRebuildShm(inventory, entry)) throw new Error(`SQLite SHM identity changed after preflight; rescan: ${entry.path}`);
    throw new Error(`Metadata permissions or link count changed after preflight; rescan: ${entry.path}`);
  }
  if (inventory.liveSqlite && entry.kind === "sqlite") {
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
      throw new Error(`Metadata changed after preflight; rescan: ${entry.path}`);
    }
    if (!sqliteFileParts(entry.path)?.suffix) {
      if (Boolean(entry.identity) !== Boolean(stat) ||
        (entry.identity && stat && (stat.dev !== entry.identity.device || stat.ino !== entry.identity.inode))) {
        const message = `SQLite database identity changed; rescan: ${entry.path}`;
        // 跨裝置代表掛載結構改變，不重試；出現、消失或同裝置替換才可重試。
        throw entry.identity && stat && stat.dev !== entry.identity.device
          ? new Error(message) : new PreflightChangeError(message);
      }
    }
    return;
  }
  // 僅容許相同 SHM 物件的 bookkeeping 內容與 mtime 漂移；DB、WAL 與 journal 仍完整比對。
  if (canRebuildShm(inventory, entry)) {
    if (!entry.identity && !stat) return;
    if (!entry.identity || !stat || stat.isSymbolicLink() || !stat.isFile() ||
      stat.dev !== entry.identity.device || stat.ino !== entry.identity.inode ||
      stat.size !== entry.identity.sizeBytes || stat.mode !== entry.identity.mode) {
      const message = `SQLite SHM identity changed after preflight; rescan: ${entry.path}`;
      // 代理重建 SHM 會產生新 inode 或改變大小；符號連結、非一般檔案、跨裝置與同物件權限變動不重試。
      const structural = stat !== undefined && (stat.isSymbolicLink() || !stat.isFile() || (entry.identity !== undefined &&
        (stat.dev !== entry.identity.device || (stat.ino === entry.identity.inode && stat.mode !== entry.identity.mode))));
      throw structural ? new Error(message) : new PreflightChangeError(message);
    }
    return;
  }
  // 唯讀連線可重建 SHM，但仍拒絕符號連結與非一般檔案。
  if ((inventory.liveSqlite || inventory.privateCopies) && sqliteFileParts(entry.path)?.suffix === "-shm") {
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
      throw new Error(`Metadata changed after preflight; rescan: ${entry.path}`);
    }
    return;
  }
  // 唯讀連線可能新增空 WAL；已有提交內容的 WAL 仍須完整驗證。
  if ((inventory.liveSqlite || inventory.privateCopies) && !entry.identity && stat?.isFile() && stat.size === 0 &&
    sqliteFileParts(entry.path)?.suffix === "-wal") return;
  if (!entry.identity && stat) {
    const message = `Metadata appeared after preflight; rescan: ${entry.path}`;
    throw stat.isFile() ? sourceChange(message, entry.rollout) : new Error(message);
  }
  if (entry.identity && !stat) {
    throw sourceChange(`Metadata disappeared after preflight; rescan: ${entry.path}`, entry.rollout);
  }
  if (entry.identity && stat) {
    const changed = stat.isSymbolicLink() || !stat.isFile() ||
      stat.dev !== entry.identity.device || stat.ino !== entry.identity.inode ||
      stat.mtimeMs !== entry.identity.modifiedMs || stat.size !== entry.identity.sizeBytes;
    if (changed) {
      const message = `Metadata changed after preflight; rescan: ${entry.path}`;
      throw stat.isSymbolicLink() || !stat.isFile() || stat.dev !== entry.identity.device
        ? new Error(message) : sourceChange(message, entry.rollout);
    }
    if (entry.digest !== undefined && await hashFile(entry.path, entry.identity, entry.rollout) !== entry.digest) {
      throw sourceChange(`Metadata contents changed after preflight; rescan: ${entry.path}`, entry.rollout);
    }
  }
}

function canRebuildShm(
  inventory: Pick<MetadataInventory, "entries" | "allowShmBookkeeping">,
  entry: Pick<MetadataEntry, "path">
): boolean {
  if (!inventory.allowShmBookkeeping) return false;
  const parts = sqliteFileParts(entry.path);
  return parts?.suffix === "-shm" && inventory.entries.some((candidate) => candidate.path === parts.base && candidate.identity);
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
