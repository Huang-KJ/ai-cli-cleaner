import { promises as fs } from "node:fs";
import path from "node:path";
import { providerRoot } from "../cleaners/roots.js";
import { DatabaseSync } from "node:sqlite";
import {
  assertMetadataInventoryUnchanged, createMetadataInventory, rehearseMetadata, withPrivateReadDatabase
} from "./metadata-safety.js";
import { checkpointWal, columnNames, protectSqliteRows, tableNames, withSqliteTransaction } from "./sqlite.js";
import { createMetadataPlan, type ProviderDeletionPlan } from "./metadata-plan.js";
import { validateExactStoragePath } from "./storage-paths.js";
import { assertConversationId, reviewed, type ConversationRecord } from "./types.js";
import { assertUniqueKeys } from "./metadata-json.js";
import { openCodeRows } from "./review.js";

const requiredColumns: Record<string, string[]> = {
  session: ["id"], message: ["id", "session_id"], part: ["id", "message_id", "session_id"],
  todo: ["session_id"], session_share: ["session_id"],
  session_context_epoch: ["session_id", "baseline", "snapshot", "baseline_seq"],
  session_input: ["id", "session_id", "prompt", "delivery", "admitted_seq", "promoted_seq", "time_created"],
  session_message: ["id", "session_id", "type", "seq", "time_created", "time_updated", "data"],
  event_sequence: ["aggregate_id", "seq", "owner_id"], event: ["id", "aggregate_id", "seq", "type", "data"]
};

// 子表先於主表刪除，兩種清理範圍共用相同順序。
export const sessionTables: readonly string[] = ["part", "message", "todo", "session_share", "session_context_epoch", "session_input", "session_message"];
export const eventTables: ReadonlySet<string> = new Set(["event", "event_sequence"]);
export const knownOpenCodeTables: ReadonlySet<string> = new Set([
  ...Object.keys(requiredColumns), "project", "permission", "workspace", "account", "account_state",
  "control_account", "__drizzle_migrations", "credential", "project_directory", "data_migration", "migration"
]);

export function assertOpenCodeColumns(database: DatabaseSync, table: string, mode: "selected" | "bulk"): void {
  const columns = columnNames(database, table);
  // 整批清理也支援沒有 parent_id 的舊版資料庫。逐筆刪除必須確認父子關係。
  if ((requiredColumns[table] ?? []).some((column) => !columns.has(column)) ||
      (mode === "selected" && table === "session" && !columns.has("parent_id"))) {
    throw new Error(`Unsupported OpenCode ${table} schema.`);
  }
}

export function hasOpenCodeEvents(tables: string[]): boolean {
  if (tables.includes("event") !== tables.includes("event_sequence")) {
    throw new Error("Unsupported OpenCode event schema; event and sequence tables are incomplete.");
  }
  return tables.includes("event");
}

export function deleteOpenCodeEvents(database: DatabaseSync, ids: Iterable<string>): void {
  const events = database.prepare("DELETE FROM event WHERE aggregate_id = ?");
  const sequences = database.prepare("DELETE FROM event_sequence WHERE aggregate_id = ?");
  for (const id of ids) {
    events.run(id);
    sequences.run(id);
  }
}

export function withOpenCodeTransaction(database: DatabaseSync, change: () => void): void {
  database.exec("PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON");
  withSqliteTransaction(database, () => {
    change();
    if (database.prepare("PRAGMA foreign_key_check").get()) throw new Error("OpenCode foreign key validation failed.");
  });
  checkpointWal(database, "OpenCode WAL is still in use; keep the recovery backups.");
}

interface OpenCodeSession {
  revision?: string;
  id: string;
  parentId?: string;
  title: string;
  directory: string;
  updated: number;
}

const openCodeSessionQuery =
  "SELECT id, parent_id, title, directory, time_updated FROM session";
