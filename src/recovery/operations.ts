import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { TrashFn } from "../cleaners/clean.js";
import { isProviderId, providerRoot } from "../cleaners/roots.js";
import { isRecord, parseMetadataJson } from "../fs/json.js";
import { containsPath, getCanonicalPath, hashBoundedFile } from "../fs/paths.js";
import { claimSlotNames, isMissing, openPrivateFile, privateDirectory, readPrivateFile, syncDirectory, trustedHome, writePrivateSnapshot } from "./storage.js";

export type OperationStatus = "incomplete" | "succeeded" | "failed" | "partial";
export type MetadataStage = "planned" | "preparing" | "backed-up" | "writing" | "written" | "possibly-partial" | "released";
export interface MetadataProgress {
  providerId: string;
  paths: string[];
  stage: MetadataStage;
  recoveryPath?: string;
  manifestSha256?: string;
}
export interface OperationRecord {
  formatVersion: 1;
  id: string;
  kind: "clean" | "conversations";
  target: string[];
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  status: OperationStatus;
  phase: string;
  plannedPaths: string[];
  movedPaths: string[];
  uncertainPaths: string[];
  remainingPaths: string[];
  metadata: MetadataProgress[];
  helperFailed: boolean;
  claims?: Array<{ directory: string; paths: string[]; home?: string }>;
}
export type OperationSummary = Pick<OperationRecord, "id" | "kind" | "target" | "startedAt" | "status">;
interface BackupInspection {
  recoveryPath: string;
  manifestPath: string;
  status: "verified" | "missing" | "incomplete";
  files: Array<{ originalPath: string; backupPath: string; kind: string; sha256: string }>;
}

export interface OperationInspection {
  operation: OperationRecord;
  backups: BackupInspection[];
  instructions: string[];
  claims: Array<{ directory: string; recordPath: string; status: "missing" | "pending" | "recorded"; state?: string; targets?: unknown[] }>;
}
interface OperationContext {
  home: string;
  file: string;
  record: OperationRecord;
  failure?: Error;
  halted?: Error;
  queue: Promise<void>;
}
const context = new AsyncLocalStorage<OperationContext>();
const operationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function failureStatus(record: OperationRecord): "partial" | "failed" {
  return record.movedPaths.length || record.uncertainPaths.length ||
    record.metadata.some((item) => ["writing", "written", "possibly-partial", "released"].includes(item.stage))
    ? "partial" : "failed";
}

export async function withOperation<T>(options: {
  home?: string;
  kind: "clean" | "conversations";
  target: string[];
  onStarted?: (id: string) => void | Promise<void>;
}, execute: () => Promise<T>): Promise<T> {
  if (context.getStore()) throw new Error("Operation journals cannot be nested.");
  const home = path.resolve(options.home ?? homedir());
  await trustedHome(home);
  if (!options.target.length || !options.target.every(isProviderId)) throw new Error("Unsupported operation target.");
  const id = randomUUID();
  const stateRoot = path.join(home, ".ai-cli-cleaner");
  const root = path.join(stateRoot, "operations");
  const directory = path.join(root, id);
  const staging = path.join(stateRoot, `.operation-${id}`);
  const stagedFile = path.join(staging, "operation.json");
  await privateDirectory(home, root, true);
  await fs.mkdir(staging, { mode: 0o700 });
  await privateDirectory(home, staging);
  await syncDirectory(stateRoot);
  const now = new Date().toISOString();
  const record: OperationRecord = { formatVersion: 1, id, kind: options.kind, target: [...new Set(options.target)],
    startedAt: now, updatedAt: now, status: "incomplete", phase: "started", plannedPaths: [], movedPaths: [],
    uncertainPaths: [], remainingPaths: [], metadata: [], helperFailed: false };
  const operation: OperationContext = { home, file: stagedFile, record, queue: Promise.resolve() };
  await persist(operation);
  // 首份日誌同步完成才整個移入清單，避免中斷時出現缺檔的操作目錄。
  await privateDirectory(home, staging);
  await privateDirectory(home, root);
  await fs.rename(staging, directory);
  await syncDirectory(root);
  await syncDirectory(stateRoot);
  operation.file = path.join(directory, "operation.json");
  return context.run(operation, async () => {
    try {
      // 日誌已可查詢，先提供本次編號，讓中斷或部分失敗時也能直接查閱。
      await options.onStarted?.(id);
      const result = await execute();
      assertHealthy(operation);
      const hasFailures = typeof result === "object" && result !== null && "failures" in result &&
        Array.isArray(result.failures) && result.failures.length > 0;
      const failed = hasFailures || Boolean(operation.halted) || record.helperFailed || record.uncertainPaths.length > 0 || record.remainingPaths.length > 0 ||
        record.metadata.some((item) => ["writing", "possibly-partial", "preparing"].includes(item.stage));
      record.status = failed ? failureStatus(record) : "succeeded";
      record.phase = "ended";
      record.endedAt = new Date().toISOString();
      await persist(operation);
      return result;
    } catch (error) {
      if (!operation.failure) {
        record.status = failureStatus(record);
        record.phase = "ended";
        record.endedAt = new Date().toISOString();
        await persist(operation);
      }
      throw operation.failure ?? error;
    }
  });
}

