import { describe, expect, it } from "vitest";
import { createCliTestFixture, runCliCommand } from "./helpers/cli.js";

type Report = { ok: boolean; checks: { id: string; ok: boolean; message: string }[]; agents: { providerId: string; roots: { path: string; exists: boolean }[]; running: { pid: number; providerId: string }[] }[] };
type Doctor = (targets: string[], options: {
  home: string; platform: string; osRelease?: string; arch?: string; nodeVersion: string; nodeRange?: string; environment: NodeJS.ProcessEnv;
  pathExists: (value: string) => Promise<boolean>;
  executableAvailable: (value: string) => Promise<boolean>;
  procAvailable?: () => Promise<boolean>;
  findAgents: (targets: string[]) => Promise<{ pid: number; providerId: string }[]>;
}) => Promise<Report>;
const loadDoctor = async () => {
  const module = await import("../src/doctor.js").catch(() => ({}));
  expect((module as { runDoctor?: unknown }).runDoctor).toBeTypeOf("function");
  return (module as { runDoctor: Doctor }).runDoctor;
};
// helper 依執行中的平台選擇；Linux 的 trash 與 claims 共用同一個 helper。
const claimHelper = process.platform === "linux" ? /\/vendor\/linux-helper-(?:x64|arm64)$/ : /\/vendor\/macos-claims$/;
const options = () => ({
  home: "/Users/private-name", platform: "darwin", osRelease: "25.6.0", nodeVersion: "24.24.0", environment: {},
  pathExists: async () => true,
  executableAvailable: async () => true,
  findAgents: async () => []
});

