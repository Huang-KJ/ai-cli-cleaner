import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCliTestFixture, runCliCommand } from "./helpers/cli.js";
import * as artifacts from "../src/conversations/codex-artifacts.js";
import { PreflightChangeError } from "../src/conversations/types.js";
import { prepareClean } from "../src/cleaners/plan.js";
import { prepareCodexConversationMetadata } from "../src/conversations/codex-metadata.js";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => fixtureTrash(home, { force: true, recursive: true })));
});
const closed = async () => ({ supported: true, openPaths: [] as string[] });

describe("Codex bulk residual inventory", () => {
  it.each(["rollout", "index"])("classifies growth during the initial %s hash by source", async (source) => {
    const fixture = await makeFixture();
    const file = path.join(fixture.root, source === "rollout" ? "sessions/rollout-selected.jsonl" : "history.jsonl");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{"payload":{"id":"selected"}}\n');
    const access = fs.access.bind(fs);
    const spy = vi.spyOn(fs, "access").mockImplementation(async (target, mode) => {
      await access(target, mode);
      if (target === file) await fs.appendFile(file, '{}\n');
    });
    try {
      const result = await prepareCodexConversationMetadata(fixture.home, fixture.move).catch((error: unknown) => error);
      expect(result).toBeInstanceOf(Error);
      expect((result as Error).message).toContain("size changed during hashing");
      expect(result instanceof PreflightChangeError).toBe(source === "index");
    } finally { spy.mockRestore(); }
  });

  it("stops without retrying or stopping agents again when a rollout changes during preflight", async () => {
    const fixture = await makeFixture();
    const directory = path.join(fixture.root, "sessions");
    await fs.mkdir(directory);
    const file = path.join(directory, "rollout-selected.jsonl");
    const header = '{"payload":{"id":"selected"}}\n';
    const turn = '{"type":"event_msg"}\n';
    await fs.writeFile(file, header);
    const validate = artifacts.validateCodexRolloutPath;
    let reads = 0;
    const spy = vi.spyOn(artifacts, "validateCodexRolloutPath").mockImplementation(async (...args) => {
      const result = await validate(...args);
      // 先完成清冊摘要，再於第二次讀取首行後模擬代理追加一筆紀錄。
      if (args[0] === file && result.status === "valid" && ++reads === 2) await fs.appendFile(file, turn);
      return result;
    });
    const test = createCliTestFixture({
      stopAgents: vi.fn(async () => {}),
      confirm: vi.fn(async () => true).mockResolvedValueOnce(true).mockResolvedValue(false),
      prepareClean: vi.fn(async () => prepareClean(["codex"], {
        home: fixture.home, checkOpenPaths: closed, trash: fixture.move
      }))
    });
    try {
      const code = await runCliCommand(["clean", "--target", "codex", "--force-stop"], test.dependencies);
      expect(await fs.readFile(file, "utf8")).toBe(header + turn);
      expect(test.dependencies.prepareClean).toHaveBeenCalledOnce();
      expect(test.dependencies.stopAgents).toHaveBeenCalledOnce();
      expect(test.dependencies.sleep).not.toHaveBeenCalled();
      expect(code).toBe(1);
      expect(test.errors.join("\n")).toContain(file);
    } finally { spy.mockRestore(); }
  });

  it("includes the ID of a mixed-case JSONL rollout in the bulk index update", async () => {
    const fixture = await makeFixture();
    const directory = path.join(fixture.root, "archived_sessions");
    await fs.mkdir(directory);
    const file = path.join(directory, "selected.JsOnL");
    await fs.writeFile(file, '{"payload":{"id":"selected"}}\n');
    const plan = await prepareClean(["codex"], { home: fixture.home, checkOpenPaths: closed, trash: fixture.move });
    expect((await plan.execute()).failures).toEqual([]);
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))["pinned-thread-ids"]).toEqual(["nested", "remote-only"]);
  });

  it("uses the child thread for bulk cleanup without claiming its root session or parent", async () => {
    const fixture = await makeFixture();
    const file = path.join(fixture.root, "sessions", "rollout-selected.jsonl");
    await fs.mkdir(path.dirname(file));
    const payload = { id: "selected", session_id: "nested", parent_thread_id: "remote-only" };
    await fs.writeFile(file, JSON.stringify({ type: "session_meta", payload }) + "\n");
    const plan = await prepareClean(["codex"], { home: fixture.home, checkOpenPaths: closed, trash: fixture.move });
    await expect(artifacts.validateCodexRolloutPath(file, fixture.home, "nested")).resolves.toMatchObject({
      status: "invalid", reason: expect.stringMatching(/does not match the conversation ID/)
    });
    expect((await plan.execute()).failures).toEqual([]);
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))["pinned-thread-ids"]).toEqual(["nested", "remote-only"]);
  });

  it.each([
    ["duplicate ID", Buffer.from('{"payload":{"id":"other","id":"selected"}}'), /duplicate keys/i],
    ["conflicting IDs", Buffer.from('{"payload":{"id":"selected","thread_id":"other"}}'), /IDs.*match/i],
    ["conflicting thread IDs", Buffer.from('{"type":"session_meta","payload":{"id":"selected","thread_id":"other","session_id":"other"}}'), /IDs.*match/i],
    ["only a root ID", Buffer.from('{"type":"session_meta","payload":{"session_id":"nested"}}'), /missing a complete conversation ID/i],
    ["invalid root ID", Buffer.from('{"type":"session_meta","payload":{"id":"selected","session_id":17}}'), /ID/i],
    ["malformed root ID", Buffer.from('{"type":"session_meta","payload":{"id":"selected","session_id":"../SYNTHETIC_PRIVATE_BODY"}}'), /ID/i],
    ["ambiguous untyped IDs", Buffer.from('{"payload":{"id":"selected","session_id":"other"}}'), /IDs.*match/i],
    ["invalid UTF-8", Buffer.concat([Buffer.from('{"id":"selected","cwd":"'), Buffer.from([255]), Buffer.from('"}')]), /invalid UTF-8/i],
    ["malformed JSON", Buffer.from("SYNTHETIC_PRIVATE_BODY"), /invalid.*JSON/i]
  ] as const)("does not accept a rollout header with %s or echo its contents", async (_kind, contents, reason) => {
    const fixture = await makeFixture();
    const directory = path.join(fixture.root, "sessions");
    await fs.mkdir(directory);
    const file = path.join(directory, "rollout-selected.jsonl");
    await fs.writeFile(file, contents);
    const refusal = prepareClean(["codex"], { home: fixture.home, checkOpenPaths: closed, trash: fixture.move });
    await expect(refusal).rejects.toThrow(reason);
    await expect(refusal).rejects.not.toThrow(/SYNTHETIC_PRIVATE_BODY/);
    expect(await fs.readFile(file)).toEqual(contents);
  });

  it("preserves unreadable memory databases, sidecars, Markdown, and memory-only references by default", async () => {
    const fixture = await makeFixture();
    const files: string[] = [];
    for (const name of ["memories_1.sqlite", "memories_v2_1.sqlite"]) {
      const file = path.join(fixture.root, name);
      const database = new DatabaseSync(file);
      database.exec(`CREATE TABLE stage1_outputs(thread_id TEXT PRIMARY KEY, raw_memory TEXT);
        INSERT INTO stage1_outputs VALUES('selected', 'synthetic memory'), ('nested', 'synthetic retained memory')`);
      database.close();
      files.push(file);
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        await fs.writeFile(`${file}${suffix}`, "synthetic retained sidecar");
        files.push(`${file}${suffix}`);
      }
    }
    const markdown = path.join(fixture.root, "memories", "MEMORY.md");
    await fs.mkdir(path.dirname(markdown));
    await fs.writeFile(markdown, "合成長期記憶\n");
    files.push(markdown);
    const original = new Map(await Promise.all(files.map(async (file) => [file, await fs.readFile(file)] as const)));
    await fs.writeFile(path.join(fixture.root, "history.jsonl"), '{"session_id":"selected"}\n');
    for (const file of files) await fs.chmod(file, 0o000);
    try {
      const plan = await prepareClean(["codex"], {
        home: fixture.home,
        checkOpenPaths: async (paths) => {
          expect(paths.some((file) => file.includes("/.codex/memories"))).toBe(false);
          return closed();
        },
        trash: async (paths) => {
          expect(paths.some((file) => file.includes("/.codex/memories"))).toBe(false);
          await fixture.move(paths);
        }
      });
      expect(plan.entries.map((entry) => path.basename(entry.path))).toEqual(["history.jsonl"]);
      const result = await plan.execute();
      expect(result.failures).toEqual([]);
      expect(result.deleted.map((entry) => path.basename(entry.path))).toEqual(["history.jsonl"]);
    } finally {
      for (const file of files) await fs.chmod(file, 0o600);
    }
    for (const [file, bytes] of original) expect(await fs.readFile(file)).toEqual(bytes);
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))).toEqual({
      "pinned-thread-ids": ["nested", "remote-only"], theme: "dark"
    });
  });

  it("moves both memory database generations and removes their global references", async () => {
    const fixture = await makeFixture();
    const databases = ["memories_1.sqlite", "memories_v2_1.sqlite"];
    for (const file of databases) {
      const database = new DatabaseSync(path.join(fixture.root, file));
      database.exec(`CREATE TABLE stage1_outputs(thread_id TEXT PRIMARY KEY, raw_memory TEXT);
        CREATE TABLE jobs(kind TEXT, job_key TEXT, last_error TEXT, PRIMARY KEY(kind, job_key));
        CREATE TABLE consolidation_progress(singleton INTEGER PRIMARY KEY, max_thread_count INTEGER);
        INSERT INTO stage1_outputs VALUES('selected', 'synthetic memory');
        INSERT INTO jobs VALUES('memory_stage1', 'nested', 'synthetic error'),
          ('memory_consolidate_global', 'global', 'synthetic shared error');
        INSERT INTO consolidation_progress VALUES(1, 200)`);
      database.close();
    }
    const plan = await prepareClean(["codex"], { home: fixture.home, includeMemories: true, checkOpenPaths: closed, trash: fixture.move });
    expect(new Set(plan.entries.map((entry) => path.basename(entry.path)))).toEqual(new Set(databases));
    const result = await plan.execute();
    expect(result.failures).toEqual([]);
    expect(result.deleted).toHaveLength(2);
    for (const file of databases) await expect(fs.lstat(path.join(fixture.root, file))).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))).toEqual({
      "pinned-thread-ids": ["remote-only"], theme: "dark"
    });
  });

  it("guards v2 memory bytes changed after bulk preview", async () => {
    const fixture = await makeFixture();
    const file = path.join(fixture.root, "memories_v2_1.sqlite");
    const database = new DatabaseSync(file);
    database.exec("CREATE TABLE stage1_outputs(thread_id TEXT PRIMARY KEY); INSERT INTO stage1_outputs VALUES('selected')");
    database.close();
    const plan = await prepareClean(["codex"], { home: fixture.home, includeMemories: true, checkOpenPaths: closed, trash: fixture.move });
    const writer = new DatabaseSync(file);
    writer.exec("INSERT INTO stage1_outputs VALUES('concurrent')");
    writer.close();
    const before = await fs.readFile(file);
    await expect(plan.execute()).rejects.toThrow(/Metadata changed after preflight/);
    expect(await fs.readFile(file)).toEqual(before);
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))["pinned-thread-ids"]).toContain("selected");
  });

  it.each(["Alex Mac", "測試使用者"])(
    "moves complete dated storage trees only from the selected home %s",
    async (name) => {
      const fixture = await fs.realpath(await fixtureTemp(path.join(tmpdir(), "ai-cleaner-codex-dates-")));
      homes.push(fixture);
      const home = path.join(fixture, "Users", name);
      const root = path.join(home, ".codex");
      const workspace = path.join(home, "Documents", "Codex");
      const directories = ["sessions", "archived_sessions", "generated_images", "visualizations", "attachments", "shell_snapshots"];
      const payloads = [
        ["2023/01/02/rollout.jsonl", Buffer.from('{"type":"session_meta","payload":{"id":"dated-session"}}\n')],
        ["2025/12/31/project/output/deeper/artifact.bin", Buffer.from([0, 1, 127, 128, 255])],
        ["2026/10/15/nested/another/level/result.txt", Buffer.from("合成對話產物\n")]
      ] as const;
      const empty = "2024/06/03/empty";
      const trees = [
        ...directories.map((directory) => ({ source: path.join(root, directory), payloads, empty })),
        ...["2024-02-29", "2026-10-15"].map((date) => ({
          source: path.join(workspace, date),
          payloads: [["nested/another/level/payload.bin", Buffer.from([0, 128, 255, 10])]] as const,
          empty: "emptydir"
        }))
      ];
      for (const tree of trees) {
        await fs.mkdir(path.join(tree.source, tree.empty), { recursive: true });
        for (const [relative, bytes] of tree.payloads) {
          const file = path.join(tree.source, relative);
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, bytes);
        }
      }
      const retained = [
        [path.join(root, "auth.json"), '{"token":"synthetic-credential"}\n'],
        [path.join(root, "config.toml"), 'model = "synthetic-model"\n'],
        [path.join(root, "plugins", "installed", "plugin.json"), '{"enabled":true}\n'],
        [path.join(root, "skills", "custom", "SKILL.md"), "合成技能設定\n"],
        [path.join(home, "Desktop", "2026", "10", "15", "notes.txt"), "selected home outside Codex\n"],
        [path.join(workspace, "project", "nested", "source.txt"), "nondate project\n"],
        [path.join(workspace, "2026-10-14"), "date-named regular file\n"],
        [path.join(fixture, "Users", "Neighbor", ".codex", "sessions", "2023", "01", "02", "rollout.jsonl"), "neighbor conversation\n"],
        [path.join(fixture, "Users", "Neighbor", "Documents", "Codex", "2026-10-15", "nested", "payload.bin"), "neighbor workspace\n"]
      ] as const;
      for (const [file, text] of retained) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, text);
      }
      const trash = path.join(fixture, "fixture-trash");
      await fs.mkdir(trash);
      const destinations = new Map<string, string>();
      const move = async (files: string[]) => {
        for (const source of files) {
          const destination = path.join(trash, String(destinations.size));
          await fs.rename(source, destination);
          destinations.set(source, destination);
        }
      };

      const plan = await prepareClean(["codex"], { home, checkOpenPaths: closed, trash: move });
      const result = await plan.execute();

      expect(result.failures).toEqual([]);
      expect(new Set(result.deleted.map((entry) => entry.path))).toEqual(
        new Set(trees.map((tree) => tree.source))
      );
      for (const tree of trees) {
        await expect(fs.stat(tree.source)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.stat(path.join(tree.source, tree.empty))).rejects.toMatchObject({ code: "ENOENT" });
        const destination = destinations.get(tree.source);
        expect(destination).toBeDefined();
        expect((await fs.stat(path.join(destination!, tree.empty))).isDirectory()).toBe(true);
        for (const [relative, bytes] of tree.payloads) {
          expect(await fs.readFile(path.join(destination!, relative))).toEqual(bytes);
        }
      }
      expect((await fs.stat(workspace)).isDirectory()).toBe(true);
      for (const [file, text] of retained) expect(await fs.readFile(file)).toEqual(Buffer.from(text));
      expect((await prepareClean(["codex"], { home, checkOpenPaths: closed, trash: move })).entries).toEqual([]);
    }
  );

  it.each([
    ["sqlite/codex-thread-summaries-dev.db", "thread_turn_summaries", "host_key"],
    ["sqlite/codex-history-snapshots-dev.db", "app_server_history_snapshots", "host_id"],
    ["sqlite/codex-thread-summaries.db", "thread_turn_summaries", "host_key"],
    ["sqlite/codex-history-snapshots.db", "app_server_history_snapshots", "host_id"]
  ] as const)("removes orphan local %s rows and keeps remote rows/settings", async (file, table, host) => {
    const fixture = await makeFixture();
    const target = path.join(fixture.root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const database = new DatabaseSync(target);
    database.exec(`CREATE TABLE "${table}"(thread_id TEXT, "${host}" TEXT, body TEXT);
      INSERT INTO "${table}" VALUES('selected', 'local', 'local content'), ('selected', 'ssh:fixture', 'remote same ID'),
        ('nested', 'local:fixture', 'nested local'), ('remote-only', 'ssh:fixture', 'remote content'),
        ('unknown', NULL, 'unknown content')`);
    database.close();
    const result = await (await prepareClean(["codex"], {
      home: fixture.home, checkOpenPaths: closed, trash: fixture.move
    })).execute();
    expect(result.failures).toEqual([]);
    const retained = new DatabaseSync(target, { readOnly: true });
    try {
      expect(retained.prepare(`SELECT body FROM "${table}" ORDER BY body`).all()).toEqual([
        { body: "remote content" }, { body: "remote same ID" }, { body: "unknown content" }
      ]);
    } finally { retained.close(); }
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))).toEqual({
      "pinned-thread-ids": ["remote-only"], theme: "dark"
    });
  });

  it.each(["automation_runs", "inbox_items"])("removes %s-only local residual references", async (table) => {
    const fixture = await makeFixture();
    const target = path.join(fixture.root, "sqlite", "codex-dev.db");
    await fs.mkdir(path.dirname(target), { recursive: true });
    const database = new DatabaseSync(target);
    database.exec(`CREATE TABLE "${table}"(thread_id TEXT, body TEXT);
      INSERT INTO "${table}" VALUES('selected', 'selected residual'), ('nested', 'nested residual');
      CREATE TABLE local_thread_catalog(thread_id TEXT, host_id TEXT);
      INSERT INTO local_thread_catalog VALUES('remote-only', 'ssh:fixture')`);
    database.close();
    const result = await (await prepareClean(["codex"], {
      home: fixture.home, checkOpenPaths: closed, trash: fixture.move
    })).execute();
    expect(result.failures).toEqual([]);
    const retained = new DatabaseSync(target, { readOnly: true });
    try {
      expect(retained.prepare(`SELECT * FROM "${table}"`).all()).toEqual([]);
      expect(retained.prepare("SELECT * FROM local_thread_catalog").all()).toEqual([
        { thread_id: "remote-only", host_id: "ssh:fixture" }
      ]);
    } finally { retained.close(); }
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))).toEqual({
      "pinned-thread-ids": ["remote-only"], theme: "dark"
    });
  });

  it("cleans production and dev App databases side by side in WAL mode", async () => {
    const fixture = await makeFixture();
    const targets = ["codex.db", "codex-dev.db"].map((name) => path.join(fixture.root, "sqlite", name));
    await fs.mkdir(path.dirname(targets[0]!), { recursive: true });
    for (const [index, target] of targets.entries()) {
      // 模擬強制停止後殘留的 WAL：開啟期間複製主檔與 sidecar，資料只存在 -wal 內。
      const source = path.join(fixture.home, `fixture-source-${index}.db`);
      const database = new DatabaseSync(source);
      try {
        database.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
          CREATE TABLE local_thread_catalog(thread_id TEXT, host_id TEXT);
          INSERT INTO local_thread_catalog VALUES('selected', 'local'), ('remote-only', 'ssh:fixture')`);
        // nested 只存在於開發版資料庫，確認兩個資料庫都會提供可清除的 ID。
        if (index === 1) database.exec("INSERT INTO local_thread_catalog VALUES('nested', 'local:fixture')");
        // 正式版另有 ChatGPT 對話的暫存表；不屬 Codex 對話，必須原樣保留。
        if (index === 0) database.exec(`CREATE TABLE active_chat_turns(profile TEXT, account_id TEXT, user_id TEXT,
            thread_id TEXT, launch_id TEXT, observed_at_ms INTEGER);
          INSERT INTO active_chat_turns VALUES('profile', 'account', 'user', 'chat', 'launch', 1)`);
        for (const suffix of ["", "-wal", "-shm"]) await fs.copyFile(`${source}${suffix}`, `${target}${suffix}`);
      } finally { database.close(); }
    }
    const result = await (await prepareClean(["codex"], {
      home: fixture.home, checkOpenPaths: closed, trash: fixture.move
    })).execute();
    expect(result.failures).toEqual([]);
    for (const target of targets) {
      const retained = new DatabaseSync(target, { readOnly: true });
      try {
        expect(retained.prepare("SELECT * FROM local_thread_catalog").all()).toEqual([
          { thread_id: "remote-only", host_id: "ssh:fixture" }
        ]);
      } finally { retained.close(); }
    }
    const production = new DatabaseSync(targets[0]!, { readOnly: true });
    try {
      expect(production.prepare("SELECT thread_id FROM active_chat_turns").all()).toEqual([{ thread_id: "chat" }]);
    } finally { production.close(); }
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))).toEqual({
      "pinned-thread-ids": ["remote-only"], theme: "dark"
    });
  });

  it("guards auxiliary source bytes before any provider data is moved", async () => {
    const fixture = await makeFixture();
    const file = path.join(fixture.root, "logs_2.sqlite");
    const database = new DatabaseSync(file);
    database.exec("CREATE TABLE logs(thread_id TEXT, body TEXT); INSERT INTO logs VALUES('selected', 'synthetic')");
    database.close();
    const plan = await prepareCodexConversationMetadata(fixture.home, fixture.move);
    const writer = new DatabaseSync(file);
    writer.exec("INSERT INTO logs VALUES('new-id', 'concurrent synthetic')");
    writer.close();
    await expect(plan.validate()).rejects.toThrow(/Metadata changed after preflight/);
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))["pinned-thread-ids"]).toEqual([
      "selected", "nested", "remote-only"
    ]);
  });

  it("refuses malformed auxiliary IDs before changing bulk data", async () => {
    const fixture = await makeFixture();
    const file = path.join(fixture.root, "logs_2.sqlite");
    const database = new DatabaseSync(file);
    database.exec("CREATE TABLE logs(thread_id TEXT); INSERT INTO logs VALUES('../unsafe')");
    database.close();
    const before = await fs.readFile(file);
    await expect(prepareClean(["codex"], {
      home: fixture.home, checkOpenPaths: closed, trash: fixture.move
    })).rejects.toThrow(/Invalid conversation ID/);
    expect(await fs.readFile(file)).toEqual(before);
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))["pinned-thread-ids"]).toContain("selected");
  });

  it("cleans a rollout larger than the JSONL index limit and removes only its local reference", async () => {
    const fixture = await makeFixture();
    const directory = path.join(fixture.root, "sessions", "2026", "10", "01");
    await fs.mkdir(directory, { recursive: true });
    const file = path.join(directory, "rollout-selected.jsonl");
    await fs.writeFile(file, '{"type":"session_meta","payload":{"id":"selected"}}\n');
    // 用稀疏檔模擬大型對話；預檢只解析首行，仍須完整比對檔案內容。
    await fs.truncate(file, 72 * 1024 * 1024);
    const plan = await prepareClean(["codex"], { home: fixture.home, checkOpenPaths: closed, trash: fixture.move });
    expect((await fs.stat(file)).size).toBe(72 * 1024 * 1024);
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))["pinned-thread-ids"]).toContain("selected");
    const result = await plan.execute();
    expect(result.failures).toEqual([]);
    await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))["pinned-thread-ids"]).toEqual(["nested", "remote-only"]);
  });

  it("detects changes beyond 64 MiB in an archived rollout even if size and mtime are unchanged", async () => {
    const fixture = await makeFixture();
    const directory = path.join(fixture.root, "archived_sessions");
    await fs.mkdir(directory);
    const file = path.join(directory, "rollout-selected.jsonl");
    await fs.writeFile(file, '{"payload":{"id":"selected"}}\n');
    const offset = 64 * 1024 * 1024;
    await fs.truncate(file, offset + 1);
    await fs.utimes(file, 1700000000, 1700000000);
    const plan = await prepareClean(["codex"], { home: fixture.home, checkOpenPaths: closed, trash: fixture.move });
    const handle = await fs.open(file, "r+");
    try { await handle.write(Buffer.from("x"), 0, 1, offset); }
    finally { await handle.close(); }
    await fs.utimes(file, 1700000000, 1700000000);
    await expect(plan.execute()).rejects.toThrow(/contents changed after preflight/);
    expect((await fs.stat(file)).size).toBe(offset + 1);
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))["pinned-thread-ids"]).toContain("selected");
  });

  it.each(["session_index.jsonl", "history.jsonl"])("keeps the size limit on the shared %s index", async (name) => {
    const fixture = await makeFixture();
    const file = path.join(fixture.root, name);
    await fs.writeFile(file, "");
    await fs.truncate(file, 64 * 1024 * 1024 + 1);
    await expect(prepareClean(["codex"], { home: fixture.home, checkOpenPaths: closed, trash: fixture.move }))
      .rejects.toThrow(/JSONL resource limit exceeded/);
    expect((await fs.stat(file)).size).toBe(64 * 1024 * 1024 + 1);
  });

  it("explains why a rollout cannot be validated before changing bulk data", async () => {
    const fixture = await makeFixture();
    const directory = path.join(fixture.root, "sessions", "2026", "10", "01");
    await fs.mkdir(directory, { recursive: true });
    const rollout = path.join(directory, "rollout-2026-10-01T10-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl");
    await fs.writeFile(rollout, '{"type":"session_meta","payload":{}}\n');
    await expect(prepareClean(["codex"], {
      home: fixture.home, checkOpenPaths: closed, trash: fixture.move
    })).rejects.toThrow(/Cannot validate Codex rollout: .+ \(The first rollout line is missing a complete conversation ID\.\)/);
    expect(await fs.readFile(rollout, "utf8")).toBe('{"type":"session_meta","payload":{}}\n');
    expect(JSON.parse(await fs.readFile(fixture.global, "utf8"))["pinned-thread-ids"]).toContain("selected");
  });
});

async function makeFixture() {
  const home = await fs.realpath(await fixtureTemp(path.join(tmpdir(), "ai-cleaner-codex-bulk-inventory-")));
  homes.push(home);
  const root = path.join(home, ".codex");
  await fs.mkdir(root);
  const global = path.join(root, ".codex-global-state.json");
  await fs.writeFile(global, JSON.stringify({ "pinned-thread-ids": ["selected", "nested", "remote-only"], theme: "dark" }));
  let moved = 0;
  const move = async (files: string[]) => {
    const trash = path.join(home, "fixture-trash");
    await fs.mkdir(trash, { recursive: true });
    for (const source of files) await fs.rename(source, path.join(trash, String(moved++)));
  };
  return { home, root, global, move };
}
