import type { DatabaseSync } from "node:sqlite";

type RowSelector = (table: string, row: Record<string, unknown>) => boolean;
export type SqliteSelection = (database: DatabaseSync) => RowSelector;

export function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export function tableNames(database: DatabaseSync): string[] {
  return database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'")
    .all().flatMap((row) => typeof row.name === "string" ? [row.name] : []);
}

export function tableExists(database: DatabaseSync, table: string): boolean {
  return database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(table) !== undefined;
}

export function columnNames(database: DatabaseSync, table: string): Set<string> {
  return new Set(database.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`)
    .all().flatMap((row) => typeof row.name === "string" ? [row.name] : []));
}

// 呼叫端保留 PRAGMA、schema 與資料保護規則，這裡只管理同步交易。
export function withSqliteTransaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) {
      try {
        database.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], error instanceof Error ? error.message : String(error), { cause: error });
      }
    }
    throw error;
  }
}

export function checkpointWal(database: DatabaseSync, message: string): void {
  const checkpoint = database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  if (checkpoint && checkpoint.busy !== 0) throw new Error(message);
}

// SQLite 欄位只會是純量或位元組。用物件標記特殊型別，避免 JSON 混淆 REAL 的無限值、負零和其他值。
export function sqliteRowKey(row: Record<string, unknown>): string {
  return JSON.stringify(row, (_, value) => {
    if (typeof value === "bigint") return { sqliteInteger: String(value) };
    if (typeof value === "number") {
      if (Object.is(value, -0)) return { sqliteReal: "-0" };
      if (!Number.isFinite(value)) return { sqliteReal: String(value) };
    }
    if (ArrayBuffer.isView(value)) {
      return { sqliteBlob: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") };
    }
    return value;
  });
}

export type RewriteTarget = (table: string, row: Record<string, unknown>) => "update" | "delete" | undefined;

// UTF-8 解碼失敗會產生替代字元。SQLite 轉換 UTF-16 時，損壞的代理對也可能變成合法字元。
function validateTextColumns(database: DatabaseSync, table: string, columns: Set<string>, decoder: TextDecoder): void {
  if (!columns.size) return;
  const fields = [...columns].map((column) => {
    const name = quoteIdentifier(column);
    return `CASE WHEN typeof(${name}) = 'text' THEN CAST(${name} AS BLOB) END AS ${name}`;
  });
  const raw = database.prepare(`SELECT ${fields.join(", ")} FROM ${quoteIdentifier(table)}`);
  for (const row of raw.iterate()) {
    for (const column in row) {
      const bytes = row[column];
      if (bytes === null) continue;
      try { decoder.decode(bytes as Uint8Array); }
      catch { throw new Error(`Invalid TEXT encoding in ${table}.${column}; operation canceled.`); }
    }
  }
}

// 每列只判斷一次歸屬；保留列排序後逐項比對，重複列的筆數也必須一致。
function snapshotReader(database: DatabaseSync, target: RewriteTarget) {
  const encoding = database.prepare("PRAGMA encoding").get()?.encoding;
  if (typeof encoding !== "string") throw new Error("Cannot determine the database encoding.");
  const decoder = new TextDecoder(encoding, { fatal: true });
  const utf8 = decoder.encoding === "utf-8";
  return (table: string, rewritten?: Record<string, unknown>[]) => {
    const query = database.prepare(`SELECT * FROM ${quoteIdentifier(table)}`);
    query.setReadBigInts(true);
    const retained: string[] = [];
    const checkText = new Set<string>();
    let updated = 0;
    let deleted = 0;
    for (const row of query.iterate()) {
      for (const column in row) {
        const value = row[column];
        if (typeof value === "string" && (!utf8 || value.includes("\uFFFD"))) checkText.add(column);
      }
      switch (target(table, row)) {
        case "delete": deleted++; break;
        case "update": updated++; rewritten?.push(row); break;
        default: retained.push(sqliteRowKey(row));
      }
    }
    validateTextColumns(database, table, checkText, decoder);
    return { retained: retained.sort(), updated, deleted, total: retained.length + updated + deleted };
  };
}

function sameStrings(first: string[], second: string[]): boolean {
  return first.length === second.length && first.every((item, index) => item === second[index]);
}

// 外鍵及觸發器可能連帶變更其他對話；只允許明確選取的資料列消失。
export function protectSqliteRows(
  database: DatabaseSync,
  selected: RowSelector,
  ignoredTables: ReadonlySet<string> = new Set()
): () => void {
  const snapshot = snapshotReader(database, (table, row) => selected(table, row) ? "delete" : undefined);
  const before = new Map(tableNames(database).sort().filter((table) => !ignoredTables.has(table))
    .map((table) => [table, snapshot(table)]));
  return () => {
    let remainingTable: string | undefined;
    for (const [table, original] of before) {
      const current = snapshot(table);
      if (!sameStrings(original.retained, current.retained)) throw new Error(`Unselected data in ${table} changed; deletion canceled.`);
      if (current.deleted && remainingTable === undefined) remainingTable = table;
    }
    if (remainingTable !== undefined) throw new Error(`Selected data remains in ${remainingTable}; deletion canceled.`);
  };
}

// UPDATE 專用：選取列只能改內容、不可增減；其餘資料列、各表列數與資料表集合皆須不變。
export function protectSqliteUpdates(
  database: DatabaseSync,
  selected: RowSelector
): () => void {
  return protectSqliteRewrite(database, (table, row) => selected(table, row) ? "update" : undefined, () => true);
}

// UPDATE 與 DELETE 並用：非目標列逐筆不變；UPDATE 目標仍在且值符合預期；DELETE 目標消失；
// 總列數恰好減少刪除筆數；資料表集合不變。
export function protectSqliteRewrite(
  database: DatabaseSync,
  target: RewriteTarget,
  expected: RowSelector
): () => void {
  const tables = tableNames(database).sort();
  const snapshot = snapshotReader(database, target);
  const before = new Map(tables.map((table) => [table, snapshot(table)]));
  return () => {
    if (!sameStrings(tableNames(database).sort(), tables)) {
      throw new Error("Database tables changed; update canceled.");
    }
    for (const [table, original] of before) {
      const rewritten: Record<string, unknown>[] = [];
      const current = snapshot(table, rewritten);
      if (!sameStrings(original.retained, current.retained)) throw new Error(`Unselected data in ${table} changed; update canceled.`);
      if (current.deleted) throw new Error(`Deleted data remains in ${table}; update canceled.`);
      if (current.updated !== original.updated || current.total !== original.total - original.deleted) {
        throw new Error(`Row count in ${table} changed; update canceled.`);
      }
      if (!rewritten.every((row) => expected(table, row))) {
        throw new Error(`Rewritten data in ${table} does not match the expected value; update canceled.`);
      }
    }
  };
}
