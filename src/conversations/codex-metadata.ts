import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { providerRoot } from "../cleaners/roots.js";
import { assertJsonRewritable, assertUniqueKeys, parseMetadataJson, readMetadataText } from "./metadata-json.js";
import type { TrashFn } from "../cleaners/clean.js";
import { createMetadataPlan, type MetadataPlan, type MetadataPlanResult } from "./metadata-plan.js";
import { validateExactStoragePath } from "./storage-paths.js";
import { assertConversationId, PreflightChangeError, reviewed, type ConversationRecord } from "./types.js";
import { changedSelection, ReviewRows } from "./review.js";
import { createPathWalkBudget, pathExists, readDirectoryBounded } from "../fs/paths.js";
import {
  assertKnownCodexDatabases, codexJsonlIndexes, codexMetadataFiles, getCodexMetadataPaths, mapCodexMetadataPaths, scopeCodexMetadata,
  type CodexMetadataPaths, type CodexMemoryOptions
} from "./codex-paths.js";
import {
  codexDatabaseEntries, codexDatabaseSchemas, codexRequiredColumns, codexScopeSql, collectCodexVersions,
  isLocalCodexHost, readCodexResidualIds, type CodexDatabaseSchema, type CodexTableSchema
} from "./codex-inventory.js";
import { isRecord } from "./metadata-values.js";
import { codexJsonlId, isCodexRolloutName, validateCodexRolloutPath } from "./codex-artifacts.js";
import { rewriteJsonl, validateJsonl } from "./metadata-jsonl.js";
import {
  columnNames, protectSqliteRewrite, protectSqliteRows, quoteIdentifier as quote, tableExists, tableNames,
  withSqliteTransaction, type SqliteSelection
} from "./sqlite.js";
import {
  codexAtomScope, collectClientEvidence, globalFieldError, hostedFilter, hostedRemoved, isCodexAtomKey, noCodexTargets,
  parseTuple, planCodexAtoms,
  type CodexTargets
} from "./codex-atoms.js";
import {
  assertMetadataInventoryUnchanged,
  assertMetadataTargetUnchanged,
  atomicRewrite,
  createMetadataInventory,
  rehearseMetadata,
  withSqliteSidecars,
  type MetadataInventory
} from "./metadata-safety.js";

type CodexPlanPaths = Partial<CodexMetadataPaths>;
type CodexScope = { kind: "bulk" } | { kind: "selected"; rollouts: string[]; preview?: boolean; conversations?: ConversationRecord[] };

export interface CodexMetadataPlan extends Omit<MetadataPlan, "execute"> {
  paths: string[];
  operations: string[];
  execute: () => Promise<MetadataPlanResult>;
}

// preview 供代理仍在執行時的 dry-run：容許 SQLite 內容變動，但不可備份或寫入。
export async function prepareCodexThreadsMetadata(
  home: string,
  paths: CodexMetadataPaths,
  threadIds: string[],
  trash: TrashFn,
  rolloutPaths: string[] = [],
  options: CodexMemoryOptions & { preview?: boolean; conversations?: ConversationRecord[] } = {}
): Promise<CodexMetadataPlan> {
  threadIds.forEach(assertConversationId);
  await assertKnownCodexDatabases(home);
  const rollouts = await selectedRolloutPaths(home, threadIds, rolloutPaths);
  return prepareCodexPlan(home, scopeCodexMetadata(paths, options), trash, threadIds,
    { kind: "selected", rollouts, preview: options.preview, conversations: options.conversations });
}

async function selectedRolloutPaths(home: string, threadIds: string[], candidates: string[]): Promise<string[]> {
  const ids = new Set(threadIds);
  const rollouts = new Set<string>();
  for (const file of new Set(candidates)) {
    const checked = await validateCodexRolloutPath(file, home);
    if (checked.status === "valid" && checked.header.id && ids.has(checked.header.id)) {
      // 索引可能保留 /var 等系統別名，兩種字串都必須先確認同一 rollout 歸屬。
      rollouts.add(file);
      rollouts.add(checked.path);
    }
  }
  return [...rollouts];
}

const codexGlobalThreadKeys = [
  "app-server-migrated-pinned-thread-ids-by-host",
  "electron-thread-read-state-v1",
  "pinned-thread-ids",
  "projectless-thread-ids",
  "queued-follow-ups",
  "sidebar-project-thread-orders",
  "thread-project-assignments",
  "thread-projectless-output-directories",
  "thread-workspace-root-hints",
  "thread-writable-roots"
] as const;

export function codexConversationMetadataPaths(home: string, options: CodexMemoryOptions = {}): string[] {
  return withSqliteSidecars(codexMetadataFiles(getCodexMetadataPaths(home, options)));
}