// 日誌一旦無法持久保存，本次 context 的後續搬移與 metadata 更新全部停止。
function assertHealthy(operation: OperationContext): void {
  if (operation.failure) throw operation.failure;
}
function assertMutationAllowed(operation: OperationContext): void {
  assertHealthy(operation);
  if (operation.halted) throw operation.halted;
}

export function assertOperationActive(): void {
  const operation = context.getStore();
  if (operation) assertMutationAllowed(operation);
}

async function persist(operation: OperationContext): Promise<void> {
  assertHealthy(operation);
  const next = operation.queue.then(async () => {
    assertHealthy(operation);
    operation.record.updatedAt = new Date().toISOString();
    try { await writePrivateSnapshot(operation.home, operation.file, operation.record); }
    catch (error) {
      operation.failure = new Error("The operation journal could not be saved safely; further changes stopped.", { cause: error });
      throw operation.failure;
    }
  });
  operation.queue = next.catch(() => undefined);
  await next;
}

export function wrapOperationTrash(trash: TrashFn): TrashFn {
  return async (paths, expected) => {
    const operation = context.getStore();
    if (!operation) return trash(paths, expected);
    try {
      await move(operation, paths, expected);
    } catch (error) {
      // 在記錄意圖之前或搬移之後失敗，都不能只憑原路徑消失推定成功。
      haltOperation(error);
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { unconfirmedTrash: true });
    }
  };

  async function move(operation: OperationContext, paths: string[], expected: Parameters<TrashFn>[1]): Promise<void> {
    assertMutationAllowed(operation);
    const selected = new Set(paths);
    for (const file of selected) {
      await assertHomePath(operation.home, file);
      await fs.lstat(file);
    }
    operation.record.plannedPaths = [...new Set([...operation.record.plannedPaths, ...selected])];
    operation.record.uncertainPaths = [...new Set([...operation.record.uncertainPaths, ...selected])];
    operation.record.phase = "trash-intent";
    await persist(operation);
    let failure: Error | undefined;
    try { await trash([...selected], expected); }
    catch (error) { failure = error instanceof Error ? error : new Error(String(error)); }
    const moved: string[] = [];
    const remaining: string[] = [];
    const uncertain: string[] = [];
    for (const file of selected) {
      try {
        await assertHomePath(operation.home, file);
        const current = await fs.lstat(file);
        const original = expected?.get(file);
        if (original && (current.dev !== original.device || current.ino !== original.inode)) uncertain.push(file);
        remaining.push(file);
      } catch (error) {
        if (isMissing(error)) moved.push(file);
        else uncertain.push(file);
      }
    }
    if (failure) uncertain.push(...moved);
    operation.record.movedPaths = [...new Set([...operation.record.movedPaths, ...moved])];
    operation.record.remainingPaths = [...new Set([...operation.record.remainingPaths.filter((file) => !selected.has(file)), ...remaining])];
    operation.record.uncertainPaths = [...new Set([...operation.record.uncertainPaths.filter((file) => !selected.has(file)), ...uncertain])];
    operation.record.helperFailed ||= Boolean(failure);
    operation.record.phase = "trash-observed";
    await persist(operation);
    if (failure || remaining.length || uncertain.length) {
      operation.halted = new Error("The Trash operation failed or could not be confirmed; further changes stopped and the operation record was preserved.", { cause: failure });
      throw failure ?? operation.halted;
    }
  }
}

