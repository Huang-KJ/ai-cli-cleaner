import { homedir } from "node:os";
import path from "node:path";
import { providerRoot } from "../cleaners/roots.js";
import { assertJsonRewritable, parseMetadataJson, readMetadataText } from "./metadata-json.js";
import { DatabaseSync } from "node:sqlite";
import { cleanEntries, cleanupError, validateEntries } from "../cleaners/clean.js";
import { pathExists } from "../fs/paths.js";
import { assertAntigravityPathsUnchanged, assertAntigravitySharedIndexSupported } from "./discover-antigravity.js";
import { createMetadataPlan, type MetadataPlan } from "./metadata-plan.js";
import { columnNames, protectSqliteRows, quoteIdentifier, tableExists, tableNames, withSqliteTransaction } from "./sqlite.js";
import { assertSafeHomePaths, scanConversationPaths, validateExactStoragePath, validateOwnedConversationPaths } from "./owned-paths.js";
import {
  assertMetadataInventoryUnchanged,
  assertMetadataTargetUnchanged,
  atomicRewrite,
  attachMetadataFailure,
  createMetadataInventory,
  rehearseMetadata,
  withSqliteSidecars,
  type MetadataInventory
} from "./metadata-safety.js";
import { assertConversationId } from "./types.js";
import { antigravityHistoryId, isRecord } from "./metadata-values.js";
import { antigravityRows, ReviewRows } from "./review.js";
import { rewriteJsonl, validateJsonl } from "./metadata-jsonl.js";
import type { AntigravityMetadata, ConversationRecord, DeleteConversationOptions } from "./types.js";

