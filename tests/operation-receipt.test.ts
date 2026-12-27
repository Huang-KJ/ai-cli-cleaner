import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runCli, type CliDependencies } from "../src/cli.js";
import { listOperations } from "../src/recovery/operations.js";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";

// 走正式入口及實際清理計畫，僅隔離終端操作、行程檢查與系統垃圾桶。
async function exercise(
  kind: "clean" | "conversations",
  scenario: "success" | "failure" | "preview" | "cancel" | "empty" | "blocked"
) {
  const root = await fixtureTemp(path.join(tmpdir(), "ai-cleaner-receipt-"));
  const source = path.join(root, ".grok", "sessions", "group", "one");
  const output: string[] = [];
  let beforeMove: string[] = [];
  const previous = process.exitCode;
  const trash = vi.fn(async (files: string[]) => {
    beforeMove = [...output];
    if (scenario === "failure") throw new Error("Synthetic movement failed.");
    for (const file of files) await fixtureTrash(file);
  });
  try {
    if (scenario !== "empty") {
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, "summary.json"), '{"info":{"id":"one"},"title":"Synthetic"}');
    }
    if (scenario === "blocked") await fs.writeFile(path.join(root, ".ai-cli-cleaner"), "blocked");
    vi.doMock("node:os", async (importOriginal) => ({
      ...await importOriginal<typeof import("node:os")>(),
      homedir: () => root
    }));
    vi.spyOn(console, "log").mockImplementation((line: string) => { output.push(line); });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.doMock("../src/fs/temporary.js", () => ({ usePrivateTemporaryRoot: () => undefined }));
    vi.doMock("../src/fs/agent-processes.js", () => ({ assertAgentsStopped: async () => {} }));
    // 只替換開檔查詢，Linux 的掛載點檢查仍使用實際實作。
    vi.doMock("../src/fs/open-files.js", async (importOriginal) => ({
      ...await importOriginal<typeof import("../src/fs/open-files.js")>(),
      findOpenPaths: async () => ({ supported: true, openPaths: [] })
    }));
    vi.doMock("../src/fs/trash.js", () => ({ moveToSystemTrash: trash }));
    vi.doMock("../src/cli.js", () => ({
      runCli: (_argv: string[], version: string, dependencies: CliDependencies) =>
        runCli(["node", "ai-cleaner", kind, "--target", "grok", ...(scenario === "preview" ? ["--dry-run"] : [])],
          version, { ...dependencies, isInteractive: () => true,
            checkbox: async () => ["grok:one"], confirm: async () => scenario !== "cancel" })
    }));
    vi.resetModules();
    await import("../src/index.js");
    const lines = output.filter((line) => line.startsWith("Recovery record:"));
    if (scenario === "success" || scenario === "failure") {
      const [record] = await listOperations(root);
      expect(record).toMatchObject({ kind, status: scenario === "success" ? "succeeded" : "failed" });
      expect(lines).toEqual([`Recovery record: ai-cleaner recovery inspect ${record!.id}`]);
      expect(beforeMove).toContain(lines[0]);
      expect(trash).toHaveBeenCalledOnce();
    } else {
      expect(lines).toEqual([]);
      expect(trash).not.toHaveBeenCalled();
      if (scenario !== "blocked") expect(await listOperations(root)).toEqual([]);
    }
    expect(process.exitCode).toBe(scenario === "failure" || scenario === "blocked" ? 1 : 0);
    if (scenario !== "empty" && scenario !== "success") expect(await fs.stat(source)).toBeDefined();
  } finally {
    process.exitCode = previous;
    vi.restoreAllMocks();
    vi.doUnmock("node:os");
    vi.doUnmock("../src/fs/temporary.js");
    vi.doUnmock("../src/fs/agent-processes.js");
    vi.doUnmock("../src/fs/open-files.js");
    vi.doUnmock("../src/fs/trash.js");
    vi.doUnmock("../src/cli.js");
    await fixtureTrash(root, { recursive: true });
  }
}

describe.each(["clean", "conversations"] as const)("%s recovery command", (kind) => {
  it.each(["success", "failure", "preview", "cancel", "empty", "blocked"] as const)(
    "prints only the current durable operation in the %s case", (scenario) => exercise(kind, scenario));
});