export function currentOperationHome(): string | undefined { return context.getStore()?.home; }

// 原生首次搬移前先將私有claim目錄連結到持久操作紀錄。
export async function recordPathClaim(directory: string, paths: string[], scopeHome?: string): Promise<void> {
  const operation = context.getStore();
  if (!operation) return;
  assertMutationAllowed(operation);
  const canonicalHome = await trustedHome(operation.home);
  const scope = await trustedHome(scopeHome ?? operation.home);
  if (scope !== canonicalHome && scope !== await fs.realpath(tmpdir())) throw new Error("Claim scope is outside approved home or private temporary storage.");
  const root = path.join(scope, ".ai-cli-cleaner", "recovery");
  if (path.dirname(directory) !== root || !operationIdPattern.test(path.basename(directory))) throw new Error("Claim storage is outside trusted recovery storage.");
  await privateDirectory(scope, directory);
  for (const file of paths) await assertHomePath(scopeHome ?? operation.home, file);
  const claims = operation.record.claims ??= [];
  if (!claims.some((claim) => claim.directory === directory)) {
    const sources = paths.map((file) => path.join(scope, path.relative(scopeHome ?? operation.home, file)));
    claims.push({ directory, paths: sources, ...(scope === canonicalHome ? {} : { home: scope }) });
  }
  await persist(operation);
}

export function haltOperation(error: unknown): void {
  const operation = context.getStore();
  if (operation) operation.halted ??= new Error("The operation failed or could not be confirmed; further changes stopped.", { cause: error });
}

export async function recordMetadata(progress: MetadataProgress): Promise<void> {
  const operation = context.getStore();
  if (!operation) return;
  if (["planned", "preparing", "backed-up", "writing"].includes(progress.stage)) assertMutationAllowed(operation);
  else assertHealthy(operation);
  if (!isProviderId(progress.providerId) || !operation.record.target.includes(progress.providerId)) throw new Error("Metadata does not match the operation target.");
  for (const file of progress.paths) await assertHomePath(operation.home, file);
  if (progress.recoveryPath) {
    const root = path.join(operation.home, ".ai-cli-cleaner", "recovery");
    if (path.dirname(progress.recoveryPath) !== root || !operationIdPattern.test(path.basename(progress.recoveryPath))) throw new Error("Recovery backup path is not trusted.");
    await assertHomePath(operation.home, progress.recoveryPath);
  }
  const key = [...progress.paths].sort().join("\0");
  // 同一輪多選可能依序更新同一個資料庫，每份備份須保有自己的路徑與摘要。
  const history = operation.record.metadata;
  let prior: MetadataProgress | undefined;
  if (progress.stage !== "planned") {
    for (let i = history.length - 1; i >= 0; i--) {
      const item = history[i]!;
      if (item.providerId === progress.providerId && [...item.paths].sort().join("\0") === key) {
        prior = item;
        break;
      }
    }
  }
  if (!prior || (progress.recoveryPath && prior.recoveryPath && prior.recoveryPath !== progress.recoveryPath)) {
    history.push({ ...progress, paths: [...progress.paths] });
  } else {
    Object.assign(prior, Object.fromEntries(Object.entries(progress).filter(([, value]) => value !== undefined)));
  }
  operation.record.phase = `metadata-${progress.stage}`;
  await persist(operation);
  if (progress.stage === "possibly-partial") haltOperation(new Error("Metadata writes may have completed partially."));
}

