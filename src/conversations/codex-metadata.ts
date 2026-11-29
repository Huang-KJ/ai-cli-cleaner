import { promises as fs } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import type { TrashFn } from "../cleaners/clean.js";
import { createMetadataPlan, type MetadataPlan, type MetadataPlanResult } from "./metadata-plan.js";
import { validateCodexRolloutPath, validateExactStoragePath } from "./owned-paths.js";
import { assertConversationId, PreflightChangeError } from "./types.js";
import { createPathWalkBudget, pathExists, readDirectoryBounded } from "../fs/paths.js";
import {
  assertKnownCodexDatabases, codexMetadataFiles, getCodexMetadataPaths, scopeCodexMetadata,
  type CodexMetadataPaths, type CodexMemoryOptions
} from "./codex-paths.js";
import {
  codexDatabaseEntries, codexDatabaseSchemas, codexLocalHostSql, codexRequiredColumns,
  isLocalCodexHost, readCodexResidualIds, type CodexDatabaseSchema, type CodexTableSchema
} from "./codex-inventory.js";
import { isRecord } from "./metadata-values.js";
import { codexJsonlId } from "./codex-artifacts.js";
import { readJsonlLines, rewriteJsonl, validateJsonl } from "./metadata-jsonl.js";
import {
  columnNames, protectSqliteRewrite, protectSqliteRows, quoteIdentifier as quote, tableExists, tableNames,
  withSqliteTransaction, type SqliteSelection
} from "./sqlite.js";
import {
  codexAtomScope, collectClientEvidence, globalFieldError, hostedFilter, hostedRemoved, isCodexAtomKey, noCodexTargets,
  planCodexAtoms,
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
  options: CodexMemoryOptions & { preview?: boolean } = {}
): Promise<CodexMetadataPlan> {
  threadIds.forEach(assertConversationId);
  await assertKnownCodexDatabases(home);
  const rollouts = await selectedRolloutPaths(home, threadIds, rolloutPaths);
  return prepareCodexPlan(home, scopeCodexMetadata(paths, options), trash, threadIds, "Selected Codex conversations", async (mapped, inventory) => {
    await deleteCodexMetadataInternal(mapped, threadIds, inventory, rollouts);
  }, options.preview);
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
  const root = path.join(home, ".codex");
  const sourcePaths = getCodexMetadataPaths(home, options);
  if (!path.isAbsolute(home)) throw new Error("Codex home must be an absolute path.");
  const rollouts = await collectCodexRollouts(home);
  // 全域狀態僅作為改寫目標，不提供 ID 來源，不納入來源快照。
  const globalPaths = new Set([
    ...sourcePaths.globalStateFiles ?? [],
    ...sourcePaths.globalStateDatabase ? [sourcePaths.globalStateDatabase] : []
  ]);
  const sourceInventory = await createMetadataInventory([
    ...codexMetadataFiles(sourcePaths).filter((file) => !globalPaths.has(file)),
    ...rollouts
  ], root, home, { allowShmBookkeeping: true });
  // 共用 residual 驗證已檢查 state/app schema，且僅開啟私有資料庫副本。
  const residual = await readCodexResidualIds(home, sourcePaths, options);
  if (residual.disabledReason) {
    // 僅因讀取期間外部變動而失敗時保留可重試分類，訊息不變。
    const message = residual.warnings.join("\n");
    throw residual.changedOnly ? new PreflightChangeError(message) : new Error(message);
  }
  const ids = new Set(residual.ids);
  for (const file of [sourcePaths.sessionIndex, sourcePaths.historyFile]) {
    if (!file || !(await pathExists(file))) continue;
    await validateJsonl(file, "Codex");
    for await (const { line } of readJsonlLines(file)) {
      if (!line.trim()) continue;
      const row = JSON.parse(line) as Record<string, unknown>;
      const id = codexJsonlId(row, file === sourcePaths.sessionIndex ? "index" : "history");
      ids.add(id);
    }
  }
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
  const plan = await prepareCodexPlan(
    home,
    paths,
    trash,
    threadIds,
    "Local Codex conversations",
    async (mapped, inventory) => clearLocalCodexMetadata(mapped, threadIds, inventory)
  );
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
  label: string,
  run: (mapped: CodexPlanPaths, inventory?: MetadataInventory) => Promise<void>,
  preview = false
): Promise<CodexMetadataPlan> {
  if (!path.isAbsolute(home)) throw new Error("Codex home must be an absolute path.");
  const providerRoot = path.join(path.resolve(home), ".codex");
  const inventory = await createMetadataInventory(codexMetadataFiles(paths), providerRoot, home, { liveSqlite: preview });
  const changedPaths = await rehearseMetadata(inventory, async (copies) => {
    await run(mapCodexPaths(paths, copies));
  });
  const operations = changedPaths.map((file) => `${label} metadata: ${path.relative(providerRoot, file)}`);
  const metadata = createMetadataPlan({
    home, inventory, changedPaths, providerId: "codex", conversationIds, previewOnly: preview,
    write: async (markChanged, copies, mappedInventory) => {
      markChanged();
      await run(mapCodexPaths(paths, copies), mappedInventory);
    }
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
  const map = (file: string): string => {
    const mapped = copies.get(path.resolve(file));
    if (!mapped) throw new Error(`Codex metadata is missing a temporary preflight path: ${file}`);
    return mapped;
  };
  const optional = (file: string | undefined): string | undefined => file === undefined ? undefined : map(file);
  return {
    stateDatabase: optional(paths.stateDatabase),
    sessionIndex: optional(paths.sessionIndex),
    historyFile: optional(paths.historyFile),
    globalStateFiles: paths.globalStateFiles?.map(map),
    globalStateDatabase: optional(paths.globalStateDatabase),
    threadHistoryDatabase: optional(paths.threadHistoryDatabase),
    logsDatabase: optional(paths.logsDatabase),
    goalsDatabase: optional(paths.goalsDatabase),
    memoriesDatabase: optional(paths.memoriesDatabase),
    memoriesV2Database: optional(paths.memoriesV2Database),
    queueDatabase: optional(paths.queueDatabase),
    appDatabase: optional(paths.appDatabase),
    devAppDatabase: optional(paths.devAppDatabase),
    threadSummariesDatabase: optional(paths.threadSummariesDatabase),
    devThreadSummariesDatabase: optional(paths.devThreadSummariesDatabase),
    historySnapshotsDatabase: optional(paths.historySnapshotsDatabase),
    devHistorySnapshotsDatabase: optional(paths.devHistorySnapshotsDatabase)
  };
}

async function deleteCodexMetadataInternal(
  paths: CodexPlanPaths,
  threadIds: string[],
  inventory?: MetadataInventory,
  rolloutPaths: string[] = []
): Promise<void> {
  const ids: ReadonlySet<unknown> = new Set(threadIds);
  await validateCodexMetadata(paths);
  await rewriteJsonl(paths.sessionIndex, "Codex", (row) =>
    !ids.has(codexJsonlId(row, "index")),
    inventory
  );
  if (paths.historyFile) await rewriteJsonl(paths.historyFile, "Codex", (row) =>
    !ids.has(codexJsonlId(row, "history")),
    inventory
  );
  const targets = await codexGlobalTargets(paths, threadIds, false);
  for (const file of paths.globalStateFiles ?? []) await rewriteGlobalState(file, targets, inventory);
  await rewriteGlobalDatabase(paths.globalStateDatabase, targets, inventory);
  await deleteCodexDatabaseRows(paths, threadIds, inventory, rolloutPaths);
}

async function deleteCodexDatabaseRows(
  paths: CodexPlanPaths,
  threadIds: string[],
  inventory?: MetadataInventory,
  rolloutPaths: string[] = []
): Promise<void> {
  for (const [key, schema] of codexDatabaseEntries) {
    if (key === "stateDatabase") await deleteStateRows(paths[key], threadIds, inventory, rolloutPaths);
    else await deleteCodexRows(paths[key], schema, threadIds, inventory);
  }
}

async function validateCodexMetadata(paths: CodexPlanPaths): Promise<void> {
  await validateCodexJsonl(paths.sessionIndex, "index");
  await validateCodexJsonl(paths.historyFile, "history");
  for (const file of paths.globalStateFiles ?? []) await validateGlobalJson(file);
  await validateGlobalDatabase(paths.globalStateDatabase);
  for (const [key, schema] of codexDatabaseEntries) await validateCodexDatabase(paths[key], schema);
}

async function validateCodexJsonl(file: string | undefined, kind: "index" | "history"): Promise<void> {
  await validateJsonl(file, "Codex");
  if (!file || !(await pathExists(file))) return;
  for await (const { line } of readJsonlLines(file)) {
    if (line.trim()) codexJsonlId(JSON.parse(line), kind);
  }
}

async function validateCodexDatabase(
  file: string | undefined,
  expected: CodexDatabaseSchema
): Promise<void> {
  if (!file || !(await pathExists(file))) return;
  const database = new DatabaseSync(file, { readOnly: true });
  try {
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
  } finally { database.close(); }
}

async function validateGlobalJson(file: string): Promise<void> {
  if (!(await pathExists(file))) return;
  const value: unknown = JSON.parse(await fs.readFile(file, "utf8"));
  if (!isRecord(value)) throw new Error(`Unrecognized Codex global state: ${file}`);
  transformCodexGlobalJson(value, noCodexTargets);
}

async function clearLocalCodexMetadata(
  paths: CodexPlanPaths,
  threadIds: string[],
  inventory?: MetadataInventory
): Promise<void> {
  await validateCodexMetadata(paths);
  // 整批清除另清空共用的 prompt 歷史（比照移除 history.jsonl），並移除有本機證據的殘留項目。
  const targets = await codexGlobalTargets(paths, threadIds, true);
  for (const file of paths.globalStateFiles ?? []) await rewriteGlobalState(file, targets, inventory);
  await rewriteGlobalDatabase(paths.globalStateDatabase, targets, inventory);
  await deleteCodexDatabaseRows(paths, threadIds, inventory);
}

async function collectCodexRollouts(home: string): Promise<string[]> {
  const root = path.join(home, ".codex");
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
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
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
    for (const threadId of threadIds) {
      let rolloutPath: string | undefined;
      const row = database.prepare("SELECT rollout_path FROM threads WHERE id = ?")
        .get(threadId) as { rollout_path?: unknown } | undefined;
      if (typeof row?.rollout_path === "string") rolloutPath = row.rollout_path;
      for (const table of codexDatabaseSchemas.stateDatabase.tables) {
        if (table.name !== "threads") deleteCodexTableRows(database, table, [threadId]);
      }
      if (rolloutPath) {
        deleteExact(database, "rollout_migration_skipped_rollouts", "rollout_path", rolloutPath);
      }
      deleteExact(database, "threads", "id", threadId);
    }
    // 封存副本及沒有 threads 主列的 rollout 也有可確認的遷移紀錄。
    for (const rollout of rolloutPaths) deleteExact(database, "rollout_migration_skipped_rollouts", "rollout_path", rollout);
  }, (database) => selectStateRows(database, threadIds, rolloutPaths));
}

