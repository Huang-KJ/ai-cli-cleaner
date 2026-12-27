import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareClean } from "../src/cleaners/plan.js";
import { getCodexMetadataPaths } from "../src/conversations/codex-paths.js";
import { deleteConversations } from "../src/conversations/delete.js";
import type { ConversationRecord, DeleteConversationOptions } from "../src/conversations/types.js";

const homes: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(homes.splice(0).map((home) => fixtureTrash(home, { force: true, recursive: true })));
});

const selected = "11111111-1111-4111-8111-111111111111";
const remoteOnly = "22222222-2222-4222-8222-222222222222";
const kept = "33333333-3333-4333-8333-333333333333";
const owner = "ab".repeat(32);
const ownerKey = (name: string): string => `electron-owner-value:${name}:${owner}`;
const closed = async () => ({ supported: true, openPaths: [] as string[] });
const json = (value: unknown): string => JSON.stringify(value);

type Row = [scope: string, key: string, value: string | number | Uint8Array];

// 依實機格式建立的合成 settings 表；value 以 JSON 文字存放。
function globalRows(): Row[] {
  return [
    ["global", "pinned-thread-ids", json([selected, kept])],
    ["global", "projectless-thread-ids", json([kept, selected, remoteOnly])],
    ["global", "thread-project-assignments", json({
      [selected]: { projectKind: "local", projectId: "project-a" },
      [kept]: { projectKind: "local", projectId: selected }
    })],
    ["global", "thread-project-membership-host-ids", json({ [selected]: "local", [remoteOnly]: "ssh:remote", [kept]: "local:device" })],
    ["global", "sidebar-project-thread-orders", json({
      "project-a": { threadIds: [selected, kept], sortKey: "manual" },
      "project-b": { threadIds: [kept], sortKey: "recent" }
    })],
    ["global", "electron-thread-read-state-v1", json({
      version: 1,
      unreadByIdentity: { [owner]: { local: [selected, kept], "local:device": [remoteOnly], "ssh:remote": [selected] } }
    })],
    // 空白格式刻意與 JSON.stringify 不同，確認未變動的列不被重新序列化。
    ["global", "queued-follow-ups", "{ }"],
    ["global", ownerKey("thread-projectless-output-directories"), json({ [selected]: "/fixture/a", [kept]: "/fixture/b" })],
    ["global", ownerKey("thread-workspace-root-hints"), json({ [selected]: "/fixture/w", [kept]: "/fixture/w2" })],
    ["global", ownerKey("thread-writable-roots"), json({ [selected]: ["/fixture/r"], [kept]: ["/fixture/r2", "/fixture/r3"] })],
    ["global", ownerKey("app-server-migrated-pinned-thread-ids-by-host"), json({
      local: [selected, kept], "ssh:remote": [selected, remoteOnly]
    })],
    ["global", "thread-workspace-root-hints", json({ [selected]: "/legacy", [remoteOnly]: "/legacy-remote", [kept]: "/legacy-kept" })],
    ["global", "theme", json("dark")],
    ["global", "custom-thread-ids", json([selected])],
    ["global", ownerKey("pinned-thread-ids"), json([selected])],
    ...atomRows()
  ];
}

const orphan = "44444444-4444-4444-8444-444444444444";
const ownerScope = `electron-owner-atoms:${owner}`;
const tuple = (...items: string[]): string => json(items);
const linkedProject = `linked:${tuple(orphan, "user-fixture", "g-p-fixture")}`;
const recent = (hostId: string, threadId: string, file: string) => ({ hostId, threadId, path: file, updatedAt: 1 });
// visualization-state-v3 的值依實機格式：{ [path]: { hostId, threadId, path, state } }。
const visual = (hostId: string, threadId: string) => ({ "/v": { hostId, threadId, path: "/v", state: { zoom: 1 } } });
const remoteClient = `thread-client-id-v1:ssh%3Aremote%3A${selected}`;
const remoteVisual = `visualization-state-v3:${tuple("ssh:remote", selected)}`;

// atom 與 electron-owner-atoms:<owner> scope 的合成資料，涵蓋每條規則與刻意不處理的鍵。
function atomRows(): Row[] {
  return [
    ["atom", "thread-descriptions-v1", json({ [selected]: "d1", [kept]: "d2", [remoteOnly]: "d3" })],
    ["atom", `thread-client-id-v1:local%3A${selected}`, json("client-new-thread:c-selected")],
    ["atom", `thread-client-id-v1:local%3A${kept}`, json("client-new-thread:c-kept")],
    ["atom", remoteClient, json("client-new-thread:c-remote")],
    ["atom", `thread-reference-capability:${selected}`, "true"],
    ["atom", `thread-reference-capability:${kept}`, "false"],
    ["atom", `codex-writing-block-deleted-thread-v1:${selected}`, "true"],
    ["atom", `thread-workspace-state-v1:${selected}`, json({ open: true })],
    ["atom", `thread-workspace-state-v1:${remoteOnly}`, json({ open: false })],
    ["atom", `visualization-state-v3:${tuple("local", selected)}`, json(visual("local", selected))],
    ["atom", remoteVisual, json(visual("ssh:remote", selected))],
    ["atom", `sites-feedback-tags-v1:${selected}`, json({ tags: ["a"] })],
    ["atom", "heartbeat-thread-permissions-by-id", json({ [selected]: { allow: true }, [kept]: { allow: false } })],
    ["atom", "thread-user-activity-times-v1", json({
      [tuple("local", selected)]: 1, [tuple("ssh:remote", selected)]: 2, [tuple("local:device", kept)]: 3
    })],
    ["atom", "prompt-history", json({ global: ["shared prompt"], [selected]: ["p1"], [kept]: ["p2"], [remoteOnly]: ["p3"] })],
    ["atom", "client-thread-bindings-v1", json({ "client-new-thread:c-bound": selected, "local-chatgpt:c-chat": kept })],
    ["atom", "recent-workspace-files-v3", json({
      [tuple("local", `local:${selected}`, "/a")]: recent("local", `local:${selected}`, "/a"),
      [tuple("local", "client-new-thread:c-selected", "/b")]: recent("local", "client-new-thread:c-selected", "/b"),
      [tuple("local", "client-new-thread:c-bound", "/c")]: recent("local", "client-new-thread:c-bound", "/c"),
      [tuple("local", "client-new-thread:c-kept", "/d")]: recent("local", "client-new-thread:c-kept", "/d"),
      [tuple("ssh:remote", `local:${selected}`, "/e")]: recent("ssh:remote", `local:${selected}`, "/e"),
      [tuple("local", `local:${kept}`, "/f")]: recent("local", `local:${kept}`, "/f")
    })],
    ["atom", "pull-request-attachment-records-v3", json([
      { conversationId: selected, hostId: "local", url: "https://example.invalid/1" },
      { conversationId: selected, hostId: "ssh:remote" }, { conversationId: kept, hostId: "local" }
    ])],
    ["atom", "pull-request-attachment-backfill-completed-v1", json([
      { conversationId: selected, hostId: "local" }, { conversationId: kept, hostId: "local" }
    ])],
    // 刻意不處理的鍵與未知鍵。
    ["atom", "app-server-pinned-thread-order-v1", json([selected])],
    ["atom", "composer-prompt-drafts-v2", json({ [selected]: "draft" })],
    ["atom", "chatgpt-conversation-cache", json([selected])],
    ["atom", "codex-rate-limit-reset-history", json([])],
    ["atom", "pinned-thread-ids", json([selected])],
    [ownerScope, "prompt-history", json({ global: ["owner prompt"], [selected]: ["x"], [kept]: ["y"] })],
    [ownerScope, `thread-client-id-v1:local%3A${selected}`, json("client-new-thread:c-owner")],
    [ownerScope, "recent-workspace-files-v3", json({
      [tuple("local", "client-new-thread:c-owner", "/o")]: recent("local", "client-new-thread:c-owner", "/o"),
      [tuple("local", "client-new-thread:c-selected", "/p")]: recent("local", "client-new-thread:c-selected", "/p")
    })],
    [ownerScope, "draft-thread-identities-v1", json({ [selected]: "draft" })],
    [`electron-owner-atoms:${"cd".repeat(32)}`, "thread-descriptions-v1", json({ [orphan]: "other owner" })],
    ["electron-owner-atoms:not-an-owner", "prompt-history", json({ [selected]: ["z"] })],
    ["preferences", "thread-descriptions-v1", json({ [selected]: "unknown scope" })]
  ];
}

// 每個已知鍵都同時參照本機的 selected 與遠端歸屬的 remoteOnly。
function remoteRows(): Row[] {
  const pair = [selected, remoteOnly];
  const paths = { [selected]: "/fixture/local", [remoteOnly]: "/fixture/remote" };
  return [
    ["atom", "thread-descriptions-v1", json({ [selected]: "d1", [remoteOnly]: "d2" })],
    ["atom", "prompt-history", json({ global: [], [selected]: ["p1"], [remoteOnly]: ["p2"] })],
    ["atom", `thread-workspace-state-v1:${remoteOnly}`, json({ open: true })],
    ["atom", `thread-client-id-v1:local%3A${remoteOnly}`, json("client-new-thread:c-remote")],
    ["atom", "recent-workspace-files-v3", json({
      [tuple("local", `local:${selected}`, "/a")]: recent("local", `local:${selected}`, "/a"),
      [tuple("local", "client-new-thread:c-remote", "/b")]: recent("local", "client-new-thread:c-remote", "/b"),
      [tuple("local", `local:${remoteOnly}`, "/c")]: recent("local", `local:${remoteOnly}`, "/c")
    })],
    ["atom", "pull-request-attachment-records-v3", json([
      { conversationId: selected, hostId: "local" }, { conversationId: remoteOnly, hostId: "local" }
    ])],
    [ownerScope, "thread-descriptions-v1", json({ [selected]: "d1", [remoteOnly]: "d2" })],
    ["global", "pinned-thread-ids", json(pair)],
    ["global", "projectless-thread-ids", json(pair)],
    ["global", "thread-project-assignments", json({
      [selected]: { projectKind: "local", projectId: "project-a" }, [remoteOnly]: { projectKind: "local", projectId: "project-b" }
    })],
    ["global", "thread-project-membership-host-ids", json({ [selected]: "local", [remoteOnly]: "ssh:remote" })],
    ["global", "sidebar-project-thread-orders", json({ "project-a": { threadIds: pair, sortKey: "manual" } })],
    ["global", "electron-thread-read-state-v1", json({ version: 1, unreadByIdentity: { [owner]: { local: pair } } })],
    ["global", ownerKey("thread-projectless-output-directories"), json(paths)],
    ["global", ownerKey("thread-workspace-root-hints"), json(paths)],
    ["global", ownerKey("thread-writable-roots"), json({ [selected]: ["/fixture/local"], [remoteOnly]: ["/fixture/remote"] })],
    ["global", ownerKey("app-server-migrated-pinned-thread-ids-by-host"), json({ local: pair })],
    ["global", "thread-workspace-root-hints", json(paths)]
  ];
}

const relaxedSchema = "CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value, PRIMARY KEY (scope, key)) WITHOUT ROWID;";

function createSettings(file: string, rows: Row[], schema = `CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL,
  value TEXT NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID;`): void {
  const database = new DatabaseSync(file);
  try {
    database.exec(`PRAGMA journal_mode = DELETE; ${schema} PRAGMA user_version = 1;`);
    const insert = database.prepare("INSERT INTO settings VALUES (?, ?, ?)");
    for (const row of rows) insert.run(...row);
  } finally { database.close(); }
}