export async function prepareCodexConversationMetadata(
  home: string,
  trash: TrashFn,
  options: CodexMemoryOptions = {}
): Promise<CodexMetadataPlan> {
  const root = providerRoot(home, "codex");
  const sourcePaths = getCodexMetadataPaths(home, options);
  if (!path.isAbsolute(home)) throw new Error("Codex home must be an absolute path.");
  const rollouts = await collectCodexRollouts(home);
  // 全域狀態僅作為改寫目標，不提供 ID 來源，不納入來源快照。
  const globalPaths = new Set([
    ...sourcePaths.globalStateFiles ?? [],
    ...sourcePaths.globalStateDatabase ? [sourcePaths.globalStateDatabase] : []
  ]);
  // 已驗證的對話檔只解析首行並串流核對整檔，不套用共用索引的解析上限。
  const sourceInventory = await createMetadataInventory([
    ...codexMetadataFiles(sourcePaths).filter((file) => !globalPaths.has(file)),
    ...rollouts
  ], root, home, { allowShmBookkeeping: true, snapshotJsonl: new Set(rollouts) });
  // 共用 residual 驗證已檢查 state/app schema，且僅開啟私有資料庫副本。
  const residual = await readCodexResidualIds(home, sourcePaths, options);
  if (residual.disabledReason) {
    // 僅因讀取期間外部變動而失敗時保留可重試分類，訊息不變。
    const message = residual.warnings.join("\n");
    throw residual.changedOnly ? new PreflightChangeError(message) : new Error(message);
  }
  const ids = new Set(residual.ids);
  await validateCodexIndexes(sourcePaths, ids);
  for (const file of rollouts) {
    const rollout = await validateCodexRolloutPath(file, home);
    if (rollout.status !== "valid" || !rollout.header.id) throw new Error(`Codex rollout changed: ${file}`);
    ids.add(rollout.header.id);
  }
  const threadIds = [...ids];
  await assertMetadataInventoryUnchanged(sourceInventory);
  const paths: CodexPlanPaths = {
    globalStateFiles: sourcePaths.globalStateFiles,
    globalStateDatabase: sourcePaths.globalStateDatabase,
    appDatabase: sourcePaths.appDatabase,
    devAppDatabase: sourcePaths.devAppDatabase,
    threadSummariesDatabase: sourcePaths.threadSummariesDatabase,
    devThreadSummariesDatabase: sourcePaths.devThreadSummariesDatabase,
    historySnapshotsDatabase: sourcePaths.historySnapshotsDatabase,
    devHistorySnapshotsDatabase: sourcePaths.devHistorySnapshotsDatabase
  };
  const plan = await prepareCodexPlan(home, paths, trash, threadIds, { kind: "bulk" });
  return {
    ...plan,
    get recoveryPath() { return plan.recoveryPath; },
    validate: async () => {
      // 來源資料庫只在搬移前驗證；execute 內仍僅驗證保留的 metadata。
      await assertMetadataInventoryUnchanged(sourceInventory);
      await plan.validate();
    }
  };
}

async function prepareCodexPlan(
  home: string,
  paths: CodexPlanPaths,
  trash: TrashFn,
  conversationIds: string[],
  scope: CodexScope
): Promise<CodexMetadataPlan> {
  if (!path.isAbsolute(home)) throw new Error("Codex home must be an absolute path.");
  const directory = providerRoot(path.resolve(home), "codex");
  const preview = scope.kind === "selected" && scope.preview === true;
  const label = scope.kind === "bulk" ? "Local Codex conversations" : "Selected Codex conversations";
  const inventory = await createMetadataInventory(codexMetadataFiles(paths), directory, home, { liveSqlite: preview });
  if (scope.kind === "selected" && !inventory.entries.some((entry) => entry.identity)) {
    const empty = new ReviewRows();
    for (const item of scope.conversations ?? []) {
      if (!item.dataPaths.length) continue;
      empty.check(item);
      if ((paths.memoriesDatabase || paths.memoriesV2Database) && item[reviewed]?.memories) throw changedSelection();
    }
  }
  const run = (copies: Map<string, string>, mapped?: MetadataInventory) =>
    updateCodexMetadata(mapCodexPaths(paths, copies), conversationIds, scope, mapped);
  const changedPaths = await rehearseMetadata(inventory, run);
  const operations = changedPaths.map((file) => `${label} metadata: ${path.relative(directory, file)}`);
  const metadata = createMetadataPlan({
    home, inventory, changedPaths, providerId: "codex", conversationIds, previewOnly: preview,
    write: (_markChanged, copies, mapped) => run(copies, mapped)
  });
  return {
    paths: inventory.entries.filter((entry) => entry.identity).map((entry) => entry.path),
    operations,
    get recoveryPath() { return metadata.recoveryPath; },
    validate: metadata.validate,
    prepareRecovery: metadata.prepareRecovery,
    execute: () => metadata.execute(trash)
  };
}

function mapCodexPaths(paths: CodexPlanPaths, copies: Map<string, string>): CodexPlanPaths {
  return mapCodexMetadataPaths(paths, (file) => {
    const mapped = copies.get(path.resolve(file));
    if (!mapped) throw new Error(`Codex metadata is missing a temporary preflight path: ${file}`);
    return mapped;
  });
}