function selectStateRows(database: DatabaseSync, threadIds: string[], rolloutPaths: string[] = []): ReturnType<SqliteSelection> {
  const ids = new Set(threadIds);
  const rollouts = new Set([...rolloutPaths, ...(database.prepare("SELECT id, rollout_path FROM threads").all())
    .filter((row) => typeof row.id === "string" && ids.has(row.id)).map((row) => row.rollout_path)
    .filter((value) => typeof value === "string" && value.length > 0)]);
  const selected = selectCodexRows(codexDatabaseSchemas.stateDatabase, threadIds);
  return (table, row) => table === "rollout_migration_skipped_rollouts"
    ? typeof row.rollout_path === "string" && rollouts.has(row.rollout_path) : selected(table, row);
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
    for (const table of schema.tables) deleteCodexTableRows(database, table, threadIds);
  }, () => selectCodexRows(schema, threadIds));
}

function deleteCodexTableRows(database: DatabaseSync, table: CodexTableSchema, ids: string[]): void {
  if (table.idColumns.length === 0 || !tableExists(database, table.name)) return;
  const columns = columnNames(database, table.name);
  if (codexRequiredColumns(table).some((column) => !columns.has(column))) return;
  const host = table.host && columns.has(table.host) ? table.host : undefined;
  const condition = table.idColumns.map((column) => `${quote(column)} = ?`).join(" OR ");
  const scope = `${host ? ` AND ${codexLocalHostSql(host)}` : ""}${table.jobKind ? " AND kind = 'memory_stage1'" : ""}`;
  const statement = database.prepare(`DELETE FROM ${quote(table.name)} WHERE (${condition})${scope}`);
  for (const id of ids) statement.run(...table.idColumns.map(() => id));
}