export const OPENCODE_SESSION_LIMITS = { rows: 100_000, depth: 1024 } as const;
export async function readOpenCodeSessions(home: string): Promise<OpenCodeSession[]> {
  const root = providerRoot(home, "opencode");
  const file = path.join(root, "opencode.db");
  const inventory = await createMetadataInventory([file], root, home);
  if (!inventory.entries.find((entry) => entry.path === file)?.identity) {
    await assertNoLegacyOpenCode(root);
    return [];
  }
  return withPrivateReadDatabase(home, root, file, async (database) => {
      const sessions: OpenCodeSession[] = [];
      for (const row of database.prepare(`${openCodeSessionQuery} LIMIT ?`).iterate(OPENCODE_SESSION_LIMITS.rows + 1)) {
        if (sessions.length >= OPENCODE_SESSION_LIMITS.rows) throw new Error("OpenCode session resource limit exceeded; too many rows.");
        if (typeof row.id !== "string" || (row.parent_id !== null && typeof row.parent_id !== "string") ||
          typeof row.title !== "string" || typeof row.directory !== "string" ||
          typeof row.time_updated !== "number" || !Number.isFinite(row.time_updated)) {
          throw new Error("Unsupported OpenCode session schema; the complete parent-child relationships cannot be confirmed.");
        }
        assertConversationId(row.id);
        if (typeof row.parent_id === "string") assertConversationId(row.parent_id);
        sessions.push({ id: row.id, parentId: typeof row.parent_id === "string" ? row.parent_id : undefined,
          title: row.title, directory: row.directory, updated: row.time_updated });
      }
      const byId = new Map(sessions.map((session) => [session.id, session]));
      if (byId.size !== sessions.length) throw new Error("OpenCode sessions contain duplicate IDs.");
      const depths = new Map<string, number>();
      const visiting = new Set<string>();
      for (const session of sessions) {
        if (depths.has(session.id)) continue;
        const chain: string[] = [];
        let current: OpenCodeSession | undefined = session;
        while (current && !depths.has(current.id)) {
          if (visiting.has(current.id)) throw new Error("OpenCode session parent-child relationships contain a cycle.");
          visiting.add(current.id);
          chain.push(current.id);
          if (chain.length > OPENCODE_SESSION_LIMITS.depth) throw new Error("OpenCode session resource limit exceeded; parent chain is too deep.");
          current = current.parentId ? byId.get(current.parentId) : undefined;
        }
        let depth = current ? depths.get(current.id)! : 0;
        for (const id of chain.reverse()) {
          if (++depth > OPENCODE_SESSION_LIMITS.depth) throw new Error("OpenCode session resource limit exceeded; parent chain is too deep.");
          visiting.delete(id);
          depths.set(id, depth);
        }
      }
      const versions = openCodeRows(database, Object.keys(requiredColumns));
      for (const session of sessions) session.revision = versions.digest(session.id);
      await assertMetadataInventoryUnchanged(inventory);
      return sessions;
  });
}