export async function deleteAntigravityConversation(
  conversation: ConversationRecord,
  options: DeleteConversationOptions
): Promise<void> {
  const home = options.home ?? homedir();
  let movedPaths: string[] = [];
  let metadataChanged = false;
  let plan: MetadataPlan | undefined;
  try {
    assertConversationId(conversation.id);
    const metadata = conversationMetadata(conversation);
    if (conversation.disabledReason) throw new Error(conversation.disabledReason);
    await assertAntigravitySharedIndexSupported(home);

    const entries = await scanConversationPaths(conversation, home);
    const sources = metadataBasePaths(metadata);
    const metadataPaths = withSqliteSidecars(sources);
    const guardPaths = [...new Set([
      ...entries.filter((entry) => entry.exists).map((entry) => entry.path),
      ...conversation.guardPaths,
      ...metadataPaths
    ])];
    await assertSafeHomePaths(guardPaths, home, "inspect");

    const guardCheck = await options.checkOpenPaths(guardPaths);
    if (!guardCheck.supported) {
      throw new Error("Cannot check whether files are open; close the Antigravity IDE and CLI, then retry.");
    }
    if (guardCheck.openPaths.length > 0) {
      throw new Error(`Refusing to delete open files: ${guardCheck.openPaths.join(", ")}`);
    }
    await assertAntigravitySharedIndexSupported(home);

    const inventory = await createMetadataInventory(
      sources,
      path.join(providerRoot(home, "antigravity"), "antigravity-cli"),
      home
    );
    let matched = false;
    const revisions = new ReviewRows();
    const changedPaths = await rehearseMetadata(inventory, async (copies) => {
      await updateMetadata(mapMetadataPaths(metadata, copies), conversation.id, undefined, () => { matched = true; }, revisions);
    });
    // 只有索引的對話須在預演中實際移除所選 ID，並確認索引內容有變動。
    if (!conversation.dataPaths.length && (!matched || !changedPaths.length)) {
      throw new Error("The Antigravity conversation no longer exists in the selected indexes; rescan.");
    }
    revisions.check(conversation);
    plan = createMetadataPlan({
      home, inventory, changedPaths, providerId: "antigravity", conversationIds: [conversation.id],
      beforeWrite: async () => {
        await assertAntigravitySharedIndexSupported(home);
        await assertAntigravityPathsUnchanged(conversation, home, []);
      },
      write: async (_markChanged, copies, workInventory) => {
        const mapped = mapMetadataPaths(metadata, copies);
        await updateMetadata(mapped, conversation.id, workInventory);
        await validateAntigravityMetadata(mapped, conversation.id);
      },
      afterWrite: () => assertAntigravityDeletionComplete(conversation, home)
    });

    if (options.dryRun) {
      await assertAntigravitySharedIndexSupported(home);
      await assertAntigravityPathsUnchanged(conversation, home);
      return;
    }

    await assertMetadataInventoryUnchanged(inventory);
    await validateOwnedConversationPaths(conversation, home);
    await validateEntries(entries);
    await assertAntigravityPathsUnchanged(conversation, home);
    await plan.prepareRecovery();
    await assertMetadataInventoryUnchanged(inventory);
    await assertAntigravitySharedIndexSupported(home);
    await assertAntigravityPathsUnchanged(conversation, home);
    const cleanResult = await cleanEntries(entries, {
      checkOpenPaths: options.checkOpenPaths,
      trash: async (files, expected) => {
        await assertAntigravitySharedIndexSupported(home);
        return options.trash(files, expected);
      }
    });
    movedPaths = cleanResult.deleted.map((entry) => entry.path);
    const failure = cleanupError(cleanResult, "selected");
    if (failure) throw failure;

    await assertMetadataInventoryUnchanged(inventory);
    const metadataCheck = await options.checkOpenPaths(metadataPaths);
    if (!metadataCheck.supported || metadataCheck.openPaths.length > 0) {
      throw new Error("Pre-update check failed: Antigravity metadata is open or its open-file status cannot be checked.");
    }

    await assertAntigravityPathsUnchanged(conversation, home, []);
    const executed = await plan.execute(options.trash);
    metadataChanged = executed.metadataChanged;
    try {
      await assertAntigravityDeletionComplete(conversation, home);
    } catch (error) {
      if (metadataChanged) {
        throw new Error(`Indexes were updated, but the selected conversation failed completion verification. Recovery backups were moved to Trash; check the deletion result. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      throw error;
    }
  } catch (error) {
    throw attachMetadataFailure(error, {
      deletedPaths: movedPaths, metadataChanged, recoveryPath: plan?.recoveryPath
    });
  }
}

async function assertAntigravityDeletionComplete(conversation: ConversationRecord, home: string): Promise<void> {
  await assertAntigravitySharedIndexSupported(home);
  await assertAntigravityPathsUnchanged(conversation, home, []);
  const strategy = conversation.deleteStrategy;
  if (strategy.kind !== "local" || strategy.metadata?.kind !== "antigravity") {
    throw new Error("Antigravity metadata does not match the deletion target.");
  }
  const root = path.join(providerRoot(home, "antigravity"), "antigravity-cli");
  for (const file of withSqliteSidecars(metadataBasePaths(strategy.metadata))) {
    const check = await validateExactStoragePath(file, root, path.relative(root, file).split(path.sep), "file");
    if (check.status === "invalid") throw new Error(check.reason);
  }
}

function conversationMetadata(conversation: ConversationRecord): AntigravityMetadata {
  const strategy = conversation.deleteStrategy;
  if (conversation.providerId !== "antigravity" || strategy.kind !== "local" || strategy.metadata?.kind !== "antigravity") {
    throw new Error("Only local Antigravity conversation data can be deleted.");
  }
  return strategy.metadata;
}

function metadataBasePaths(metadata: AntigravityMetadata): string[] {
  return [metadata.summaryDatabase, metadata.historyFile, metadata.lastConversationsFile]
    .filter((file): file is string => Boolean(file));
}

function mapMetadataPaths(metadata: AntigravityMetadata, copies: Map<string, string>): AntigravityMetadata {
  const map = (file: string | undefined): string | undefined => {
    if (file === undefined) return undefined;
    const mapped = copies.get(path.resolve(file));
    if (!mapped) throw new Error(`Antigravity metadata is missing a temporary preflight path: ${file}`);
    return mapped;
  };
  return {
    ...metadata,
    summaryDatabase: map(metadata.summaryDatabase),
    historyFile: map(metadata.historyFile),
    lastConversationsFile: map(metadata.lastConversationsFile)
  };
}

async function readRecentCache(file: string) {
  const text = await readMetadataText(file);
  const value = parseMetadataJson(text, "Antigravity recent-conversation cache", file);
  if (!isRecord(value)) throw new Error(`Unrecognized recent-conversation cache: ${file}`);
  return { text, value };
}

// 寫回前重讀工作副本，驗證格式時一併核對所選 ID 已消失。格式錯誤仍優先回報。
async function validateAntigravityMetadata(metadata: AntigravityMetadata, removedId?: string,
  review?: { id: string; rows: ReviewRows }): Promise<void> {
  let remaining: string | undefined;
  if (metadata.summaryDatabase && await pathExists(metadata.summaryDatabase)) {
    const database = new DatabaseSync(metadata.summaryDatabase, { readOnly: true });
    try {
      if (!tableExists(database, "conversation_summaries")) {
        throw new Error(`Antigravity metadata is missing the conversation_summaries table: ${metadata.summaryDatabase}`);
      }
      const columns = columnNames(database, "conversation_summaries");
      if (!columns.has("conversation_id")) {
        throw new Error(`Antigravity conversation_summaries is missing the conversation_id column: ${metadata.summaryDatabase}`);
      }
      if (review) antigravityRows(database, review.rows, review.id);
      if (removedId !== undefined) {
        for (const table of conversationTables(database)) {
          if (database.prepare(`SELECT 1 FROM ${quoteIdentifier(table)} WHERE conversation_id = ? LIMIT 1`).get(removedId)) {
            remaining = `summary index table ${table}`;
            break;
          }
        }
      }
    } finally {
      database.close();
    }
  }
  await validateJsonl(metadata.historyFile, "Antigravity", (row) => {
    const id = antigravityHistoryId(row);
    if (review && id === review.id) review.rows.add(id, "history", row);
    if (removedId !== undefined && id === removedId) remaining ??= "history index";
  });
  if (metadata.lastConversationsFile && await pathExists(metadata.lastConversationsFile)) {
    const { value } = await readRecentCache(metadata.lastConversationsFile);
    if (review) {
      for (const [workspace, id] of Object.entries(value)) {
        if (id === review.id) review.rows.add(id, "cache", { workspace });
      }
    }
    if (removedId !== undefined && Object.values(value).includes(removedId)) remaining ??= "recent-conversation cache index";
  }
  if (remaining) throw new Error(`The selected Antigravity conversation remains in the ${remaining}.`);
}

async function updateMetadata(
  metadata: AntigravityMetadata,
  id: string,
  inventory?: MetadataInventory,
  markChanged?: () => void,
  revisions?: ReviewRows
): Promise<void> {
  await validateAntigravityMetadata(metadata, undefined, revisions ? { id, rows: revisions } : undefined);
  if (metadata.summaryDatabase && await pathExists(metadata.summaryDatabase)) {
    await assertMetadataTargetUnchanged(metadata.summaryDatabase, inventory);
    const database = new DatabaseSync(metadata.summaryDatabase);
    try {
      database.exec("PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON");
      const deletion = withSqliteTransaction(database, () => {
        const tables = conversationTables(database);
        const selected = new Set(tables);
        const assertRetained = protectSqliteRows(database, (table, row) =>
          selected.has(table) && row.conversation_id === id);
        // 關聯列可能互相參照，統一在交易完成前驗證外鍵及其他對話。
        database.exec("PRAGMA defer_foreign_keys = ON");
        let changes = 0;
        for (const table of tables) {
          changes += Number(database.prepare(`DELETE FROM ${quoteIdentifier(table)} WHERE conversation_id = ?`)
            .run(id).changes);
        }
        assertRetained();
        if (database.prepare("PRAGMA foreign_key_check").get()) throw new Error("Antigravity metadata foreign key validation failed.");
        return { changes };
      });
      if (deletion.changes > 0) markChanged?.();
    } finally {
      database.close();
    }
  }
  if (metadata.historyFile) {
    await rewriteJsonl(metadata.historyFile, "Antigravity", (record) =>
      antigravityHistoryId(record) !== id,
      inventory,
      markChanged
    );
  }
  if (metadata.lastConversationsFile) {
    await removeLastConversationReferences(metadata.lastConversationsFile, id, inventory, markChanged);
  }
}

function conversationTables(database: DatabaseSync): string[] {
  return tableNames(database).filter((table) => columnNames(database, table).has("conversation_id"))
    .sort((first, second) => Number(first === "conversation_summaries") - Number(second === "conversation_summaries"));
}

// 快取以工作目錄為鍵，只移除值完全等於所選 ID 的項目。
async function removeLastConversationReferences(
  file: string,
  id: string,
  inventory?: MetadataInventory,
  markChanged?: () => void
): Promise<void> {
  if (!(await pathExists(file))) return;
  const { text, value } = await readRecentCache(file);
  const entries = Object.entries(value);
  const kept = entries.filter(([, conversationId]) => conversationId !== id);
  if (kept.length === entries.length) return;
  assertJsonRewritable(text, "Antigravity recent-conversation cache", file);
  await atomicRewrite(file, JSON.stringify(Object.fromEntries(kept), null, 2) + "\n", inventory);
  markChanged?.();
}
