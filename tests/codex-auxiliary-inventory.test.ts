import { fixtureHomeAlias, fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverConversations } from "../src/conversations/discover.js";
import { deleteConversations } from "../src/conversations/delete.js";
import { getCodexMetadataPaths } from "../src/conversations/codex-paths.js";
import { prepareCodexThreadsMetadata } from "../src/conversations/codex-metadata.js";
import { prepareClean } from "../src/cleaners/plan.js";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => fixtureTrash(home, { force: true, recursive: true })));
});

const sources = [
  ["thread_history_1.sqlite", "thread_items"],
  ["thread_history_1.sqlite", "thread_realtime_items"],
  ["thread_history_1.sqlite", "thread_turns"],
  ["thread_history_1.sqlite", "thread_history_projection_state"],
  ["logs_2.sqlite", "logs"],
  ["goals_1.sqlite", "thread_goals"],
  ["goals_1.sqlite", "thread_goal_continuation_deferrals"],
  ["memories_1.sqlite", "stage1_outputs"],
  ["memories_v2_1.sqlite", "stage1_outputs"],
  ["queue_1.sqlite", "queued_items"],
  ["queue_1.sqlite", "queued_thread_revisions"],
  ["sqlite/codex-dev.db", "automation_runs"],
  ["sqlite/codex-dev.db", "inbox_items"],
  ["sqlite/codex.db", "automation_runs"],
  ["sqlite/codex.db", "inbox_items"]
] as const;