async function updateCodexMetadata(
  paths: CodexPlanPaths,
  threadIds: string[],
  scope: CodexScope,
  inventory?: MetadataInventory
): Promise<void> {
  const reviewedItems = scope.kind === "selected" && !inventory ? scope.conversations?.filter((item) => item[reviewed]) : undefined;
  const revisions = reviewedItems?.length ? new ReviewRows() : undefined;
  const memories = revisions && (paths.memoriesDatabase || paths.memoriesV2Database) ? new ReviewRows() : undefined;
  const selected = new Set(threadIds);
  await validateCodexIndexes(paths, undefined, revisions, selected);
  const targets = await codexGlobalTargets(paths, threadIds, scope.kind === "bulk");
  for (const [key, schema] of codexDatabaseEntries) {
    const versions = key === "memoriesDatabase" || key === "memoriesV2Database" ? memories : revisions;
    await validateCodexDatabase(paths[key], schema, versions ? (db) => collectCodexVersions(db, key, versions, selected) : undefined);
  }
  for (const item of reviewedItems ?? []) {
    if (!item.dataPaths.length && !revisions?.digest(item.id) && !memories?.digest(item.id)) {
      throw new Error(`Codex conversation ${item.id} no longer exists in the selected indexes; rescan.` +
        (!paths.memoriesDatabase ? " Memory-only conversations are preserved; use --include-memories to delete their memory records." : ""));
    }
    revisions?.check(item);
    if (memories && item[reviewed]?.memories !== memories.digest(item.id)) throw changedSelection();
  }

  // 整批清理會搬移原始 JSONL，只需更新共用索引。逐筆刪除則保留其他對話的原始列。
  if (scope.kind === "selected") {
    for (const [file, kind] of codexJsonlIndexes(paths)) {
      await rewriteJsonl(file, "Codex", (row) => !selected.has(codexJsonlId(row, kind)), inventory);
    }
  }
  for (const file of paths.globalStateFiles ?? []) await rewriteGlobalState(file, targets, inventory);
  await rewriteGlobalDatabase(paths.globalStateDatabase, targets, inventory);
  for (const [key, schema] of codexDatabaseEntries) {
    if (key === "stateDatabase") await deleteStateRows(paths[key], threadIds, inventory, scope.kind === "selected" ? scope.rollouts : []);
    else if (key === "turnMetadataDatabase") await deleteTurnMetadata(paths[key], threadIds, inventory);
    else await deleteCodexRows(paths[key], schema, threadIds, inventory);
  }
}

async function validateCodexIndexes(paths: CodexPlanPaths, ids?: Set<string>, revisions?: ReviewRows, selected?: Set<string>): Promise<void> {
  for (const [file, kind] of codexJsonlIndexes(paths)) {
    await validateJsonl(file, "Codex", (row) => {
      const id = codexJsonlId(row, kind);
      ids?.add(id);
      if (selected?.has(id)) revisions?.add(id, kind, row);
    });
  }
}

async function validateCodexDatabase(
  file: string | undefined,
  expected: CodexDatabaseSchema,
  inspect?: (database: DatabaseSync) => void
): Promise<void> {
  if (!file || !(await pathExists(file))) return;
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    expected.validate?.(database);
    const existing = new Set(tableNames(database));
    for (const table of expected.required ?? []) {
      if (!existing.has(table)) throw new Error(`Codex metadata is missing required table ${table}: ${file}`);
    }
    if (!expected.tables.some((table) => existing.has(table.name))) {
      throw new Error(`Cannot recognize required Codex metadata tables: ${file}`);
    }
    for (const table of expected.tables) {
      if (!existing.has(table.name)) continue;
      const actual = columnNames(database, table.name);
      for (const column of codexRequiredColumns(table)) {
        if (!actual.has(column)) throw new Error(`Codex metadata ${table.name} is missing required column ${column}: ${file}`);
      }
    }
    inspect?.(database);
  } finally { database.close(); }
}

async function readGlobalJson(file: string) {
  const text = await readMetadataText(file);
  const value = parseMetadataJson(text, "Codex global state", file);
  if (!isRecord(value)) throw new Error(`Unrecognized Codex global state: ${file}`);
  return { text, value };
}

async function collectCodexRollouts(home: string): Promise<string[]> {
  const root = providerRoot(home, "codex");
  const files: string[] = [];
  const budget = createPathWalkBudget();
  const visit = async (parts: string[]): Promise<void> => {
    const directory = path.join(root, ...parts);
    const checked = await validateExactStoragePath(directory, root, parts, "directory");
    if (checked.status === "missing") return;
    if (checked.status !== "valid") throw new Error(`Cannot validate Codex rollout storage: ${checked.reason}`);
    for await (const entry of readDirectoryBounded(directory, budget, parts.length - 1)) {
      if (entry.isDirectory()) await visit([...parts, entry.name]);
      else if (entry.isSymbolicLink()) throw new Error(`Codex rollout storage contains a symbolic link: ${path.join(directory, entry.name)}`);
      else if (entry.isFile() && isCodexRolloutName(entry.name)) {
        const file = path.join(directory, entry.name);
        const rollout = await validateCodexRolloutPath(file, home);
        if (rollout.status !== "valid") {
          throw new Error(`Cannot validate Codex rollout: ${file}${rollout.status === "invalid" ? ` (${rollout.reason})` : ""}`);
        }
        files.push(file);
      }
    }
  };
  await visit(["sessions"]);
  await visit(["archived_sessions"]);
  return files;
}

