import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverConversations } from "../src/conversations/discover.js";
import { deleteConversations } from "../src/conversations/delete.js";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => fixtureTrash(home, { force: true, recursive: true })));
});

describe("Codex malformed index ID", () => {
  it.each([
    ["session_index.jsonl", "link"], ["session_index.jsonl", "directory"],
    ["history.jsonl", "link"], ["history.jsonl", "directory"]
  ])("keeps valid rows visible but disabled when %s is a %s", async (name, kind) => {
    const home = await fixtureTemp(path.join(tmpdir(), "ai-cleaner-codex-index-"));
    homes.push(home);
    const root = path.join(home, ".codex");
    const other = name === "session_index.jsonl" ? "history.jsonl" : "session_index.jsonl";
    const key = other === "history.jsonl" ? "session_id" : "id";
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, other), JSON.stringify({ [key]: "known" }));
    const valid = await discoverConversations(["codex"], { home });
    expect(valid.conversations[0]?.disabledReason).toBeUndefined();
    if (kind === "link") await fs.symlink(path.join(home, "unused"), path.join(root, name));
    else await fs.mkdir(path.join(root, name));
    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.conversations.map((item) => item.id)).toEqual(["known"]);
    expect(discovery.conversations[0]?.disabledReason).toContain(name);
  });

  it.each([
    ["session_index.jsonl", '{"id":"ambiguous","id":"overwritten"}', /line 2.*duplicate keys/],
    ["history.jsonl", '{"session_id":"ambiguous","extra":{"a":1,"\\u0061":2}}', /line 2.*duplicate keys/],
    ["history.jsonl", "{broken", /Invalid Codex JSONL at line 2/],
    ["history.jsonl", "[]", /line 2 must be an object/],
    ["history.jsonl", '{"session_id":"a","thread_id":"b"}', /ID fields do not match/]
  ] as const)("keeps valid records around an invalid row in %s (%s)", async (name, invalid, reason) => {
    const home = await fs.realpath(await fixtureTemp(path.join(tmpdir(), "ai-cleaner-codex-index-")));
    homes.push(home);
    const root = path.join(home, ".codex");
    await fs.mkdir(root);
    const file = path.join(root, name);
    const key = name === "session_index.jsonl" ? "id" : "session_id";
    const original = [JSON.stringify({ [key]: "before" }), invalid, JSON.stringify({ [key]: "after" })].join("\n");
    await fs.writeFile(file, original);
    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.conversations.map(({ id }) => id).sort()).toEqual(["after", "before"]);
    expect(discovery.warnings.join("\n")).toMatch(reason);
    for (const item of discovery.conversations) expect(item.disabledReason).toMatch(reason);
    const result = await deleteConversations(discovery.conversations, {
      home, checkOpenPaths: async () => ({ supported: true, openPaths: [] }),
      trash: async () => { throw new Error("不得搬移任何資料"); }
    });
    expect(result.failures.map(({ error }) => error.message)).toEqual(
      discovery.conversations.map(({ disabledReason }) => disabledReason)
    );
    expect(await fs.readFile(file, "utf8")).toBe(original);
  });

  it.each([
    { id: "../invalid", thread_name: "invalid" },
    { id: "../invalid" },
    { id: "" },
    { id: 17 },
    { thread_id: "../invalid" }
  ])("keeps valid inventory visible and refuses deletion for invalid index record $id", async (invalid) => {
    const home = await fs.realpath(await fixtureTemp(path.join(tmpdir(), "ai-cleaner-codex-index-")));
    homes.push(home);
    const root = path.join(home, ".codex");
    const rollout = path.join(root, "sessions", "valid.jsonl");
    await fs.mkdir(path.dirname(rollout), { recursive: true });
    await fs.writeFile(rollout, `${JSON.stringify({ type: "session_meta", payload: { id: "valid" } })}\n`);
    const file = path.join(root, "session_index.jsonl");
    const index = `${JSON.stringify(invalid)}\n${JSON.stringify({ id: "index-only", thread_name: "valid title" })}\n`;
    await fs.writeFile(file, index);

    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.conversations.map((item) => item.id).sort()).toEqual(["index-only", "valid"]);
    expect(discovery.warnings.join("\n")).toMatch(/Codex session index format or conversation IDs cannot be fully validated; deletion disabled:/);
    expect(discovery.conversations.every((item) => Boolean(item.disabledReason))).toBe(true);
    const result = await deleteConversations(discovery.conversations, {
      home, checkOpenPaths: async () => ({ supported: true, openPaths: [] }),
      trash: async () => { throw new Error("不得搬移任何資料"); }
    });
    expect(result.deleted).toEqual([]);
    expect(result.failures).toHaveLength(2);
    expect(result.failures.every((item) => item.error.message === item.conversation.disabledReason)).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe(index);
    expect(await fs.readFile(rollout, "utf8")).toContain('"id":"valid"');
    await expect(fs.lstat(path.join(home, ".ai-cli-cleaner"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("discovers a valid index ID without a title and deletes its selected reference", async () => {
    const home = await fs.realpath(await fixtureTemp(path.join(tmpdir(), "ai-cleaner-codex-index-")));
    homes.push(home);
    const root = path.join(home, ".codex");
    await fs.mkdir(root);
    const file = path.join(root, "session_index.jsonl");
    await fs.writeFile(file, `${JSON.stringify({ id: "titleless" })}\n`);
    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.warnings).toEqual([]);
    expect(discovery.conversations).toHaveLength(1);
    expect(discovery.conversations[0]).toMatchObject({ id: "titleless", title: "titleless" });
    expect(discovery.conversations[0]?.disabledReason).toBeUndefined();
    const result = await deleteConversations(discovery.conversations, {
      home, checkOpenPaths: async () => ({ supported: true, openPaths: [] }),
      trash: async (files) => {
        const directory = path.join(home, "fixture-trash");
        await fs.mkdir(directory, { recursive: true });
        for (const source of files) await fs.rename(source, path.join(directory, path.basename(source)));
      }
    });
    expect(result.failures).toEqual([]);
    expect(result.deleted).toHaveLength(1);
    expect(await fs.readFile(file, "utf8")).toBe("");
  });
});
