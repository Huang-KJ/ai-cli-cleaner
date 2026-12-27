import { homedir } from "node:os";
import path from "node:path";
import { providerRoot } from "../cleaners/roots.js";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { cleanEntries, cleanupError, validateEntries, type TrashFn } from "../cleaners/clean.js";
import { pathExists } from "../fs/paths.js";
import { createMetadataPlan } from "./metadata-plan.js";
import {
  assertLocalConversationPathsUnchanged, assertSafeHomePaths, scanConversationPaths, validateOwnedConversationPaths
} from "./owned-paths.js";
import { attachMetadataFailure, createMetadataInventory, rehearseMetadata, withSqliteSidecars } from "./metadata-safety.js";
import { columnNames, protectSqliteRows, quoteIdentifier as quote, sqliteRowKey, tableNames, withSqliteTransaction } from "./sqlite.js";
import type { ConversationRecord, DeleteConversationOptions } from "./types.js";
import { ReviewRows } from "./review.js";

export async function deleteCopilotConversation(
  conversation: ConversationRecord,
  options: DeleteConversationOptions
): Promise<void> {
  const strategy = conversation.deleteStrategy;
  if (strategy.kind !== "local") throw new Error("The conversation does not use a local deletion strategy.");
  if (conversation.providerId !== "copilot") {
    throw new Error(`Unsupported local conversation deletion target: ${conversation.providerId}`);
  }
  if (strategy.metadata?.kind !== "copilot") {
    throw new Error("Conversation metadata does not match the target.");
  }

  const home = options.home ?? homedir();
  const entries = await scanConversationPaths(conversation, home);
  await assertLocalConversationPathsUnchanged(conversation, home);
  const metadataPaths = withSqliteSidecars(strategy.metadata.sessionStoreDatabase ? [strategy.metadata.sessionStoreDatabase] : []);
  const metadataSet = new Set(metadataPaths.map((file) => path.resolve(file)));
  const ownedGuardPaths = [...new Set([
    ...entries.filter((entry) => entry.exists).map((entry) => entry.path),
    ...conversation.guardPaths.filter((file) => !metadataSet.has(path.resolve(file)))
  ])];
  const guardPaths = [...new Set([...ownedGuardPaths, ...metadataPaths])];
  await assertSafeHomePaths(guardPaths, home, "inspect");
  if (!options.dryRun) {
    const guardCheck = await options.checkOpenPaths(ownedGuardPaths);
    if (!guardCheck.supported) {
      throw new Error("Cannot check whether files are open; close the relevant agents, then retry.");
    }
    if (guardCheck.openPaths.length > 0) {
      throw new Error(`Refusing to delete open files: ${guardCheck.openPaths.join(", ")}`);
    }
    const metadataCheck = await options.checkOpenPaths(metadataPaths);
    if (!metadataCheck.supported) throw new Error("Cannot check whether index files are open.");
    if (metadataCheck.openPaths.length > 0) {
      throw new Error(`Refusing to delete open files: ${metadataCheck.openPaths.join(", ")}`);
    }
  }
  const plan = await prepareCopilotMetadata(home, strategy.metadata.sessionStoreDatabase, conversation, options.trash);
  if (options.dryRun) {
    await assertLocalConversationPathsUnchanged(conversation, home);
    return;
  }

  let deletedPaths: string[] = [];
  try {
    await plan.validate();
    await validateOwnedConversationPaths(conversation, home);
    await validateEntries(entries);
    await plan.prepareRecovery();
    await plan.validate();
    await assertLocalConversationPathsUnchanged(conversation, home);
    const cleanResult = await cleanEntries(entries, {
      checkOpenPaths: options.checkOpenPaths,
      trash: options.trash
    });
    deletedPaths = cleanResult.deleted.map((entry) => entry.path);
    const failure = cleanupError(cleanResult, "selected");
    if (failure) throw attachMetadataFailure(failure, { metadataChanged: false });
    await plan.validate();
    const metadataCheck = await options.checkOpenPaths(metadataPaths);
    if (!metadataCheck.supported || metadataCheck.openPaths.length > 0) {
      throw new Error("Pre-update check failed: metadata is open or its open-file status cannot be checked.");
    }
    await assertLocalConversationPathsUnchanged(conversation, home, []);
    await plan.execute();
  } catch (error) {
    throw attachMetadataFailure(error, { deletedPaths, recoveryPath: plan.recoveryPath });
  }
}