async function deleteStateRows(
  file: string | undefined,
  threadIds: string[],
  inventory?: MetadataInventory,
  rolloutPaths: string[] = []
): Promise<void> {
  if (!file || !(await pathExists(file))) return;
  if (threadIds.length === 0) return;
  await assertMetadataTargetUnchanged(file, inventory);
  transact(file, (database) => {
    const lookup = database.prepare("SELECT rollout_path FROM threads WHERE id = ?");
    const children = prepareCodexDeletes(database, codexDatabaseSchemas.stateDatabase.tables.filter((table) => table.name !== "threads"));
    const removeRollout = tableExists(database, "rollout_migration_skipped_rollouts")
      ? database.prepare("DELETE FROM rollout_migration_skipped_rollouts WHERE rollout_path = ?") : undefined;
    const removeThread = database.prepare("DELETE FROM threads WHERE id = ?");
    for (const threadId of threadIds) {
      const rollout = lookup.get(threadId)?.rollout_path;
      for (const remove of children) remove(threadId);
      if (typeof rollout === "string" && rollout) removeRollout?.run(rollout);
      removeThread.run(threadId);
    }
    // 封存副本及沒有 threads 主列的 rollout 也有可確認的遷移紀錄。
    for (const rollout of rolloutPaths) removeRollout?.run(rollout);
  }, (database) => selectStateRows(database, threadIds, rolloutPaths));
}

function selectStateRows(database: DatabaseSync, threadIds: string[], rolloutPaths: string[] = []): ReturnType<SqliteSelection> {
  const ids = new Set(threadIds);
  const rollouts = new Set(rolloutPaths);
  const rows = database.prepare("SELECT id, rollout_path FROM threads");
  rows.setReadBigInts(true);
  for (const { id, rollout_path: rollout } of rows.iterate()) {
    if (typeof id === "string" && ids.has(id) && typeof rollout === "string" && rollout) rollouts.add(rollout);
  }
  const selected = selectCodexRows(codexDatabaseSchemas.stateDatabase, threadIds);
  return (table, row) => table === "rollout_migration_skipped_rollouts"
    ? typeof row.rollout_path === "string" && rollouts.has(row.rollout_path) : selected(table, row);
}

async function deleteTurnMetadata(
  file: string | undefined,
  threadIds: string[],
  inventory?: MetadataInventory
): Promise<void> {
  if (!file || !threadIds.length || !(await pathExists(file))) return;
  await assertMetadataTargetUnchanged(file, inventory);
  const ids = new Set(threadIds);
  transact(file, (db) => {
    const remove = db.prepare("DELETE FROM turns WHERE rollout = ?");
    for (const id of ids) remove.run(id);
  }, (db) => {
    // 在刪除前記下整數主鍵，僅容許外鍵連帶刪除這些回合的 facts。
    const turns = new Set<bigint>();
    const query = db.prepare("SELECT id FROM turns WHERE rollout = ?");
    query.setReadBigInts(true);
    for (const id of ids) {
      for (const row of query.iterate(id)) {
        if (typeof row.id !== "bigint") throw new Error("Invalid Codex turn metadata ID.");
        turns.add(row.id);
      }
    }
    return (table, row) => table === "turns"
      ? typeof row.rollout === "string" && ids.has(row.rollout)
      : table === "facts" && typeof row.turn === "bigint" && turns.has(row.turn);
  });
}

async function deleteCodexRows(
  file: string | undefined,
  schema: CodexDatabaseSchema,
  threadIds: string[],
  inventory?: MetadataInventory
): Promise<void> {
  if (!file || !(await pathExists(file)) || threadIds.length === 0) return;
  await assertMetadataTargetUnchanged(file, inventory);
  transact(file, (database) => {
    for (const remove of prepareCodexDeletes(database, schema.tables)) {
      for (const id of threadIds) remove(id);
    }
  }, () => selectCodexRows(schema, threadIds));
}

function prepareCodexDeletes(database: DatabaseSync, tables: CodexTableSchema[]): Array<(id: string) => void> {
  const deletes: Array<(id: string) => void> = [];
  const existing = new Set(tableNames(database));
  for (const table of tables) {
    if (!table.idColumns.length || !existing.has(table.name)) continue;
    const columns = columnNames(database, table.name);
    if (codexRequiredColumns(table).some((column) => !columns.has(column))) continue;
    const condition = table.idColumns.map((column) => `${quote(column)} = ?`).join(" OR ");
    const scope = codexScopeSql(table, columns);
    const statement = database.prepare(`DELETE FROM ${quote(table.name)} WHERE (${condition})${scope}`);
    deletes.push((id) => { statement.run(...table.idColumns.map(() => id)); });
  }
  return deletes;
}

function selectCodexRows(schema: CodexDatabaseSchema, threadIds: string[]): ReturnType<SqliteSelection> {
  const ids = new Set(threadIds);
  const tables = new Map(schema.tables.map((table) => [table.name, table]));
  return (name, row) => {
    const table = tables.get(name);
    if (!table || !table.idColumns.some((column) => typeof row[column] === "string" && ids.has(row[column] as string))) {
      return false;
    }
    return (!table.jobKind || row.kind === table.jobKind) &&
      (!table.host || (table.optionalHost && !(table.host in row)) || isLocalCodexHost(row[table.host]));
  };
}

function transact(
  file: string,
  operation: (database: DatabaseSync) => void,
  selected: SqliteSelection
): void {
  withCodexTransaction(file, (database) => {
    const assertRetained = protectSqliteRows(database, selected(database));
    operation(database);
    assertRetained();
  });
}

