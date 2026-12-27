import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

async function measureRows(load) {
  const { protectSqliteRows } = await load("conversations/sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT, data BLOB);
      WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<8000)
      INSERT INTO docs SELECT i, printf('%04d',i) || replace(hex(zeroblob(1024)),'0','x'), zeroblob(128) FROM n`);
    const start = performance.now();
    const check = protectSqliteRows(db, (_, row) => row.id % 4n === 0n);
    db.exec("DELETE FROM docs WHERE id % 4 = 0");
    check();
    const elapsed = performance.now() - start;
    const row = db.prepare("SELECT count(*) kept, sum(id % 4 = 0) incorrect FROM docs").get();
    assert.equal(row.kept, 6000);
    assert.equal(row.incorrect, 0);
    return elapsed;
  } finally { db.close(); }
}

async function measureCopilot(load) {
  const { usePrivateTemporaryRoot, createTemporaryDirectory, discardTemporary } = await load("fs/temporary");
  usePrivateTemporaryRoot();
  const { discoverConversations } = await load("conversations/discover");
  const { deleteConversations } = await load("conversations/delete");
  const home = await createTemporaryDirectory(path.join(tmpdir(), "ai-cleaner-measure-"));
  try {
    const file = path.join(home, ".copilot", "session-store.db");
    await mkdir(path.dirname(file), { mode: 0o700 });
    const db = new DatabaseSync(file);
    try {
      db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY);
        CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT REFERENCES sessions(id), body TEXT);
        CREATE TABLE chunks(id INTEGER PRIMARY KEY, message_id INTEGER REFERENCES messages(id), body TEXT);
        INSERT INTO sessions VALUES('selected'),('retained');
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000)
        INSERT INTO messages SELECT i, CASE WHEN i%2=0 THEN 'selected' ELSE 'retained' END,'message'||i FROM n;
        INSERT INTO chunks SELECT id,id,'chunk'||id FROM messages`);
    } finally { db.close(); }
    const before = await readFile(file);
    const found = await discoverConversations(["copilot"], { home });
    assert.deepEqual(found.warnings, []);
    const selected = found.conversations.filter((item) => item.id === "selected");
    assert.equal(selected.length, 1);
    const refuse = () => assert.fail("Unexpected live check or deletion during preview.");
    const start = performance.now();
    const result = await deleteConversations(selected, { home, dryRun: true, trash: refuse, checkOpenPaths: refuse });
    const elapsed = performance.now() - start;
    assert.deepEqual(result.failures, []);
    assert.equal(result.previewed.length, 1);
    assert.equal(result.deleted.length, 0);
    assert.ok((await readFile(file)).equals(before));
    return elapsed;
  } finally { await discardTemporary([home]); }
}

const [scenario, ...roots] = process.argv.slice(2);
if (!["rows", "copilot"].includes(scenario) || ![1, 2].includes(roots.length)) {
  console.error("Usage: node scripts/measure-storage.mjs <rows|copilot> <reference-root> [candidate-root]");
  process.exit(2);
}
if (roots.length === 1) {
  const load = (name) => import(pathToFileURL(path.resolve(roots[0], "dist", name + ".js")).href);
  const ms = await (scenario === "rows" ? measureRows : measureCopilot)(load);
  console.log(JSON.stringify({ ms: Number(ms.toFixed(2)), peakKiB: process.resourceUsage().maxRSS }));
} else {
  // 每次用獨立行程，避免沿用上一輪的記憶體峰值。兩個參數都必須是可信任的本機建置。
  const trials = [[], []];
  for (let round = 0; round < 5; round++) {
    for (const i of round % 2 ? [1, 0] : [0, 1]) {
      const output = execFileSync(process.execPath, [process.argv[1], scenario, roots[i]], { encoding: "utf8" });
      trials[i].push(JSON.parse(output));
    }
  }
  console.log(process.version, process.platform, process.arch, "SQLite", process.versions.sqlite, scenario);
  for (const [i, samples] of trials.entries()) {
    const median = (key) => samples.map((sample) => sample[key]).sort((a, b) => a - b)[2];
    console.log(i ? "Candidate" : "Reference", samples, "median", { ms: median("ms"), peakKiB: median("peakKiB") });
  }
}