function selectCodexRows(schema: CodexDatabaseSchema, threadIds: string[]): ReturnType<SqliteSelection> {
  const ids = new Set(threadIds);
  return (name, row) => {
    const table = schema.tables.find((table) => table.name === name);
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

function deleteExact(
  database: DatabaseSync,
  table: string,
  column: string,
  value: string
): void {
  if (!tableExists(database, table) || !columnNames(database, table).has(column)) return;
  database.prepare(`DELETE FROM ${quote(table)} WHERE ${quote(column)} = ?`).run(value);
}

async function rewriteGlobalState(
  file: string,
  targets: CodexTargets,
  inventory?: MetadataInventory
): Promise<void> {
  if (!(await pathExists(file))) return;
  const text = await fs.readFile(file, "utf8");
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) throw new Error(`Unrecognized Codex global state: ${file}`);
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
  // JSON.parse 只保留重複鍵的最後一個值，寫回會丟失前面的值。
  if (hasDuplicateKeys(text)) {
    throw new Error(`Codex global state contains duplicate keys that cannot be rewritten exactly; update canceled: ${file}`);
  }
  if (!numbersLossless(text)) {
    throw new Error(`Codex global state contains numbers that cannot be rewritten exactly; update canceled: ${file}`);
  }
  return `${JSON.stringify(next, null, 2)}\n`;
}

// 掃描已通過 JSON.parse 的原文，檢查任何層級的物件是否有解碼後相同的鍵。
function hasDuplicateKeys(text: string): boolean {
  // 物件層記錄已見鍵；陣列層為 undefined。
  const stack: (Set<string> | undefined)[] = [];
  let expectKey = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const keys = stack.at(-1);
      if (expectKey && keys) {
        const key = JSON.parse(text.slice(index, end + 1)) as string;
        if (keys.has(key)) return true;
        keys.add(key);
        expectKey = false;
      }
      index = end;
    } else if (char === "{") {
      stack.push(new Set());
      expectKey = true;
    } else if (char === "[") {
      stack.push(undefined);
      expectKey = false;
    } else if (char === "}" || char === "]") {
      stack.pop();
      expectKey = false;
    } else if (char === ",") expectKey = stack.at(-1) !== undefined;
  }
  return false;
}