function withCodexTransaction(file: string, operation: (database: DatabaseSync) => void): void {
  const database = new DatabaseSync(file);
  try {
    database.exec("PRAGMA busy_timeout = 2500; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON");
    withSqliteTransaction(database, () => {
      operation(database);
      if (database.prepare("PRAGMA foreign_key_check").get()) throw new Error("Codex metadata foreign key validation failed.");
    });
  } finally {
    database.close();
  }
}

async function rewriteGlobalState(
  file: string,
  targets: CodexTargets,
  inventory?: MetadataInventory
): Promise<void> {
  if (!(await pathExists(file))) return;
  const { text, value } = await readGlobalJson(file);
  // 併入本檔 membership（已由 codexGlobalTargets 併入時結果不變）。
  const scoped = membershipKey in value ? addMembership(targets, value[membershipKey]) : targets;
  const [rewritten, changed] = transformCodexGlobalJson(value, scoped);
  if (changed) await atomicRewrite(file, serializeGlobalJson(file, text, value, rewritten), inventory);
}

// 依原文格式寫回：緊湊／縮排 2 格，各自可帶結尾換行。原文無法由解析結果重現時，
// 數字必須能逐字重現才以縮排 2 格加換行寫回，否則拒絕。
function serializeGlobalJson(file: string, text: string, parsed: unknown, next: unknown): string {
  const compact = JSON.stringify(parsed);
  if (text === compact) return JSON.stringify(next);
  if (text === `${compact}\n`) return `${JSON.stringify(next)}\n`;
  const pretty = JSON.stringify(parsed, null, 2);
  if (text === pretty) return JSON.stringify(next, null, 2);
  if (text === `${pretty}\n`) return `${JSON.stringify(next, null, 2)}\n`;
  assertJsonRewritable(text, "Codex global state", file);
  return `${JSON.stringify(next, null, 2)}\n`;
}

// 頂層 global 鍵沿用既有規則並補上新結構；atom 物件套用與 SQLite 共用的 atom 規則。
function transformCodexGlobalJson(
  value: Record<string, unknown>,
  targets: CodexTargets
): [Record<string, unknown>, boolean] {
  const [output, globalChanged] = transformKnownCodexGlobalReferences(value, targets);
  let changed = globalChanged;
  for (const [key, atoms] of Object.entries(value)) {
    if (key !== "electron-persisted-atom-state" && !codexAtomScope.test(key)) continue;
    if (!isRecord(atoms)) throw globalFieldError(key);
    const plan = planCodexAtoms(new Map(Object.entries(atoms)), targets);
    if (!plan.deleted.length && !plan.replaced.size) continue;
    const removed = new Set(plan.deleted);
    output[key] = Object.fromEntries(Object.entries(atoms).filter(([name]) => !removed.has(name))
      .map(([name, item]) => [name, plan.replaced.has(name) ? plan.replaced.get(name) : item]));
    changed = true;
  }
  return [output, changed];
}

function transformKnownCodexGlobalReferences(
  value: Record<string, unknown>,
  targets: CodexTargets
): [Record<string, unknown>, boolean] {
  let changed = false;
  const output: Record<string, unknown> = { ...value };
  const apply = (key: string, [next, keyChanged]: [unknown, boolean]): void => {
    if (!keyChanged) return;
    output[key] = next;
    changed = true;
  };
  for (const key of codexGlobalThreadKeys) {
    if (key in value) apply(key, transformLegacyKey(key, value[key], targets));
  }
  // 遷移前的 JSON 也有資料庫 global scope 的新結構鍵，沿用同一套規則。
  for (const [key, current] of Object.entries(value)) {
    if (key !== membershipKey && !key.startsWith(ownerValuePrefix)) continue;
    const name = codexSettingName(key);
    if (name) apply(key, transformCodexSetting(name, current, targets, key));
  }
  return [output, changed];
}

function transformLegacyKey(key: typeof codexGlobalThreadKeys[number], current: unknown, targets: CodexTargets): [unknown, boolean] {
  const { ids } = targets;
  switch (key) {
    case "electron-thread-read-state-v1":
    case "app-server-migrated-pinned-thread-ids-by-host": {
      if (!isRecord(current)) throw globalFieldError(key);
      // 新結構 { version, unreadByIdentity } 與資料庫相同；舊結構以 host 為鍵。
      if (key === "electron-thread-read-state-v1" && "unreadByIdentity" in current) {
        return transformCodexSetting(key, current, targets, key);
      }
      const hostOutput: Record<string, unknown> = { ...current };
      let hostChanged = false;
      for (const [host, hostValue] of Object.entries(current)) {
        if (!isLocalCodexHost(host)) continue;
        const filter = hostedFilter(targets, host);
        const [next, nestedChanged] = key === "app-server-migrated-pinned-thread-ids-by-host"
          ? removeThreadArray(hostValue, filter, `${key}.${host}`)
          : removeThreadKeys(hostValue, filter, `${key}.${host}`);
        hostOutput[host] = next;
        hostChanged ||= nestedChanged;
      }
      return [hostOutput, hostChanged];
    }
    case "pinned-thread-ids":
    case "projectless-thread-ids":
      return removeThreadArray(current, ids, key);
    case "sidebar-project-thread-orders":
      return removeProjectOrders(current, ids, key, true);
    case "queued-follow-ups":
      // 尚無可驗證的非空格式，避免把內容或其他識別碼誤當 thread ID。
      if ((!Array.isArray(current) && !isRecord(current)) || Object.keys(current).length > 0) throw globalFieldError(key);
      return [current, false];
    default:
      return removeThreadKeys(current, ids, key);
  }
}

