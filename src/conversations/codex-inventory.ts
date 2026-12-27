import path from "node:path";
import { providerRoot } from "../cleaners/roots.js";
import type { DatabaseSync } from "node:sqlite";
import { scopeCodexMetadata, type CodexMetadataPaths, type CodexMemoryOptions } from "./codex-paths.js";
import { toError } from "./metadata-values.js";
import { validateExactStoragePath } from "./storage-paths.js";
import { columnNames, quoteIdentifier as quote, tableNames } from "./sqlite.js";
import { assertConversationId, PreflightChangeError } from "./types.js";
import { withPrivateReadDatabase } from "./metadata-safety.js";
import type { ReviewRows } from "./review.js";

export interface CodexTableSchema {
  name: string;
  idColumns: string[];
  requiredColumns?: string[];
  host?: string;
  optionalHost?: boolean;
  requiredId?: boolean;
  jobKind?: "memory_stage1";
}

export interface CodexDatabaseSchema {
  required?: string[];
  tables: CodexTableSchema[];
  validate?: (database: DatabaseSync) => void;
}

// Codex 的回合快取以 rollout 儲存對話 ID。只有已知結構才能整庫搬移或依外鍵清除。
function validateTurnMetadata(db: DatabaseSync): void {
  const fail = (): never => { throw new Error("Unsupported or inconsistent Codex turn metadata cache."); };
  if (db.prepare("PRAGMA user_version").get()?.user_version !== 4096 ||
      tableNames(db).sort().join(",") !== "facts,turns" ||
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view')").get()) fail();
  const checkColumns = (name: string, expected: [string, string, number, number][]) => {
    const columns = db.prepare(`PRAGMA table_xinfo(${quote(name)})`).all();
    if (columns.length !== expected.length) fail();
    for (const [i, [field, type, primary, required]] of expected.entries()) {
      const column = columns[i]!;
      if (column.name !== field || column.type !== type || column.pk !== primary ||
          column.notnull !== required || column.hidden !== 0) fail();
    }
  };
  checkColumns("turns", [
    ["id", "INTEGER", 1, 0], ["rollout", "TEXT", 0, 1], ["turn_id", "TEXT", 0, 1],
    ["position", "INTEGER", 0, 1], ["final_agent_ordinal", "INTEGER", 0, 0]
  ]);
  checkColumns("facts", [
    ["turn", "INTEGER", 1, 1], ["ordinal", "INTEGER", 2, 1], ["fact_index", "INTEGER", 3, 1],
    ["item_id", "TEXT", 0, 0], ["payload", "BLOB", 0, 0]
  ]);
  const keys = db.prepare("PRAGMA foreign_key_list(facts)").all();
  const key = keys[0];
  if (keys.length !== 1 || key?.table !== "turns" || key.from !== "turn" || key.to !== "id" ||
      key.on_delete !== "CASCADE" || db.prepare("PRAGMA foreign_key_list(turns)").get() ||
      db.prepare("PRAGMA foreign_key_check").get()) fail();
}

// 全域狀態資料庫為 settings 鍵值表，不屬於 thread_id 資料表型 schema。
type CodexDatabaseKey = Exclude<
  keyof CodexMetadataPaths, "sessionIndex" | "historyFile" | "globalStateFiles" | "globalStateDatabase"
>;
const threadTables = (names: string[]): CodexTableSchema[] => names.map((name) => ({ name, idColumns: ["thread_id"] }));
const memoryTables: CodexTableSchema[] = [
  ...threadTables(["stage1_outputs"]),
  { name: "jobs", idColumns: ["job_key"], requiredId: true, jobKind: "memory_stage1" }
];
const appSchema: CodexDatabaseSchema = { tables: [
  ...threadTables(["local_thread_catalog", "thread_timeline_ledger", "local_thread_catalog_scan_entries", "live_visualization_suggestions"])
    .map((table) => ({ ...table, host: "host_id", optionalHost: true })),
  ...threadTables(["automation_runs", "inbox_items"])
] };
const threadSummariesSchema: CodexDatabaseSchema = { required: ["thread_turn_summaries"], tables: [
  { name: "thread_turn_summaries", idColumns: ["thread_id"], host: "host_key" }
] };
const historySnapshotsSchema: CodexDatabaseSchema = { required: ["app_server_history_snapshots"], tables: [
  { name: "app_server_history_snapshots", idColumns: ["thread_id"], host: "host_id" }
] };

// ID 歸屬、必要欄位與本機 host 規則共用；rollout path 不當作對話 ID。
export const codexDatabaseSchemas: Record<CodexDatabaseKey, CodexDatabaseSchema> = {
  stateDatabase: { required: ["threads"], tables: [
    { name: "threads", idColumns: ["id"], requiredColumns: ["rollout_path"], requiredId: true },
    ...threadTables(["thread_attachments", "thread_dynamic_tools", "thread_realtime_items", "thread_turns", "thread_items"]),
    { name: "thread_spawn_edges", idColumns: ["parent_thread_id", "child_thread_id"] },
    { name: "rollout_migration_skipped_rollouts", idColumns: [], requiredColumns: ["rollout_path"] }
  ] },
  threadHistoryDatabase: { tables: threadTables([
    "thread_items", "thread_realtime_items", "thread_turns", "thread_history_projection_state"
  ]) },
  turnMetadataDatabase: {
    validate: validateTurnMetadata,
    tables: [{ name: "turns", idColumns: ["rollout"], requiredId: true }]
  },
  logsDatabase: { required: ["logs"], tables: threadTables(["logs"]) },
  goalsDatabase: { tables: threadTables(["thread_goal_continuation_deferrals", "thread_goals"]) },
  memoriesDatabase: { required: ["stage1_outputs"], tables: memoryTables },
  memoriesV2Database: { required: ["stage1_outputs"], tables: memoryTables },
  queueDatabase: { tables: threadTables(["queued_items", "queued_thread_revisions"]) },
  appDatabase: appSchema,
  devAppDatabase: appSchema,
  threadSummariesDatabase: threadSummariesSchema,
  devThreadSummariesDatabase: threadSummariesSchema,
  historySnapshotsDatabase: historySnapshotsSchema,
  devHistorySnapshotsDatabase: historySnapshotsSchema
};

export const codexDatabaseEntries = Object.entries(codexDatabaseSchemas) as Array<[CodexDatabaseKey, CodexDatabaseSchema]>;

export function codexRequiredColumns(table: CodexTableSchema): string[] {
  return [
    ...table.idColumns, ...table.requiredColumns ?? [],
    ...(table.host && !table.optionalHost ? [table.host] : []), ...(table.jobKind ? ["kind"] : [])
  ];
}

export function codexLocalHostSql(host: string): string {
  const column = quote(host);
  // 與 isLocalCodexHost 一致，避免 LIKE 和欄位的 NOCASE 設定將遠端 host 納入。
  return `(typeof(${column}) = 'text' AND (${column} COLLATE BINARY = 'local' OR substr(${column}, 1, 6) = 'local:'))`;
}

export function codexScopeSql(table: CodexTableSchema, columns: ReadonlySet<string>): string {
  const host = table.host && columns.has(table.host) ? ` AND ${codexLocalHostSql(table.host)}` : "";
  return table.jobKind ? `${host} AND kind = 'memory_stage1'` : host;
}

export function isLocalCodexHost(host: unknown): boolean {
  return typeof host === "string" && (host === "local" || host.startsWith("local:"));
}

// 選單和執行預檢使用相同的本機資料範圍，不取無關的產生欄位或大物件。
export function collectCodexVersions(
  db: DatabaseSync, key: CodexDatabaseKey, revisions: ReviewRows, selected?: ReadonlySet<string>
): void {
  const names = new Set(tableNames(db));
  for (const table of codexDatabaseSchemas[key].tables) {
    if (!names.has(table.name) || !table.idColumns.length) continue;
    const columns = columnNames(db, table.name);
    const fields = table.name === "threads"
      ? ["id", "thread_id", "rollout_path", "title", "name", "updated_at", "created_at", "cwd", "workspace"]
        .filter((field) => columns.has(field))
      : [...columns];
    if (!fields.length) continue;
    const query = db.prepare(`SELECT ${fields.map(quote).join(",")} FROM ${quote(table.name)} NOT INDEXED WHERE 1${codexScopeSql(table, columns)}`);
    query.setReadBigInts(true);
    for (const row of query.iterate()) {
      for (const column of table.idColumns) {
        const id = row[column];
        if (typeof id === "string" && (!selected || selected.has(id))) revisions.add(id, key + "." + table.name, row);
      }
    }
  }
}

export async function readCodexResidualIds(
  home: string,
  paths: CodexMetadataPaths,
  options: CodexMemoryOptions & { revisions?: ReviewRows; memories?: ReviewRows } = {}
): Promise<{
  ids: string[];
  warnings: string[];
  disabledReason?: string;
  // 所有問題皆為預檢期間的外部變動時為 true，呼叫端可改丟可重試錯誤。
  changedOnly: boolean;
}> {
  const root = providerRoot(home, "codex");
  const scoped = scopeCodexMetadata(paths, options);
  const ids = new Set<string>();
  const warnings: string[] = [];
  let changedOnly = true;
  const addIssue = (file: string, error: unknown): void => {
    if (!(error instanceof PreflightChangeError)) changedOnly = false;
    warnings.push(`Codex: cannot fully validate conversation index ${file}; deletion disabled: ${toError(error).message}`);
  };
  for (const [key, spec] of codexDatabaseEntries) {
    const file = scoped[key];
    if (typeof file !== "string") continue;
    try {
      const relative = path.relative(root, file).split(path.sep);
      const check = await validateExactStoragePath(file, root, relative, "file");
      if (check.status === "missing") continue;
      if (check.status === "invalid") throw new Error(check.reason);
      await withPrivateReadDatabase(home, root, check.path, (database) => {
        spec.validate?.(database);
        const tables = new Set(tableNames(database));
        for (const table of spec.required ?? []) {
          if (!tables.has(table)) addIssue(file, new Error(`Missing required table ${table}`));
        }
        if (!spec.tables.some((table) => table.idColumns.length > 0 && tables.has(table.name))) {
          throw new Error("No recognized conversation table found.");
        }
        for (const table of spec.tables) {
          if (!tables.has(table.name) || table.idColumns.length === 0) continue;
          try {
            const columns = columnNames(database, table.name);
            const required = codexRequiredColumns(table);
            for (const column of required) {
              if (!columns.has(column)) throw new Error(`${table.name} is missing required column ${column}`);
            }
            const scope = codexScopeSql(table, columns);
            for (const column of table.idColumns) {
              const condition = table.requiredId ? "1" : `${quote(column)} IS NOT NULL`;
              const rows = database.prepare(`SELECT DISTINCT ${quote(column)} AS id FROM ${quote(table.name)} WHERE ${condition}${scope}`);
              rows.setReadBigInts(true);
              for (const row of rows.iterate()) {
                try {
                  if (typeof row.id !== "string") throw new Error(`${table.name}.${column} conversation ID must be a string.`);
                  assertConversationId(row.id);
                  ids.add(row.id);
                } catch (error) { addIssue(file, error); }
              }
            }
          } catch (error) { addIssue(file, error); }
        }
        const versions = key === "memoriesDatabase" || key === "memoriesV2Database" ? options.memories : options.revisions;
        if (versions && !warnings.length) collectCodexVersions(database, key, versions);
      });
    } catch (error) { addIssue(file, error); }
  }
  return { ids: [...ids], warnings: [...new Set(warnings)], disabledReason: warnings[0],
    changedOnly: warnings.length > 0 && changedOnly };
}
