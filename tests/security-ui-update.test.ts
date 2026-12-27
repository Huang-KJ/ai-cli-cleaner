import { createRequire } from "node:module";
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { recordPathClaim, withOperation } from "../src/recovery/operations.js";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";

const { createTemporaryDirectory, usePrivateTemporaryRoot } = await vi.importActual<typeof import("../src/fs/temporary.js")>("../src/fs/temporary.js");

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => fixtureTrash(root, { recursive: true, force: true })));
});

function substitutedArchive(marker: string): Buffer {
  const entries = [
    ["package/package.json", JSON.stringify({ name: "npm", version: "12.2.0" })],
    ["package/bin/npm-cli.js", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "executed"); console.log("12.2.0");`]
  ];
  const chunks: Buffer[] = [];
  for (const [name, source] of entries) {
    const body = Buffer.from(source!);
    const header = Buffer.alloc(512);
    header.write(name!);
    header.write("0000755\0", 100);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header[156] = 48;
    header.fill(32, 148, 156);
    header.write(`${header.reduce((total, byte) => total + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
    chunks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}

describe("pinned npm workflow bootstrap", () => {
  it("rejects substituted npm bytes before writing or extracting downloaded code", async () => {
    const root = await fixtureTemp(path.join(tmpdir(), "ai-cleaner-bootstrap-test-"));
    roots.push(root);
    const destination = path.join(root, "npm");
    const marker = path.join(root, "executed");
    const { bootstrapNpm } = createRequire(import.meta.url)("../scripts/bootstrap-npm.cjs") as {
      bootstrapNpm: (destination: string, download?: () => Promise<Buffer>) => Promise<void>;
    };
    await expect(bootstrapNpm(destination, async () => substitutedArchive(marker)))
      .rejects.toThrow("npm archive integrity verification failed");
    await expect(fs.lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readdir(root)).toEqual([]);
  });
});

describe("private temporary staging", () => {
  // chmod +a 只存在於 macOS；其他平台只驗證 POSIX 權限案例。
  it.each(process.platform === "darwin" ? ["parent", "ancestor", "acl"] : ["parent", "ancestor"])("refuses an untrusted %s before creating preflight copies", async (kind) => {
    const root = await fixtureTemp(path.join(tmpdir(), "ai-cleaner-temp-test-"));
    roots.push(root);
    const parent = path.join(root, "parent");
    const target = kind === "ancestor" ? path.join(parent, "private") : parent;
    await fs.mkdir(parent, { mode: 0o700 });
    if (kind === "ancestor") await fs.mkdir(target, { mode: 0o700 });
    if (kind === "acl") {
      await promisify(execFile)("/bin/chmod", ["+a", "everyone allow add_file,add_subdirectory,delete_child", parent]);
    } else await fs.chmod(parent, 0o777);
    await expect(createTemporaryDirectory(path.join(target, "ai-cleaner-preflight-"))).rejects.toThrow(/writable|untrusted/);
    expect(await fs.readdir(target)).toEqual([]);
  });

  it("creates private copies only under the canonical trusted parent", async () => {
    const root = await fixtureTemp(path.join(tmpdir(), "ai-cleaner-temp-test-"));
    roots.push(root);
    const directory = await createTemporaryDirectory(path.join(root, "ai-cleaner-preflight-"));
    const info = await fs.lstat(directory);
    expect(path.dirname(await fs.realpath(directory))).toBe(await fs.realpath(root));
    expect(info.uid).toBe(process.getuid?.());
    expect(info.mode & 0o7777).toBe(0o700);
  });
});

describe("Linux private temporary root", () => {
  const uid = process.getuid!();
  async function base(mode: number): Promise<string> {
    const root = await fixtureTemp(path.join(tmpdir(), "ai-cleaner-temp-root-"));
    roots.push(root);
    await fs.chmod(root, mode);
    return root;
  }

  // 隔離子程序只模擬平台判斷，實際執行建置後的入口與暫存目錄操作。
  function linuxCommand(root: string, temp: string, args: string[]) {
    const script = `
      Object.defineProperty(process, "platform", { value: "linux" });
      process.argv = [process.execPath, "ai-cleaner", ...process.argv.slice(1)];
      await import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});
    `;
    return spawnSync(process.execPath, ["--input-type=module", "-e", script, "--", ...args], {
      cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", timeout: 10_000,
      env: { ...process.env, HOME: root, TMPDIR: temp }
    });
  }

  it.each([["--help"], ["--version"], ["doctor", "--all", "--json"], ["recovery", "list", "--json"]])(
    "does not create a private directory for %s on a shared Linux tmpdir", async (...args) => {
      const root = await base(0o700);
      const shared = path.join(root, "shared");
      await fs.mkdir(shared);
      await fs.chmod(shared, 0o1777);
      const result = linuxCommand(root, shared, args);
      expect(result.error).toBeUndefined();
      if (args[0] === "doctor") {
        expect(JSON.parse(result.stdout).checks).toBeInstanceOf(Array);
      } else expect(result.status, result.stderr).toBe(0);
      expect(await fs.readdir(shared)).toEqual([]);
    }
  );

  it("allows read-only recovery with an unavailable tmpdir", async () => {
    const root = await base(0o700);
    const result = linuxCommand(root, path.join(root, "missing"), ["recovery", "list", "--json"]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
  });

  it("still rejects a non-private Linux temporary root before scanning cleanup data", async () => {
    const root = await base(0o700);
    const shared = path.join(root, "shared");
    const unsafe = path.join(shared, `ai-cli-cleaner-${uid}`);
    await fs.mkdir(unsafe, { recursive: true });
    await fs.chmod(shared, 0o1777);
    await fs.chmod(unsafe, 0o755);
    const result = linuxCommand(root, shared, ["clean", "--target", "grok", "--dry-run"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Set TMPDIR to a private directory/);
    expect(await fs.readdir(unsafe)).toEqual([]);
  });

  it("inspects existing temporary claims and leaves missing roots pending without creating them", async () => {
    const root = await base(0o700);
    const shared = path.join(root, "shared");
    await fs.mkdir(shared);
    await fs.chmod(shared, 0o1777);
    vi.stubEnv("TMPDIR", shared);
    const privateRoot = usePrivateTemporaryRoot("linux", shared)!;
    const directory = path.join(privateRoot, ".ai-cli-cleaner", "recovery", randomUUID());
    const source = path.join(privateRoot, "source");
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(directory, "claim.json"), JSON.stringify({
      formatVersion: 1, directory, state: "trashed", targets: [{ source, slot: "000-source" }]
    }), { mode: 0o600 });
    await withOperation({ home: root, kind: "clean", target: ["grok"] }, async () => {
      await recordPathClaim(directory, [source], privateRoot);
    });
    const [operation] = await fs.readdir(path.join(root, ".ai-cli-cleaner", "operations"));
    const args = ["recovery", "inspect", operation!, "--json"];
    const present = linuxCommand(root, shared, args);
    expect(present.status, present.stderr).toBe(0);
    expect(JSON.parse(present.stdout).claims[0].status).toBe("recorded");
    await fs.rename(privateRoot, path.join(root, "old-root"));
    const missing = linuxCommand(root, shared, args);
    expect(missing.status, missing.stderr).toBe(0);
    expect(JSON.parse(missing.stdout).claims[0].status).toBe("pending");
    expect(await fs.readdir(shared)).toEqual([]);
  });

  it("leaves macOS and an already private Linux tmpdir unchanged", async () => {
    const root = await base(0o700);
    vi.stubEnv("TMPDIR", "/fixture/unchanged");
    expect(usePrivateTemporaryRoot("darwin", root)).toBeUndefined();
    expect(usePrivateTemporaryRoot("linux", root)).toBe(await fs.realpath(root));
    expect(process.env.TMPDIR).toBe("/fixture/unchanged");
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("uses a per-user 0700 directory inside a shared sticky tmpdir", async () => {
    const root = await base(0o1777);
    vi.stubEnv("TMPDIR", "/fixture/shared");
    const expected = path.join(await fs.realpath(root), `ai-cli-cleaner-${uid}`);
    expect(usePrivateTemporaryRoot("linux", root)).toBe(expected);
    expect(process.env.TMPDIR).toBe(expected);
    const info = await fs.lstat(expected);
    expect(info.isDirectory()).toBe(true);
    expect(info.mode & 0o7777).toBe(0o700);
    // 既有且符合條件的目錄可重複使用。
    expect(usePrivateTemporaryRoot("linux", root)).toBe(expected);
  });

  it.each(["mode", "symlink", "file"])("refuses an existing per-user directory with the wrong %s", async (kind) => {
    const root = await base(0o1777);
    vi.stubEnv("TMPDIR", "/fixture/shared");
    const target = path.join(root, `ai-cli-cleaner-${uid}`);
    if (kind === "mode") await fs.mkdir(target, { mode: 0o755 });
    if (kind === "symlink") {
      await fs.mkdir(path.join(root, "elsewhere"), { mode: 0o700 });
      await fs.symlink(path.join(root, "elsewhere"), target);
    }
    if (kind === "file") await fs.writeFile(target, "");
    if (kind === "mode") await fs.chmod(target, 0o755);
    expect(() => usePrivateTemporaryRoot("linux", root)).toThrow(/Set TMPDIR to a private directory/);
    expect(process.env.TMPDIR).toBe("/fixture/shared");
  });
});