type IdFilter = { has(id: string): boolean };

function removeThreadArray(value: unknown, ids: IdFilter, field: string): [unknown, boolean] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`Unrecognized Codex global state field ${field}.`);
  }
  const output = value.filter((id) => !ids.has(id));
  return [output, output.length !== value.length];
}

// 連結專案混合本機和雲端對話，只比對明示為本機 Codex 的參照。
const localThreadPrefix = "codex:thread:local:";

function removeProjectOrders(value: unknown, ids: IdFilter, field: string, legacy: boolean): [unknown, boolean] {
  if (!isRecord(value)) throw globalFieldError(field);
  const orders: Record<string, unknown> = { ...value };
  const linkedIds: IdFilter = {
    has: (ref) => ref.startsWith(localThreadPrefix) && ids.has(ref.slice(localThreadPrefix.length))
  };
  let changed = false;
  for (const [project, order] of Object.entries(value)) {
    // 專案鍵可能含帳號與使用者識別碼，錯誤訊息只標示欄位。
    let filter = ids;
    let manual = false;
    if (project.startsWith("linked:")) {
      const [, , projectId] = parseTuple(project.slice("linked:".length), 3, field);
      if (!projectId) throw globalFieldError(field);
      filter = linkedIds;
      manual = true;
    } else if (project.startsWith("chatgpt:")) {
      if (project === "chatgpt:") throw globalFieldError(field);
      filter = noCodexTargets.ids;
      manual = true;
    }
    if (isRecord(order)) {
      // 連結專案和 ChatGPT 專案的手動排序可省略 sortKey。
      if ((!manual || "sortKey" in order) && typeof order.sortKey !== "string") {
        throw globalFieldError(`${field}.sortKey`);
      }
    } else if (!legacy || !Array.isArray(order)) {
      throw globalFieldError(field);
    }
    const current = Array.isArray(order) ? order : order.threadIds;
    const [threadIds, threadsChanged] = removeThreadArray(current, filter, `${field}.threadIds`);
    if (threadsChanged) {
      orders[project] = Array.isArray(order) ? threadIds : { ...order, threadIds };
      changed = true;
    }
  }
  return [orders, changed];
}

function removeThreadKeys(value: unknown, ids: IdFilter, field: string): [unknown, boolean] {
  if (!isRecord(value)) throw new Error(`Unrecognized Codex global state field ${field}.`);
  // 值可含專案、路徑或其他資料，只有本欄位的鍵代表 thread ID。
  const entries = Object.entries(value).filter(([id]) => !ids.has(id));
  return [Object.fromEntries(entries), entries.length !== Object.keys(value).length];
}

// 全域狀態 SQLite：settings(scope, key, value) 表，value 為 JSON 文字。
const ownerValuePrefix = "electron-owner-value:";
// 帶 owner 的鍵名為 electron-owner-value:<名稱>:<owner>；無前綴的舊鍵名同樣處理。
const codexOwnerValueNames: ReadonlySet<string> = new Set([
  "app-server-migrated-pinned-thread-ids-by-host",
  "thread-projectless-output-directories",
  "thread-workspace-root-hints",
  "thread-writable-roots"
]);
const codexSettingNames: ReadonlySet<string> = new Set([
  ...codexOwnerValueNames,
  "electron-thread-read-state-v1",
  "pinned-thread-ids",
  "projectless-thread-ids",
  "queued-follow-ups",
  "sidebar-project-thread-orders",
  "thread-project-assignments",
  "thread-project-membership-host-ids"
]);

// next 為 undefined 時整列刪除。
interface CodexSettingChange {
  scope: string;
  key: string;
  value: string;
  next?: string;
}

// 回傳已知鍵的規則名稱；未列出的鍵回傳 undefined，不驗證也不變動。
function codexSettingName(key: string): string | undefined {
  if (!key.startsWith(ownerValuePrefix)) return codexSettingNames.has(key) ? key : undefined;
  const rest = key.slice(ownerValuePrefix.length);
  const split = rest.indexOf(":");
  const name = split < 0 ? rest : rest.slice(0, split);
  if (!codexOwnerValueNames.has(name)) return undefined;
  // 名稱已知但 owner 格式不明時，不猜測其歸屬。
  if (split < 0 || !/^[0-9a-f]{64}$/i.test(rest.slice(split + 1))) throw globalFieldError(key);
  return name;
}

const membershipKey = "thread-project-membership-host-ids";

// 併入一份 membership：非本機 host 的 ID 列為遠端並自清除集合排除；整批清除時本機 host 的 ID 併入清除集合。
// 與來源順序無關，重複併入同一份結果不變。
function addMembership(targets: CodexTargets, value: unknown): CodexTargets {
  if (!isRecord(value) || !Object.values(value).every((host) => typeof host === "string")) throw globalFieldError(membershipKey);
  const ids = new Set(targets.ids);
  const remote = new Set(targets.remote);
  for (const [id, host] of Object.entries(value)) {
    if (!isLocalCodexHost(host)) remote.add(id);
    else if (targets.bulk) ids.add(id);
  }
  for (const id of remote) ids.delete(id);
  return { ...targets, ids, remote };
}