function readSettings(file: string): Map<string, string> {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    return new Map(database.prepare("SELECT scope, key, value FROM settings").all()
      .map((row) => [`${String(row.scope)}|${String(row.key)}`, String(row.value)]));
  } finally { database.close(); }
}

// 以十六進位比對保留列，確認逐位元不變。
function rawRows(file: string, where: string): unknown[] {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    return database.prepare(`SELECT scope, key, typeof(value) AS type, hex(value) AS value FROM settings WHERE ${where} ORDER BY scope, key`).all();
  } finally { database.close(); }
}

async function fixture() {
  const home = await fs.realpath(await fixtureTemp(path.join(tmpdir(), "ai-cleaner-codex-global-db-")));
  homes.push(home);
  const root = path.join(home, ".codex");
  const paths = getCodexMetadataPaths(home);
  await fs.mkdir(path.join(root, "sessions"), { recursive: true });
  let moved = 0;
  const trash = async (files: string[]) => {
    const target = path.join(home, "fixture-trash");
    await fs.mkdir(target, { recursive: true });
    for (const source of files) await fs.rename(source, path.join(target, String(moved++)));
  };
  return { home, root, paths, database: paths.globalStateDatabase!, trash };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function writeConversations(item: Fixture, ids: string[]): Promise<ConversationRecord[]> {
  const state = new DatabaseSync(item.paths.stateDatabase);
  state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)");
  const conversations: ConversationRecord[] = [];
  for (const id of [...ids, kept]) {
    const file = path.join(item.root, "sessions", `${id}.jsonl`);
    await fs.writeFile(file, JSON.stringify({ type: "session_meta", payload: { id } }) + "\n");
    state.prepare("INSERT INTO threads VALUES (?, ?)").run(id, file);
    if (id === kept) continue;
    conversations.push({
      key: `codex:${id}`, providerId: "codex", providerName: "Codex", id, title: id, sizeBytes: 1,
      dataPaths: [file], guardPaths: [item.paths.stateDatabase], warnings: [],
      deleteStrategy: { kind: "local", metadata: { kind: "codex", ...item.paths } }
    });
  }
  state.close();
  await fs.writeFile(item.paths.sessionIndex, [...ids, kept].map((id) => JSON.stringify({ id })).join("\n") + "\n");
  return conversations;
}

// 全域狀態（資料庫與舊 JSON）、state 資料庫、session index 與 rollout 的位元組快照。
async function snapshot(item: Fixture): Promise<Map<string, string>> {
  const sessions = path.join(item.root, "sessions");
  const files = [item.database, ...item.paths.globalStateFiles!, item.paths.stateDatabase, item.paths.sessionIndex,
    ...(await fs.readdir(sessions)).map((name) => path.join(sessions, name))];
  const existing = (await Promise.all(files.map(async (file) => await fs.stat(file).then(() => file, () => undefined))))
    .filter((file): file is string => file !== undefined);
  return new Map(await Promise.all(existing.map(async (file) => [file, (await fs.readFile(file)).toString("hex")] as const)));
}

function deleteOptions(item: Fixture, options: Partial<DeleteConversationOptions> = {}): DeleteConversationOptions {
  return { home: item.home, trash: item.trash, checkOpenPaths: closed, ...options };
}

// 走實際刪除流程，確認回報失敗且任何對話資料都未被搬移或改寫。
async function expectRefused(
  item: Fixture,
  conversations: ConversationRecord[],
  message: RegExp,
  options: Partial<DeleteConversationOptions> = {}
): Promise<void> {
  const before = await snapshot(item);
  const result = await deleteConversations(conversations, deleteOptions(item, options));
  expect(result.deleted).toEqual([]);
  expect(result.failures).toHaveLength(conversations.length);
  for (const failure of result.failures) expect(failure.error.message).toMatch(message);
  expect(await snapshot(item)).toEqual(before);
  await expect(fs.stat(path.join(item.home, "fixture-trash"))).rejects.toMatchObject({ code: "ENOENT" });
}

// remoteRows 經選取刪除或整批清除後的期望值：只移除 selected，remoteOnly 的每個項目都保留。
function remoteExpected(): Map<string, unknown> {
  const remotePath = { [remoteOnly]: "/fixture/remote" };
  return new Map<string, unknown>([
    ["atom|thread-descriptions-v1", { [remoteOnly]: "d2" }],
    ["atom|prompt-history", { global: [], [remoteOnly]: ["p2"] }],
    ["atom|recent-workspace-files-v3", {
      [tuple("local", "client-new-thread:c-remote", "/b")]: recent("local", "client-new-thread:c-remote", "/b"),
      [tuple("local", `local:${remoteOnly}`, "/c")]: recent("local", `local:${remoteOnly}`, "/c")
    }],
    ["atom|pull-request-attachment-records-v3", [{ conversationId: remoteOnly, hostId: "local" }]],
    [`${ownerScope}|thread-descriptions-v1`, { [remoteOnly]: "d2" }],
    ["global|pinned-thread-ids", [remoteOnly]],
    ["global|projectless-thread-ids", [remoteOnly]],
    ["global|thread-project-assignments", { [remoteOnly]: { projectKind: "local", projectId: "project-b" } }],
    ["global|thread-project-membership-host-ids", { [remoteOnly]: "ssh:remote" }],
    ["global|sidebar-project-thread-orders", { "project-a": { threadIds: [remoteOnly], sortKey: "manual" } }],
    ["global|electron-thread-read-state-v1", { version: 1, unreadByIdentity: { [owner]: { local: [remoteOnly] } } }],
    [`global|${ownerKey("thread-projectless-output-directories")}`, remotePath],
    [`global|${ownerKey("thread-workspace-root-hints")}`, remotePath],
    [`global|${ownerKey("thread-writable-roots")}`, { [remoteOnly]: ["/fixture/remote"] }],
    [`global|${ownerKey("app-server-migrated-pinned-thread-ids-by-host")}`, { local: [remoteOnly] }],
    ["global|thread-workspace-root-hints", remotePath]
  ]);
}

// 鍵名帶 remoteOnly 的列原樣保留；其餘列逐鍵、逐項等於期望值。
function expectRemoteRetained(file: string): void {
  const settings = readSettings(file);
  const expected = remoteExpected();
  for (const [scope, key, original] of remoteRows()) {
    const name = `${scope}|${key}`;
    const value = settings.get(name);
    if (key.includes(remoteOnly)) {
      expect(value, name).toBe(original);
      continue;
    }
    expect(expected.has(name), name).toBe(true);
    expect(JSON.parse(value!), name).toEqual(expected.get(name));
  }
  // 經 client 對應的遠端項目與 local:<遠端 ID> 項目各自保留。
  const files = JSON.parse(settings.get("atom|recent-workspace-files-v3")!) as Record<string, unknown>;
  expect(files[tuple("local", "client-new-thread:c-remote", "/b")]).toEqual(recent("local", "client-new-thread:c-remote", "/b"));
  expect(files[tuple("local", `local:${remoteOnly}`, "/c")]).toEqual(recent("local", `local:${remoteOnly}`, "/c"));
}

// 兩種流程都不應變動的列：未知 scope、其他 owner、未知鍵、刻意不處理的鍵與遠端 host 的列。
const untouched = `scope NOT IN ('global', 'atom', '${ownerScope}') OR ` +
  `(scope = 'global' AND key IN ('theme', 'custom-thread-ids', 'queued-follow-ups', '${ownerKey("pinned-thread-ids")}')) OR ` +
  "(scope = 'atom' AND key IN ('app-server-pinned-thread-order-v1', 'composer-prompt-drafts-v2', 'chatgpt-conversation-cache', " +
  `'codex-rate-limit-reset-history', 'pinned-thread-ids', '${remoteClient}', 'thread-workspace-state-v1:${remoteOnly}', ` +
  `'${remoteVisual}')) OR (scope = '${ownerScope}' AND key = 'draft-thread-identities-v1')`;

const deletedRows = [
  `thread-client-id-v1:local%3A${selected}`, `thread-reference-capability:${selected}`,
  `codex-writing-block-deleted-thread-v1:${selected}`, `thread-workspace-state-v1:${selected}`,
  `visualization-state-v3:${tuple("local", selected)}`, `sites-feedback-tags-v1:${selected}`
];

