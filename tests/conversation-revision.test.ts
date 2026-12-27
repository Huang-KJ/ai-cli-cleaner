import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { discoverConversations } from "../src/conversations/discover.js";
import { deleteConversations } from "../src/conversations/delete.js";
import type { ConversationRecord } from "../src/conversations/types.js";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";

let home: string;
beforeEach(async () => { home = await fixtureTemp(path.join(tmpdir(), "cleaner-review-")); });
afterEach(async () => { await fixtureTrash(home); });

async function put(relative: string, content: string) {
  const file = path.join(home, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  return file;
}

function execute(file: string, sql: string) {
  const database = new DatabaseSync(file);
  try { database.exec(sql); } finally { database.close(); }
}

async function rejected(selected: ConversationRecord, file: string) {
  expect(selected.disabledReason).toBeUndefined();
  const bytes = await fs.readFile(file);
  const trash = vi.fn(async (paths: string[]) => { for (const source of paths) await fixtureTrash(source); });
  for (const dryRun of [true, false]) {
    const result = await deleteConversations([selected], {
      home, dryRun, trash, checkOpenPaths: async () => ({ supported: true, openPaths: [] })
    });
    expect(result.failures[0]?.error.message).toMatch(/changed after discovery/i);
    expect(result.deleted).toEqual([]);
    expect(result.previewed).toEqual([]);
    expect(trash).not.toHaveBeenCalled();
    expect((await fs.readFile(file)).equals(bytes)).toBe(true);
    await expect(fs.lstat(path.join(home, ".ai-cli-cleaner"))).rejects.toMatchObject({ code: "ENOENT" });
  }
}

it.each([0, 1024 * 1024])("recognizes rewritten data after %i bytes on a filesystem with coarse timestamps", async (offset) => {
  const prefix = "{} \n".repeat(offset / 4);
  const file = await put(".copilot/session-state/s/events.jsonl", prefix + '{"text":"A"}\n');
  const timestamp = new Date("2026-01-01T00:00:00Z");
  await fs.utimes(file, timestamp, timestamp);
  const lstat = fs.lstat.bind(fs);
  const observed = vi.spyOn(fs, "lstat").mockImplementation((async (name: string) => {
    const stat = await lstat(name);
    if (name === file) stat.ctimeMs = timestamp.getTime();
    return stat;
  }) as typeof fs.lstat);
  try {
    const item = (await discoverConversations(["copilot"], { home })).conversations[0]!;
    await fs.writeFile(file, prefix + '{"text":"B"}\n');
    await fs.utimes(file, timestamp, timestamp);
    await rejected(item, file);
  } finally { observed.mockRestore(); }
});

it("keeps other sessions available if a transcript cannot be read for review", async () => {
  const file = await put(".copilot/session-state/s/events.jsonl", "{}\n");
  await put(".copilot/session-state/r/events.jsonl", "{}\n");
  const open = fs.open.bind(fs);
  const observed = vi.spyOn(fs, "open").mockImplementation(async (name, flags, mode) => {
    if (name === file) throw Object.assign(new Error("read failed"), { code: "EACCES" });
    return open(name, flags, mode);
  });
  try {
    const result = await discoverConversations(["copilot"], { home });
    expect(result.conversations).toHaveLength(2);
    expect(result.conversations.find((row) => row.id === "s")?.disabledReason).toMatch(/read failed/);
    expect(result.conversations.find((row) => row.id === "r")?.disabledReason).toBeUndefined();
    expect(result.warnings.join(" ")).toMatch(/read failed/);
  } finally { observed.mockRestore(); }
});

it.each(["codex", "copilot", "grok", "antigravity"] as const)(
  "compares the reviewed %s transcript even when the ID, byte count and mtime stay the same", async (id) => {
    const uuid = "11111111-1111-4111-8111-111111111111";
    const source = id === "codex" ? ".codex/sessions/example.jsonl" :
      id === "copilot" ? ".copilot/session-state/s/events.jsonl" :
      id === "grok" ? ".grok/sessions/group/s/updates.jsonl" :
      ".gemini/antigravity-cli/conversations/" + uuid + ".pb";
    if (id === "grok") await put(".grok/sessions/group/s/summary.json", '{"info":{"id":"s"}}');
    const file = await put(source, '{"payload":{"id":"s"}}\n{"text":"A"}\n');
    const time = new Date("2026-01-01T00:00:00Z");
    await fs.utimes(file, time, time);
    const item = (await discoverConversations([id], { home })).conversations[0]!;
    await fs.writeFile(file, '{"payload":{"id":"s"}}\n{"text":"B"}\n');
    await fs.utimes(file, time, time);
    await rejected(item, file);
  });

it.each(["session", "message", "part", "diff added", "diff modified", "diff removed", "other"])(
  "binds the OpenCode selection to the reviewed data (%s)", async (change) => {
    const file = await put(".local/share/opencode/opencode.db", "");
    execute(file, "CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,title TEXT,directory TEXT,time_updated INTEGER);" +
      "CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,data TEXT);" +
      "CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,data TEXT);" +
      "INSERT INTO session VALUES('s',NULL,'old','/old',123),('r',NULL,'retained','/other',456);" +
      "INSERT INTO message VALUES('m','s','v1'),('rm','r','keep'); INSERT INTO part VALUES('p','m','s','v1')");
    const relative = ".local/share/opencode/storage/session_diff/s.json";
    if (change !== "diff added") await put(relative, "[]");
    const selected = (await discoverConversations(["opencode"], { home })).conversations.find((row) => row.id === "s")!;
    if (change === "session") execute(file, "UPDATE session SET title='new',directory='/new' WHERE id='s'");
    if (change === "message") execute(file, "UPDATE message SET data='v2' WHERE session_id='s'");
    if (change === "part") execute(file, "UPDATE part SET data='v2' WHERE session_id='s'");
    if (change === "diff removed") await fixtureTrash(path.join(home, relative));
    if (change === "diff added" || change === "diff modified") await put(relative, '[{"file":"new.ts"}]');
    if (change !== "other") return rejected(selected, file);
    execute(file, "UPDATE message SET data='new' WHERE session_id='r'");
    const result = await deleteConversations([selected], { home, checkOpenPaths: async () => ({ supported: true, openPaths: [] }),
      trash: async (paths) => { for (const source of paths) await fixtureTrash(source); } });
    expect(result.failures).toEqual([]);
    expect(result.deleted).toEqual([selected]);
    const db = new DatabaseSync(file, { readOnly: true });
    try { expect(db.prepare("SELECT session_id,data FROM message").all()).toEqual([{ session_id: "r", data: "new" }]); }
    finally { db.close(); }
  });

it.each(["session index", "history", "state"] as const)("refuses a changed Codex %s row", async (kind) => {
  const file = await put(".codex/" + (kind === "state" ? "state_5.sqlite" :
    kind === "history" ? "history.jsonl" : "session_index.jsonl"), "");
  if (kind === "state") execute(file, "CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,title TEXT); INSERT INTO threads VALUES('s',NULL,'old')");
  else await fs.writeFile(file, kind === "history" ? '{"session_id":"s","text":"old"}\n' : '{"id":"s","thread_name":"old"}\n');
  const item = (await discoverConversations(["codex"], { home })).conversations[0]!;
  if (kind === "state") execute(file, "UPDATE threads SET title='new'");
  else await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("old", "new"));
  await rejected(item, file);
});