async function prepareCopilotMetadata(
  home: string,
  file: string | undefined,
  conversation: ConversationRecord,
  trash: TrashFn
) {
  const root = providerRoot(home, "copilot");
  const sessionId = conversation.id;
  // 只有索引的對話必須仍有對應的 sessions 列。目錄本身也可獨立構成對話。
  const requireSession = conversation.dataPaths.length === 0;
  if (file && path.resolve(file) !== path.resolve(root, "session-store.db")) {
    throw new Error("Copilot metadata must use the default session-store.db.");
  }
  const inventory = await createMetadataInventory(file ? [file] : [], root, home);
  if (requireSession && (!file || !inventory.entries.some((entry) => entry.path === path.resolve(file) && entry.identity))) {
    throw new Error("The Copilot session database no longer exists; rescan.");
  }
  if (!inventory.entries.some((entry) => entry.identity)) new ReviewRows().check(conversation);
  const changed = await rehearseMetadata(inventory, async (copies) => {
    if (file) {
      const copy = copies.get(path.resolve(file));
      if (!copy) throw new Error("Copilot metadata temporary mapping is missing.");
      await deleteCopilotMetadata(copy, sessionId, requireSession, conversation);
    }
  });
  const metadata = createMetadataPlan({
    home, inventory, changedPaths: changed, providerId: "copilot", conversationIds: [sessionId],
    write: async (markChanged, copies) => {
      markChanged();
      if (file) await deleteCopilotMetadata(copies.get(path.resolve(file))!, sessionId, requireSession);
    }
  });
  return {
    validate: metadata.validate,
    get recoveryPath() { return metadata.recoveryPath; },
    prepareRecovery: metadata.prepareRecovery,
    execute: () => metadata.execute(trash)
  };
}

async function deleteCopilotMetadata(file: string, sessionId: string, requireSession: boolean, original?: ConversationRecord): Promise<void> {
  if (!(await pathExists(file))) {
    if (requireSession) throw new Error("The Copilot session database no longer exists; rescan.");
    return;
  }
  const database = new DatabaseSync(file);
  try {
    const sessionColumns = columnNames(database, "sessions");
    if (!["id", "session_id", "sessionId"].some((column) => sessionColumns.has(column))) {
      throw new Error("Unsupported Copilot session-store schema: sessions is missing a complete session ID column.");
    }
    database.exec("PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON");
    withSqliteTransaction(database, () => {
      const tables = tableNames(database);
      const tableInfo = database.prepare("PRAGMA table_list").all();
      const shadows = new Set(tableInfo
        .filter((row) => row.type === "shadow").flatMap((row) => typeof row.name === "string" ? [row.name] : []));
      const versions = original ? new ReviewRows() : undefined;
      const selected = copilotOwnedRows(database, tables.filter((table) => !shadows.has(table)), sessionId, versions);
      if (requireSession && !selected.get("sessions")?.size) {
        throw new Error("The Copilot session no longer exists in the database; rescan.");
      }
      if (original) versions!.check(original);
      const assertRetained = protectSqliteRows(database, (table, row) =>
        selected.get(table)?.has(sqliteRowKey(row)) ?? false, shadows);
      // 延後外鍵驗證，讓多層子表與循環關聯可在同一交易內完整移除。
      database.exec("PRAGMA defer_foreign_keys = ON");
      for (const [table, keys] of selected) {
        if (!keys.size) continue;
        const statement = database.prepare(`SELECT * FROM ${quote(table)}`);
        statement.setReadBigInts(true);
        // 先結束讀取才修改同一張表，避免游標在 DELETE 後略過其他符合的資料列。
        const pending = [];
        for (const row of statement.iterate()) {
          if (keys.has(sqliteRowKey(row))) pending.push(row);
        }
        if (!pending.length) continue;
        const where = Object.keys(pending[0]!).map((column) => `${quote(column)} IS ?`).join(" AND ");
        const remove = database.prepare(`DELETE FROM ${quote(table)} WHERE ${where}`);
        for (const row of pending) remove.run(...Object.values(row));
      }
      assertRetained();
      // 外部內容 FTS 的 SELECT 不會顯示已刪主列，須另比對實際索引內容。
      for (const table of tableInfo.filter((row) => row.type === "virtual")) {
        const name = String(table.name);
        const hidden = database.prepare(`PRAGMA table_xinfo(${quote(name)})`).all()
          .filter((column) => column.hidden === 1).map((column) => column.name);
        if (!hidden.includes(name) || !hidden.includes("rank")) continue;
        try {
          database.prepare(`INSERT INTO ${quote(name)}(${quote(name)}, rank) VALUES('integrity-check', 1)`).run();
        } catch (error) {
          throw new Error(`Copilot search index ${name} is inconsistent with its content; deletion canceled.`, { cause: error });
        }
      }
      if (database.prepare("PRAGMA foreign_key_check").get()) throw new Error("Copilot metadata foreign key validation failed.");
    });
  } finally {
    database.close();
  }
}