async function assertHomePath(home: string, file: string): Promise<void> {
  if (!path.isAbsolute(file) || path.resolve(file) !== file || !containsPath(home, file) || file === home) throw new Error("Operation path is outside the home directory.");
  const canonical = await trustedHome(home);
  const expected = path.join(canonical, path.relative(home, file));
  if (await getCanonicalPath(file) !== expected) throw new Error("Operation path was redirected by a symbolic link.");
}

export async function listOperations(home = homedir()): Promise<OperationSummary[]> {
  const root = path.join(path.resolve(home), ".ai-cli-cleaner", "operations");
  try { await privateDirectory(home, root); } catch (error) { if (isMissing(error)) return []; throw error; }
  const result: OperationSummary[] = [];
  for (const id of await fs.readdir(root)) {
    if (!operationIdPattern.test(id)) throw new Error("Operation directory contains an unrecognized record.");
    const record = await readOperation(id, home);
    result.push({ id, kind: record.kind, target: record.target, startedAt: record.startedAt, status: record.status });
  }
  return result.sort((first, second) => second.startedAt.localeCompare(first.startedAt));
}
export async function inspectOperation(id: string, home = homedir()): Promise<OperationInspection> {
  const operation = await readOperation(id, home);
  const backups = await inspectBackups(operation, home);
  const claims = await inspectClaims(operation, home);
  return { operation, backups, claims, instructions: [
    "Close the selected agents and CLIs, then manually inspect the sources and system Trash. A missing source does not confirm its destination in Trash.",
    "incomplete indicates an interrupted process or unfinished journal. Neither uncertainPaths nor possibly-partial indicates success.",
    "Keep current data and backups. Manually select backups to restore only after confirming that the sources still match the state left by this cleanup; merge newer data first.",
    "Before restoring SQLite, fully archive the current database and its -wal, -shm, and -journal sidecars. Close all connections first; do not combine backups with old sidecars.",
    "Inspect each linked claim.json and its original directory before restoration. A held or partial claim may retain original sources or unexpected concurrent objects. Never overwrite newer source objects; keep the complete database and sidecar group together.",
    ...(claims.some((item) => item.status === "pending") ? [
      "A pending claim could not be verified. A temporary root from a different environment is never opened. Use the original environment to inspect it."
    ] : []),
    "This inspection does not modify sources, journals, or backups, and does not restore data automatically."
  ] };
}