describe("Codex global state SQLite", () => {
  it("removes only selected local thread references from every known key during selected deletion", async () => {
    const item = await fixture();
    createSettings(item.database, globalRows());
    const conversations = await writeConversations(item, [selected, remoteOnly]);
    const before = rawRows(item.database, untouched);
    const count = readSettings(item.database).size;

    const result = await deleteConversations(conversations, deleteOptions(item));

    expect(result.failures).toEqual([]);
    expect(result.deleted).toHaveLength(2);
    const after = readSettings(item.database);
    expect(after.size).toBe(count - deletedRows.length - 1);
    expect(rawRows(item.database, untouched)).toEqual(before);
    const value = (key: string, scope = "global"): unknown => JSON.parse(after.get(`${scope}|${key}`)!);
    expect(after.get("global|pinned-thread-ids")).toBe(JSON.stringify([kept]));
    for (const key of deletedRows) expect(after.has(`atom|${key}`), key).toBe(false);
    expect(after.has(`${ownerScope}|thread-client-id-v1:local%3A${selected}`)).toBe(false);
    for (const key of [`thread-client-id-v1:local%3A${kept}`, `thread-reference-capability:${kept}`]) {
      expect(after.has(`atom|${key}`), key).toBe(true);
    }
    expect(value("thread-descriptions-v1", "atom")).toEqual({ [kept]: "d2", [remoteOnly]: "d3" });
    expect(value("heartbeat-thread-permissions-by-id", "atom")).toEqual({ [kept]: { allow: false } });
    expect(value("thread-user-activity-times-v1", "atom")).toEqual({ [tuple("ssh:remote", selected)]: 2, [tuple("local:device", kept)]: 3 });
    // 選取刪除不動共用的 global prompt 歷史。
    expect(value("prompt-history", "atom")).toEqual({ global: ["shared prompt"], [kept]: ["p2"], [remoteOnly]: ["p3"] });
    expect(value("client-thread-bindings-v1", "atom")).toEqual({ "local-chatgpt:c-chat": kept });
    expect(value("recent-workspace-files-v3", "atom")).toEqual({
      [tuple("local", "client-new-thread:c-kept", "/d")]: recent("local", "client-new-thread:c-kept", "/d"),
      [tuple("ssh:remote", `local:${selected}`, "/e")]: recent("ssh:remote", `local:${selected}`, "/e"),
      [tuple("local", `local:${kept}`, "/f")]: recent("local", `local:${kept}`, "/f")
    });
    expect(value("pull-request-attachment-records-v3", "atom")).toEqual([
      { conversationId: selected, hostId: "ssh:remote" }, { conversationId: kept, hostId: "local" }
    ]);
    expect(value("pull-request-attachment-backfill-completed-v1", "atom")).toEqual([{ conversationId: kept, hostId: "local" }]);
    expect(value("prompt-history", ownerScope)).toEqual({ global: ["owner prompt"], [kept]: ["y"] });
    // client 參照只在同一 scope 內解析：c-selected 屬於 atom scope，owner scope 的 /p 保留。
    expect(value("recent-workspace-files-v3", ownerScope)).toEqual({
      [tuple("local", "client-new-thread:c-selected", "/p")]: recent("local", "client-new-thread:c-selected", "/p")
    });
    // remoteOnly 的 membership 為遠端 host，所有鍵都保留其參照。
    expect(value("projectless-thread-ids")).toEqual([kept, remoteOnly]);
    expect(value("thread-project-assignments")).toEqual({ [kept]: { projectKind: "local", projectId: selected } });
    expect(value("thread-project-membership-host-ids")).toEqual({ [remoteOnly]: "ssh:remote", [kept]: "local:device" });
    expect(value("sidebar-project-thread-orders")).toEqual({
      "project-a": { threadIds: [kept], sortKey: "manual" },
      "project-b": { threadIds: [kept], sortKey: "recent" }
    });
    expect(value("electron-thread-read-state-v1")).toEqual({
      version: 1,
      unreadByIdentity: { [owner]: { local: [kept], "local:device": [remoteOnly], "ssh:remote": [selected] } }
    });
    expect(value(ownerKey("thread-projectless-output-directories"))).toEqual({ [kept]: "/fixture/b" });
    expect(value(ownerKey("thread-workspace-root-hints"))).toEqual({ [kept]: "/fixture/w2" });
    expect(value(ownerKey("thread-writable-roots"))).toEqual({ [kept]: ["/fixture/r2", "/fixture/r3"] });
    expect(value(ownerKey("app-server-migrated-pinned-thread-ids-by-host"))).toEqual({
      local: [kept], "ssh:remote": [selected, remoteOnly]
    });
    expect(value("thread-workspace-root-hints")).toEqual({ [remoteOnly]: "/legacy-remote", [kept]: "/legacy-kept" });
    await expect(fs.stat(`${item.database}-journal`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains every reference to a selected thread whose membership is a remote host during selected deletion", async () => {
    const item = await fixture();
    createSettings(item.database, remoteRows());
    const conversations = await writeConversations(item, [selected, remoteOnly]);
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    expect(result.deleted).toHaveLength(2);
    expectRemoteRetained(item.database);
    expect(JSON.parse(readSettings(item.database).get("global|thread-project-membership-host-ids")!))
      .toEqual({ [remoteOnly]: "ssh:remote" });
  });

  it("retains every reference to a remote-membership thread during full cleanup", async () => {
    const item = await fixture();
    createSettings(item.database, remoteRows());
    await writeConversations(item, [selected, remoteOnly]);
    const result = await (await prepareClean(["codex"], { home: item.home, trash: item.trash, checkOpenPaths: closed })).execute();
    expect(result.failures).toEqual([]);
    expectRemoteRetained(item.database);
  });

  it.each(["full", "selected"])("handles manual linked sidebar orders during %s cleanup", async (mode) => {
    const item = await fixture();
    const key = "sidebar-project-thread-orders";
    const local = (id: string) => `codex:thread:local:${id}`;
    const cloud = `chatgpt:conversation:${selected}`;
    const remote = `codex:thread:ssh:remote:${selected}`;
    const orders = {
      [linkedProject]: { threadIds: [cloud, local(selected), remote, local(kept), local(remoteOnly)], layout: "custom" },
      "chatgpt:g-p-fixture": { threadIds: [selected, kept] },
      "project-a": { threadIds: [selected, remoteOnly], sortKey: "manual" }
    };
    createSettings(item.database, [
      ["global", key, json(orders)],
      ["global", "thread-project-membership-host-ids", json({ [remoteOnly]: "ssh:remote" })]
    ]);
    const conversations = await writeConversations(item, [selected, remoteOnly]);
    const legacy = item.paths.globalStateFiles![0]!;
    await fs.writeFile(legacy, json({ [key]: orders }));
    const result = mode === "full" ? await fullClean(item) : await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    const retained = mode === "full" ? [cloud, remote, local(remoteOnly)] : [cloud, remote, local(kept), local(remoteOnly)];
    const expected = {
      [linkedProject]: { threadIds: retained, layout: "custom" },
      "chatgpt:g-p-fixture": { threadIds: [selected, kept] },
      "project-a": { threadIds: [remoteOnly], sortKey: "manual" }
    };
    expect(readSettings(item.database).get(`global|${key}`)).toBe(json(expected));
    expect(await fs.readFile(legacy, "utf8")).toBe(json({ [key]: expected }));
  });

  it.each([null, { sortKey: 1, threadIds: [selected] }, { sortKey: "manual", threadIds: [selected, 1] }])(
    "rejects malformed sidebar orders without exposing linked project identifiers or changing data (%j)", async (order) => {
      const item = await fixture();
      createSettings(item.database, [["global", "sidebar-project-thread-orders", json({ [linkedProject]: order })]]);
      const conversations = await writeConversations(item, [selected]);
      await expectRefused(item, conversations, /sidebar-project-thread-orders(?!.*(?:linked:|user-fixture|g-p-fixture))/);
    }
  );

  it.each([
    ["sidebar-project-thread-orders", json({ "project-a": [selected] })],
    ["sidebar-project-thread-orders", json({ "project-a": { threadIds: [selected] } })],
    ["sidebar-project-thread-orders", json({ "linked:[]": { threadIds: [] } })],
    ["sidebar-project-thread-orders", json({ "chatgpt:": { threadIds: [] } })],
    ["sidebar-project-thread-orders", json({ "chatgpt:g-p-fixture": { threadIds: [null] } })],
    ["electron-thread-read-state-v1", json({ local: { [selected]: true } })],
    ["electron-thread-read-state-v1", json({ version: 1, unreadByIdentity: { [owner]: { local: { [selected]: true } } } })],
    ["thread-project-assignments", json({ [selected]: "project-a" })],
    ["thread-project-membership-host-ids", json({ [selected]: ["local"] })],
    ["pinned-thread-ids", json({ [selected]: true })],
    ["queued-follow-ups", json([{ threadId: selected, text: "keep until format is supported" }])],
    [ownerKey("thread-workspace-root-hints"), json({ [selected]: { root: "/fixture" } })],
    [ownerKey("app-server-migrated-pinned-thread-ids-by-host"), json({ "ssh:remote": [{ id: selected }] })],
    ["electron-owner-value:thread-writable-roots:not-an-owner", json({})],
    ["pinned-thread-ids", "[not json"]
  ])("rejects an unrecognised %s value without altering any data", async (key, value) => {
    const item = await fixture();
    createSettings(item.database, [...globalRows().filter(([scope, name]) => !(scope === "global" && name === key)),
      ["global", key, value]]);
    const conversations = await writeConversations(item, [selected]);
    await expectRefused(item, conversations, /Unrecognized Codex global state field/);
  });

  it.each([
    ["CREATE TABLE preferences (scope TEXT, key TEXT, value TEXT);", /missing required table settings/],
    ["CREATE TABLE settings (scope TEXT, key TEXT);", /settings is missing required column value/]
  ])("rejects an unrecognised database schema without altering any data: %s", async (schema, message) => {
    const item = await fixture();
    const database = new DatabaseSync(item.database);
    database.exec(schema);
    database.close();
    const conversations = await writeConversations(item, [selected]);
    await expectRefused(item, conversations, message);
  });

  it.each([
    ["UPDATE settings SET value = '\"light\"' WHERE scope = 'global' AND key = 'theme'", /Unselected data in settings changed/],
    ["INSERT INTO settings VALUES ('atom', 'side-effect', '1')", /Unselected data in settings changed/],
    ["DELETE FROM settings WHERE scope = 'atom' AND key = 'pinned-thread-ids'", /Unselected data in settings changed/]
  ])("rolls back when a rewrite side effect touches other rows: %s", async (effect, message) => {
    const item = await fixture();
    createSettings(item.database, globalRows());
    const database = new DatabaseSync(item.database);
    database.exec(`CREATE TRIGGER side_effect AFTER UPDATE ON settings WHEN NEW.key = 'pinned-thread-ids'
      BEGIN ${effect}; END`);
    database.close();
    const conversations = await writeConversations(item, [selected]);
    await expectRefused(item, conversations, message);
  });

  it("rolls back a side effect that appears only during the staged write", async () => {
    const item = await fixture();
    createSettings(item.database, globalRows());
    const conversations = await writeConversations(item, [selected]);
    const original = await fs.readFile(item.database);
    const index = await fs.readFile(item.paths.sessionIndex);
    const prepare = DatabaseSync.prototype.prepare;
    let calls = 0;
    // 預演時正常執行；正式寫入的 UPDATE 前插入副作用，必須整筆 rollback。
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith("UPDATE settings SET value") && ++calls === 2) {
        this.exec("UPDATE settings SET value = '\"light\"' WHERE scope = 'global' AND key = 'theme'");
      }
      return prepare.call(this, sql);
    });
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(calls).toBe(2);
    expect(result.deleted).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.error.message).toMatch(/Unselected data in settings changed/);
    expect(result.failures[0]?.metadataChanged).not.toBe(true);
    expect((await fs.readFile(item.database)).equals(original)).toBe(true);
    expect((await fs.readFile(item.paths.sessionIndex)).equals(index)).toBe(true);
  });

  it.each([
    ["a non-compact array", "pinned-thread-ids", `[ "${selected}", "${kept}" ]`],
    ["an integer beyond 2^53", "thread-project-assignments",
      `{"${selected}":{"projectKind":"local","projectId":"project-a","rank":12345678901234567890}}`]
  ])("refuses to rewrite %s that cannot be serialised back exactly", async (_label, key, value) => {
    const item = await fixture();
    createSettings(item.database, [...globalRows().filter(([scope, name]) => !(scope === "global" && name === key)),
      ["global", key, value]]);
    const conversations = await writeConversations(item, [selected]);
    await expectRefused(item, conversations, new RegExp(`Unrecognized Codex global state field ${key}\\.`));
  });

  it("keeps non-compact and large-integer rows that do not need rewriting", async () => {
    const item = await fixture();
    const large = `{"${kept}":{"projectKind":"local","projectId":"project-a","rank":12345678901234567890}}`;
    createSettings(item.database, [
      ["global", "pinned-thread-ids", json([selected, kept])],
      ["global", "projectless-thread-ids", `[ "${kept}" ]`],
      ["global", "thread-project-assignments", large]
    ]);
    const conversations = await writeConversations(item, [selected]);
    const before = rawRows(item.database, "key <> 'pinned-thread-ids'");
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    expect(rawRows(item.database, "key <> 'pinned-thread-ids'")).toEqual(before);
    expect(readSettings(item.database).get("global|pinned-thread-ids")).toBe(json([kept]));
  });

  it.each([
    ["global", "pinned-thread-ids", "INTEGER", 7],
    ["global", "pinned-thread-ids", "BLOB", new Uint8Array(Buffer.from(json([selected])))],
    ["atom", "prompt-history", "INTEGER", 7],
    [ownerScope, `thread-reference-capability:${selected}`, "BLOB", new Uint8Array(Buffer.from("true"))]
  ])("rejects %s/%s stored as %s", async (scope, key, _type, value) => {
    const item = await fixture();
    createSettings(item.database, [[scope, key, value]], relaxedSchema);
    const conversations = await writeConversations(item, [selected]);
    await expectRefused(item, conversations, new RegExp(`Unrecognized Codex global state field ${key.replace(/[[\]]/g, "\\$&")}`));
  });

  it.each<[string, string, string]>([
    ["atom", `thread-client-id-v1:${selected}`, json("client-new-thread:c")],
    ["atom", "thread-client-id-v1:%E0%A4%A", json("client-new-thread:c")],
    ["atom", `thread-client-id-v1:local%3A${selected}`, json(1)],
    ["atom", `thread-reference-capability:${selected}`, json("yes")],
    ["atom", "thread-reference-capability:", "true"],
    ["atom", `codex-writing-block-deleted-thread-v1:${selected}`, json(1)],
    ["atom", `thread-workspace-state-v1:${selected}`, json([])],
    ["atom", `visualization-state-v3:${json(["local"])}`, json({})],
    ["atom", `visualization-state-v3:${json(["local", 1])}`, json({})],
    ["atom", "visualization-state-v3:not-json", json({})],
    ["atom", `visualization-state-v3:${tuple("local", selected)}`, json("state")],
    ["atom", `sites-feedback-tags-v1:${selected}`, "null"],
    ["atom", "thread-descriptions-v1", json({ [selected]: 1 })],
    ["atom", "heartbeat-thread-permissions-by-id", json({ [selected]: "allow" })],
    ["atom", "thread-user-activity-times-v1", json({ [selected]: 1 })],
    ["atom", "thread-user-activity-times-v1", json({ [tuple("local", selected)]: "1" })],
    ["atom", "prompt-history", json([])],
    ["atom", "prompt-history", json({ global: "shared" })],
    ["atom", "client-thread-bindings-v1", json({ "client-new-thread:c": 1 })],
    ["atom", "recent-workspace-files-v3", json({ [tuple("local", `local:${selected}`)]: recent("local", `local:${selected}`, "/a") })],
    ["atom", "recent-workspace-files-v3", json({ [tuple("local", `local:${selected}`, "/a")]: { hostId: "local", threadId: selected } })],
    ["atom", "pull-request-attachment-records-v3", json([{ conversationId: selected }])],
    ["atom", "pull-request-attachment-records-v3", json({})],
    ["atom", "pull-request-attachment-backfill-completed-v1", json(["x"])],
    [ownerScope, "prompt-history", json({ [selected]: "x" })]
  ])("rejects an unrecognised %s/%s atom without altering any data", async (scope, key, value) => {
    const item = await fixture();
    createSettings(item.database, [...globalRows().filter(([rowScope, name]) => !(rowScope === scope && name === key)),
      [scope, key, value]]);
    const conversations = await writeConversations(item, [selected]);
    await expectRefused(item, conversations, /Unrecognized Codex global state field/);
  });

  it("refuses ambiguous JSON in a settings row even when removing the entire row", async () => {
    const item = await fixture();
    createSettings(item.database, [
      ["atom", `thread-workspace-state-v1:${selected}`, '{"open":true,"\\u006fpen":false}']
    ]);
    const conversations = await writeConversations(item, [selected]);
    await expectRefused(item, conversations, /duplicate keys/i);
  });

  it("rejects ambiguous host evidence even if the setting would not otherwise be rewritten", async () => {
    const item = await fixture();
    const raw = `{"${kept}":"ssh:remote","${kept}":"local"}`;
    createSettings(item.database, [["global", "thread-project-membership-host-ids", raw]]);
    const conversations = await writeConversations(item, [selected]);
    await expectRefused(item, conversations, /duplicate keys/i);
  });

  it("leaves opaque settings with 64-bit integers untouched while updating a known key", async () => {
    const item = await fixture();
    createSettings(item.database, [["global", "pinned-thread-ids", json([selected, kept])]],
      "CREATE TABLE settings(scope TEXT, key TEXT, value);");
    const database = new DatabaseSync(item.database);
    try { database.exec("INSERT INTO settings VALUES('other', 'opaque', 9223372036854775807)"); }
    finally { database.close(); }
    const conversations = await writeConversations(item, [selected]);
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    const remaining = new DatabaseSync(item.database, { readOnly: true });
    try {
      const query = remaining.prepare("SELECT value FROM settings ORDER BY scope");
      query.setReadBigInts(true);
      expect(query.all()).toEqual([{ value: json([kept]) }, { value: 9223372036854775807n }]);
    } finally { remaining.close(); }
  });

  it("derives the selection from the validated settings and rereads them inside the transaction", async () => {
    const item = await fixture();
    createSettings(item.database, [["global", "pinned-thread-ids", json([selected, kept])]]);
    const conversations = await writeConversations(item, [selected]);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    const result = await deleteConversations(conversations, deleteOptions(item, { dryRun: true }));
    expect(result.failures).toEqual([]);
    expect(prepare.mock.calls.filter(([sql]) => sql === "SELECT scope, key, value FROM settings")).toHaveLength(2);
    expect(readSettings(item.database).get("global|pinned-thread-ids")).toBe(json([selected, kept]));
  });

  it("rejects a duplicated atom key within one scope", async () => {
    const item = await fixture();
    createSettings(item.database, [
      ["atom", "prompt-history", json({ global: [] })],
      ["atom", "prompt-history", json({ global: [], [selected]: ["x"] })],
      [ownerScope, "prompt-history", json({ global: [] })]
    ], "CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL);");
    const conversations = await writeConversations(item, [selected]);
    await expectRefused(item, conversations, /Duplicate Codex global state field prompt-history/);
  });

  it("applies atom rules to legacy JSON atom objects and excludes remote membership from the database", async () => {
    const item = await fixture();
    createSettings(item.database, [["global", "thread-project-membership-host-ids", json({ [selected]: "local", [remoteOnly]: "ssh:remote" })]]);
    const conversations = await writeConversations(item, [selected, remoteOnly]);
    const [legacy, backup] = item.paths.globalStateFiles!;
    const state = {
      "pinned-thread-ids": [selected, remoteOnly, kept],
      [ownerScope]: {
        "thread-descriptions-v1": { [selected]: "a", [remoteOnly]: "b", [kept]: "c" },
        [`thread-reference-capability:${selected}`]: true,
        [`thread-reference-capability:${remoteOnly}`]: true,
        "prompt-history": { global: ["g"], [selected]: ["x"] }
      },
      "electron-persisted-atom-state": {
        [`thread-client-id-v1:local%3A${selected}`]: "client-new-thread:c1",
        "recent-workspace-files-v3": {
          [tuple("local", "client-new-thread:c1", "/a")]: recent("local", "client-new-thread:c1", "/a"),
          [tuple("local", `local:${remoteOnly}`, "/b")]: recent("local", `local:${remoteOnly}`, "/b")
        },
        "composer-prompt-drafts-v2": { [selected]: "draft" }
      },
      [`electron-owner-atoms:${"cd".repeat(32)}`]: { "thread-descriptions-v1": { [orphan]: "other" } },
      theme: "dark"
    };
    await fs.writeFile(legacy!, JSON.stringify(state));
    await fs.writeFile(backup!, JSON.stringify({ "electron-persisted-atom-state": { "thread-descriptions-v1": { [selected]: "a" } } }));

    const result = await deleteConversations(conversations, deleteOptions(item));

    expect(result.failures).toEqual([]);
    const text = await fs.readFile(legacy!, "utf8");
    // fixture 為緊湊格式，寫回維持緊湊。
    expect(text).toBe(JSON.stringify(JSON.parse(text)));
    expect(JSON.parse(text)).toEqual({
      "pinned-thread-ids": [remoteOnly, kept],
      [ownerScope]: {
        "thread-descriptions-v1": { [remoteOnly]: "b", [kept]: "c" },
        [`thread-reference-capability:${remoteOnly}`]: true,
        "prompt-history": { global: ["g"] }
      },
      "electron-persisted-atom-state": {
        "recent-workspace-files-v3": { [tuple("local", `local:${remoteOnly}`, "/b")]: recent("local", `local:${remoteOnly}`, "/b") },
        "composer-prompt-drafts-v2": { [selected]: "draft" }
      },
      [`electron-owner-atoms:${"cd".repeat(32)}`]: { "thread-descriptions-v1": { [orphan]: "other" } },
      theme: "dark"
    });
    expect(JSON.parse(await fs.readFile(backup!, "utf8"))).toEqual({ "electron-persisted-atom-state": { "thread-descriptions-v1": {} } });
  });

  it("removes every selected ID from legacy JSON when no database supplies membership", async () => {
    const item = await fixture();
    const conversations = await writeConversations(item, [selected, remoteOnly]);
    const legacy = item.paths.globalStateFiles![0]!;
    await fs.writeFile(legacy, JSON.stringify({
      "pinned-thread-ids": [selected, remoteOnly, kept],
      "electron-persisted-atom-state": { "thread-descriptions-v1": { [selected]: "a", [remoteOnly]: "b", [kept]: "c" } }
    }));
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    expect(JSON.parse(await fs.readFile(legacy, "utf8"))).toEqual({
      "pinned-thread-ids": [kept],
      "electron-persisted-atom-state": { "thread-descriptions-v1": { [kept]: "c" } }
    });
  });

  it.each([
    { "electron-persisted-atom-state": [] },
    { [ownerScope]: "atoms" },
    { "electron-persisted-atom-state": { "prompt-history": [] } },
    { [ownerScope]: { [`visualization-state-v3:${json(["local"])}`]: {} } },
    { [ownerScope]: { [`thread-reference-capability:${selected}`]: "yes" } }
  ])("rejects unrecognised legacy JSON atom storage without altering any data: %j", async (state) => {
    const item = await fixture();
    const conversations = await writeConversations(item, [selected]);
    await fs.writeFile(item.paths.globalStateFiles![0]!, JSON.stringify(state));
    await expectRefused(item, conversations, /Unrecognized Codex global state field/);
  });

  it("preserves an unknown BLOB value byte-for-byte while rewriting known keys", async () => {
    const item = await fixture();
    createSettings(item.database, [
      ["global", "pinned-thread-ids", json([selected, kept])],
      ["global", "binary-cache", new Uint8Array([0, 255, 1, 254])],
      ["atom", "binary-atom", new Uint8Array(Buffer.from(json([selected])))]
    ], relaxedSchema);
    const conversations = await writeConversations(item, [selected]);
    const before = rawRows(item.database, "key <> 'pinned-thread-ids'");
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    expect(rawRows(item.database, "key <> 'pinned-thread-ids'")).toEqual(before);
    expect(before).toEqual(expect.arrayContaining([expect.objectContaining({ key: "binary-cache", type: "blob", value: "00FF01FE" })]));
    expect(readSettings(item.database).get("global|pinned-thread-ids")).toBe(json([kept]));
  });

  it("checks the database and its sidecars for occupancy and refuses selected deletion while open", async () => {
    const item = await fixture();
    createSettings(item.database, globalRows());
    const conversations = await writeConversations(item, [selected]);
    const checked: string[] = [];
    const occupied = async (files: string[]) => {
      checked.push(...files);
      return { supported: true, openPaths: files.filter((file) => file === item.database) };
    };
    await expectRefused(item, conversations, /open Codex indexes/, { checkOpenPaths: occupied });
    expect(checked).toEqual(expect.arrayContaining([item.database, `${item.database}-wal`, `${item.database}-shm`, `${item.database}-journal`]));
  });

  it("checks the database and its sidecars for occupancy and refuses full cleanup while open", async () => {
    const item = await fixture();
    createSettings(item.database, globalRows());
    await writeConversations(item, [selected]);
    const before = await snapshot(item);
    const checked: string[] = [];
    const occupied = async (files: string[]) => {
      checked.push(...files);
      return { supported: true, openPaths: files.filter((file) => file === item.database) };
    };
    await expect(prepareClean(["codex"], { home: item.home, trash: item.trash, checkOpenPaths: occupied }))
      .rejects.toThrow(/Open files: .*\.codex-global-state\.sqlite/);
    expect(checked).toEqual(expect.arrayContaining([item.database, `${item.database}-wal`, `${item.database}-shm`, `${item.database}-journal`]));
    expect(await snapshot(item)).toEqual(before);
    await expect(fs.stat(path.join(item.home, "fixture-trash"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("previews selected deletion and full cleanup without changing the database", async () => {
    const item = await fixture();
    createSettings(item.database, globalRows());
    const conversations = await writeConversations(item, [selected]);
    const before = await snapshot(item);
    const result = await deleteConversations(conversations, deleteOptions(item, { dryRun: true }));
    expect(result.failures).toEqual([]);
    expect(result.previewed).toEqual(conversations);
    expect(await snapshot(item)).toEqual(before);
    const plan = await prepareClean(["codex"], { home: item.home, trash: item.trash, checkOpenPaths: closed });
    expect(plan.operations).toContain("Local Codex conversations metadata: .codex-global-state.sqlite");
    expect(await snapshot(item)).toEqual(before);
    await expect(fs.stat(path.join(item.home, "fixture-trash"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("clears local references during full cleanup and processes legacy JSON alongside the database", async () => {
    const item = await fixture();
    createSettings(item.database, globalRows());
    await writeConversations(item, [selected, remoteOnly]);
    const legacy = item.paths.globalStateFiles![0]!;
    await fs.writeFile(legacy, JSON.stringify({
      "pinned-thread-ids": [selected, remoteOnly, "remote-reference"], theme: "dark",
      "electron-persisted-atom-state": { "prompt-history": { global: ["legacy prompt"], [selected]: ["x"], [remoteOnly]: ["y"] } }
    }));
    const before = rawRows(item.database, untouched);

    const result = await (await prepareClean(["codex"], { home: item.home, trash: item.trash, checkOpenPaths: closed })).execute();

    expect(result.failures).toEqual([]);
    // 舊 JSON 也依資料庫 membership 保留 remoteOnly；整批清除清空共用 prompt 歷史。
    expect(JSON.parse(await fs.readFile(legacy, "utf8"))).toEqual({
      "pinned-thread-ids": [remoteOnly, "remote-reference"], theme: "dark",
      "electron-persisted-atom-state": { "prompt-history": { global: [], [remoteOnly]: ["y"] } }
    });
    expect(rawRows(item.database, untouched)).toEqual(before);
    const after = readSettings(item.database);
    const atom = (key: string, scope = "atom"): unknown => JSON.parse(after.get(`${scope}|${key}`)!);
    for (const key of [...deletedRows, `thread-client-id-v1:local%3A${kept}`, `thread-reference-capability:${kept}`]) {
      expect(after.has(`atom|${key}`), key).toBe(false);
    }
    expect(atom("thread-descriptions-v1")).toEqual({ [remoteOnly]: "d3" });
    expect(atom("heartbeat-thread-permissions-by-id")).toEqual({});
    expect(atom("thread-user-activity-times-v1")).toEqual({ [tuple("ssh:remote", selected)]: 2 });
    expect(atom("prompt-history")).toEqual({ global: [], [remoteOnly]: ["p3"] });
    expect(atom("client-thread-bindings-v1")).toEqual({});
    expect(atom("recent-workspace-files-v3")).toEqual({
      [tuple("ssh:remote", `local:${selected}`, "/e")]: recent("ssh:remote", `local:${selected}`, "/e")
    });
    expect(atom("pull-request-attachment-records-v3")).toEqual([{ conversationId: selected, hostId: "ssh:remote" }]);
    expect(atom("pull-request-attachment-backfill-completed-v1")).toEqual([]);
    expect(atom("prompt-history", ownerScope)).toEqual({ global: [] });
    // 整批清除涵蓋所有本機 thread（含 kept）；membership 為遠端的 remoteOnly 保留。
    expect(JSON.parse(after.get("global|pinned-thread-ids")!)).toEqual([]);
    expect(JSON.parse(after.get("global|projectless-thread-ids")!)).toEqual([remoteOnly]);
    expect(JSON.parse(after.get("global|thread-project-membership-host-ids")!)).toEqual({ [remoteOnly]: "ssh:remote" });
    expect(JSON.parse(after.get("global|electron-thread-read-state-v1")!)).toEqual({
      version: 1, unreadByIdentity: { [owner]: { local: [], "local:device": [remoteOnly], "ssh:remote": [selected] } }
    });
    expect(JSON.parse(after.get(`global|${ownerKey("app-server-migrated-pinned-thread-ids-by-host")}`)!)).toEqual({
      local: [], "ssh:remote": [selected, remoteOnly]
    });
    expect(JSON.parse(after.get("global|thread-workspace-root-hints")!)).toEqual({ [remoteOnly]: "/legacy-remote" });
  });

  it("processes legacy JSON and the database together during selected deletion", async () => {
    const item = await fixture();
    createSettings(item.database, globalRows());
    const conversations = await writeConversations(item, [selected]);
    const [legacy, backup] = item.paths.globalStateFiles!;
    await fs.writeFile(legacy!, JSON.stringify({ "pinned-thread-ids": [selected, kept] }));
    await fs.writeFile(backup!, JSON.stringify({ "projectless-thread-ids": [kept, selected] }));

    const result = await deleteConversations(conversations, deleteOptions(item));

    expect(result.failures).toEqual([]);
    expect(JSON.parse(await fs.readFile(legacy!, "utf8"))).toEqual({ "pinned-thread-ids": [kept] });
    expect(JSON.parse(await fs.readFile(backup!, "utf8"))).toEqual({ "projectless-thread-ids": [kept] });
    expect(JSON.parse(readSettings(item.database).get("global|pinned-thread-ids")!)).toEqual([kept]);
  });

  it("leaves the database byte-for-byte unchanged when no known key references the selection", async () => {
    const item = await fixture();
    createSettings(item.database, [
      ["global", "pinned-thread-ids", JSON.stringify([kept])],
      ["atom", "prompt-history", json({ global: ["shared prompt"], [kept]: ["p"] })],
      ["atom", `thread-reference-capability:${kept}`, "true"]
    ]);
    const conversations = await writeConversations(item, [selected]);
    const original = await fs.readFile(item.database);
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    expect((await fs.readFile(item.database)).equals(original)).toBe(true);
  });
});

const residual = "55555555-5555-4555-8555-555555555555";
const stale = "66666666-6666-4666-8666-666666666666";
const remoteStale = "77777777-7777-4777-8777-777777777777";
const jsonRemote = "88888888-8888-4888-8888-888888888888";
const otherScope = `electron-owner-atoms:${"ef".repeat(32)}`;

async function fullClean(item: Fixture) {
  return (await prepareClean(["codex"], { home: item.home, trash: item.trash, checkOpenPaths: closed })).execute();
}

describe("Codex client references and value validation", () => {
  it("keeps recent files of unselected threads when client evidence is contradictory, shared, or a local: reference", async () => {
    const item = await fixture();
    const conflict = json({
      [tuple("local", "client-new-thread:c-conflict", "/x")]: recent("local", "client-new-thread:c-conflict", "/x")
    });
    createSettings(item.database, [
      // 兩個 thread 共用同一 client 參照。
      ["atom", `thread-client-id-v1:local%3A${selected}`, json("client-new-thread:c-shared")],
      ["atom", `thread-client-id-v1:local%3A${kept}`, json("client-new-thread:c-shared")],
      ["atom", "client-thread-bindings-v1", json({ "client-new-thread:c-only": selected })],
      ["atom", "recent-workspace-files-v3", json({
        [tuple("local", "client-new-thread:c-shared", "/s")]: recent("local", "client-new-thread:c-shared", "/s"),
        [tuple("local", "client-new-thread:c-only", "/y")]: recent("local", "client-new-thread:c-only", "/y")
      })],
      // thread-client-id 與 bindings 互相矛盾。
      [ownerScope, `thread-client-id-v1:local%3A${selected}`, json("client-new-thread:c-conflict")],
      [ownerScope, "client-thread-bindings-v1", json({ "client-new-thread:c-conflict": kept })],
      [ownerScope, "recent-workspace-files-v3", conflict],
      // client 參照字串恰為 local:<未選取 ID>。
      [otherScope, `thread-client-id-v1:local%3A${selected}`, json(`local:${kept}`)],
      [otherScope, "recent-workspace-files-v3", json({
        [tuple("local", `local:${kept}`, "/k")]: recent("local", `local:${kept}`, "/k"),
        [tuple("local", `local:${selected}`, "/l")]: recent("local", `local:${selected}`, "/l")
      })]
    ]);
    const conversations = await writeConversations(item, [selected]);
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    const after = readSettings(item.database);
    const value = (scope: string, key: string): unknown => JSON.parse(after.get(`${scope}|${key}`)!);
    expect(value("atom", "recent-workspace-files-v3")).toEqual({
      [tuple("local", "client-new-thread:c-shared", "/s")]: recent("local", "client-new-thread:c-shared", "/s")
    });
    expect(after.has(`atom|thread-client-id-v1:local%3A${kept}`)).toBe(true);
    expect(after.has(`atom|thread-client-id-v1:local%3A${selected}`)).toBe(false);
    expect(after.get(`${ownerScope}|recent-workspace-files-v3`)).toBe(conflict);
    expect(value(otherScope, "recent-workspace-files-v3")).toEqual({
      [tuple("local", `local:${kept}`, "/k")]: recent("local", `local:${kept}`, "/k")
    });
  });

  it.each<[string, string, string]>([
    ["atom", "thread-client-id-v1:local%3Anot-a-uuid", json("client-new-thread:c")],
    ["atom", `thread-client-id-v1:local%3A${selected}%3Aextra`, json("client-new-thread:c")],
    ["atom", "thread-client-id-v1:local%3A", json("client-new-thread:c")],
    ["atom", "recent-workspace-files-v3", json({ [tuple("local", `local:${selected}`, "/a")]: recent("ssh:remote", `local:${selected}`, "/a") })],
    ["atom", "recent-workspace-files-v3", json({ [tuple("local", `local:${selected}`, "/a")]: recent("local", selected, "/a") })],
    ["atom", "recent-workspace-files-v3", json({ [tuple("local", `local:${selected}`, "/a")]: recent("local", `local:${selected}`, "/b") })],
    ["atom", `visualization-state-v3:${tuple("local", selected)}`, json({ "/v": 1 })],
    ["atom", `visualization-state-v3:${tuple("local", selected)}`, json({ "/v": visual("ssh:remote", selected)["/v"] })],
    ["atom", `visualization-state-v3:${tuple("local", selected)}`, json(visual("local", kept))],
    ["atom", `visualization-state-v3:${tuple("local", selected)}`, json([visual("local", selected)["/v"]])]
  ])("rejects a mismatched %s/%s value without altering any data", async (scope, key, value) => {
    const item = await fixture();
    createSettings(item.database, [...globalRows().filter(([rowScope, name]) => !(rowScope === scope && name === key)),
      [scope, key, value]]);
    const conversations = await writeConversations(item, [selected]);
    await expectRefused(item, conversations, /Unrecognized Codex global state field/);
  });

  it.each([
    "UPDATE settings SET value = '\"light\"' WHERE scope = 'global' AND key = 'theme'",
    "INSERT INTO settings VALUES ('atom', 'side-effect', '1')"
  ])("rolls back when a row deletion side effect touches other rows: %s", async (effect) => {
    const item = await fixture();
    createSettings(item.database, globalRows());
    const database = new DatabaseSync(item.database);
    database.exec(`CREATE TRIGGER side_effect AFTER DELETE ON settings
      WHEN OLD.key = 'thread-reference-capability:${selected}' BEGIN ${effect}; END`);
    database.close();
    const conversations = await writeConversations(item, [selected]);
    await expectRefused(item, conversations, /Unselected data in settings changed/);
  });

  it("rolls back full cleanup when a row deletion side effect touches other rows", async () => {
    const item = await fixture();
    createSettings(item.database, globalRows());
    const database = new DatabaseSync(item.database);
    database.exec(`CREATE TRIGGER side_effect AFTER DELETE ON settings
      BEGIN UPDATE settings SET value = '"light"' WHERE scope = 'global' AND key = 'theme'; END`);
    database.close();
    await writeConversations(item, [selected]);
    const before = await snapshot(item);
    await expect(prepareClean(["codex"], { home: item.home, trash: item.trash, checkOpenPaths: closed }))
      .rejects.toThrow(/Unselected data in settings changed/);
    expect(await snapshot(item)).toEqual(before);
  });
});

describe("Codex legacy global state JSON", () => {
  const state = () => ({
    "pinned-thread-ids": [selected, kept], theme: "dark", counters: { ratio: 0.5, count: 3 },
    "electron-persisted-atom-state": { "thread-descriptions-v1": { [selected]: "a", [kept]: "b" }, "composer-prompt-drafts-v2": { [kept]: "d" } }
  });
  const expected = () => ({
    "pinned-thread-ids": [kept], theme: "dark", counters: { ratio: 0.5, count: 3 },
    "electron-persisted-atom-state": { "thread-descriptions-v1": { [kept]: "b" }, "composer-prompt-drafts-v2": { [kept]: "d" } }
  });

  it.each<[string, (value: unknown) => string]>([
    ["compact", (value) => JSON.stringify(value)],
    ["compact with a trailing newline", (value) => `${JSON.stringify(value)}\n`],
    ["two-space indented", (value) => JSON.stringify(value, null, 2)],
    ["two-space indented with a trailing newline", (value) => `${JSON.stringify(value, null, 2)}\n`]
  ])("rewrites %s legacy JSON in the same format", async (_label, format) => {
    const item = await fixture();
    const conversations = await writeConversations(item, [selected]);
    const legacy = item.paths.globalStateFiles![0]!;
    await fs.writeFile(legacy, format(state()));
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    expect(await fs.readFile(legacy, "utf8")).toBe(format(expected()));
  });

  it("refuses invalid UTF-8 before rewriting retained legacy settings", async () => {
    const item = await fixture();
    const conversations = await writeConversations(item, [selected]);
    const legacy = item.paths.globalStateFiles![0]!;
    const original = Buffer.concat([Buffer.from(`{"pinned-thread-ids":["${selected}"],"other":"`),
      Buffer.from([0xff]), Buffer.from('"}')]);
    await fs.writeFile(legacy, original);
    await expectRefused(item, conversations, /invalid UTF-8/i);
    expect(await fs.readFile(legacy)).toEqual(original);
  });

  it("rewrites other lossless layouts as two-space indented JSON", async () => {
    const item = await fixture();
    const conversations = await writeConversations(item, [selected]);
    const legacy = item.paths.globalStateFiles![0]!;
    await fs.writeFile(legacy, JSON.stringify(state(), null, 4));
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    expect(await fs.readFile(legacy, "utf8")).toBe(`${JSON.stringify(expected(), null, 2)}\n`);
  });

  it.each([
    ["compact", `{"pinned-thread-ids":["${selected}","${kept}"],"rank":12345678901234567890}`],
    ["four-space indented", `{\n    "pinned-thread-ids": ["${selected}", "${kept}"],\n    "rank": 12345678901234567890\n}\n`]
  ])("refuses to rewrite %s legacy JSON whose numbers cannot be reproduced", async (_label, text) => {
    const item = await fixture();
    const conversations = await writeConversations(item, [selected]);
    await fs.writeFile(item.paths.globalStateFiles![0]!, text);
    await expectRefused(item, conversations, /numbers that cannot be rewritten exactly/);
    expect(await fs.readFile(item.paths.globalStateFiles![0]!, "utf8")).toBe(text);
  });

  it("leaves lossy legacy JSON untouched when nothing needs rewriting", async () => {
    const item = await fixture();
    const conversations = await writeConversations(item, [selected]);
    const legacy = item.paths.globalStateFiles![0]!;
    const text = `{ "pinned-thread-ids": ["${kept}"], "rank": 12345678901234567890 }`;
    await fs.writeFile(legacy, text);
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    expect(await fs.readFile(legacy, "utf8")).toBe(text);
  });

  it("applies database rules to new-format keys and keeps IDs its own membership marks remote without a database", async () => {
    const item = await fixture();
    const conversations = await writeConversations(item, [selected, remoteOnly]);
    const legacy = item.paths.globalStateFiles![0]!;
    const trio = [selected, kept, remoteOnly];
    const paths = { [selected]: "/a", [kept]: "/b", [remoteOnly]: "/r" };
    await fs.writeFile(legacy, JSON.stringify({
      "thread-project-membership-host-ids": { [selected]: "local", [remoteOnly]: "ssh:remote", [kept]: "local" },
      [ownerKey("thread-projectless-output-directories")]: paths,
      [ownerKey("thread-workspace-root-hints")]: paths,
      [ownerKey("thread-writable-roots")]: { [selected]: ["/a"], [kept]: ["/b"], [remoteOnly]: ["/r"] },
      [ownerKey("app-server-migrated-pinned-thread-ids-by-host")]: { local: trio, "ssh:remote": [selected] },
      [ownerKey("pinned-thread-ids")]: [selected],
      "electron-thread-read-state-v1": { version: 1, unreadByIdentity: { [owner]: { local: trio, "ssh:remote": [selected] } } },
      "sidebar-project-thread-orders": { "project-a": { threadIds: trio, sortKey: "manual" }, "project-b": trio },
      "pinned-thread-ids": trio
    }));
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    const retained = [kept, remoteOnly];
    expect(JSON.parse(await fs.readFile(legacy, "utf8"))).toEqual({
      "thread-project-membership-host-ids": { [remoteOnly]: "ssh:remote", [kept]: "local" },
      [ownerKey("thread-projectless-output-directories")]: { [kept]: "/b", [remoteOnly]: "/r" },
      [ownerKey("thread-workspace-root-hints")]: { [kept]: "/b", [remoteOnly]: "/r" },
      [ownerKey("thread-writable-roots")]: { [kept]: ["/b"], [remoteOnly]: ["/r"] },
      [ownerKey("app-server-migrated-pinned-thread-ids-by-host")]: { local: retained, "ssh:remote": [selected] },
      [ownerKey("pinned-thread-ids")]: [selected],
      "electron-thread-read-state-v1": { version: 1, unreadByIdentity: { [owner]: { local: retained, "ssh:remote": [selected] } } },
      "sidebar-project-thread-orders": { "project-a": { threadIds: retained, sortKey: "manual" }, "project-b": retained },
      "pinned-thread-ids": retained
    });
  });

  it.each([
    { "electron-owner-value:thread-writable-roots:not-an-owner": {} },
    { [ownerKey("thread-workspace-root-hints")]: { [selected]: { root: "/fixture" } } },
    { "thread-project-membership-host-ids": { [selected]: ["local"] } },
    { "sidebar-project-thread-orders": { "project-a": { threadIds: [selected] } } },
    { "electron-thread-read-state-v1": { unreadByIdentity: { [owner]: { local: [selected] } } } },
    { "electron-thread-read-state-v1": { version: 1, unreadByIdentity: { [owner]: { local: { [selected]: true } } } } }
  ])("rejects unrecognised new-format legacy JSON without altering any data: %j", async (state) => {
    const item = await fixture();
    const conversations = await writeConversations(item, [selected]);
    await fs.writeFile(item.paths.globalStateFiles![0]!, JSON.stringify(state));
    await expectRefused(item, conversations, /Unrecognized Codex global state field/);
  });

  it("excludes IDs that either the database or legacy JSON membership marks remote", async () => {
    const item = await fixture();
    createSettings(item.database, [
      ["global", "thread-project-membership-host-ids", json({ [selected]: "local", [remoteOnly]: "ssh:remote" })],
      ["global", "pinned-thread-ids", json([selected, remoteOnly, jsonRemote])],
      ["atom", "thread-descriptions-v1", json({ [selected]: "a", [remoteOnly]: "b", [jsonRemote]: "c" })]
    ]);
    const conversations = await writeConversations(item, [selected, remoteOnly, jsonRemote]);
    const [legacy, backup] = item.paths.globalStateFiles!;
    await fs.writeFile(legacy!, JSON.stringify({
      "thread-project-membership-host-ids": { [jsonRemote]: "ssh:other" }, "pinned-thread-ids": [selected, remoteOnly, jsonRemote]
    }));
    await fs.writeFile(backup!, JSON.stringify({ "pinned-thread-ids": [selected, remoteOnly, jsonRemote] }));
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    const after = readSettings(item.database);
    expect(JSON.parse(after.get("global|pinned-thread-ids")!)).toEqual([remoteOnly, jsonRemote]);
    expect(JSON.parse(after.get("atom|thread-descriptions-v1")!)).toEqual({ [remoteOnly]: "b", [jsonRemote]: "c" });
    expect(JSON.parse(await fs.readFile(legacy!, "utf8"))).toEqual({
      "thread-project-membership-host-ids": { [jsonRemote]: "ssh:other" }, "pinned-thread-ids": [remoteOnly, jsonRemote]
    });
    expect(JSON.parse(await fs.readFile(backup!, "utf8"))).toEqual({ "pinned-thread-ids": [remoteOnly, jsonRemote] });
  });
});

// 殘留項目：residual 為 membership 本機、stale 無 membership、remoteStale 為 membership 遠端，三者都已無對話來源。
function residualRows(): Row[] {
  return [
    ["global", "thread-project-membership-host-ids", json({ [residual]: "local", [remoteStale]: "ssh:remote" })],
    ["global", "pinned-thread-ids", json([residual, stale, remoteStale])],
    ["global", "thread-workspace-root-hints", json({ [residual]: "/r", [stale]: "/s" })],
    ["global", "electron-thread-read-state-v1", json({
      version: 1, unreadByIdentity: { [owner]: { local: [residual, stale, remoteStale], "ssh:remote": [stale] } }
    })],
    ["global", ownerKey("app-server-migrated-pinned-thread-ids-by-host"), json({ local: [stale, remoteStale], "ssh:remote": [stale] })],
    ["global", "theme", json("dark")],
    ["atom", `thread-client-id-v1:local%3A${stale}`, json("client-new-thread:c-stale")],
    ["atom", `thread-client-id-v1:local%3A${remoteStale}`, json("client-new-thread:c-remote-stale")],
    ["atom", `thread-client-id-v1:ssh%3Aremote%3A${stale}`, json("client-new-thread:c-ssh")],
    ["atom", `visualization-state-v3:${tuple("local", stale)}`, json(visual("local", stale))],
    ["atom", `visualization-state-v3:${tuple("local", remoteStale)}`, json(visual("local", remoteStale))],
    ["atom", `visualization-state-v3:${tuple("ssh:remote", stale)}`, json(visual("ssh:remote", stale))],
    ["atom", `thread-reference-capability:${stale}`, "true"],
    ["atom", `thread-reference-capability:${residual}`, "true"],
    ["atom", `codex-writing-block-deleted-thread-v1:${stale}`, "true"],
    ["atom", `thread-workspace-state-v1:${stale}`, json({ open: true })],
    ["atom", `sites-feedback-tags-v1:${stale}`, json({ tags: ["s"] })],
    ["atom", "thread-descriptions-v1", json({ [stale]: "s", [residual]: "r" })],
    ["atom", "heartbeat-thread-permissions-by-id", json({ [stale]: { allow: true } })],
    ["atom", "thread-user-activity-times-v1", json({
      [tuple("local", stale)]: 1, [tuple("local", remoteStale)]: 2, [tuple("ssh:remote", stale)]: 3
    })],
    ["atom", "prompt-history", json({ global: ["shared"], [stale]: ["s"], [residual]: ["r"] })],
    ["atom", "client-thread-bindings-v1", json({ "client-new-thread:c-bound-stale": stale, "client-new-thread:c-bound-residual": residual })],
    ["atom", "recent-workspace-files-v3", json({
      [tuple("local", `local:${stale}`, "/1")]: recent("local", `local:${stale}`, "/1"),
      [tuple("local", `local:${remoteStale}`, "/2")]: recent("local", `local:${remoteStale}`, "/2"),
      [tuple("local", "client-new-thread:c-stale", "/3")]: recent("local", "client-new-thread:c-stale", "/3"),
      [tuple("local", "client-new-thread:c-unknown", "/4")]: recent("local", "client-new-thread:c-unknown", "/4"),
      [tuple("local", "client-new-thread:c-remote-stale", "/5")]: recent("local", "client-new-thread:c-remote-stale", "/5"),
      [tuple("ssh:remote", `local:${stale}`, "/6")]: recent("ssh:remote", `local:${stale}`, "/6"),
      [tuple("local", "client-new-thread:c-bound-stale", "/7")]: recent("local", "client-new-thread:c-bound-stale", "/7"),
      [tuple("local", "client-new-thread:c-ssh", "/8")]: recent("local", "client-new-thread:c-ssh", "/8")
    })],
    ["atom", "pull-request-attachment-records-v3", json([
      { conversationId: stale, hostId: "local" }, { conversationId: remoteStale, hostId: "local" },
      { conversationId: stale, hostId: "ssh:remote" }
    ])],
    ["atom", "pull-request-attachment-backfill-completed-v1", json([{ conversationId: stale, hostId: "local:device" }])],
    ["atom", "composer-prompt-drafts-v2", json({ [stale]: "draft" })],
    [otherScope, "thread-descriptions-v1", json({ [stale]: "other owner" })],
    ["preferences", "pinned-thread-ids", json([stale])]
  ];
}

function residualJson() {
  return {
    "thread-project-membership-host-ids": { [residual]: "local", [remoteStale]: "ssh:remote" },
    "pinned-thread-ids": [residual, stale, remoteStale],
    "electron-thread-read-state-v1": { local: { [stale]: true, [remoteStale]: true }, "ssh:remote": { [stale]: true } },
    "app-server-migrated-pinned-thread-ids-by-host": { local: [stale, remoteStale], "ssh:remote": [stale] },
    "electron-persisted-atom-state": {
      [`thread-client-id-v1:local%3A${stale}`]: "client-new-thread:c-stale",
      [`thread-reference-capability:${stale}`]: true,
      "thread-descriptions-v1": { [stale]: "s", [residual]: "r" },
      "recent-workspace-files-v3": {
        [tuple("local", "client-new-thread:c-stale", "/3")]: recent("local", "client-new-thread:c-stale", "/3"),
        [tuple("local", `local:${remoteStale}`, "/2")]: recent("local", `local:${remoteStale}`, "/2")
      }
    },
    theme: "dark"
  };
}

// 整批清除後不可變動的列：無 host 的孤兒、遠端 host 或遠端 membership 的項目、未知鍵與未知 scope。
const residualKept = `scope NOT IN ('global', 'atom') OR (scope = 'global' AND key = 'theme') OR (scope = 'atom' AND key IN (` +
  [`thread-client-id-v1:local%3A${remoteStale}`, `thread-client-id-v1:ssh%3Aremote%3A${stale}`,
    `visualization-state-v3:${tuple("local", remoteStale)}`, `visualization-state-v3:${tuple("ssh:remote", stale)}`,
    `thread-reference-capability:${stale}`, `codex-writing-block-deleted-thread-v1:${stale}`, `thread-workspace-state-v1:${stale}`,
    `sites-feedback-tags-v1:${stale}`, "heartbeat-thread-permissions-by-id", "composer-prompt-drafts-v2"
  ].map((key) => `'${key}'`).join(", ") + "))";

describe("Codex full cleanup with local evidence", () => {
  it("removes residual entries backed by local evidence and keeps orphan and remote entries byte-for-byte", async () => {
    const item = await fixture();
    createSettings(item.database, residualRows());
    await writeConversations(item, [selected]);
    const [legacy, backup] = item.paths.globalStateFiles!;
    await fs.writeFile(legacy!, JSON.stringify(residualJson()));
    await fs.writeFile(backup!, `${JSON.stringify(residualJson())}\n`);
    const before = rawRows(item.database, residualKept);

    const result = await fullClean(item);

    expect(result.failures).toEqual([]);
    expect(rawRows(item.database, residualKept)).toEqual(before);
    const after = readSettings(item.database);
    const value = (key: string, scope = "global"): unknown => JSON.parse(after.get(`${scope}|${key}`)!);
    expect(value("thread-project-membership-host-ids")).toEqual({ [remoteStale]: "ssh:remote" });
    expect(value("pinned-thread-ids")).toEqual([stale, remoteStale]);
    expect(value("thread-workspace-root-hints")).toEqual({ [stale]: "/s" });
    expect(value("electron-thread-read-state-v1")).toEqual({
      version: 1, unreadByIdentity: { [owner]: { local: [remoteStale], "ssh:remote": [stale] } }
    });
    expect(value(ownerKey("app-server-migrated-pinned-thread-ids-by-host"))).toEqual({ local: [remoteStale], "ssh:remote": [stale] });
    for (const key of [`thread-client-id-v1:local%3A${stale}`, `visualization-state-v3:${tuple("local", stale)}`,
      `thread-reference-capability:${residual}`]) expect(after.has(`atom|${key}`), key).toBe(false);
    expect(value("thread-descriptions-v1", "atom")).toEqual({ [stale]: "s" });
    expect(value("thread-user-activity-times-v1", "atom")).toEqual({ [tuple("local", remoteStale)]: 2, [tuple("ssh:remote", stale)]: 3 });
    expect(value("prompt-history", "atom")).toEqual({ global: [], [stale]: ["s"] });
    expect(value("client-thread-bindings-v1", "atom")).toEqual({ "client-new-thread:c-bound-stale": stale });
    expect(value("recent-workspace-files-v3", "atom")).toEqual({
      [tuple("local", `local:${remoteStale}`, "/2")]: recent("local", `local:${remoteStale}`, "/2"),
      [tuple("local", "client-new-thread:c-remote-stale", "/5")]: recent("local", "client-new-thread:c-remote-stale", "/5"),
      [tuple("ssh:remote", `local:${stale}`, "/6")]: recent("ssh:remote", `local:${stale}`, "/6"),
      [tuple("local", "client-new-thread:c-ssh", "/8")]: recent("local", "client-new-thread:c-ssh", "/8")
    });
    expect(value("pull-request-attachment-records-v3", "atom")).toEqual([
      { conversationId: remoteStale, hostId: "local" }, { conversationId: stale, hostId: "ssh:remote" }
    ]);
    expect(value("pull-request-attachment-backfill-completed-v1", "atom")).toEqual([]);
    const cleaned = {
      "thread-project-membership-host-ids": { [remoteStale]: "ssh:remote" },
      "pinned-thread-ids": [stale, remoteStale],
      "electron-thread-read-state-v1": { local: { [remoteStale]: true }, "ssh:remote": { [stale]: true } },
      "app-server-migrated-pinned-thread-ids-by-host": { local: [remoteStale], "ssh:remote": [stale] },
      "electron-persisted-atom-state": {
        [`thread-reference-capability:${stale}`]: true,
        "thread-descriptions-v1": { [stale]: "s" },
        "recent-workspace-files-v3": {
          [tuple("local", `local:${remoteStale}`, "/2")]: recent("local", `local:${remoteStale}`, "/2")
        }
      },
      theme: "dark"
    };
    // .bak 與主檔套用同一規則，各自保留原格式。
    expect(await fs.readFile(legacy!, "utf8")).toBe(JSON.stringify(cleaned));
    expect(await fs.readFile(backup!, "utf8")).toBe(`${JSON.stringify(cleaned)}\n`);
  });

  it("leaves every residual entry untouched during selected deletion", async () => {
    const item = await fixture();
    createSettings(item.database, residualRows());
    const conversations = await writeConversations(item, [selected]);
    const [legacy, backup] = item.paths.globalStateFiles!;
    await fs.writeFile(legacy!, JSON.stringify(residualJson()));
    await fs.writeFile(backup!, `${JSON.stringify(residualJson())}\n`);
    const files = [item.database, legacy!, backup!];
    const before = await Promise.all(files.map((file) => fs.readFile(file)));
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    expect(result.deleted).toHaveLength(1);
    const after = await Promise.all(files.map((file) => fs.readFile(file)));
    after.forEach((contents, index) => expect(contents.equals(before[index]!), files[index]).toBe(true));
  });

  it("clears shared prompt history and residual local entries during full cleanup without any conversation", async () => {
    const item = await fixture();
    createSettings(item.database, [
      ["global", "thread-project-membership-host-ids", json({ [residual]: "local" })],
      ["global", "pinned-thread-ids", json([residual, stale])],
      ["atom", "prompt-history", json({ global: ["shared"], [stale]: ["s"] })],
      [ownerScope, "prompt-history", json({ global: ["owner"] })]
    ]);
    const legacy = item.paths.globalStateFiles![0]!;
    await fs.writeFile(legacy, JSON.stringify({ "electron-persisted-atom-state": { "prompt-history": { global: ["legacy"] } } }));
    const result = await fullClean(item);
    expect(result.failures).toEqual([]);
    const after = readSettings(item.database);
    expect(JSON.parse(after.get("global|thread-project-membership-host-ids")!)).toEqual({});
    expect(JSON.parse(after.get("global|pinned-thread-ids")!)).toEqual([stale]);
    expect(JSON.parse(after.get("atom|prompt-history")!)).toEqual({ global: [], [stale]: ["s"] });
    expect(JSON.parse(after.get(`${ownerScope}|prompt-history`)!)).toEqual({ global: [] });
    expect(JSON.parse(await fs.readFile(legacy, "utf8"))).toEqual({ "electron-persisted-atom-state": { "prompt-history": { global: [] } } });
  });
});

const contested = "99999999-9999-4999-8999-999999999999";

describe("Codex client evidence across storage areas", () => {
  it("keeps local recent files whose client has remote evidence in another scope or file during full cleanup", async () => {
    const item = await fixture();
    const entry = (client: string, file: string) => ({ [tuple("local", client, file)]: recent("local", client, file) });
    createSettings(item.database, [
      ["global", "thread-project-membership-host-ids", json({ [remoteStale]: "ssh:remote" })],
      // 對應列在 atom scope，recent 在 owner scope 與舊 JSON。
      ["atom", `thread-client-id-v1:local%3A${remoteStale}`, json("client-new-thread:c-x")],
      // 對應列為另一個 scope 的遠端 host 列。
      [otherScope, `thread-client-id-v1:ssh%3Aremote%3A${stale}`, json("client-new-thread:c-y")],
      [ownerScope, "recent-workspace-files-v3", json({
        ...entry("client-new-thread:c-x", "/x"), ...entry("client-new-thread:c-y", "/y"), ...entry("client-new-thread:c-z", "/z")
      })]
    ]);
    await writeConversations(item, [selected]);
    const legacy = item.paths.globalStateFiles![0]!;
    await fs.writeFile(legacy, JSON.stringify({ "electron-persisted-atom-state": { "recent-workspace-files-v3": {
      ...entry("client-new-thread:c-x", "/jx"), ...entry("client-new-thread:c-z", "/jz")
    } } }));

    const result = await fullClean(item);

    expect(result.failures).toEqual([]);
    const after = readSettings(item.database);
    // 沒有任何遠端證據的 c-z 照整批清除規則移除。
    expect(JSON.parse(after.get(`${ownerScope}|recent-workspace-files-v3`)!)).toEqual({
      ...entry("client-new-thread:c-x", "/x"), ...entry("client-new-thread:c-y", "/y")
    });
    expect(after.get(`atom|thread-client-id-v1:local%3A${remoteStale}`)).toBe(json("client-new-thread:c-x"));
    expect(JSON.parse(await fs.readFile(legacy, "utf8"))).toEqual({
      "electron-persisted-atom-state": { "recent-workspace-files-v3": entry("client-new-thread:c-x", "/jx") }
    });
  });

  it("keeps recent files when another scope or file has contrary client evidence during selected deletion", async () => {
    const item = await fixture();
    const entry = (client: string, file: string) => ({ [tuple("local", client, file)]: recent("local", client, file) });
    createSettings(item.database, [
      // atom scope 有正面證據：c-row 由選取 thread 的列使用，c-bind 與 c-only 綁到選取 thread。
      ["atom", `thread-client-id-v1:local%3A${selected}`, json("client-new-thread:c-row")],
      ["atom", "client-thread-bindings-v1", json({ "client-new-thread:c-bind": selected, "client-new-thread:c-only": selected })],
      ["atom", "recent-workspace-files-v3", json({
        ...entry("client-new-thread:c-row", "/a"), ...entry("client-new-thread:c-bind", "/b"), ...entry("client-new-thread:c-only", "/d")
      })],
      // 另一個 scope 的相反證據：保留 thread 的列與綁定使用同一 client。
      [otherScope, `thread-client-id-v1:local%3A${kept}`, json("client-new-thread:c-row")],
      [otherScope, "client-thread-bindings-v1", json({ "client-new-thread:c-bind": kept })],
      // owner scope 的正面證據，相反證據在舊 JSON。
      [ownerScope, `thread-client-id-v1:local%3A${selected}`, json("client-new-thread:c-json")],
      [ownerScope, "recent-workspace-files-v3", json(entry("client-new-thread:c-json", "/c"))]
    ]);
    const conversations = await writeConversations(item, [selected]);
    const legacy = item.paths.globalStateFiles![0]!;
    const legacyText = JSON.stringify({ "electron-persisted-atom-state": {
      [`thread-client-id-v1:local%3A${kept}`]: "client-new-thread:c-json"
    } });
    await fs.writeFile(legacy, legacyText);

    const result = await deleteConversations(conversations, deleteOptions(item));

    expect(result.failures).toEqual([]);
    const after = readSettings(item.database);
    expect(JSON.parse(after.get("atom|recent-workspace-files-v3")!)).toEqual({
      ...entry("client-new-thread:c-row", "/a"), ...entry("client-new-thread:c-bind", "/b")
    });
    expect(after.get(`${ownerScope}|recent-workspace-files-v3`)).toBe(json(entry("client-new-thread:c-json", "/c")));
    expect(after.has(`atom|thread-client-id-v1:local%3A${selected}`)).toBe(false);
    expect(after.get(`${otherScope}|client-thread-bindings-v1`)).toBe(json({ "client-new-thread:c-bind": kept }));
    expect(await fs.readFile(legacy, "utf8")).toBe(legacyText);
  });

  it("removes only selected entries and leaves residual entries byte-for-byte when both share values", async () => {
    const item = await fixture();
    const extra: Record<string, (value: Record<string, unknown> | unknown[]) => unknown> = {
      "global|pinned-thread-ids": (value) => [...value as unknown[], selected],
      "global|electron-thread-read-state-v1": () => ({
        version: 1, unreadByIdentity: { [owner]: { local: [residual, stale, remoteStale, selected], "ssh:remote": [stale] } }
      }),
      "atom|thread-descriptions-v1": (value) => ({ ...value, [selected]: "selected" }),
      "atom|thread-user-activity-times-v1": (value) => ({ ...value, [tuple("local", selected)]: 9 }),
      "atom|recent-workspace-files-v3": (value) => ({
        ...value, [tuple("local", `local:${selected}`, "/9")]: recent("local", `local:${selected}`, "/9")
      })
    };
    const mixed: Row[] = residualRows().map(([scope, key, value]) => {
      const change = extra[`${scope}|${key}`];
      return change ? [scope, key, json(change(JSON.parse(String(value))))] : [scope, key, value];
    });
    createSettings(item.database, [...mixed,
      ["atom", `thread-reference-capability:${selected}`, "true"],
      ["atom", `visualization-state-v3:${tuple("local", selected)}`, json(visual("local", selected))]
    ]);
    const conversations = await writeConversations(item, [selected]);
    const [legacy, backup] = item.paths.globalStateFiles!;
    const legacyState = residualJson();
    const withSelected = {
      ...legacyState,
      "pinned-thread-ids": [...legacyState["pinned-thread-ids"], selected],
      "electron-persisted-atom-state": {
        ...legacyState["electron-persisted-atom-state"],
        "thread-descriptions-v1": { ...legacyState["electron-persisted-atom-state"]["thread-descriptions-v1"], [selected]: "x" }
      }
    };
    await fs.writeFile(legacy!, JSON.stringify(withSelected));
    await fs.writeFile(backup!, `${JSON.stringify(withSelected)}\n`);

    const result = await deleteConversations(conversations, deleteOptions(item));

    expect(result.failures).toEqual([]);
    // 選取項目移除後，每一列都回到不含選取 thread 的原文。
    expect(readSettings(item.database)).toEqual(new Map(residualRows().map(([scope, key, value]) => [`${scope}|${key}`, String(value)])));
    expect(await fs.readFile(legacy!, "utf8")).toBe(JSON.stringify(residualJson()));
    expect(await fs.readFile(backup!, "utf8")).toBe(`${JSON.stringify(residualJson())}\n`);
  });

  it.each<[string, string | undefined, string | undefined, string | undefined]>([
    ["only legacy JSON marks it remote", "local", "ssh:remote", undefined],
    ["only the backup marks it remote", "local", undefined, "ssh:remote"],
    ["legacy JSON and the backup disagree", undefined, "local", "ssh:remote"]
  ])("keeps a contested ID in every file during full cleanup when %s", async (_label, databaseHost, legacyHost, backupHost) => {
    const item = await fixture();
    const membership = (host: string | undefined) => host ? { "thread-project-membership-host-ids": { [contested]: host } } : {};
    createSettings(item.database, [
      ...databaseHost ? [["global", "thread-project-membership-host-ids", json({ [contested]: databaseHost })] as Row] : [],
      ["global", "pinned-thread-ids", json([contested])],
      ["atom", "thread-user-activity-times-v1", json({ [tuple("local", contested)]: 1, [tuple("local", stale)]: 2 })]
    ]);
    await writeConversations(item, [selected]);
    const [legacy, backup] = item.paths.globalStateFiles!;
    const legacyState = (host: string | undefined) => ({
      ...membership(host), "pinned-thread-ids": [contested], "app-server-migrated-pinned-thread-ids-by-host": { local: [contested, stale] }
    });
    await fs.writeFile(legacy!, JSON.stringify(legacyState(legacyHost)));
    await fs.writeFile(backup!, JSON.stringify(legacyState(backupHost)));

    const result = await fullClean(item);

    expect(result.failures).toEqual([]);
    const after = readSettings(item.database);
    if (databaseHost) expect(after.get("global|thread-project-membership-host-ids")).toBe(json({ [contested]: databaseHost }));
    expect(after.get("global|pinned-thread-ids")).toBe(json([contested]));
    // 本機殘留的 stale 依本機證據移除，contested 保留。
    expect(JSON.parse(after.get("atom|thread-user-activity-times-v1")!)).toEqual({ [tuple("local", contested)]: 1 });
    for (const [file, host] of [[legacy!, legacyHost], [backup!, backupHost]] as const) {
      expect(JSON.parse(await fs.readFile(file, "utf8")), file).toEqual({
        ...membership(host), "pinned-thread-ids": [contested], "app-server-migrated-pinned-thread-ids-by-host": { local: [contested] }
      });
    }
  });

  it.each([
    ["a duplicated top-level key", `{ "pinned-thread-ids": ["${selected}", "${kept}"], "theme": "a", "theme": "b" }`],
    ["a duplicated nested key", `{ "pinned-thread-ids": ["${selected}"], "electron-persisted-atom-state": { "x": { "k": 1, "k": 2 } } }`],
    ["keys that decode to the same string", `{ "pinned-thread-ids": ["${selected}"], "a": 1, "\\u0061": 2 }`]
  ])("refuses to rewrite fallback-layout legacy JSON with %s", async (_label, text) => {
    const item = await fixture();
    const conversations = await writeConversations(item, [selected]);
    await fs.writeFile(item.paths.globalStateFiles![0]!, text);
    await expectRefused(item, conversations, /duplicate keys that cannot be rewritten exactly/);
    expect(await fs.readFile(item.paths.globalStateFiles![0]!, "utf8")).toBe(text);
  });

  it("rewrites fallback-layout legacy JSON whose keys contain escapes and brackets but no duplicates", async () => {
    const item = await fixture();
    const conversations = await writeConversations(item, [selected]);
    const legacy = item.paths.globalStateFiles![0]!;
    await fs.writeFile(legacy, `{ "x\\"y": "}", "x\\\\": "{\\"", "list": [{ "k": 1 }, { "k": 2 }], "pinned-thread-ids": ["${selected}", "${kept}"] }`);
    const result = await deleteConversations(conversations, deleteOptions(item));
    expect(result.failures).toEqual([]);
    expect(await fs.readFile(legacy, "utf8")).toBe(`${JSON.stringify({
      "x\"y": "}", "x\\": "{\"", list: [{ k: 1 }, { k: 2 }], "pinned-thread-ids": [kept]
    }, null, 2)}\n`);
  });
});
