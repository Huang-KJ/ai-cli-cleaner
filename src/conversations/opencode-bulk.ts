import path from "node:path";
import { providerRoot } from "../cleaners/roots.js";
import { DatabaseSync } from "node:sqlite";
import type { TrashFn } from "../cleaners/clean.js";
import { createMetadataPlan, type MetadataPlanResult } from "./metadata-plan.js";
import {
  assertMetadataInventoryUnchanged, createMetadataInventory, rehearseMetadata,
  withPrivateReadDatabase
} from "./metadata-safety.js";
import {
  assertOpenCodeColumns, assertOpenCodeSchemaObjects, deleteOpenCodeEvents, eventTables, hasOpenCodeEvents, knownOpenCodeTables,
  openCodeEventOwnership, sessionTables, withOpenCodeTransaction
} from "./opencode.js";
import { protectSqliteRows, quoteIdentifier, tableNames } from "./sqlite.js";

export interface OpenCodeBulkPlan {
  paths: string[];
  operations: string[];
  retainDatabase: boolean;
  readonly recoveryPath?: string;
  validate(): Promise<void>;
  prepareRecovery(): Promise<void>;
  execute(): Promise<MetadataPlanResult>;
  assertComplete(): Promise<void>;
}

const conversationTables = new Set([...sessionTables, "session"]);
const migrationTables = new Set(["__drizzle_migrations", "data_migration", "migration"]);

interface BulkSelection {
  tables: string[];
  aggregates: Set<string>;
  retainDatabase: boolean;
}

// 只在私有副本辨識與預演，原始 WAL 與永久設定不會因預覽而改寫。
export async function prepareOpenCodeBulkMetadata(home: string, trash: TrashFn): Promise<OpenCodeBulkPlan> {
  const root = providerRoot(home, "opencode");
  const file = path.join(root, "opencode.db");
  const inventory = await createMetadataInventory([file], root, home);
  const exists = inventory.entries.some((entry) => entry.path === file && entry.identity);
  if (!exists && inventory.entries.some((entry) => entry.identity)) {
    throw new Error("OpenCode database is missing but sidecars remain; authentication data cannot be confirmed. Bulk cleanup stopped.");
  }
  let selection: BulkSelection | undefined;
  const changedPaths = exists ? await rehearseMetadata(inventory, async (copies) => {
    const copy = copies.get(file);
    if (!copy) throw new Error("OpenCode bulk metadata preview mapping is missing.");
    const database = new DatabaseSync(copy);
    try {
      selection = inspectDatabase(database);
      if (selection.retainDatabase) clearConversations(database, selection);
    } finally { database.close(); }
  }) : [];
  const retainDatabase = selection?.retainDatabase ?? false;
  const validate = () => assertMetadataInventoryUnchanged(inventory);
  const assertComplete = async (): Promise<void> => {
    if (!retainDatabase) return;
    await withPrivateReadDatabase(home, root, file, (database) => {
      const current = inspectDatabase(database);
      if (current.aggregates.size || current.tables.some((table) => conversationTables.has(table) && hasRows(database, table))) {
        throw new Error("OpenCode conversation rows remain after cleanup.");
      }
    });
  };
  const metadata = createMetadataPlan({
    home, inventory, changedPaths, providerId: "opencode", conversationIds: [...(selection?.aggregates ?? [])],
    write: async (_markChanged, copies) => {
      const copy = copies.get(file);
      if (!copy) throw new Error("OpenCode bulk metadata publication mapping is missing.");
      const database = new DatabaseSync(copy);
      try { clearConversations(database, inspectDatabase(database)); }
      finally { database.close(); }
    },
    afterWrite: assertComplete
  });
  return {
    paths: inventory.entries.map((entry) => entry.path),
    operations: changedPaths.map(() => "Clear all OpenCode conversation rows and session events in opencode.db; preserve authentication, accounts, permissions, projects and workspaces."),
    retainDatabase,
    get recoveryPath() { return metadata.recoveryPath; },
    validate,
    prepareRecovery: metadata.prepareRecovery,
    execute: () => metadata.execute(trash),
    assertComplete
  };
}

function hasRows(database: DatabaseSync, table: string): boolean {
  return database.prepare(`SELECT 1 FROM ${quoteIdentifier(table)} LIMIT 1`).get() !== undefined;
}

function inspectDatabase(database: DatabaseSync): BulkSelection {
  const tables = tableNames(database);
  if (tables.some((table) => !knownOpenCodeTables.has(table))) {
    throw new Error("OpenCode has unknown tables; authentication, settings and conversation ownership cannot be confirmed.");
  }
  assertOpenCodeSchemaObjects(database);
  for (const table of tables) {
    assertOpenCodeColumns(database, table, "bulk");
    for (const foreign of database.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(table)})`).all()) {
      const target = String(foreign.table);
      if (!tables.includes(target) ||
          (!conversationTables.has(table) && !eventTables.has(table) &&
            (conversationTables.has(target) || eventTables.has(target)))) {
        throw new Error(`OpenCode has an unsafe foreign key from ${table} to ${target}; permanent data may depend on conversations.`);
      }
    }
  }
  const events = hasOpenCodeEvents(tables);
  const aggregates = new Set<string>();
  if (tables.includes("session")) {
    for (const row of database.prepare("SELECT id FROM session").iterate()) {
      if (typeof row.id !== "string" || !row.id) throw new Error("Unsupported OpenCode session ID schema.");
      aggregates.add(row.id);
    }
  }
  const shared = new Set<string>();
  if (events) {
    for (const event of database.prepare("SELECT aggregate_id, type, data FROM event").iterate()) {
      const owner = openCodeEventOwnership(event);
      if (owner?.session) aggregates.add(owner.session);
      else if (owner) shared.add(owner.aggregate);
    }
    // 先讀完所有事件再比對，避免歸屬衝突的結果依資料列順序改變。
    for (const id of shared) {
      if (aggregates.has(id)) throw new Error("OpenCode event and session ownership do not match; deletion canceled.");
    }
    for (const sequence of database.prepare("SELECT aggregate_id FROM event_sequence").iterate()) {
      if (typeof sequence.aggregate_id !== "string" || !sequence.aggregate_id) throw new Error("Unsupported OpenCode event sequence contents.");
      if (!aggregates.has(sequence.aggregate_id) && !shared.has(sequence.aggregate_id)) {
        throw new Error("OpenCode orphaned event sequence ownership cannot be confirmed; deletion canceled.");
      }
    }
  }
  const retainDatabase = shared.size > 0 || tables.some((table) =>
    !conversationTables.has(table) && !eventTables.has(table) && !migrationTables.has(table) && hasRows(database, table));
  return { tables, aggregates, retainDatabase };
}

function clearConversations(database: DatabaseSync, selection: BulkSelection): void {
  withOpenCodeTransaction(database, () => {
    const assertRetained = protectSqliteRows(database, (table, row) =>
      conversationTables.has(table) || (eventTables.has(table) && typeof row.aggregate_id === "string" && selection.aggregates.has(row.aggregate_id)));
    if (selection.tables.includes("event") && selection.aggregates.size) deleteOpenCodeEvents(database, selection.aggregates);
    for (const table of conversationTables) {
      // 空表執行 DELETE 仍可能改變 SQLite 檔頭。逐表確認，避免空轉並涵蓋孤立子列。
      if (selection.tables.includes(table) && hasRows(database, table)) database.exec(`DELETE FROM ${quoteIdentifier(table)}`);
    }
    assertRetained();
  });
}