it("refuses new Copilot messages in an existing session", async () => {
  const file = await put(".copilot/session-store.db", "");
  execute(file, "CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES('s');" +
    "CREATE TABLE messages(session_id TEXT,body TEXT)");
  const item = (await discoverConversations(["copilot"], { home })).conversations[0]!;
  execute(file, "INSERT INTO messages VALUES ('s','new')");
  await rejected(item, file);
});

it("refuses a changed Copilot message chunk identified by a foreign key", async () => {
  const file = await put(".copilot/session-store.db", "");
  execute(file, "CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES('s');" +
    "CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT); INSERT INTO messages VALUES(1,'s');" +
    "CREATE TABLE chunks(message_id INTEGER REFERENCES messages(id),body TEXT); INSERT INTO chunks VALUES(1,'old')");
  const item = (await discoverConversations(["copilot"], { home })).conversations[0]!;
  execute(file, "UPDATE chunks SET body='new'");
  await rejected(item, file);
});

it.each(["codex", "copilot"] as const)("refuses a vanished %s index even when the transcript remains", async (id) => {
  const file = id === "codex" ? await put(".codex/sessions/s.jsonl", '{"payload":{"id":"s"}}\n')
    : await put(".copilot/session-state/s/events.jsonl", "{}\n");
  const index = id === "codex" ? await put(".codex/session_index.jsonl", '{"id":"s","thread_name":"old"}\n')
    : await put(".copilot/session-store.db", "");
  if (id === "copilot") execute(index, "CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES('s')");
  const item = (await discoverConversations([id], { home })).conversations[0]!;
  await fixtureTrash(index);
  await rejected(item, file);
});

it("rejects a transcript rewritten between planning and the first move", async () => {
  const file = await put(".codex/sessions/s.jsonl", '{"payload":{"id":"s"}}\n{"text":"x"}\n');
  const time = new Date("2026-01-01T00:00:00Z");
  await fs.utimes(file, time, time);
  const items = (await discoverConversations(["codex"], { home })).conversations;
  let changed = false;
  const trash = vi.fn();
  const result = await deleteConversations(items, { home, trash, checkOpenPaths: async () => {
    if (!changed) {
      changed = true;
      await fs.writeFile(file, '{"payload":{"id":"s"}}\n{"text":"y"}\n');
      await fs.utimes(file, time, time);
    }
    return { supported: true, openPaths: [] };
  } });
  expect(changed).toBe(true);
  expect(trash).not.toHaveBeenCalled();
  expect(result.failures[0]?.error.message).toMatch(/changed after scanning/);
});

it.each(["history", "summary", "cache"])("rechecks Antigravity %s metadata for the selected ID", async (kind) => {
  const id = "11111111-1111-4111-8111-111111111111";
  const file = await put(".gemini/antigravity-cli/" + (kind === "summary" ? "conversation_summaries.db" :
    kind === "history" ? "history.jsonl" : "cache/last_conversations.json"), "");
  if (kind === "summary") execute(file, "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT," +
    "preview TEXT,last_modified_time INTEGER,workspace_uris TEXT); INSERT INTO conversation_summaries VALUES('" + id + "','old','',1,'/a')");
  else await fs.writeFile(file, JSON.stringify(kind === "history" ? { conversationId: id, display: "old" } : { old: id }));
  const item = (await discoverConversations(["antigravity"], { home })).conversations[0]!;
  if (kind === "summary") execute(file, "UPDATE conversation_summaries SET title='new'");
  else await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("old", "new"));
  await rejected(item, file);
});