// 預演與正式寫入各自驗證所有來源。沿用這輪驗證的資料來判定遠端歸屬，寫入時仍重新讀取。
async function codexGlobalTargets(paths: CodexPlanPaths, threadIds: string[], bulk: boolean): Promise<CodexTargets> {
  const memberships: unknown[] = [];
  const stores: ReadonlyMap<string, unknown>[] = [];
  for (const legacy of paths.globalStateFiles ?? []) {
    if (!(await pathExists(legacy))) continue;
    const { value } = await readGlobalJson(legacy);
    transformCodexGlobalJson(value, noCodexTargets);
    if (membershipKey in value) memberships.push(value[membershipKey]);
    for (const [key, atoms] of Object.entries(value)) {
      if (key !== "electron-persisted-atom-state" && !codexAtomScope.test(key)) continue;
      if (!isRecord(atoms)) throw globalFieldError(key);
      stores.push(new Map(Object.entries(atoms)));
    }
  }
  const file = paths.globalStateDatabase;
  if (file && await pathExists(file)) {
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      const scopes = readCodexSettings(database, file);
      planCodexSettings(scopes, noCodexTargets);
      for (const [scope, rows] of scopes) {
        if (scope === "global") {
          const membership = rows.get(membershipKey);
          if (membership) memberships.push(membership.parsed);
        } else stores.push(parsedValues(rows));
      }
    } finally { database.close(); }
  }
  let targets: CodexTargets = { ...noCodexTargets, ids: new Set(threadIds), bulk };
  for (const membership of memberships) targets = addMembership(targets, membership);
  const evidence = { remote: new Set<string>(), kept: new Set<string>() };
  for (const atoms of stores) collectClientEvidence(atoms, targets, evidence);
  return { ...targets, remoteClients: evidence.remote, keptClients: evidence.kept };
}

async function rewriteGlobalDatabase(
  file: string | undefined,
  targets: CodexTargets,
  inventory?: MetadataInventory
): Promise<void> {
  if (!file || !(await pathExists(file)) || (targets.ids.size === 0 && !targets.bulk)) return;
  await assertMetadataTargetUnchanged(file, inventory);
  withCodexTransaction(file, (database) => {
    const changes = planCodexSettings(readCodexSettings(database, file), targets);
    if (!changes.length) return;
    const id = (scope: unknown, key: unknown): string => `${String(scope)}\0${String(key)}`;
    const planned = new Map(changes.map((change) => [id(change.scope, change.key), change]));
    const target = (table: string, row: Record<string, unknown>) => {
      const change = table === "settings" && typeof row.scope === "string" && typeof row.key === "string"
        ? planned.get(id(row.scope, row.key)) : undefined;
      return change ? change.next === undefined ? "delete" as const : "update" as const : undefined;
    };
    const assertRetained = protectSqliteRewrite(database, target, (_table, row) =>
      row.value === planned.get(id(row.scope, row.key))?.next);
    const update = database.prepare("UPDATE settings SET value = ? WHERE scope = ? AND key = ? AND value = ?");
    const remove = database.prepare("DELETE FROM settings WHERE scope = ? AND key = ? AND value = ?");
    for (const change of changes) {
      const result = change.next === undefined
        ? remove.run(change.scope, change.key, change.value)
        : update.run(change.next, change.scope, change.key, change.value);
      if (Number(result.changes) !== 1) {
        throw new Error(`Codex global state field ${change.key} changed during rewrite; update canceled.`);
      }
    }
    assertRetained();
  });
}

interface CodexSettingRow {
  raw: string;
  parsed: unknown;
}

function isAtomScope(scope: string): boolean {
  return scope === "atom" || codexAtomScope.test(scope);
}

type CodexSettings = Map<string, Map<string, CodexSettingRow>>;

function parsedValues(rows: Map<string, CodexSettingRow>): Map<string, unknown> {
  return new Map([...rows].map(([key, row]) => [key, row.parsed]));
}

// 僅解析已知範圍內的設定值，其他欄位可能含有超出安全整數範圍的數字。
function readCodexSettings(database: DatabaseSync, file: string): CodexSettings {
  if (!tableExists(database, "settings")) throw new Error(`Codex metadata is missing required table settings: ${file}`);
  const columns = columnNames(database, "settings");
  for (const column of ["scope", "key", "value"]) {
    if (!columns.has(column)) throw new Error(`Codex metadata settings is missing required column ${column}: ${file}`);
  }
  const scopes = new Map<string, Map<string, CodexSettingRow>>();
  const query = database.prepare("SELECT scope, key, value FROM settings");
  query.setReadBigInts(true);
  for (const row of query.iterate()) {
    const { scope, key } = row;
    if (typeof scope !== "string" || typeof key !== "string") continue;
    const known = scope === "global" ? codexSettingName(key) !== undefined : isAtomScope(scope) && isCodexAtomKey(key);
    if (!known) continue;
    const rows = scopes.get(scope) ?? new Map<string, CodexSettingRow>();
    scopes.set(scope, rows);
    // 同鍵多列時無法確定 App 讀取哪一列。
    if (rows.has(key)) throw new Error(`Duplicate Codex global state field ${key}: ${file}`);
    const raw = row.value;
    if (typeof raw !== "string") throw globalFieldError(key);
    let parsed: unknown;
    try { parsed = JSON.parse(raw); }
    catch { throw globalFieldError(key); }
    assertUniqueKeys(raw, "Codex setting", file);
    rows.set(key, { raw, parsed });
  }
  return scopes;
}