type Row = Record<string, SQLOutputValue>;

// 有多欄外鍵時先依第一欄縮小範圍，再用原始型別逐欄比對，不能依賴 SQLite 的隱式轉型。
function foreignKeys(database: DatabaseSync, table: string, rows: Map<string, Row[]>) {
  const keys = database.prepare(`PRAGMA foreign_key_list(${quote(table)})`).iterate();
  const groups = Map.groupBy(keys, (row) => Number(row.id));
  return [...groups.values()].map((group) => {
    group.sort((a, b) => Number(a.seq) - Number(b.seq));
    const parent = String(group[0]!.table);
    const primary = database.prepare(`PRAGMA table_info(${quote(parent)})`).all()
      .filter((column) => Number(column.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk));
    const columns = group.map((foreign, index) => ({
      from: String(foreign.from), to: String(foreign.to ?? primary[index]?.name ?? "")
    }));
    const first = columns[0]!;
    const index = Map.groupBy(rows.get(parent) ?? [], (row) => row[first.to]);
    const match = (row: Row, owners: Map<Row, string>) => index.get(row[first.from])?.find((candidate) =>
      owners.has(candidate) && columns.every(({ from, to }) => row[from] === candidate[to]));
    return { table, parent, columns, match };
  });
}

export function copilotRevisions(database: DatabaseSync): ReviewRows {
  const shadows = new Set(database.prepare("PRAGMA table_list").all()
    .filter((row) => row.type === "shadow").map((row) => row.name));
  const versions = new ReviewRows();
  copilotOwnedRows(database, tableNames(database).filter((table) => !shadows.has(table)), undefined, versions);
  return versions;
}

// 探索時一次建立各對話的摘要。刪除預演只追蹤所選對話，並嚴格拒絕共用關聯。
function copilotOwnedRows(database: DatabaseSync, tables: string[], sessionId?: string, versions?: ReviewRows): Map<string, Set<string>> {
  const rows = new Map<string, Row[]>();
  const ownedTables = new Set<string>();
  const selected = new Map<Row, string>();
  for (const table of tables) {
    const statement = database.prepare(`SELECT * FROM ${quote(table)}`);
    statement.setReadBigInts(true);
    const contents = statement.all();
    rows.set(table, contents);
    const columns = columnNames(database, table);
    const owners = ["session_id", "sessionId", ...(table === "sessions" ? ["id"] : [])]
      .filter((column) => columns.has(column));
    if (!owners.length) continue;
    ownedTables.add(table);
    for (const row of contents) {
      const values = owners.map((column) => row[column]).filter((value) => value !== null);
      const id = sessionId ?? values[0];
      if (typeof id !== "string" || !values.includes(id)) continue;
      if (sessionId !== undefined && values.some((value) => value !== id)) throw new Error("Copilot session ownership columns conflict; deletion canceled.");
      selected.set(row, id);
    }
  }

  // 有直接歸屬欄位的表不能沿外鍵改歸其他對話。沒有選取列的父表仍參與共用資料檢查。
  const relations = tables.filter((table) => !ownedTables.has(table)).flatMap((table) => foreignKeys(database, table, rows));
  let changed = true;
  while (changed) {
    changed = false;
    for (const relation of relations) {
      if (!ownedTables.has(relation.parent)) continue;
      if (!ownedTables.has(relation.table)) {
        ownedTables.add(relation.table);
        changed = true;
      }
      for (const row of rows.get(relation.table)!) {
        if (selected.has(row) || relation.columns.some(({ from }) => row[from] == null)) continue;
        const parent = relation.match(row, selected);
        if (parent) {
          selected.set(row, selected.get(parent)!);
          changed = true;
        }
      }
    }
  }
  if (versions) {
    for (const [table, contents] of rows) {
      for (const row of contents) {
        const owner = selected.get(row);
        if (owner !== undefined) versions.add(owner, table, row);
      }
    }
  }
  if (sessionId === undefined) return new Map();
  for (const relation of relations) {
    if (!ownedTables.has(relation.parent)) continue;
    for (const row of rows.get(relation.table)!) {
      if (!selected.has(row) || relation.columns.some(({ from }) => row[from] === null)) continue;
      if (!relation.match(row, selected)) {
        throw new Error("Copilot related data is shared by multiple sessions; deletion canceled.");
      }
    }
  }

  // 同一快照內只追蹤列物件。跨查詢才需要依欄位內容建立鍵值。
  return new Map(tables.map((table) => [
    table, new Set(rows.get(table)!.filter((row) => selected.has(row)).map(sqliteRowKey))
  ]));
}