describe("Codex auxiliary metadata-only inventory", () => {
  it.each([false, true])("preserves unreadable memory stores and Markdown by default; preview=%s", async (dryRun) => {
    const home = await makeHome();
    const memory = await seedMemories(home);
    const rollout = path.join(home, ".codex", "sessions", "selected.jsonl");
    await fs.mkdir(path.dirname(rollout));
    await fs.writeFile(rollout, '{"type":"session_meta","payload":{"id":"selected"}}\n');
    const discovered = await discoverConversations(["codex"], { home });
    expect(discovered.warnings).toEqual([]);
    expect(discovered.conversations.map((item) => item.id)).toEqual(["selected"]);
    expect(discovered.conversations[0]?.guardPaths.some((file) => file.includes("/.codex/memories"))).toBe(false);
    const optedIn = await discoverConversations(["codex"], { home, includeMemories: true });
    const selected = optedIn.conversations.find((item) => item.id === "selected")!;
    const move = movingTrash(home);
    for (const file of memory.keys()) await fs.chmod(file, 0o000);
    try {
      const result = await deleteConversations([selected], {
        home, dryRun,
        checkOpenPaths: async (files) => {
          expect(files.some((file) => file.includes("/.codex/memories"))).toBe(false);
          return closed();
        },
        trash: async (files) => {
          expect(files.some((file) => file.includes("/.codex/memories"))).toBe(false);
          await move(files);
        }
      });
      expect(result.failures).toEqual([]);
      expect(dryRun ? result.previewed : result.deleted).toEqual([selected]);
      const remaining = await discoverConversations(["codex"], { home });
      expect(remaining.warnings).toEqual([]);
      expect(remaining.conversations.map((item) => item.id)).toEqual(dryRun ? ["selected"] : []);
    } finally {
      for (const file of memory.keys()) await fs.chmod(file, 0o600);
    }
    for (const [file, bytes] of memory) expect(await fs.readFile(file)).toEqual(bytes);
    await expect(fs.lstat(path.join(home, ".ai-cli-cleaner"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to report memory-only opt-in candidates deleted when memories are preserved", async () => {
    const home = await makeHome();
    const memory = await seedMemories(home);
    expect((await discoverConversations(["codex"], { home })).conversations).toEqual([]);
    const optedIn = await discoverConversations(["codex"], { home, includeMemories: true });
    const selected = optedIn.conversations.find((item) => item.id === "selected")!;
    expect(selected.dataPaths).toEqual([]);
    for (const file of memory.keys()) await fs.chmod(file, 0o000);
    try {
      const result = await deleteConversations([selected], {
        home, checkOpenPaths: closed, trash: async () => { throw new Error("不得搬移資料"); }
      });
      expect(result.deleted).toEqual([]);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]?.error.message).toMatch(/Memory-only conversations are preserved/);
    } finally {
      for (const file of memory.keys()) await fs.chmod(file, 0o600);
    }
    for (const [file, bytes] of memory) expect(await fs.readFile(file)).toEqual(bytes);
    await expect(fs.lstat(path.join(home, ".ai-cli-cleaner"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["offline", "preview"] as const)("excludes supplied memory metadata paths from the default %s API", async (label) => {
    const home = await makeHome();
    const memory = await seedMemories(home);
    const paths = getCodexMetadataPaths(home, { includeMemories: true });
    for (const file of memory.keys()) await fs.chmod(file, 0o000);
    try {
      const plan = await prepareCodexThreadsMetadata(home, paths, ["selected"], async () => { throw new Error("不得搬移資料"); },
        [], { preview: label === "preview" });
      expect(plan.paths.some((file) => file.includes("/.codex/memories"))).toBe(false);
      expect(plan.operations).toEqual([]);
      if (label === "preview") {
        await expect(plan.prepareRecovery()).rejects.toThrow("A preview plan cannot create deletion backups.");
        await expect(plan.execute()).rejects.toThrow("A preview plan cannot execute deletion.");
      } else {
        await plan.prepareRecovery();
        await plan.execute();
      }
    } finally {
      for (const file of memory.keys()) await fs.chmod(file, 0o600);
    }
    for (const [file, bytes] of memory) expect(await fs.readFile(file)).toEqual(bytes);
  });

  it.each(["memories_1.sqlite", "memories_v2_1.sqlite"])(
    "discovers stage-1-only jobs and preserves shared jobs when deleting from %s", async (file) => {
      const home = await makeHome();
      const database = await makeDatabase(home, file);
      database.exec(`CREATE TABLE stage1_outputs(thread_id TEXT PRIMARY KEY, raw_memory TEXT);
        CREATE TABLE jobs(kind TEXT, job_key TEXT, last_error TEXT, PRIMARY KEY(kind, job_key));
        CREATE TABLE consolidation_progress(singleton INTEGER PRIMARY KEY, max_thread_count INTEGER);
        INSERT INTO stage1_outputs VALUES('retained', 'synthetic retained memory');
        INSERT INTO jobs VALUES('memory_stage1', 'selected', 'synthetic selected error'),
          ('memory_stage1', 'retained', 'synthetic retained error'),
          ('memory_consolidate_global', 'global', 'synthetic shared error'),
          ('future_kind', 'selected', 'synthetic unrelated error');
        INSERT INTO consolidation_progress VALUES(1, 200)`);
      database.close();
      const discovery = await discoverConversations(["codex"], { home, includeMemories: true });
      expect(discovery.warnings).toEqual([]);
      expect(discovery.conversations.map((item) => item.id).sort()).toEqual(["retained", "selected"]);
      const selected = discovery.conversations.find((item) => item.id === "selected")!;
      const result = await deleteConversations([selected], { home, includeMemories: true, checkOpenPaths: closed, trash: movingTrash(home) });
      expect(result.failures).toEqual([]);
      const retained = new DatabaseSync(path.join(home, ".codex", file), { readOnly: true });
      try {
        expect(retained.prepare("SELECT * FROM stage1_outputs").all()).toEqual([
          { thread_id: "retained", raw_memory: "synthetic retained memory" }
        ]);
        expect(retained.prepare("SELECT * FROM jobs ORDER BY kind").all()).toEqual([
          { kind: "future_kind", job_key: "selected", last_error: "synthetic unrelated error" },
          { kind: "memory_consolidate_global", job_key: "global", last_error: "synthetic shared error" },
          { kind: "memory_stage1", job_key: "retained", last_error: "synthetic retained error" }
        ]);
        expect(retained.prepare("SELECT * FROM consolidation_progress").all()).toEqual([
          { singleton: 1, max_thread_count: 200 }
        ]);
      } finally { retained.close(); }
    }
  );

  it.each(["missing-stage1", "missing-kind", "unsafe-job-key"])(
    "refuses unsupported v2 memory %s before moving conversation files", async (kind) => {
      const home = await makeHome();
      const history = path.join(home, ".codex", "history.jsonl");
      const original = '{"session_id":"valid"}\n';
      await fs.writeFile(history, original);
      const database = await makeDatabase(home, "memories_v2_1.sqlite");
      if (kind !== "missing-stage1") database.exec("CREATE TABLE stage1_outputs(thread_id TEXT)");
      if (kind === "missing-kind") database.exec("CREATE TABLE jobs(job_key TEXT)");
      else {
        database.exec("CREATE TABLE jobs(kind TEXT, job_key TEXT)");
        database.prepare("INSERT INTO jobs VALUES('memory_stage1', ?)")
          .run(kind === "unsafe-job-key" ? "../unsafe" : "selected");
      }
      database.close();
      const before = await fs.readFile(path.join(home, ".codex", "memories_v2_1.sqlite"));
      const discovery = await discoverConversations(["codex"], { home, includeMemories: true });
      expect(discovery.conversations[0]?.disabledReason).toBeTruthy();
      expect(discovery.conversations.every((item) => item.disabledReason)).toBe(true);
      expect(discovery.warnings.join("\n")).toMatch(
        kind === "missing-stage1" ? /Missing required table stage1_outputs/
          : kind === "missing-kind" ? /missing required column kind/ : /Invalid conversation ID/
      );
      const result = await deleteConversations(discovery.conversations, {
        home, includeMemories: true, checkOpenPaths: closed, trash: async () => { throw new Error("不得搬移資料"); }
      });
      expect(result.deleted).toEqual([]);
      expect(result.failures).toHaveLength(discovery.conversations.length);
      expect(await fs.readFile(history, "utf8")).toBe(original);
      expect(await fs.readFile(path.join(home, ".codex", "memories_v2_1.sqlite"))).toEqual(before);
    }
  );

  it.each(sources)("discovers and deletes only the selected residual ID in %s/%s", async (file, table) => {
    const home = await makeHome();
    const includeMemories = file.startsWith("memories");
    const database = await makeDatabase(home, file);
    database.exec(`CREATE TABLE "${table}"(thread_id TEXT, body TEXT);
      INSERT INTO "${table}" VALUES('selected', 'synthetic selected content'), ('retained', 'synthetic retained content')`);
    database.close();
    const discovery = await discoverConversations(["codex"], { home, includeMemories });
    expect(discovery.warnings).toEqual([]);
    expect(discovery.conversations.map((item) => item.id).sort()).toEqual(["retained", "selected"]);
    expect(discovery.conversations.every((item) => item.dataPaths.length === 0)).toBe(true);
    const selected = discovery.conversations.find((item) => item.id === "selected")!;
    expect(selected.disabledReason).toBeUndefined();
    const result = await deleteConversations([selected], { home, includeMemories, checkOpenPaths: closed, trash: movingTrash(home) });
    expect(result.failures).toEqual([]);
    expect(result.deleted).toEqual([selected]);
    const retained = new DatabaseSync(path.join(home, ".codex", file), { readOnly: true });
    try {
      expect(retained.prepare(`SELECT * FROM "${table}"`).all()).toEqual([
        { thread_id: "retained", body: "synthetic retained content" }
      ]);
    } finally { retained.close(); }
  });

  it.each([
    ["sqlite/codex-thread-summaries-dev.db", "thread_turn_summaries", "host_key"],
    ["sqlite/codex-history-snapshots-dev.db", "app_server_history_snapshots", "host_id"],
    ["sqlite/codex-thread-summaries.db", "thread_turn_summaries", "host_key"],
    ["sqlite/codex-history-snapshots.db", "app_server_history_snapshots", "host_id"]
  ] as const)("excludes remote-only IDs and preserves remote rows in %s", async (file, table, host) => {
    const home = await makeHome();
    const database = await makeDatabase(home, file);
    database.exec(`CREATE TABLE "${table}"(thread_id TEXT, "${host}" TEXT COLLATE NOCASE, body TEXT);
      INSERT INTO "${table}" VALUES('selected', 'local', 'local selected'),
        ('selected', 'ssh:fixture', 'remote selected'), ('nested', 'local:fixture', 'nested local'),
        ('remote-case', 'Local:fixture', 'remote case'), ('remote-upper', 'LOCAL', 'remote upper'),
        ('remote-only', 'ssh:fixture', 'remote'), ('unknown', NULL, 'unknown'), ('locality', 'locality', 'unknown')`);
    database.close();
    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.warnings).toEqual([]);
    expect(discovery.conversations.map((item) => item.id).sort()).toEqual(["nested", "selected"]);
    const selected = discovery.conversations.find((item) => item.id === "selected")!;
    const result = await deleteConversations([selected], { home, checkOpenPaths: closed, trash: movingTrash(home) });
    expect(result.failures).toEqual([]);
    const retained = new DatabaseSync(path.join(home, ".codex", file), { readOnly: true });
    try {
      expect(retained.prepare(`SELECT body FROM "${table}" ORDER BY body`).all()).toEqual([
        { body: "nested local" }, { body: "remote" }, { body: "remote case" }, { body: "remote selected" },
        { body: "remote upper" }, { body: "unknown" }, { body: "unknown" }
      ]);
    } finally { retained.close(); }
  });

  it.each(["local_thread_catalog", "thread_timeline_ledger", "local_thread_catalog_scan_entries", "live_visualization_suggestions"])(
    "supports optional App host columns in %s while preserving remote rows", async (table) => {
      for (const host of [false, true]) {
        const home = await makeHome();
        const database = await makeDatabase(home, "sqlite/codex-dev.db");
        database.exec(`CREATE TABLE "${table}"(thread_id TEXT${host ? ", host_id TEXT COLLATE NOCASE" : ""});
          INSERT INTO "${table}" VALUES('selected'${host ? ", 'local:fixture'" : ""}), ('retained'${host ? ", 'local'" : ""})`);
        if (host) database.exec(`INSERT INTO "${table}" VALUES('selected', 'ssh:fixture'), ('remote-only', 'ssh:fixture'),
          ('remote-case', 'Local:fixture'), ('remote-upper', 'LOCAL'), ('unknown', NULL)`);
        database.close();
        const discovery = await discoverConversations(["codex"], { home });
        expect(discovery.warnings).toEqual([]);
        expect(discovery.conversations.map((item) => item.id).sort()).toEqual(["retained", "selected"]);
        const selected = discovery.conversations.find((item) => item.id === "selected")!;
        const result = await deleteConversations([selected], { home, checkOpenPaths: closed, trash: movingTrash(home) });
        expect(result.failures).toEqual([]);
        const retained = new DatabaseSync(path.join(home, ".codex", "sqlite/codex-dev.db"), { readOnly: true });
        try {
          expect(retained.prepare(`SELECT thread_id FROM "${table}" ORDER BY thread_id`).all()).toEqual(
            (host ? ["remote-case", "remote-only", "remote-upper", "retained", "selected", "unknown"] : ["retained"])
              .map((thread_id) => ({ thread_id }))
          );
        } finally { retained.close(); }
      }
    }
  );

  it("deletes only exact local hosts when several hosts share a thread ID", async () => {
    const home = await makeHome();
    const file = "sqlite/codex-dev.db";
    const database = await makeDatabase(home, file);
    database.exec(`CREATE TABLE local_thread_catalog(thread_id TEXT, host_id TEXT COLLATE NOCASE);
      INSERT INTO local_thread_catalog VALUES('selected', 'local'), ('selected', 'local:fixture'),
        ('selected', 'Local:fixture'), ('selected', 'LOCAL'), ('selected', 'ssh:fixture')`);
    database.close();
    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.conversations.map(({ id }) => id)).toEqual(["selected"]);
    const result = await deleteConversations(discovery.conversations, { home, checkOpenPaths: closed, trash: movingTrash(home) });
    expect(result.failures).toEqual([]);
    const retained = new DatabaseSync(path.join(home, ".codex", file), { readOnly: true });
    try {
      expect(retained.prepare("SELECT host_id FROM local_thread_catalog ORDER BY rowid").all()).toEqual([
        { host_id: "Local:fixture" }, { host_id: "LOCAL" }, { host_id: "ssh:fixture" }
      ]);
    } finally { retained.close(); }
  });

  it.each(["thread_history_1.sqlite", "goals_1.sqlite", "queue_1.sqlite", "sqlite/codex-dev.db", "sqlite/codex.db"])(
    "refuses an unknown table layout in %s without modifying safe inventory", async (file) => {
      const home = await makeHome();
      const history = path.join(home, ".codex", "history.jsonl");
      const original = '{"session_id":"valid"}\n';
      await fs.writeFile(history, original);
      const database = await makeDatabase(home, file);
      database.exec("CREATE TABLE unknown_conversations(thread_id TEXT); INSERT INTO unknown_conversations VALUES('unknown')");
      database.close();
      const discovery = await discoverConversations(["codex"], { home });
      expect(discovery.conversations.map((item) => item.id)).toEqual(["valid"]);
      expect(discovery.conversations[0]?.disabledReason).toMatch(/No recognized conversation table/);
      const result = await deleteConversations(discovery.conversations, {
        home, checkOpenPaths: closed, trash: async () => { throw new Error("不得搬移資料"); }
      });
      expect(result.failures).toHaveLength(1);
      expect(await fs.readFile(history, "utf8")).toBe(original);
    }
  );

  it.each(["thread_attachments", "thread_dynamic_tools", "thread_realtime_items", "thread_turns", "thread_items"])(
    "includes orphan state %s IDs", async (table) => {
      const home = await makeHome();
      const database = await makeDatabase(home, "state_5.sqlite");
      database.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT);
        CREATE TABLE "${table}"(thread_id TEXT, body TEXT);
        INSERT INTO "${table}" VALUES('orphan', 'synthetic orphan')`);
      database.close();
      const discovery = await discoverConversations(["codex"], { home });
      expect(discovery.warnings).toEqual([]);
      expect(discovery.conversations.map((item) => item.id)).toEqual(["orphan"]);
      const result = await deleteConversations(discovery.conversations, { home, checkOpenPaths: closed, trash: movingTrash(home) });
      expect(result.failures).toEqual([]);
      const retained = new DatabaseSync(path.join(home, ".codex", "state_5.sqlite"), { readOnly: true });
      try { expect(retained.prepare(`SELECT * FROM "${table}"`).all()).toEqual([]); }
      finally { retained.close(); }
    }
  );

  it.each(["parent", "child"])("deletes orphan spawn edges selected by %s without inventing rollout IDs", async (id) => {
    const home = await makeHome();
    const database = await makeDatabase(home, "state_5.sqlite");
    database.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT);
      CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT);
      CREATE TABLE rollout_migration_skipped_rollouts(rollout_path TEXT);
      INSERT INTO thread_spawn_edges VALUES('parent', 'child'), ('retained-parent', 'retained-child');
      INSERT INTO rollout_migration_skipped_rollouts VALUES('/arbitrary/unknown.jsonl')`);
    database.close();
    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.warnings).toEqual([]);
    expect(discovery.conversations.map((item) => item.id).sort()).toEqual(["child", "parent", "retained-child", "retained-parent"]);
    const selected = discovery.conversations.find((item) => item.id === id)!;
    const result = await deleteConversations([selected], { home, checkOpenPaths: closed, trash: movingTrash(home) });
    expect(result.failures).toEqual([]);
    const retained = new DatabaseSync(path.join(home, ".codex", "state_5.sqlite"), { readOnly: true });
    try {
      expect(retained.prepare("SELECT * FROM thread_spawn_edges").all()).toEqual([
        { parent_thread_id: "retained-parent", child_thread_id: "retained-child" }
      ]);
      expect(retained.prepare("SELECT * FROM rollout_migration_skipped_rollouts").all()).toEqual([
        { rollout_path: "/arbitrary/unknown.jsonl" }
      ]);
    } finally { retained.close(); }
  });

  it("prepares state deletions once per table and retains other threads across a batch", async () => {
    const home = await makeHome();
    const file = path.join(home, ".codex", "state_5.sqlite");
    const database = await makeDatabase(home, "state_5.sqlite");
    database.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT);
      CREATE TABLE thread_items(thread_id TEXT REFERENCES threads(id) ON DELETE RESTRICT);
      CREATE TABLE rollout_migration_skipped_rollouts(rollout_path TEXT);
      INSERT INTO threads VALUES ('first', '/a'), ('second', '/b'), ('keep', '/k');
      INSERT INTO thread_items SELECT id FROM threads;
      INSERT INTO rollout_migration_skipped_rollouts SELECT rollout_path FROM threads;`);
    database.close();
    const original = await fs.readFile(file);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      const plan = await prepareCodexThreadsMetadata(home, getCodexMetadataPaths(home), ["first", "second"], movingTrash(home));
      expect(await fs.readFile(file)).toEqual(original);
      const deletes = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.startsWith("DELETE FROM"));
      expect(deletes).toHaveLength(3);
      expect(new Set(deletes).size).toBe(3);
      await plan.execute();
    } finally { prepare.mockRestore(); }
    const kept = new DatabaseSync(file, { readOnly: true });
    try {
      expect(kept.prepare("SELECT * FROM threads").all()).toEqual([{ id: "keep", rollout_path: "/k" }]);
      expect(kept.prepare("SELECT * FROM thread_items").all()).toEqual([{ thread_id: "keep" }]);
      expect(kept.prepare("SELECT * FROM rollout_migration_skipped_rollouts").all()).toEqual([{ rollout_path: "/k" }]);
    } finally { kept.close(); }
  });

  it("removes migration records only through the selected thread rollout path", async () => {
    const home = await makeHome();
    const rollout = path.join(home, ".codex", "sessions", "selected.jsonl");
    await fs.mkdir(path.dirname(rollout));
    await fs.writeFile(rollout, '{"type":"session_meta","payload":{"id":"selected"}}\n');
    const database = await makeDatabase(home, "state_5.sqlite");
    database.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT);
      CREATE TABLE rollout_migration_skipped_rollouts(rollout_path TEXT)`);
    database.prepare("INSERT INTO threads VALUES (?, ?)").run("selected", rollout);
    database.prepare("INSERT INTO rollout_migration_skipped_rollouts VALUES (?)").run(rollout);
    database.prepare("INSERT INTO rollout_migration_skipped_rollouts VALUES (?)").run("selected");
    database.prepare("INSERT INTO rollout_migration_skipped_rollouts VALUES (?)").run("/retained/rollout.jsonl");
    database.close();
    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.warnings).toEqual([]);
    expect(discovery.conversations.map((item) => item.id)).toEqual(["selected"]);
    const result = await deleteConversations(discovery.conversations, { home, checkOpenPaths: closed, trash: movingTrash(home) });
    expect(result.failures).toEqual([]);
    const retained = new DatabaseSync(path.join(home, ".codex", "state_5.sqlite"), { readOnly: true });
    try {
      expect(retained.prepare("SELECT * FROM rollout_migration_skipped_rollouts ORDER BY rollout_path").all()).toEqual([
        { rollout_path: "/retained/rollout.jsonl" }, { rollout_path: "selected" }
      ]);
    } finally { retained.close(); }
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])(
    "removes migration records for every verified selected rollout; primary=%s alias=%s", async (primary, alias) => {
    const canonicalHome = await makeHome();
    const aliasFixture = alias ? await fixtureHomeAlias(canonicalHome) : undefined;
    if (aliasFixture?.root) homes.push(aliasFixture.root);
    const home = aliasFixture?.path ?? canonicalHome;
    if (alias) expect(home).not.toBe(canonicalHome);
    const root = path.join(home, ".codex");
    const selected = path.join(root, "sessions", "selected.jsonl");
    const archived = path.join(root, "archived_sessions", "copy.jsonl");
    const retained = path.join(root, "sessions", "retained.jsonl");
    await fs.mkdir(path.dirname(selected));
    await fs.mkdir(path.dirname(archived));
    await fs.writeFile(selected, '{"type":"session_meta","payload":{"id":"selected"}}\n');
    await fs.writeFile(archived, '{"type":"session_meta","payload":{"id":"selected"}}\n');
    const retainedContent = '{"type":"session_meta","payload":{"id":"retained"}}\n';
    await fs.writeFile(retained, retainedContent);
    const database = await makeDatabase(home, "state_5.sqlite");
    database.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT);
      CREATE TABLE rollout_migration_skipped_rollouts(rollout_path TEXT)`);
    if (primary) database.prepare("INSERT INTO threads VALUES (?, ?)").run("selected", selected);
    database.prepare("INSERT INTO threads VALUES (?, ?)").run("retained", retained);
    for (const file of [selected, archived, retained, "selected", "/unknown/rollout.jsonl"]) {
      database.prepare("INSERT INTO rollout_migration_skipped_rollouts VALUES (?)").run(file);
    }
    database.close();
    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.warnings).toEqual([]);
    const conversation = discovery.conversations.find((item) => item.id === "selected")!;
    const result = await deleteConversations([conversation], { home, checkOpenPaths: closed, trash: movingTrash(home) });
    expect(result.failures).toEqual([]);
    expect(result.deleted).toEqual([conversation]);
    const remaining = new DatabaseSync(path.join(root, "state_5.sqlite"), { readOnly: true });
    try {
      expect(remaining.prepare("SELECT * FROM rollout_migration_skipped_rollouts ORDER BY rollout_path").all()).toEqual([
        { rollout_path: retained }, { rollout_path: "/unknown/rollout.jsonl" }, { rollout_path: "selected" }
      ].sort((a, b) => Buffer.compare(Buffer.from(a.rollout_path), Buffer.from(b.rollout_path))));
      expect(remaining.prepare("SELECT * FROM threads").all()).toEqual([{ id: "retained", rollout_path: retained }]);
    } finally { remaining.close(); }
    await expect(fs.stat(selected)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(archived)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(retained, "utf8")).toBe(retainedContent);
  });

  it.each(["schema", "unsafe-id", "integer-id"] as const)("shows safe inventory but refuses deletion for malformed auxiliary %s", async (kind) => {
    const home = await makeHome();
    const history = path.join(home, ".codex", "history.jsonl");
    const content = `${JSON.stringify({ session_id: "valid", text: "synthetic history" })}\n`;
    await fs.writeFile(history, content);
    const database = await makeDatabase(home, "logs_2.sqlite");
    if (kind === "schema") database.exec("CREATE TABLE logs(body TEXT)");
    else {
      database.exec("CREATE TABLE logs(thread_id, body TEXT)");
      database.prepare("INSERT INTO logs VALUES(?, ?)").run(kind === "unsafe-id" ? "../unsafe" : 17, "synthetic");
    }
    database.close();
    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.conversations.map((item) => item.id)).toEqual(["valid"]);
    expect(discovery.warnings.join("\n")).toMatch(/logs|ID/);
    expect(discovery.conversations[0]?.disabledReason).toBeTruthy();
    const result = await deleteConversations(discovery.conversations, {
      home, checkOpenPaths: closed, trash: async () => { throw new Error("不得搬移資料"); }
    });
    expect(result.deleted).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(await fs.readFile(history, "utf8")).toBe(content);
  });

  it("ignores global NULL thread IDs and unrelated tables", async () => {
    const home = await makeHome();
    const database = await makeDatabase(home, "logs_2.sqlite");
    database.exec(`CREATE TABLE logs(thread_id TEXT, body TEXT);
      INSERT INTO logs VALUES(NULL, 'global log'), ('selected', 'synthetic');
      CREATE TABLE unrelated(thread_id TEXT);
      INSERT INTO unrelated VALUES('not-a-conversation')`);
    database.close();
    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.warnings).toEqual([]);
    expect(discovery.conversations.map((item) => item.id)).toEqual(["selected"]);
  });

  it("rejects a NULL primary state ID while keeping safe inventory visible", async () => {
    const home = await makeHome();
    await fs.writeFile(path.join(home, ".codex", "history.jsonl"), `${JSON.stringify({ session_id: "valid" })}\n`);
    const database = await makeDatabase(home, "state_5.sqlite");
    database.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT); INSERT INTO threads VALUES(NULL, '')");
    database.close();
    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.conversations.map((item) => item.id)).toEqual(["valid"]);
    expect(discovery.conversations[0]?.disabledReason).toBeTruthy();
    expect(discovery.warnings.join("\n")).toMatch(/ID/);
  });
});

const turnFile = "turn_metadata_1.sqlite";

async function seedTurns(home: string, cascade = true) {
  const db = await makeDatabase(home, turnFile);
  db.exec(`PRAGMA user_version = 4096;
    CREATE TABLE turns(id INTEGER PRIMARY KEY, rollout TEXT NOT NULL, turn_id TEXT NOT NULL,
      position INTEGER NOT NULL, final_agent_ordinal INTEGER, UNIQUE(rollout, turn_id));
    CREATE TABLE facts(turn INTEGER NOT NULL REFERENCES turns(id) ${cascade ? "ON DELETE CASCADE" : ""},
      ordinal INTEGER NOT NULL, fact_index INTEGER NOT NULL, item_id TEXT, payload BLOB,
      PRIMARY KEY(turn, ordinal, fact_index));
    CREATE INDEX private_turns ON turns(rollout) WHERE position < 0;
    CREATE INDEX unsupported ON facts(turn) WHERE payload IS NULL;
    INSERT INTO turns VALUES (9007199254740993,'selected','shared',1,0),
      (2,'selected','other',-1,NULL), (3,'retained','shared',1,0);
    INSERT INTO facts VALUES (9007199254740993,0,1,'a',X'0102'), (2,0,1,NULL,NULL),
      (3,0,1,'selected',X'0304');`);
  return db;
}

describe("Codex turn metadata cache", () => {
  it("discovers rollouts and removes only selected turns and their dependent facts", async () => {
    const home = await makeHome();
    (await seedTurns(home)).close();
    const file = path.join(home, ".codex", turnFile);
    const original = await fs.readFile(file);
    const discovery = await discoverConversations(["codex"], { home });
    expect(discovery.warnings).toEqual([]);
    expect(discovery.conversations.map((item) => item.id).sort()).toEqual(["retained", "selected"]);
    const selected = discovery.conversations.find((item) => item.id === "selected")!;
    expect(selected.guardPaths).toContain(file);
    const options = { home, trash: movingTrash(home), checkOpenPaths: closed };
    const preview = await deleteConversations([selected], { ...options, dryRun: true });
    expect(preview.previewed).toEqual([selected]);
    expect(await fs.readFile(file)).toEqual(original);
    const result = await deleteConversations([selected], options);
    expect(result.failures).toEqual([]);
    expect(result.deleted).toEqual([selected]);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      expect(db.prepare("SELECT id, rollout FROM turns").all()).toEqual([{ id: 3, rollout: "retained" }]);
      expect(db.prepare("SELECT turn, item_id, hex(payload) AS value FROM facts").all())
        .toEqual([{ turn: 3, item_id: "selected", value: "0304" }]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { db.close(); }
  });

  it("moves the verified cache and its WAL group together while preserving unrelated files", async () => {
    const home = await makeHome();
    const file = path.join(home, ".codex", turnFile);
    const db = await seedTurns(home);
    const group = [file, file + "-wal", file + "-shm"];
    try {
      db.exec("PRAGMA journal_mode=WAL; INSERT INTO turns VALUES(4,'in-wal','last',2,0)");
      for (const member of group) await fs.copyFile(member, path.join(home, path.basename(member)));
    } finally { db.close(); }
    for (const member of group) await fs.copyFile(path.join(home, path.basename(member)), member);
    await fs.writeFile(file + ".bak", "retained");
    const moved: string[][] = [];
    const move = movingTrash(home);
    const plan = await prepareClean(["codex"], { home, checkOpenPaths: closed, trash: async (files) => {
      moved.push(files);
      await move(files);
    } });
    expect(plan.entries.map((entry) => entry.path).sort()).toEqual([...group].sort());
    expect(moved).toEqual([]);
    expect((await plan.execute()).failures).toEqual([]);
    expect(moved.map((files) => [...files].sort())).toEqual([[...group].sort()]);
    expect(await fs.readFile(file + ".bak", "utf8")).toBe("retained");
  });

  it.each(["version", "extra table", "missing facts", "wrong foreign key", "orphan facts", "trigger", "extra column"])(
    "refuses an unverified cache before moving data: %s", async (kind) => {
      const home = await makeHome();
      const db = await seedTurns(home, kind !== "wrong foreign key");
      try {
        if (kind === "version") db.exec("PRAGMA user_version=4097");
        if (kind === "extra table") db.exec("CREATE TABLE settings(id TEXT)");
        if (kind === "missing facts") db.exec("DROP TABLE facts");
        if (kind === "orphan facts") db.exec("PRAGMA foreign_keys=OFF; INSERT INTO facts VALUES(88,0,1,NULL,NULL)");
        if (kind === "trigger") db.exec("CREATE TRIGGER unsafe AFTER DELETE ON turns BEGIN DELETE FROM facts; END");
        if (kind === "extra column") db.exec("ALTER TABLE turns ADD COLUMN host_id TEXT");
      } finally { db.close(); }
      const file = path.join(home, ".codex", turnFile);
      const original = await fs.readFile(file);
      await expect(prepareClean(["codex"], { home, checkOpenPaths: closed, trash: movingTrash(home) }))
        .rejects.toThrow(/turn metadata/i);
      await expect(prepareCodexThreadsMetadata(home, getCodexMetadataPaths(home), ["selected"], movingTrash(home)))
        .rejects.toThrow(/turn metadata/i);
      expect(await fs.readFile(file)).toEqual(original);
    });
});

async function makeHome() {
  const home = await fs.realpath(await fixtureTemp(path.join(tmpdir(), "ai-cleaner-codex-aux-")));
  homes.push(home);
  await fs.mkdir(path.join(home, ".codex"));
  return home;
}

async function makeDatabase(home: string, file: string) {
  const target = path.join(home, ".codex", file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  return new DatabaseSync(target);
}

async function seedMemories(home: string): Promise<Map<string, Buffer>> {
  const files: string[] = [];
  for (const name of ["memories_1.sqlite", "memories_v2_1.sqlite"]) {
    const file = path.join(home, ".codex", name);
    const database = new DatabaseSync(file);
    database.exec(`CREATE TABLE stage1_outputs(thread_id TEXT PRIMARY KEY, raw_memory TEXT);
      INSERT INTO stage1_outputs VALUES('selected', 'synthetic selected memory'), ('memory-only', 'synthetic retained memory')`);
    database.close();
    files.push(file);
  }
  const markdown = path.join(home, ".codex", "memories", "MEMORY.md");
  await fs.mkdir(path.dirname(markdown));
  await fs.writeFile(markdown, "合成長期記憶\n");
  files.push(markdown);
  return new Map(await Promise.all(files.map(async (file) => [file, await fs.readFile(file)] as const)));
}

const closed = async () => ({ supported: true, openPaths: [] as string[] });
function movingTrash(home: string) {
  let moved = 0;
  return async (files: string[]) => {
    const directory = path.join(home, "fixture-trash");
    await fs.mkdir(directory, { recursive: true });
    for (const source of files) await fs.rename(source, path.join(directory, String(moved++)));
  };
}