export async function prepareOpenCodeDeletion(
  conversation: ConversationRecord,
  home: string,
  previewIds?: string[]
): Promise<ProviderDeletionPlan> {
  if (conversation.providerId !== "opencode") throw new Error("OpenCode deletion target does not match.");
  assertConversationId(conversation.id);
  const root = providerRoot(home, "opencode");
  const file = path.join(root, "opencode.db");
  const inventory = await createMetadataInventory([file], root, home);
  if (!inventory.entries.find((entry) => entry.path === file)?.identity) {
    throw new Error("OpenCode SQLite database not found; rescan.");
  }
  await assertNoLegacyOpenCode(root);
  const diff = path.join(root, "storage", "session_diff", `${conversation.id}.json`);
  const validateDiff = async () => {
    const check = await validateExactStoragePath(diff, root,
      ["storage", "session_diff", `${conversation.id}.json`], "file");
    if (check.status === "invalid") throw new Error(check.reason);
    return check.status === "valid" ? [diff] : [];
  };
  const dataPaths = await validateDiff();
  const assertDiffUnchanged = async (expected: string[]) => {
    const actual = await validateDiff();
    if (actual.length !== expected.length || actual.some((file) => !expected.includes(file))) {
      throw new Error("OpenCode conversation diffs were added or removed after preflight; refresh the conversation list.");
    }
  };
  const changed = await rehearseMetadata(inventory, async (copies) => {
    const copy = copies.get(file);
    if (!copy) throw new Error("OpenCode metadata preview mapping is missing.");
    editOpenCodeDatabase(copy, conversation.id, previewIds, conversation);
  });
  const metadata = createMetadataPlan({
    home, inventory, changedPaths: changed, providerId: "opencode", conversationIds: [conversation.id],
    previewOnly: Boolean(previewIds),
    beforeWrite: () => assertDiffUnchanged([]),
    write: async (markChanged, copies) => {
      markChanged();
      editOpenCodeDatabase(copies.get(file)!, conversation.id);
    }
  });
  return {
    guardPaths: [root, ...inventory.entries.map((entry) => entry.path)],
    dataPaths,
    get recoveryPath() { return metadata.recoveryPath; },
    prepareRecovery: metadata.prepareRecovery,
    validate: async () => {
      await assertMetadataInventoryUnchanged(inventory);
      await assertNoLegacyOpenCode(root);
      await assertDiffUnchanged(dataPaths);
    },
    execute: metadata.execute
  };
}

// OpenCode 1.19.0、1.19.6 的持久化事件含版本號。只接受已知的事件與歸屬組合。
const sessionEvents = new Set([
  "session.created.1", "session.updated.1", "session.deleted.1",
  "message.updated.1", "message.removed.1", "message.part.updated.1", "message.part.removed.1",
  "session.next.agent.switched.1", "session.next.model.switched.1", "session.next.moved.1",
  "session.next.prompted.1", "session.next.prompt.admitted.1", "session.next.context.updated.1",
  "session.next.synthetic.1", "session.next.shell.started.1", "session.next.shell.ended.1",
  "session.next.step.started.1", "session.next.step.ended.2", "session.next.step.failed.2",
  "session.next.text.started.1", "session.next.text.ended.1",
  "session.next.reasoning.started.1", "session.next.reasoning.ended.1",
  "session.next.tool.input.started.1", "session.next.tool.input.ended.1",
  "session.next.tool.called.1", "session.next.tool.progress.1", "session.next.tool.success.1",
  "session.next.tool.failed.1", "session.next.retried.1",
  "session.next.compaction.started.1", "session.next.compaction.ended.1",
  "session.next.revert.staged.1", "session.next.revert.cleared.1", "session.next.revert.committed.1"
]);

export function assertOpenCodeSchemaObjects(database: DatabaseSync): void {
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger', 'view')").get()) {
    throw new Error("OpenCode has unknown triggers or views; permanent data cannot be safely preserved.");
  }
}

export function openCodeEventOwnership(event: Record<string, unknown>, selectedId?: string) {
  let data: unknown;
  try { data = JSON.parse(String(event.data)); }
  catch { throw new Error("OpenCode event contents cannot be validated; deletion canceled."); }
  if (typeof event.data === "string") assertUniqueKeys(event.data, "OpenCode event", "event.data");
  const value = typeof data === "object" && data !== null && !Array.isArray(data)
    ? data as Record<string, unknown> : undefined;
  const owners = ["sessionID", "workspaceID", "projectID"];
  // 單筆刪除只驗證與選取對話有關的事件，包含其他 aggregate 中指向該 ID 的資料。
  if (selectedId !== undefined && event.aggregate_id !== selectedId &&
      !owners.some((key) => value?.[key] === selectedId)) return;
  if (typeof event.aggregate_id !== "string" || typeof event.type !== "string" ||
      typeof event.data !== "string" || !value) {
    throw new Error("Unsupported OpenCode event contents.");
  }
  // 事件類型決定唯一歸屬，owner_id 是同步所有者。
  const owner = sessionEvents.has(event.type) ? "sessionID"
    : event.type === "workspace.created.1" ? "workspaceID"
    : event.type === "project.created.1" ? "projectID" : undefined;
  if (!owner) throw new Error("Unsupported OpenCode event type; ownership cannot be confirmed.");
  const scope = value[owner];
  if (typeof scope !== "string" || !scope || scope !== event.aggregate_id ||
      owners.some((key) => key !== owner && value[key] !== undefined) ||
      (selectedId !== undefined && owner !== "sessionID")) {
    throw new Error("OpenCode event and session ownership do not match; deletion canceled.");
  }
  return { aggregate: event.aggregate_id, session: owner === "sessionID" ? scope : undefined };
}

