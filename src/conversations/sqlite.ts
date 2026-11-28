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

function tableRows(database: DatabaseSync, table: string): Record<string, unknown>[] {
  const statement = database.prepare(`SELECT * FROM ${quoteIdentifier(table)}`);
  statement.setReadBigInts(true);
  return statement.all();
}

function serializeRows(rows: Record<string, unknown>[]): string[] {
  return rows.map((row) => JSON.stringify(row, (_, value) =>
    typeof value === "bigint" ? { sqliteInteger: String(value) } : value)).sort();
}

// 外鍵及觸發器可能連帶變更其他對話；只允許明確選取的資料列消失。
export function protectSqliteRows(
  database: DatabaseSync,
  selected: RowSelector,
  ignoredTables: ReadonlySet<string> = new Set()
): () => void {
  const snapshot = (table: string): { contents: string; hasSelected: boolean } => {
    let hasSelected = false;
    const rows = tableRows(database, table).filter((row) => {
      if (!selected(table, row)) return true;
      hasSelected = true;
      return false;
    });
    return { contents: JSON.stringify(serializeRows(rows)), hasSelected };
  };
  const before = new Map(tableNames(database).sort().filter((table) => !ignoredTables.has(table))
    .map((table) => [table, snapshot(table)]));
  return () => {
    let remainingTable: string | undefined;
    for (const [table, original] of before) {
      const current = snapshot(table);
      if (current.contents !== original.contents) throw new Error(`Unselected data in ${table} changed; deletion canceled.`);
      if (current.hasSelected && remainingTable === undefined) remainingTable = table;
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

export type RewriteTarget = (table: string, row: Record<string, unknown>) => "update" | "delete" | undefined;

// UPDATE 與 DELETE 並用：非目標列逐筆不變；UPDATE 目標仍在且值符合預期；DELETE 目標消失；
// 總列數恰好減少刪除筆數；資料表集合不變。
export function protectSqliteRewrite(
  database: DatabaseSync,
  target: RewriteTarget,
  expected: RowSelector
): () => void {
  const snapshot = (table: string) => {
    const rows = tableRows(database, table);
    const retained = rows.filter((row) => target(table, row) === undefined);
    const updated = rows.filter((row) => target(table, row) === "update");
    return {
      contents: JSON.stringify(serializeRows(retained)), total: rows.length, updated,
      deleted: rows.length - retained.length - updated.length
    };
  };
  const tables = tableNames(database).sort();
  const before = new Map(tables.map((table) => [table, snapshot(table)]));
  return () => {
    if (JSON.stringify(tableNames(database).sort()) !== JSON.stringify(tables)) {
      throw new Error("Database tables changed; update canceled.");
    }
    for (const [table, original] of before) {
      const current = snapshot(table);
      if (current.contents !== original.contents) throw new Error(`Unselected data in ${table} changed; update canceled.`);
      if (current.deleted) throw new Error(`Deleted data remains in ${table}; update canceled.`);
      if (current.updated.length !== original.updated.length || current.total !== original.total - original.deleted) {
        throw new Error(`Row count in ${table} changed; update canceled.`);
      }
      if (!current.updated.every((row) => expected(table, row))) {
        throw new Error(`Rewritten data in ${table} does not match the expected value; update canceled.`);
      }
    }
  };
}