async function inspectClaims(operation: OperationRecord, home: string): Promise<OperationInspection["claims"]> {
  const result: OperationInspection["claims"] = [];
  const canonicalHome = await trustedHome(home);
  for (const claim of operation.claims ?? []) {
    const scope = claim.home ?? canonicalHome;
    if (!path.isAbsolute(scope) || path.resolve(scope) !== scope || scope === path.parse(scope).root) {
      throw new Error("Claim scope is outside approved private storage.");
    }
    const root = path.join(scope, ".ai-cli-cleaner", "recovery");
    if (path.dirname(claim.directory) !== root || !operationIdPattern.test(path.basename(claim.directory))) throw new Error("Claim recovery path is outside trusted storage.");
    const recordPath = path.join(claim.directory, "claim.json");
    // 重開機或切換 TMPDIR 後不信任舊暫存根，也不讓它阻斷其他復原資訊。
    const base = scope === canonicalHome ? home : tmpdir();
    if (scope !== canonicalHome && (scope !== await fs.realpath(base).catch(() => undefined) ||
        claim.paths.some((file) => !containsPath(scope, file) && !containsPath(base, file)))) {
      result.push({ directory: claim.directory, recordPath, status: "pending" });
      continue;
    }
    try { await privateDirectory(scope, claim.directory); }
    catch (error) { if (!isMissing(error)) throw error; result.push({ directory: claim.directory, recordPath, status: "missing" }); continue; }
    let contents: Buffer;
    try { contents = await readPrivateFile(scope, recordPath); }
    catch (error) { if (!isMissing(error)) throw error; result.push({ directory: claim.directory, recordPath, status: "pending" }); continue; }
    const record = parseMetadataJson(contents.toString("utf8"), "claim recovery record");
    if (!isRecord(record) || record.formatVersion !== 1 || record.directory !== claim.directory || typeof record.state !== "string" ||
      !Array.isArray(record.targets) || record.targets.length !== claim.paths.length) throw new Error("Claim recovery record is invalid.");
    // 原生層記錄的是實體路徑。逐筆核對日誌的順序與來源，不讀取已搬走的原件。
    for (const [index, target] of record.targets.entries()) {
      const file = claim.paths[index]!;
      if (!containsPath(scope, file) && !containsPath(base, file)) throw new Error("Claim source is outside approved private storage.");
      const source = containsPath(scope, file) ? file : path.join(scope, path.relative(base, file));
      const { full, shortPrefix } = claimSlotNames(index, source);
      if (!path.isAbsolute(file) || path.resolve(file) !== file || !containsPath(scope, source) || scope === source ||
          !isRecord(target) || target.source !== source || typeof target.slot !== "string" ||
          (target.slot !== full && !(shortPrefix && target.slot.startsWith(shortPrefix) &&
            operationIdPattern.test(target.slot.slice(shortPrefix.length))))) {
        throw new Error("Claim recovery mapping does not match the operation.");
      }
    }
    result.push({ directory: claim.directory, recordPath, status: "recorded", state: record.state, targets: record.targets });
  }
  return result;
}
async function readOperation(id: string, home: string): Promise<OperationRecord> {
  if (!operationIdPattern.test(id)) throw new Error("Operation ID must be a UUID.");
  const file = path.join(path.resolve(home), ".ai-cli-cleaner", "operations", id, "operation.json");
  const value = parseMetadataJson((await readPrivateFile(home, file)).toString("utf8"), "operation record");
  if (!isRecord(value) || value.formatVersion !== 1 || value.id !== id || typeof value.kind !== "string" || !["clean", "conversations"].includes(value.kind) ||
    typeof value.status !== "string" || !["incomplete", "succeeded", "failed", "partial"].includes(value.status) || typeof value.startedAt !== "string" ||
    typeof value.updatedAt !== "string" || typeof value.phase !== "string" || typeof value.helperFailed !== "boolean" ||
    !stringArray(value.target) || !value.target.length || !value.target.every(isProviderId) ||
    !Array.isArray(value.metadata)) throw new Error("Operation record format is invalid or has been modified.");
  for (const key of ["plannedPaths", "movedPaths", "uncertainPaths", "remainingPaths"]) {
    if (!stringArray(value[key])) throw new Error("Invalid operation path record format.");
    for (const target of value[key]) {
      if (!path.isAbsolute(target) || path.resolve(target) !== target || !containsPath(path.resolve(home), target) || target === path.resolve(home)) throw new Error("Operation record path is outside the allowed scope.");
    }
  }
  for (const item of value.metadata) {
    if (!isRecord(item) || !isProviderId(item.providerId) || !value.target.includes(item.providerId) || !stringArray(item.paths) ||
      typeof item.stage !== "string" || !["planned", "preparing", "backed-up", "writing", "written", "possibly-partial", "released"].includes(item.stage) ||
      (item.recoveryPath !== undefined && typeof item.recoveryPath !== "string") ||
      (item.manifestSha256 !== undefined && (typeof item.manifestSha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.manifestSha256)))) throw new Error("Invalid metadata operation record format.");
    for (const target of item.paths) {
      if (!path.isAbsolute(target) || path.resolve(target) !== target || !containsPath(path.resolve(home), target) || target === path.resolve(home)) throw new Error("Metadata operation record path is outside the allowed scope.");
    }
  }
  if (value.claims !== undefined && (!Array.isArray(value.claims) || value.claims.some((claim) => !isRecord(claim) || typeof claim.directory !== "string" || !stringArray(claim.paths) || (claim.home !== undefined && typeof claim.home !== "string")))) throw new Error("Invalid operation claim links.");
  return value as unknown as OperationRecord;
}
export function sha256(contents: Buffer): string { return createHash("sha256").update(contents).digest("hex"); }
function stringArray(value: unknown): value is string[] { return Array.isArray(value) && value.every((item) => typeof item === "string"); }