describe("doctor read-only checks", () => {
  it.each([["opencode", "OPENCODE_DB"], ["grok", "GROK_HOME"]])(
    "refuses redirected %s storage without disclosing the override", async (id, name) => {
      const doctor = await loadDoctor();
      const report = await doctor([id], { ...options(), environment: { [name]: "/private-fixture/data" } });
      expect(report.ok).toBe(false);
      expect(report.checks.find((check) => check.id === "roots:" + id))
        .toMatchObject({ ok: false, message: expect.stringContaining(name) });
      expect(JSON.stringify(report)).not.toContain("private-fixture");
    });

  it("keeps diagnostic locations distinct from metadata and environment roots", async () => {
    const doctor = await loadDoctor();
    const result = await doctor(["codex", "copilot", "antigravity", "opencode", "grok", "claude"], options());
    expect(result.agents.map((agent) => agent.roots.map((root) => root.path))).toEqual([
      ["~/.codex"], ["~/.copilot"],
      ["~/.gemini/antigravity-cli", "~/.gemini/antigravity-ide", "~/.gemini/antigravity"],
      ["~/.local/share/opencode", "~/.local/state/opencode"], ["~/.grok"], ["~/.claude"]
    ]);
  });

  it("puts problems before successful checks in human output and preserves the report order in JSON", async () => {
    const checks = [{ id: "tool:trash", ok: true, message: "Trash ready" },
      { id: "agents:codex", ok: false, message: "Close agent first" }];
    const test = createCliTestFixture({ doctor: async () => ({ ok: false, checks, agents: [] }) });
    expect(await runCliCommand(["doctor"], test.dependencies)).toBe(1);
    const report = test.logs.join("\n");
    expect(report.indexOf("Close agent first")).toBeLessThan(report.indexOf("Trash ready"));
    expect(report).toContain("1 of 2");
    expect(test.logs.at(-1)).toContain("ai-cleaner doctor --target codex");
    expect(await runCliCommand(["doctor", "--json"], test.dependencies)).toBe(1);
    expect(JSON.parse(test.logs.at(-1)!).checks.map((item: { id: string }) => item.id)).toEqual(["tool:trash", "agents:codex"]);
  });

  it("reports default roots and readiness without leaking home or raw process commands", async () => {
    const doctor = await loadDoctor();
    const report = await doctor(["codex"], options());
    expect(report.ok).toBe(true);
    expect(report.agents).toEqual([{ providerId: "codex", roots: [{ path: "~/.codex", exists: true }], running: [] }]);
    expect(JSON.stringify(report)).not.toContain("private-name");
    expect(report.checks.map((item) => item.id)).toEqual(expect.arrayContaining(["platform", "node", "tool:lsof", "tool:ps", "tool:trash", "tool:claims", "roots:codex", "agents:codex"]));
  });
  it("verifies the bundled claim helper that every deletion depends on", async () => {
    const doctor = await loadDoctor();
    const checked: string[] = [];
    const report = await doctor(["codex"], { ...options(), executableAvailable: async (value) => {
      checked.push(value);
      return !claimHelper.test(value);
    } });
    expect(checked.some((value) => claimHelper.test(value))).toBe(true);
    expect(report.checks.find((check) => check.id === "tool:claims")).toEqual({
      id: "tool:claims", ok: false, message: "Bundled claim helper: executable missing or not permitted"
    });
    expect(report.ok).toBe(false);
  });
  it("attributes an unverifiable process check to its own agent", async () => {
    const doctor = await loadDoctor();
    const report = await doctor(["codex", "claude"], { ...options(), findAgents: async (targets) => {
      if (targets.includes("claude")) throw new Error("/Users/private-name unconfirmed claude");
      return [];
    } });
    expect(report.checks.find((check) => check.id === "agents:codex")).toMatchObject({ ok: true });
    expect(report.checks.find((check) => check.id === "agents:claude")).toMatchObject({
      ok: false, message: "claude: cannot verify process status; cleanup will stop"
    });
    expect(JSON.stringify(report)).not.toContain("private-name");
  });
  it("rejects custom roots without including their values", async () => {
    const doctor = await loadDoctor();
    const config = { ...options(), environment: { CODEX_HOME: "/secret/custom-root" } };
    const report = await doctor(["codex"], config);
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "roots:codex")?.message).toContain("custom CODEX_HOME");
    expect(JSON.stringify(report)).not.toContain("/secret");
  });
  it.each(["22.24.0", "24.24.0", "26.15.1", "26.16.0"])("accepts patched Node %s", async (nodeVersion) => {
    const doctor = await loadDoctor();
    const report = await doctor(["codex"], { ...options(), nodeVersion });
    expect(report.checks.find((check) => check.id === "node")?.ok).toBe(true);
  });
  it.each(["22.22.1", "22.23.3", "23.0.0", "24.14.9", "24.23.1", "25.9.0", "26.15.0", "26.15.1-rc.1", "27.0.0"])("marks unsupported Node %s", async (nodeVersion) => {
    const doctor = await loadDoctor();
    const report = await doctor(["codex"], { ...options(), nodeVersion });
    expect(report.checks.find((check) => check.id === "node")?.ok).toBe(false);
    expect(report.ok).toBe(false);
  });
  it("reports macOS versions below 26 as unsupported", async () => {
    const doctor = await loadDoctor();
    const report = await doctor(["codex"], { ...options(), osRelease: "24.14.9" });
    expect(report.checks.find((check) => check.id === "platform")?.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "platform")?.message).toContain("macOS 26");
    expect(report.ok).toBe(false);
  });
  it("reports missing tools, unsupported platform, and failed process checks without raw errors", async () => {
    const doctor = await loadDoctor();
    const report = await doctor(["codex"], {
      ...options(), platform: "win32", executableAvailable: async () => false,
      findAgents: async () => { throw new Error("/Users/private-name/token secret-command"); }
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "platform")?.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "tool:ps")?.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "agents:codex")?.ok).toBe(false);
    expect(JSON.stringify(report)).not.toContain("private-name");
    expect(JSON.stringify(report)).not.toContain("secret-command");
  });
  it("checks /proc instead of ps and lsof on supported Linux", async () => {
    const doctor = await loadDoctor();
    const linux = { ...options(), home: "/home/private-name", platform: "linux", osRelease: "6.8.0-51-generic", arch: "x64" };
    const report = await doctor(["codex"], { ...linux, procAvailable: async () => true });
    expect(report.ok).toBe(true);
    expect(report.checks.find((check) => check.id === "platform")).toEqual({
      id: "platform", ok: true, message: "Operating system: Linux kernel 6.8.0-51-generic (x64)"
    });
    expect(report.checks.filter((check) => check.id.startsWith("tool:")).map((check) => check.id)).toEqual(["tool:proc", "tool:trash", "tool:claims"]);
    expect(report.checks.find((check) => check.id === "tool:proc")).toEqual({ id: "tool:proc", ok: true, message: "Process information (/proc): available" });
    const unavailable = await doctor(["codex"], { ...linux, procAvailable: async () => { throw new Error("/home/private-name"); } });
    expect(unavailable.ok).toBe(false);
    expect(unavailable.checks.find((check) => check.id === "tool:proc")).toEqual({ id: "tool:proc", ok: false, message: "Process information (/proc): unavailable" });
    expect(JSON.stringify(unavailable)).not.toContain("private-name");
    const unsupported = await doctor(["codex"], { ...linux, osRelease: "4.15.0-213-generic", procAvailable: async () => true });
    expect(unsupported.checks.find((check) => check.id === "platform")?.ok).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("finds every bundled tool on this Linux host", async () => {
    const { runDoctor } = await import("../src/doctor.js");
    const report = await runDoctor([]);
    for (const check of report.checks.filter((item) => item.id.startsWith("tool:"))) expect(check, check.id).toMatchObject({ ok: true });
  });

  it("reports running PID/provider without treating missing data as unsafe", async () => {
    const doctor = await loadDoctor();
    const report = await doctor(["codex"], {
      ...options(), pathExists: async () => false,
      findAgents: async () => [{ pid: 123, providerId: "codex" }]
    });
    expect(report.ok).toBe(false);
    expect(report.agents[0]!.roots[0]!.exists).toBe(false);
    expect(report.agents[0]!.running).toEqual([{ pid: 123, providerId: "codex" }]);
  });
  it("doctor CLI filters targets, writes JSON, and never prepares conversation content", async () => {
    let targets: unknown;
    const test = createCliTestFixture({
      doctor: async (selected) => { targets = selected; return { ok: true, checks: [], agents: [] }; }
    });
    expect(await runCliCommand(["doctor", "--target", "codex,grok", "--json"], test.dependencies)).toBe(0);
    expect(targets).toEqual(["codex", "grok"]);
    expect(JSON.parse(test.output[0]!)).toEqual({ ok: true, checks: [], agents: [] });
    expect(test.dependencies.prepareClean).not.toHaveBeenCalled();
    expect(test.dependencies.discoverConversations).not.toHaveBeenCalled();
    expect(test.dependencies.deleteConversations).not.toHaveBeenCalled();
  });
});
