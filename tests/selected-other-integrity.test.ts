import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverConversations } from "../src/conversations/discover.js";
import { deleteConversations } from "../src/conversations/delete.js";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => fixtureTrash(home, { recursive: true, force: true })));
});

async function fixture() {
  const home = await fs.realpath(await fixtureTemp(path.join(tmpdir(), "ai-cleaner-selected-other-")));
  homes.push(home);
  let counter = 0;
  const moved: string[] = [];
  return {
    home, moved, checkOpenPaths: async () => ({ supported: true, openPaths: [] as string[] }),
    trash: async (files: string[]) => {
      const sink = path.join(home, "trash");
      await fs.mkdir(sink, { recursive: true });
      for (const file of files) {
        await fs.rename(file, path.join(sink, String(counter++)));
        moved.push(file);
      }
    }
  };
}

describe("other selected conversation ownership", () => {
  it("previews file-only Grok sessions without creating an empty private database copy", async () => {
    const item = await fixture();
    const selected = path.join(item.home, ".grok", "sessions", "group", "selected");
    await fs.mkdir(selected, { recursive: true });
    const file = path.join(selected, "summary.json");
    await fs.writeFile(file, '{"info":{"id":"selected"}}');
    const discovery = await discoverConversations(["grok"], item);
    const temporary = vi.spyOn(fs, "mkdtemp");
    try {
      const result = await deleteConversations(discovery.conversations, { ...item, dryRun: true });
      expect(result.previewed.map(({ id }) => id)).toEqual(["selected"]);
      expect(temporary).not.toHaveBeenCalled();
      expect(item.moved).toEqual([]);
      expect(await fs.readFile(file, "utf8")).toBe('{"info":{"id":"selected"}}');
    } finally { temporary.mockRestore(); }
  });

  it("refuses duplicate session identifiers in a Grok summary instead of trusting the last one", async () => {
    const item = await fixture();
    const selected = path.join(item.home, ".grok", "sessions", "group", "selected");
    await fs.mkdir(selected, { recursive: true });
    const file = path.join(selected, "summary.json");
    const content = '{"info":{"id":"retained","id":"selected"}}';
    await fs.writeFile(file, content);
    const discovery = await discoverConversations(["grok"], item);
    expect(discovery.conversations[0]?.disabledReason).toMatch(/duplicate keys/i);
    const result = await deleteConversations(discovery.conversations, item);
    expect(result.deleted).toEqual([]);
    expect(item.moved).toEqual([]);
    expect(await fs.readFile(file, "utf8")).toBe(content);
  });

  it("deletes Copilot data linked through explicit foreign keys while preserving another session", async () => {
    const item = await fixture();
    const root = path.join(item.home, ".copilot");
    const selected = path.join(root, "session-state", "selected");
    await fs.mkdir(selected, { recursive: true });
    await fs.writeFile(path.join(selected, "events.jsonl"), "synthetic selected transcript");
    const file = path.join(root, "session-store.db");
    const database = new DatabaseSync(file);
    try {
      database.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE sessions(id TEXT PRIMARY KEY);
        CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id), body TEXT);
        CREATE TABLE chunks(id TEXT PRIMARY KEY, message_id TEXT REFERENCES messages(id), body TEXT);
        CREATE TABLE details(chunk_id TEXT REFERENCES chunks(id), body TEXT);
        INSERT INTO sessions VALUES('selected'),('retained');
        INSERT INTO messages VALUES('message-a','selected','remove'),('message-b','retained','keep');
        INSERT INTO chunks VALUES('chunk-a','message-a','remove chunk'),('chunk-b','message-b','keep chunk');
        INSERT INTO details VALUES('chunk-a','remove detail'),('chunk-b','keep detail');`);
    } finally { database.close(); }
    const discovery = await discoverConversations(["copilot"], item);
    const result = await deleteConversations(discovery.conversations.filter(({ id }) => id === "selected"), item);
    expect(result.failures).toEqual([]);
    expect(result.deleted.map(({ id }) => id)).toEqual(["selected"]);
    const checked = new DatabaseSync(file, { readOnly: true });
    try {
      expect(checked.prepare("SELECT * FROM sessions").all()).toEqual([{ id: "retained" }]);
      expect(checked.prepare("SELECT * FROM messages").all()).toEqual([{ id: "message-b", session_id: "retained", body: "keep" }]);
      expect(checked.prepare("SELECT * FROM chunks").all()).toEqual([{ id: "chunk-b", message_id: "message-b", body: "keep chunk" }]);
      expect(checked.prepare("SELECT * FROM details").all()).toEqual([{ chunk_id: "chunk-b", body: "keep detail" }]);
      expect(checked.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { checked.close(); }
    await expect(fs.lstat(selected)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("follows composite Copilot keys in reverse table order and preserves nullable or unrelated rows", async () => {
    const item = await fixture();
    const root = path.join(item.home, ".copilot");
    await fs.mkdir(root, { recursive: true });
    const file = path.join(root, "session-store.db");
    const database = new DatabaseSync(file);
    try {
      database.exec(`CREATE TABLE details(id INTEGER PRIMARY KEY, chunk INTEGER REFERENCES chunks(id), value BLOB);
        CREATE TABLE chunks(id INTEGER PRIMARY KEY, room TEXT, seq TEXT, FOREIGN KEY(room,seq) REFERENCES messages);
        CREATE TABLE messages(room TEXT, seq TEXT, session_id TEXT REFERENCES sessions(id), PRIMARY KEY(room,seq));
        CREATE TABLE sessions(id TEXT PRIMARY KEY);
        INSERT INTO sessions VALUES('selected'),('retained');
        INSERT INTO messages VALUES('a|b','c','selected'),('a','b|c','retained'),('a|b','d','retained');
        INSERT INTO chunks VALUES(1,'a|b','c'),(2,'a','b|c'),(3,'a|b','d'),(4,NULL,'c'),(5,'a|b','c');
        INSERT INTO details VALUES(1,1,X'00ff'),(2,2,X'0100'),(3,3,X'0101'),(4,4,X'0200'),(5,5,X'0300');`);
    } finally { database.close(); }
    const found = await discoverConversations(["copilot"], item);
    expect(found.warnings).toEqual([]);
    const selected = found.conversations.filter(({ id }) => id === "selected");
    const original = await fs.readFile(file);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    let deletes: string[];
    try {
      const preview = await deleteConversations(selected, { ...item, dryRun: true });
      expect(preview.failures).toEqual([]);
      expect(preview.previewed).toHaveLength(1);
      deletes = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.startsWith('DELETE FROM "chunks"'));
    } finally { prepare.mockRestore(); }
    expect(await fs.readFile(file)).toEqual(original);
    const result = await deleteConversations(selected, item);
    expect(result.failures).toEqual([]);
    const checked = new DatabaseSync(file, { readOnly: true });
    try {
      expect(checked.prepare("SELECT id FROM chunks ORDER BY id").all()).toEqual([{ id: 2 }, { id: 3 }, { id: 4 }]);
      expect(checked.prepare("SELECT id, hex(value) AS body FROM details ORDER BY id").all())
        .toEqual([{ id: 2, body: "0100" }, { id: 3, body: "0101" }, { id: 4, body: "0200" }]);
      expect(checked.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { checked.close(); }
    expect(deletes).toHaveLength(1);
  });

  it("does not propagate ownership along a foreign key with a different JS type", async () => {
    const item = await fixture();
    const root = path.join(item.home, ".copilot");
    await fs.mkdir(root, { recursive: true });
    const file = path.join(root, "session-store.db");
    const database = new DatabaseSync(file);
    try {
      database.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY);
        CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT REFERENCES sessions(id));
        CREATE TABLE links(parent TEXT REFERENCES messages(id) ON DELETE CASCADE);
        INSERT INTO sessions VALUES('selected');
        INSERT INTO messages VALUES(1,'selected');
        INSERT INTO links VALUES('1');`);
    } finally { database.close(); }
    const original = await fs.readFile(file);
    const found = await discoverConversations(["copilot"], item);
    const result = await deleteConversations(found.conversations, item);
    expect(result.failures[0]?.error.message).toMatch(/Unselected data in links/);
    expect(item.moved).toEqual([]);
    expect(await fs.readFile(file)).toEqual(original);
  });

  it("disables Grok deletion across groups when a missing summary prevents child validation", async () => {
    const item = await fixture();
    const root = path.join(item.home, ".grok", "sessions");
    const missing = path.join(root, "group-a", "unknown");
    const valid = path.join(root, "group-b", "known");
    await fs.mkdir(missing, { recursive: true });
    await fs.mkdir(valid, { recursive: true });
    await fs.writeFile(path.join(valid, "summary.json"), JSON.stringify({ info: { id: "known" } }));
    const discovery = await discoverConversations(["grok"], item);
    expect(discovery.conversations.map(({ id }) => id).sort()).toEqual(["known", "unknown"]);
    expect(discovery.warnings.join("\n")).toContain(path.join(missing, "summary.json"));
    expect(discovery.conversations.find(({ id }) => id === "unknown")?.disabledReason).toMatch(/summary is missing/);
    expect(discovery.conversations.find(({ id }) => id === "known")?.disabledReason).toMatch(/child conversations cannot be validated/);
    const result = await deleteConversations(discovery.conversations, item);
    expect(result.failures.map(({ error }) => error.message)).toEqual(
      discovery.conversations.map(({ disabledReason }) => disabledReason)
    );
    expect(item.moved).toEqual([]);
  });

  it("refuses conflicting Grok summary identifiers before deleting a conversation", async () => {
    const item = await fixture();
    const selected = path.join(item.home, ".grok", "sessions", "group", "selected");
    await fs.mkdir(selected, { recursive: true });
    const file = path.join(selected, "summary.json");
    const contents = JSON.stringify({ info: { id: "selected", session_id: "retained" } });
    await fs.writeFile(file, contents);
    const discovery = await discoverConversations(["grok"], item);
    expect(discovery.conversations[0]?.disabledReason).toMatch(/identifiers conflict/);
    const result = await deleteConversations(discovery.conversations, item);
    expect(result.deleted).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(item.moved).toEqual([]);
    expect(await fs.readFile(file, "utf8")).toBe(contents);
  });

  it("refuses Copilot foreign-key rows shared by selected and retained messages", async () => {
    const item = await fixture();
    const root = path.join(item.home, ".copilot");
    await fs.mkdir(root, { recursive: true });
    const file = path.join(root, "session-store.db");
    const database = new DatabaseSync(file);
    try {
      database.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY);
        CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id));
        CREATE TABLE links(left_id TEXT REFERENCES messages(id), right_id TEXT REFERENCES messages(id), body TEXT);
        INSERT INTO sessions VALUES('selected'),('retained');
        INSERT INTO messages VALUES('message-a','selected'),('message-b','retained');
        INSERT INTO links VALUES('message-a','message-b','shared content');`);
    } finally { database.close(); }
    const original = await fs.readFile(file);
    const discovery = await discoverConversations(["copilot"], item);
    const result = await deleteConversations(discovery.conversations.filter(({ id }) => id === "selected"), item);
    expect(result.deleted).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(item.moved).toEqual([]);
    expect(await fs.readFile(file)).toEqual(original);
  });

  it.each(["missing", "synchronized"] as const)("handles Copilot external-content indexes with %s DELETE synchronization", async (mode) => {
    const item = await fixture();
    const root = path.join(item.home, ".copilot");
    const selected = path.join(root, "session-state", "selected");
    await fs.mkdir(selected, { recursive: true });
    const transcript = path.join(selected, "events.jsonl");
    await fs.writeFile(transcript, "selected transcript");
    const file = path.join(root, "session-store.db");
    const database = new DatabaseSync(file);
    try {
      database.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY);
        CREATE TABLE messages(session_id TEXT, body TEXT);
        CREATE VIRTUAL TABLE messages_fts USING fts5(session_id UNINDEXED, body, content='messages');
        INSERT INTO sessions VALUES('selected'),('retained');
        INSERT INTO messages VALUES('selected','selectedsecret'),('retained','retainedsecret');
        INSERT INTO messages_fts(messages_fts) VALUES('rebuild');`);
      if (mode === "synchronized") {
        database.exec(`CREATE TRIGGER messages_delete AFTER DELETE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, session_id, body)
            VALUES('delete', old.rowid, old.session_id, old.body); END;`);
      }
      expect(database.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'selectedsecret'").all()).toEqual([{ rowid: 1 }]);
    } finally { database.close(); }
    const original = await fs.readFile(file);
    const discovery = await discoverConversations(["copilot"], item);
    const result = await deleteConversations(discovery.conversations.filter(({ id }) => id === "selected"), item);
    if (mode === "missing") {
      expect(result.deleted).toEqual([]);
      expect(result.failures).toHaveLength(1);
      expect(item.moved).toEqual([]);
      expect(await fs.readFile(file)).toEqual(original);
      expect(await fs.readFile(transcript, "utf8")).toBe("selected transcript");
    } else {
      expect(result.failures).toEqual([]);
      expect(result.deleted.map(({ id }) => id)).toEqual(["selected"]);
      await expect(fs.lstat(transcript)).rejects.toMatchObject({ code: "ENOENT" });
    }
    const checked = new DatabaseSync(file, { readOnly: true });
    try {
      expect(checked.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'selectedsecret'").all())
        .toEqual(mode === "missing" ? [{ rowid: 1 }] : []);
      expect(checked.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'retainedsecret'").all()).toEqual([{ rowid: 2 }]);
      expect(checked.prepare("SELECT * FROM messages WHERE session_id='retained'").all())
        .toEqual([{ session_id: "retained", body: "retainedsecret" }]);
    } finally { checked.close(); }
  });
});