async function inspectBackups(operation: OperationRecord, home: string): Promise<BackupInspection[]> {
  const output: BackupInspection[] = [];
  const root = path.join(path.resolve(home), ".ai-cli-cleaner", "recovery");
  for (const metadata of operation.metadata) {
    if (!metadata.recoveryPath) continue;
    const directory = metadata.recoveryPath;
    if (path.dirname(directory) !== root || !operationIdPattern.test(path.basename(directory))) throw new Error("Manifest backup directory is outside the allowed scope.");
    const manifestPath = path.join(directory, "manifest.json");
    const result: BackupInspection = { recoveryPath: directory, manifestPath, status: "verified", files: [] };
    try { await privateDirectory(home, directory); } catch (error) {
      if (!isMissing(error)) throw error;
      // 被移到系統垃圾桶後不猜測目的位置，也不沿用外部路徑讀取備份。
      result.status = "missing";
      output.push(result);
      continue;
    }
    // 舊版重複備份同一路徑時可能沿用前次摘要，preparing 階段不採信任何清單。
    if (metadata.stage === "preparing") {
      result.status = "incomplete";
      output.push(result);
      continue;
    }
    let contents: Buffer;
    try { contents = await readPrivateFile(home, manifestPath); } catch (error) {
      if (!isMissing(error) || metadata.manifestSha256) throw error;
      result.status = "incomplete";
      output.push(result);
      continue;
    }
    if (!metadata.manifestSha256 || sha256(contents) !== metadata.manifestSha256) throw new Error("Manifest SHA-256 does not match or was not fully saved.");
    const manifest = parseMetadataJson(contents.toString("utf8"), "backup manifest");
    if (!isRecord(manifest) || manifest.formatVersion !== 1 || manifest.providerId !== metadata.providerId ||
      manifest.recoveryDirectory !== directory || typeof manifest.createdAt !== "string" || !stringArray(manifest.conversationIds) ||
      !Array.isArray(manifest.files) || !stringArray(manifest.recoveryInstructions)) throw new Error("Manifest format is invalid or has been modified.");
    if (!isProviderId(metadata.providerId)) throw new Error("Unsupported manifest provider.");
    const rootPath = providerRoot(path.resolve(home), metadata.providerId);
    const seen = new Set<string>();
    const planned = new Set(metadata.paths);
    for (const entry of manifest.files) {
      if (!isRecord(entry) || typeof entry.originalPath !== "string" || typeof entry.backupPath !== "string" ||
        typeof entry.kind !== "string" || !["json", "jsonl", "sqlite"].includes(entry.kind) || typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
        seen.has(entry.backupPath)) throw new Error("Invalid manifest backup entry.");
      seen.add(entry.backupPath);
      if (!path.isAbsolute(entry.originalPath) || path.resolve(entry.originalPath) !== entry.originalPath ||
        !containsPath(rootPath, entry.originalPath) || entry.originalPath === rootPath ||
        !planned.delete(entry.originalPath)) throw new Error("Manifest source path is outside the allowed scope or does not match the operation.");
      if (path.dirname(entry.backupPath) !== directory || entry.backupPath === manifestPath ||
        !/^\d{3,}-[^/]+$/.test(path.basename(entry.backupPath))) throw new Error("Manifest backup path is outside the allowed scope.");
      const expected = path.join(await getCanonicalPath(home), path.relative(home, entry.backupPath));
      if (await getCanonicalPath(entry.backupPath) !== expected) throw new Error("Manifest backup path was redirected.");
      const handle = await openPrivateFile(home, entry.backupPath);
      try {
        const digest = await hashBoundedFile(handle, entry.backupPath, await handle.stat());
        if (digest !== entry.sha256) throw new Error("Backup SHA-256 does not match.");
      } finally { await handle.close(); }
      result.files.push({ originalPath: entry.originalPath, backupPath: entry.backupPath, kind: entry.kind, sha256: entry.sha256 });
    }
    if (!result.files.length) throw new Error("Manifest contains no verifiable backups.");
    if (planned.size) throw new Error("Manifest does not include all planned backup sources.");
    output.push(result);
  }
  return output;
}