// 以 reviver 的原始文字比對每個數字；環境不提供原始文字時視為有損。
function numbersLossless(text: string): boolean {
  let lossless = true;
  JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value === "number" && String(value) !== context?.source) lossless = false;
    return value;
  });
  return lossless;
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
      // 新結構 { version, unreadByIdentity } 與資料庫相同；舊結構以 host 為鍵。
      if (isRecord(current) && "unreadByIdentity" in current) return transformCodexSetting(key, current, targets, key);
    // falls through
    case "app-server-migrated-pinned-thread-ids-by-host": {
      if (!isRecord(current)) throw globalFieldError(key);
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

// 新結構每個專案為 { threadIds, sortKey }；舊 JSON 另接受 thread 陣列。
function removeProjectOrders(value: unknown, ids: IdFilter, field: string, legacy: boolean): [unknown, boolean] {
  if (!isRecord(value)) throw globalFieldError(field);
  const orders: Record<string, unknown> = { ...value };
  let changed = false;
  for (const [project, order] of Object.entries(value)) {
    let next: unknown;
    let orderChanged: boolean;
    if (legacy && Array.isArray(order)) [next, orderChanged] = removeThreadArray(order, ids, field);
    else {
      if (!isRecord(order) || typeof order.sortKey !== "string") throw globalFieldError(`${field}.${project}`);
      const [threadIds, threadsChanged] = removeThreadArray(order.threadIds, ids, `${field}.${project}.threadIds`);
      [next, orderChanged] = [threadsChanged ? { ...order, threadIds } : order, threadsChanged];
    }
    if (orderChanged) {
      orders[project] = next;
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

async function validateGlobalDatabase(file: string | undefined): Promise<void> {
  if (!file || !(await pathExists(file))) return;
  const database = new DatabaseSync(file, { readOnly: true });
  try { planCodexSettings(database, file, noCodexTargets); }
  finally { database.close(); }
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

// 在任何寫入前一次讀取資料庫與所有舊 JSON（含 .bak）：先以 membership 聯集決定 ids 與 remote，
// 再掃描每個 atom 儲存區彙整 client 參照的遠端與相反證據。預演與正式寫入各自從其檔案重算。
async function codexGlobalTargets(paths: CodexPlanPaths, threadIds: string[], bulk: boolean): Promise<CodexTargets> {
  const memberships: unknown[] = [];
  const stores: ReadonlyMap<string, unknown>[] = [];
  const file = paths.globalStateDatabase;
  if (file && await pathExists(file)) {
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      for (const [scope, rows] of readCodexSettings(database, file)) {
        if (scope === "global") {
          const membership = rows.get(membershipKey);
          if (membership) memberships.push(membership.parsed);
        } else stores.push(new Map([...rows].map(([key, row]) => [key, row.parsed])));
      }
    } finally { database.close(); }
  }
  for (const legacy of paths.globalStateFiles ?? []) {
    if (!(await pathExists(legacy))) continue;
    const value: unknown = JSON.parse(await fs.readFile(legacy, "utf8"));
    if (!isRecord(value)) throw new Error(`Unrecognized Codex global state: ${legacy}`);
    if (membershipKey in value) memberships.push(value[membershipKey]);
    for (const [key, atoms] of Object.entries(value)) {
      if (key !== "electron-persisted-atom-state" && !codexAtomScope.test(key)) continue;
      if (!isRecord(atoms)) throw globalFieldError(key);
      stores.push(new Map(Object.entries(atoms)));
    }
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
    const changes = planCodexSettings(database, file, targets);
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

// 讀出 global 與 atom scope 的已知鍵並解析 JSON；其他 scope 與未知鍵不讀取。
function readCodexSettings(database: DatabaseSync, file: string): Map<string, Map<string, CodexSettingRow>> {
  if (!tableExists(database, "settings")) throw new Error(`Codex metadata is missing required table settings: ${file}`);
  const columns = columnNames(database, "settings");
  for (const column of ["scope", "key", "value"]) {
    if (!columns.has(column)) throw new Error(`Codex metadata settings is missing required column ${column}: ${file}`);
  }
  const scopes = new Map<string, Map<string, CodexSettingRow>>();
  for (const row of database.prepare("SELECT scope, key, value FROM settings").all()) {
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
    rows.set(key, { raw, parsed });
  }
  return scopes;
}

// 驗證已知鍵並計算改寫與刪除；ids 為空且非整批時僅驗證。
function planCodexSettings(database: DatabaseSync, file: string, targets: CodexTargets): CodexSettingChange[] {
  const scopes = readCodexSettings(database, file);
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
    const plan = planCodexAtoms(new Map([...rows].map(([key, row]) => [key, row.parsed])), local);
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
