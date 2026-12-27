import { createHash, type Hash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ScanPathIdentity } from "../cleaners/types.js";
import { columnNames, quoteIdentifier, sqliteRowKey, tableNames } from "./sqlite.js";
import { reviewed, type ConversationRecord } from "./types.js";

export function fileVersion(identity: ScanPathIdentity): string {
  return JSON.stringify([identity.device, identity.inode, identity.kind, identity.sizeBytes,
    identity.modifiedMs, identity.changedMs, identity.treeFingerprint, identity.reviewDigest]);
}

export function changedSelection(): Error {
  return new Error("Selected conversation changed after discovery. Refresh the list and review it again.");
}

// 各對話分開累計，未選取的對話或帳號更新不會使確認失效。只保存摘要。
export class ReviewRows {
  private readonly digests = new Map<string, Hash>();

  add(id: string, source: string, row: Record<string, unknown>): void {
    let hash = this.digests.get(id);
    if (!hash) {
      hash = createHash("sha256");
      this.digests.set(id, hash);
    }
    hash.update(JSON.stringify(source)).update(sqliteRowKey(row)).update("\n");
  }

  digest(id: string): string | undefined {
    return this.digests.get(id)?.copy().digest("hex");
  }

  check(item: ConversationRecord): void {
    const original = item[reviewed];
    if (original && original.rows !== this.digest(item.id)) throw changedSelection();
  }
}

// 限定直接屬於對話的資料表，逐列讀取私有副本，避免保留逐字稿或載入憑證。
export function openCodeRows(database: DatabaseSync, tables: readonly string[], selected?: string): ReviewRows {
  const revisions = new ReviewRows();
  const names = new Set(tableNames(database));
  for (const table of tables) {
    if (!names.has(table)) continue;
    const columns = columnNames(database, table);
    const owner = table === "session" ? "id" : table === "event" || table === "event_sequence" ? "aggregate_id" : "session_id";
    if (!columns.has(owner)) continue;
    const fields = table === "session" ? ["id", "parent_id", "title", "directory", "time_updated"]
      .filter((field) => columns.has(field)).join(", ") : "*";
    const where = selected === undefined ? "" : ` WHERE ${quoteIdentifier(owner)} COLLATE BINARY = ?`;
    const statement = database.prepare(`SELECT ${fields} FROM ${quoteIdentifier(table)} NOT INDEXED${where}`);
    statement.setReadBigInts(true);
    const rows = selected === undefined ? statement.iterate() : statement.iterate(selected);
    for (const row of rows) {
      const id = row[owner];
      if (typeof id === "string" && (selected === undefined || id === selected)) revisions.add(id, table, row);
    }
  }
  return revisions;
}

export function antigravityRows(database: DatabaseSync, versions: ReviewRows, selected?: string): void {
  for (const table of tableNames(database).sort()) {
    if (!columnNames(database, table).has("conversation_id")) continue;
    const query = database.prepare(`SELECT * FROM ${quoteIdentifier(table)} NOT INDEXED`);
    query.setReadBigInts(true);
    for (const row of query.iterate()) {
      const id = row.conversation_id;
      if (typeof id === "string" && (selected === undefined || selected === id)) versions.add(id, "summary." + table, row);
    }
  }
}