// 驗證已知鍵並計算改寫與刪除；ids 為空且非整批時僅驗證。
function planCodexSettings(scopes: CodexSettings, targets: CodexTargets): CodexSettingChange[] {
  // membership 指向遠端 host 的 thread 不屬於本機，所有鍵都保留其參照。
  const membership = scopes.get("global")?.get(membershipKey);
  const local = membership ? addMembership(targets, membership.parsed) : targets;
  const changes: CodexSettingChange[] = [];
  // 實機 settings 全部列皆為 JSON.stringify 的緊湊輸出；無法原樣重現者（空白、大整數等）不改寫。
  const rewrite = (scope: string, key: string, row: CodexSettingRow, next: unknown): void => {
    if (JSON.stringify(row.parsed) !== row.raw) throw globalFieldError(key);
    changes.push({ scope, key, value: row.raw, next: JSON.stringify(next) });
  };
  for (const [scope, rows] of scopes) {
    if (scope === "global") {
      for (const [key, row] of rows) {
        const [next, changed] = transformCodexSetting(codexSettingName(key)!, row.parsed, local, key);
        if (changed) rewrite(scope, key, row, next);
      }
      continue;
    }
    const plan = planCodexAtoms(parsedValues(rows), local);
    for (const key of plan.deleted) changes.push({ scope, key, value: rows.get(key)!.raw });
    for (const [key, next] of plan.replaced) rewrite(scope, key, rows.get(key)!, next);
  }
  return changes;
}

function transformCodexSetting(name: string, value: unknown, targets: CodexTargets, field: string): [unknown, boolean] {
  const { ids } = targets;
  const strings = (input: unknown): boolean => isRecord(input) && Object.values(input).every((item) => typeof item === "string");
  switch (name) {
    case "pinned-thread-ids":
    case "projectless-thread-ids":
      return removeThreadArray(value, ids, field);
    case "thread-project-assignments":
      if (!isRecord(value) || !Object.values(value).every(isRecord)) throw globalFieldError(field);
      return removeThreadKeys(value, ids, field);
    case "thread-projectless-output-directories":
    case "thread-workspace-root-hints":
      if (!strings(value)) throw globalFieldError(field);
      return removeThreadKeys(value, ids, field);
    case "thread-writable-roots":
      // 實機僅見空物件；JSON 版樣本的值為路徑陣列，單一路徑與路徑陣列都接受。
      if (!isRecord(value) || !Object.values(value).every((roots) => typeof roots === "string" ||
        (Array.isArray(roots) && roots.every((root) => typeof root === "string")))) throw globalFieldError(field);
      return removeThreadKeys(value, ids, field);
    case "thread-project-membership-host-ids": {
      if (!isRecord(value) || !strings(value)) throw globalFieldError(field);
      // 值為 host；遠端 host 的歸屬不在本機清除範圍。
      const entries = Object.entries(value).filter(([id, host]) => !hostedRemoved(targets, host, id));
      return [Object.fromEntries(entries), entries.length !== Object.keys(value).length];
    }
    case "sidebar-project-thread-orders":
      return removeProjectOrders(value, ids, field, false);
    case "electron-thread-read-state-v1": {
      if (!isRecord(value) || typeof value.version !== "number" || !isRecord(value.unreadByIdentity)) {
        throw globalFieldError(field);
      }
      const identities: Record<string, unknown> = { ...value.unreadByIdentity };
      let changed = false;
      for (const [owner, hosts] of Object.entries(value.unreadByIdentity)) {
        const [next, ownerChanged] = removeLocalHostThreads(hosts, targets, `${field}.unreadByIdentity.${owner}`);
        if (ownerChanged) {
          identities[owner] = next;
          changed = true;
        }
      }
      return [changed ? { ...value, unreadByIdentity: identities } : value, changed];
    }
    case "app-server-migrated-pinned-thread-ids-by-host":
      return removeLocalHostThreads(value, targets, field);
    case "queued-follow-ups":
      // 尚無可驗證的非空格式，避免把內容或其他識別碼誤當 thread ID。
      if ((!Array.isArray(value) && !isRecord(value)) || Object.keys(value).length > 0) throw globalFieldError(field);
      return [value, false];
  }
  throw globalFieldError(field);
}

// 以 host 分層的 thread 陣列：所有 host 都驗證格式，只過濾本機 host。
function removeLocalHostThreads(value: unknown, targets: CodexTargets, field: string): [unknown, boolean] {
  if (!isRecord(value)) throw globalFieldError(field);
  const output: Record<string, unknown> = { ...value };
  let changed = false;
  for (const [host, threads] of Object.entries(value)) {
    const [next, hostChanged] = removeThreadArray(threads, hostedFilter(targets, host), `${field}.${host}`);
    if (hostChanged && isLocalCodexHost(host)) {
      output[host] = next;
      changed = true;
    }
  }
  return [output, changed];
}