function editOpenCodeDatabase(file: string, id: string, previewIds: string[] = [], original?: ConversationRecord): void {
  const database = new DatabaseSync(file);
  try {
    withOpenCodeTransaction(database, () => {
      const names = tableNames(database);
      if (names.some((name) => !knownOpenCodeTables.has(name)) || !["session", "message", "part"].every((name) => names.includes(name))) {
        throw new Error("Unsupported OpenCode tables; refusing to leave unknown conversation indexes behind.");
      }
      assertOpenCodeSchemaObjects(database);
      const session = database.prepare("SELECT 1 FROM session WHERE id = ?").get(id);
      if (!session) throw new Error("The OpenCode conversation no longer exists; rescan.");
      if (database.prepare("SELECT id FROM session WHERE parent_id = ?").all(id)
        .some((row) => !previewIds.includes(String(row.id)))) {
        throw new Error("The OpenCode parent conversation still has children; delete its child conversations first.");
      }
      for (const name of Object.keys(requiredColumns)) {
        if (names.includes(name)) assertOpenCodeColumns(database, name, "selected");
      }
      if (database.prepare("SELECT 1 FROM part p JOIN message m ON p.message_id=m.id WHERE p.session_id IS NOT m.session_id").get()) {
        throw new Error("OpenCode messages and parts have inconsistent session ownership.");
      }
      if (names.includes("session_input") && names.includes("session_message") &&
          database.prepare("SELECT 1 FROM session_input i JOIN session_message m ON i.id=m.id WHERE i.session_id IS NOT m.session_id").get()) {
        throw new Error("OpenCode inputs and messages have inconsistent session ownership.");
      }
      const events = hasOpenCodeEvents(names);
      if (events) {
        for (const event of database.prepare("SELECT aggregate_id, type, data FROM event").iterate()) {
          openCodeEventOwnership(event, id);
        }
      }
      if (original?.[reviewed]) openCodeRows(database, Object.keys(requiredColumns), id).check(original);
      const assertRetained = protectSqliteRows(database, (table, row) => {
        const column = table === "session" ? "id"
          : sessionTables.includes(table) ? "session_id"
            : eventTables.has(table) ? "aggregate_id" : undefined;
        return column !== undefined && row[column] === id;
      });
      if (events) deleteOpenCodeEvents(database, [id]);
      for (const table of sessionTables) {
        if (names.includes(table)) database.prepare(`DELETE FROM "${table}" WHERE session_id = ?`).run(id);
      }
      database.prepare("DELETE FROM session WHERE id = ?").run(id);
      assertRetained();
    });
  } finally {
    database.close();
  }
}

async function assertNoLegacyOpenCode(root: string): Promise<void> {
  // 舊格式可能仍保存另一份逐字稿，不能只刪資料庫便宣稱完成。
  for (const name of ["session", "message", "part", "todo", "session_share"]) {
    const legacy = path.join(root, "storage", name);
    const check = await validateExactStoragePath(legacy, root, ["storage", name], "directory");
    if (check.status === "invalid" || (check.status === "valid" && (await fs.readdir(legacy)).length > 0)) {
      throw new Error("OpenCode contains legacy or unverifiable conversation storage; individual conversations cannot be safely deleted.");
    }
  }
}
