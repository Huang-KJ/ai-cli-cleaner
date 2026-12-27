import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JSONL_LIMITS, readJsonlForDiscovery, readJsonlLines, rewriteJsonl, validateJsonl } from "../src/conversations/metadata-jsonl.js";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";

const homes: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(homes.splice(0).map((home) => fixtureTrash(home, { force: true, recursive: true })));
});

async function fixture(content: string | Buffer) {
  const home = await fixtureTemp(path.join(tmpdir(), "ai-cleaner-jsonl-"));
  homes.push(home);
  const file = path.join(home, "history.jsonl");
  await fs.writeFile(file, content, { mode: 0o600 });
  return file;
}

it("preserves UTF-8 split between chunks, CRLF and the exact byte limit with or without a final LF", async () => {
  const line = "a".repeat(65535) + "台" + "b".repeat(JSONL_LIMITS.lineBytes - 65538);
  const file = await fixture(line + "\n\r\n" + line);
  const rows = [];
  for await (const row of readJsonlLines(file)) rows.push(row);
  expect(rows).toEqual([{ line, index: 1 }, { line: "", index: 2 }, { line, index: 3 }]);
  await fs.appendFile(file, "x");
  await expect(async () => {
    for await (const row of readJsonlLines(file)) expect(row.index).toBeLessThan(3);
  }).rejects.toThrow(/resource limit/);
});

describe.each(["Codex", "Antigravity"])("%s strict JSONL filtering", (label) => {
  it("keeps valid discovery rows after invalid UTF-8 and reports the first format error", async () => {
    const file = await fixture(Buffer.concat([
      Buffer.from('{"id":"before"}\n{"id":1}\n{"id":"'), Buffer.from([0xff]), Buffer.from('"}\n{"id":"after"}\n')
    ]));
    const ids: string[] = [];
    await expect(readJsonlForDiscovery(file, label, (row) => {
      if (typeof row.id !== "string") throw new Error("Invalid ID");
      ids.push(row.id);
    })).rejects.toThrow(/invalid UTF-8.*line 3/i);
    expect(ids).toEqual(["before", "after"]);
  });

  it("visits parsed objects once and reports the first ID error after checking the entire format", async () => {
    const file = await fixture('{"id":"ok"}\n \n{"id":1}\n{"id":2}\n');
    const inspect = vi.fn((row: Record<string, unknown>) => {
      if (typeof row.id !== "string") throw new Error(`invalid id ${row.id}`);
    });
    await expect(validateJsonl(file, label, inspect)).rejects.toThrow("invalid id 1");
    expect(inspect.mock.calls).toEqual([[{ id: "ok" }], [{ id: 1 }]]);
    await fs.appendFile(file, "broken\n");
    await expect(validateJsonl(file, label, inspect)).rejects.toThrow(`Invalid ${label} JSONL at line 5`);
  });

  it.each(["\n", ""])("rejects invalid UTF-8 in a retained row with terminator %j before replacement", async (end) => {
    const original = Buffer.concat([
      Buffer.from('{"id":"selected"}\n{"id":"retained","text":"'), Buffer.from([0xff]), Buffer.from('"}' + end)
    ]);
    const file = await fixture(original);
    const rename = vi.spyOn(fs, "rename");
    const changed = vi.fn();
    await expect(validateJsonl(file, label)).rejects.toThrow(/invalid UTF-8.*line 2/i);
    await expect(rewriteJsonl(file, label, (row) => row.id !== "selected", undefined, changed))
      .rejects.toThrow(/invalid UTF-8.*line 2/i);
    expect(await fs.readFile(file)).toEqual(original);
    expect(rename).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("refuses ambiguous ID keys even when the second spelling is escaped", async () => {
    const original = '{"id":"retained","\\u0069d":"selected"}\n';
    const file = await fixture(original);
    await expect(rewriteJsonl(file, label, (row) => row.id !== "selected")).rejects.toThrow(/duplicate keys/i);
    expect(await fs.readFile(file, "utf8")).toBe(original);
  });

  it("retains literal replacement characters and multi-chunk content in order", async () => {
    const rows = Array.from({ length: 1600 }, (_, i) => JSON.stringify({ id: String(i), text: "台灣�".repeat(12) }));
    const file = await fixture([...rows.slice(0, 800), '{"id":"selected"}', ...rows.slice(800)].join("\n"));
    await rewriteJsonl(file, label, (row) => row.id !== "selected");
    expect(await fs.readFile(file, "utf8")).toBe(rows.join("\n") + "\n");
  });

  it("preserves original bytes and file identity when no record is selected", async () => {
    const original = '\r\n  { "id": "retained", "number": 1e2 }\r\n \t\r\n{"id":"another"}';
    const file = await fixture(original);
    const before = await fs.stat(file);
    const rename = vi.spyOn(fs, "rename");
    const changed = vi.fn();
    await validateJsonl(file, label);
    await rewriteJsonl(file, label, () => true, undefined, changed);
    expect(await fs.readFile(file, "utf8")).toBe(original);
    const after = await fs.stat(file);
    expect([after.ino, after.mtimeMs, after.mode]).toEqual([before.ino, before.mtimeMs, before.mode]);
    expect(rename).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("retains unselected raw content with existing blank-line and trailing-newline normalization", async () => {
    const retained = '  { "number": 1e2, "id": "retained", "text": "\\u53f0" } \t';
    const file = await fixture(`\r\n{"id":"selected"}\r\n \t\r\n${retained}`);
    const changed = vi.fn();
    await rewriteJsonl(file, label, (row) => row.id !== "selected", undefined, changed);
    expect(await fs.readFile(file, "utf8")).toBe(`${retained}\n`);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it.each(["{broken", "[]", "null", "17"])("rejects %s after a selected record before writing", async (invalid) => {
    const original = `{"id":"selected"}\n \n${invalid}\n`;
    const file = await fixture(original);
    const rename = vi.spyOn(fs, "rename");
    const changed = vi.fn();
    const message = invalid === "{broken" ? `Invalid ${label} JSONL at line 3` : `${label} JSONL line 3 must be an object`;
    await expect(validateJsonl(file, label)).rejects.toThrow(message);
    await expect(rewriteJsonl(file, label, () => false, undefined, changed)).rejects.toThrow(message);
    expect(await fs.readFile(file, "utf8")).toBe(original);
    expect(rename).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("writes an empty file when every content record is selected", async () => {
    const file = await fixture('\n{"id":"selected"}\n \t\n');
    await rewriteJsonl(file, label, () => false);
    expect(await fs.readFile(file, "utf8")).toBe("");
  });
});
