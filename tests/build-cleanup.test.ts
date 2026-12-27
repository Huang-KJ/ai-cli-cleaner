import { promises as fs } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";

const { cleanBuild } = await import(new URL("../scripts/clean-build.mjs", import.meta.url).href);
const roots: string[] = [];
async function fixture(): Promise<string> {
  const root = await fixtureTemp(path.join(tmpdir(), "ai-cleaner-build-fixture-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0)) await fixtureTrash(root, { force: true, recursive: true });
});

describe("recoverable build cleanup", () => {
  it("shows upstream verification help without a build and rejects unverified Linux providers before setup", async () => {
    const root = await fixture();
    const script = path.join(root, "verify-upstream.mjs");
    await fs.copyFile(new URL("../scripts/verify-upstream.mjs", import.meta.url), script);
    const options = { cwd: root, encoding: "utf8", timeout: 5000, env: { HOME: root, TMPDIR: root, PATH: "" } } as const;
    const help = spawnSync(process.execPath, [script], options);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("--run");
    expect(help.stdout).toContain("Linux");
    for (const args of [[], ["--provider=grok"], ["--provider=codex,antigravity"]]) {
      const denied = spawnSync(process.execPath, ["--input-type=module", "-e",
        'Object.defineProperty(process, "platform", { value: "linux" }); await import("./verify-upstream.mjs")',
        "--", script, "--run", ...args], options);
      expect(denied.status).toBe(1);
      expect(denied.stderr).toContain("Linux verification requires an explicit");
    }
    expect(await fs.readdir(root)).toEqual(["verify-upstream.mjs"]);
  });

  it("rejects a Trash verification without opt-in before building or loading dist", async () => {
    const root = await fixture();
    const pkg = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8"));
    await fs.mkdir(path.join(root, "tests"));
    await fs.copyFile(new URL("verify-trash.mjs", import.meta.url), path.join(root, "tests", "verify-trash.mjs"));
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "synthetic-trash-check", version: "1.0.0",
      scripts: { "verify:trash": pkg.scripts["verify:trash"], build: `node -e "require('node:fs').writeFileSync('built','started'); process.exit(9)"` }
    }));
    const result = spawnSync("npm", ["run", "verify:trash"], {
      cwd: root, timeout: 10_000, encoding: "utf8",
      env: { ...process.env, HOME: root, npm_config_cache: path.join(root, "cache"), npm_config_offline: "true" }
    });
    await expect(fs.lstat(path.join(root, "built"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("npm run verify:trash -- --run");
    const optedIn = spawnSync("npm", ["run", "verify:trash", "--", "--run"], {
      cwd: root, timeout: 10_000, encoding: "utf8",
      env: { ...process.env, HOME: root, npm_config_cache: path.join(root, "cache"), npm_config_offline: "true" }
    });
    expect(optedIn.status).not.toBe(0);
    expect(optedIn.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
    expect(await fs.readFile(path.join(root, "built"), "utf8")).toBe("started");
  });

  it("uses the native helper with the literal directory and preserves its bytes on failure", async () => {
    const root = await fixture();
    const directory = path.join(root, "dist [literal]*");
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "index.js"), "previous build");
    const calls: Array<[string, string[]]> = [];
    await expect(cleanBuild(directory, { run: async (binary: string, paths: string[]) => {
      calls.push([binary, paths]);
      throw new Error("helper failure");
    } })).rejects.toThrow("helper failure");
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatch(process.platform === "linux" ? /vendor\/linux-helper-(?:x64|arm64)$/ : /vendor\/macos-trash$/);
    expect(calls[0]![1]).toEqual([directory]);
    expect(await fs.readFile(path.join(directory, "index.js"), "utf8")).toBe("previous build");
  });

  it("rejects a dist symlink while retaining its target", async () => {
    const root = await fixture();
    const target = path.join(root, "retained");
    const alias = path.join(root, "dist");
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "index.js"), "retained");
    await fs.symlink(target, alias);
    await expect(cleanBuild(alias)).rejects.toThrow(/symlinks are not allowed/);
    expect(await fs.readFile(path.join(target, "index.js"), "utf8")).toBe("retained");
  });

  it("accepts macOS and Linux but refuses other platforms before running a helper", async () => {
    const root = await fixture();
    const directory = path.join(root, "dist");
    await fs.mkdir(directory);
    const calls: string[][] = [];
    const run = async (_binary: string, paths: string[]) => { calls.push(paths); };
    await expect(cleanBuild(directory, { platform: "win32", run })).rejects.toThrow("Build cleanup only supports the macOS or Linux system Trash.");
    expect(calls).toEqual([]);
    await expect(cleanBuild(directory, { platform: "linux", run })).resolves.toBeUndefined();
    expect(calls).toEqual([[directory]]);
  });

  it("does nothing when dist does not exist", async () => {
    const root = await fixture();
    await expect(cleanBuild(path.join(root, "missing"))).resolves.toBeUndefined();
  });
});
