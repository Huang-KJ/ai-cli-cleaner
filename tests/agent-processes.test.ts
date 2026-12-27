import { mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ProviderId } from "../src/cleaners/types.js";
import { AgentIdentityError, assertAgentsStopped, findRunningAgents, identifyAgent, parseAgentProcesses, readProcProcesses, stopAgents } from "../src/fs/agent-processes.js";
import { fixtureTemp, fixtureTrash, fixtureTrashSync } from "./helpers/fixture-trash.js";

const psRunner = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: Object.assign(() => {
  throw new Error("測試不得呼叫真實程序查核。");
}, { [Symbol.for("nodejs.util.promisify.custom")]: async (file: string, ...args: unknown[]) =>
  file === "/bin/ls" ? { stdout: "", stderr: "" } : psRunner(file, ...args) }) }));

const started = "Mon Sep 28 12:12:14 2026";
// 這些案例驗證 macOS 固定路徑 ps 的 ucomm 快照；Linux 改讀 procfs，且 /bin/ps 可能未安裝。
const macOnly = it.skipIf(process.platform !== "darwin");
function row(pid: number, ppid: number, uid: number, command: string, time = started): string {
  return `${pid} ${ppid} ${uid} ${time} ${command}`;
}

describe("agent process detection", () => {
  it("recognizes Claude native, npm, and desktop processes", () => {
    expect(identifyAgent("/Users/fixture/.local/bin/claude --resume", "claude")).toBe("claude");
    expect(identifyAgent("claude --resume")).toBe("claude");
    expect(identifyAgent("/Users/fixture/.local/share/claude/versions/2.1.289", "claude")).toBe("claude");
    expect(identifyAgent("/Users/fixture/.local/share/claude/versions/2.1.289", "2.1.289")).toBe("claude");
    expect(identifyAgent("/Users/fixture/.local/share/claude/versions/2.1.289-next --resume", "2.1.289-next")).toBe("claude");
    expect(identifyAgent("/Users/Fixture User/.local/share/claude/versions/2.1.289 --resume", "2.1.289")).toBe("claude");
    expect(identifyAgent("/usr/local/bin/node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js", "node")).toBe("claude");
    expect(identifyAgent("/Applications/Claude.app/Contents/MacOS/Claude", "Claude")).toBe("claude");
    expect(identifyAgent("/Synthetic Folder/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper", "Claude Helper")).toBe("claude");
  });

  it("recognizes the Claude Code CLI bundled inside Claude Desktop storage", () => {
    const bundled = "/Users/Fixture User/Library/Application Support/Claude/claude-code/2.1.309/300ae7409767/claude.app/Contents/MacOS/claude";
    expect(identifyAgent(`${bundled} --output-format stream-json --verbose`, "claude")).toBe("claude");
    expect(identifyAgent(bundled.replace("/Claude/", "/Claude-3p/"), "claude")).toBe("claude");
    expect(identifyAgent(bundled.replace("2.1.309", "2.2.0-next.1"), "claude")).toBe("claude");
    expect(identifyAgent(bundled, "sleep")).toBeUndefined();
    expect(identifyAgent(`/bin/sleep ${bundled}`, "sleep")).toBeUndefined();
    for (const lookalike of [
      "/Users/Fixture User/Downloads/claude.app/Contents/MacOS/claude",
      "/Users/Fixture User/Library/Application Support/Other/claude-code/2.1.309/300ae7409767/claude.app/Contents/MacOS/claude",
      "/Users/Fixture User/Library/Application Support/Claude/claude-code/latest/300ae7409767/claude.app/Contents/MacOS/claude",
      "/Users/Fixture User/Library/Application Support/Claude/claude-code/2.1.309/not-a-hash/claude.app/Contents/MacOS/claude",
      `${bundled}-helper`
    ]) {
      expect(() => identifyAgent(lookalike, "claude"), lookalike).toThrow(/Cannot confirm the agent executable location/);
    }
  });

  it("recognizes the native Claude installer when launched through its claude symlink", () => {
    // macOS 以連結解析後的版本檔名作為會計名稱，argv0 則保留 shell 輸入的 claude。
    expect(identifyAgent("claude --resume", "2.1.309")).toBe("claude");
    expect(identifyAgent("claude", "2.1.289-next")).toBe("claude");
    expect(identifyAgent("/Users/Fixture User/.local/bin/claude --continue", "2.1.309")).toBe("claude");
    expect(identifyAgent("claude-helper --resume", "2.1.309")).toBeUndefined();
    expect(identifyAgent("/bin/zsh -c claude", "2.1.309")).toBeUndefined();
    expect(identifyAgent("/Users/fixture/Downloads/claude", "2.1.309")).toBeUndefined();
    expect(identifyAgent("claude --resume", "release")).toBeUndefined();
  });

  it("does not identify Claude mentions or unrelated scripts as Claude", () => {
    expect(identifyAgent("/bin/zsh -c claude --resume", "zsh")).toBeUndefined();
    expect(identifyAgent("/bin/sleep /Applications/Claude.app/Contents/MacOS/Claude", "sleep")).toBeUndefined();
    expect(identifyAgent("/bin/sleep /Users/fixture/.local/share/claude/versions/2.1.289", "sleep")).toBeUndefined();
    expect(identifyAgent("/Users/fixture/.local/share/claude/versions/2.1.289-next", "2.1.289")).toBeUndefined();
    expect(identifyAgent("/usr/local/bin/node /tmp/other.js /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js", "node")).toBeUndefined();
    expect(() => identifyAgent("/usr/local/bin/node /Synthetic Folder/node_modules/@anthropic-ai/claude-code/cli.js", "node"))
      .toThrow(/Cannot determine the Node agent script boundary/);
  });

  it("identifies Codex App, app-server, helper, and agent executables", () => {
    expect(identifyAgent("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT")).toBe("codex");
    expect(identifyAgent("/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer) --type=renderer")).toBe("codex");
    expect(identifyAgent("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex app-server")).toBe("codex");
    expect(identifyAgent("/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex-code-mode-host")).toBe("codex");
    expect(identifyAgent("/usr/local/bin/node /usr/local/lib/node_modules/@openai/codex/bin/codex.js app-server")).toBe("codex");
    expect(identifyAgent("/opt/homebrew/bin/copilot chat")).toBe("copilot");
    expect(identifyAgent("/usr/local/bin/node /usr/local/lib/node_modules/@github/copilot/dist/cli.js")).toBe("copilot");
    expect(identifyAgent("/Applications/Antigravity.app/Contents/MacOS/Antigravity")).toBe("antigravity");
    expect(identifyAgent("/usr/local/bin/opencode serve")).toBe("opencode");
    expect(identifyAgent("grok chat")).toBe("grok");
    expect(identifyAgent("/usr/local/Caskroom/grok-build/1.0.41/grok-1.0.41-macos-x86_64")).toBe("grok");
  });

  it("does not treat command-line arguments, filename fragments, or shell text as agents", () => {
    expect(identifyAgent("/bin/zsh -c ps -axo command | rg codex")).toBeUndefined();
    expect(identifyAgent("node ./my-codex-cleaner.js --agent copilot")).toBeUndefined();
    expect(identifyAgent("node /tmp/my-app.js /usr/local/lib/node_modules/@openai/codex/bin/codex.js")).toBeUndefined();
    expect(identifyAgent("/usr/bin/codex-helper --opencode")).toBeUndefined();
    expect(identifyAgent("/Applications/Other.app/Contents/MacOS/Other --data=/Applications/ChatGPT.app/Contents/MacOS/ChatGPT")).toBeUndefined();
    expect(identifyAgent("/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node server.mjs")).toBeUndefined();
  });

  it("uses the accounting process name to identify Apps with spaces and rejects forged argv0", () => {
    expect(identifyAgent("/Synthetic Folder/ChatGPT.app/Contents/MacOS/ChatGPT --token fixture-secret", "ChatGPT")).toBe("codex");
    expect(identifyAgent("/Synthetic Folder/Codex.app/Contents/MacOS/Codex", "Codex")).toBe("codex");
    expect(identifyAgent("/Synthetic Folder/Antigravity.app/Contents/MacOS/Antigravity", "Antigravity")).toBe("antigravity");
    expect(identifyAgent("/Synthetic Folder/OpenCode.app/Contents/MacOS/OpenCode", "OpenCode")).toBe("opencode");
    expect(identifyAgent("/Synthetic Folder/Grok.app/Contents/MacOS/Grok", "Grok")).toBe("grok");
    expect(identifyAgent("/Synthetic Folder/Copilot.app/Contents/MacOS/Copilot", "Copilot")).toBe("copilot");
    expect(identifyAgent("/Synthetic Folder/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer) --type=renderer", "Codex (Renderer)")).toBe("codex");
    expect(identifyAgent("/Synthetic Folder/ChatGPT.app/Contents/MacOS/ChatGPT", "sleep")).toBeUndefined();
    expect(identifyAgent("/bin/zsh -c /Synthetic Folder/ChatGPT.app/Contents/MacOS/ChatGPT", "zsh")).toBeUndefined();
    expect(identifyAgent("/Applications/Other.app/Contents/MacOS/Other /Synthetic Folder/Codex.app/Contents/MacOS/Codex", "Other")).toBeUndefined();
  });

  it("recognizes the Antigravity agy CLI, Antigravity IDE bundle, and bundled language server", () => {
    expect(identifyAgent("agy", "agy")).toBe("antigravity");
    expect(identifyAgent("/Users/fixture/.local/bin/agy --resume", "agy")).toBe("antigravity");
    expect(identifyAgent("/usr/local/bin/agy")).toBe("antigravity");
    expect(() => identifyAgent("/Synthetic Folder/bin/agy", "agy")).toThrow(/Cannot confirm the agent executable location/);
    expect(identifyAgent("/bin/zsh -c agy", "zsh")).toBeUndefined();
    expect(identifyAgent("/usr/local/bin/agyle")).toBeUndefined();

    const ide = "/Synthetic Folder/Antigravity IDE.app/Contents";
    expect(identifyAgent(`${ide}/MacOS/Electron`, "Electron")).toBe("antigravity");
    expect(identifyAgent(`${ide}/Frameworks/Antigravity IDE Helper (Renderer).app/Contents/MacOS/Antigravity IDE Helper (Renderer) --type=renderer`, "Antigravity IDE")).toBe("antigravity");
    expect(identifyAgent("/Synthetic Folder/Antigravity.app/Contents/Resources/bin/language_server --stdin", "language_server")).toBe("antigravity");
    expect(identifyAgent(`${ide}/Resources/bin/language_server`, "language_server")).toBe("antigravity");
    expect(identifyAgent("/Applications/Other.app/Contents/MacOS/Electron", "Electron")).toBeUndefined();
    expect(identifyAgent(`/bin/sleep ${ide}/MacOS/Electron`, "sleep")).toBeUndefined();
    expect(identifyAgent("/Synthetic Folder/bin/language_server", "language_server")).toBeUndefined();
  });

  it("parses native one-shot snapshots with spaces and truncated process names", () => {
    const output = row(100, 1, 501, "Codex (Renderer) /Synthetic Folder/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer)");
    expect(parseAgentProcesses(output, true)[0]).toMatchObject({ accounting: "Codex (Renderer)",
      command: "/Synthetic Folder/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer)" });
    expect(identifyAgent("/usr/local/Caskroom/grok-build/1.0.41/grok-1.0.41-macos-x86_64", "grok-1.0.41-maco")).toBe("grok");
  });

  it("recognizes the Grok installer's agent and grok links by their versioned accounting name", () => {
    expect(identifyAgent("agent", "grok-1.0.30-maco")).toBe("grok");
    expect(identifyAgent("agent --resume", "grok-1.0.30-maco")).toBe("grok");
    expect(identifyAgent("/Users/Fixture User/.grok/bin/agent", "grok-1.0.30-maco")).toBe("grok");
    expect(identifyAgent("/Users/fixture/.grok/bin/grok chat", "grok-1.0.30-maco")).toBe("grok");
    expect(identifyAgent("/Users/fixture/.grok/downloads/grok-1.0.30-macos-arm64", "grok-1.0.30-maco")).toBe("grok");
    // 沒有 Grok 會計名稱時，通用的 agent 指令不屬於 Grok。
    expect(identifyAgent("agent")).toBeUndefined();
    expect(identifyAgent("/Users/fixture/.local/bin/agent", "agent")).toBeUndefined();
    expect(() => identifyAgent("/Users/fixture/.local/bin/agent", "grok-1.0.30-maco")).toThrow(/Cannot confirm the agent executable location/);
    expect(() => identifyAgent("/Users/fixture/.grok/bin/agentx", "grok-1.0.30-maco")).toThrow(/Cannot confirm the agent executable location/);
  });

  it("recognizes npm agents under distribution-specific Node executable names", () => {
    const npm = "/usr/lib/node_modules";
    const scripts: [string, string][] = [
      ["codex", `${npm}/@openai/codex/bin/codex.js`],
      ["copilot", `${npm}/@github/copilot/npm-loader.js`],
      ["claude", `${npm}/@anthropic-ai/claude-code/cli.js`]
    ];
    for (const name of ["node-22", "node-24", "nodejs", "node22", "node-22.11.0"]) {
      for (const [provider, script] of scripts) {
        expect(identifyAgent(`/usr/bin/${name} ${script} --resume`, name), `${name} ${provider}`).toBe(provider);
        expect(identifyAgent(`${name} ${script}`), `${name} ${provider}`).toBe(provider);
      }
      // 名稱變體同樣適用 Node 腳本邊界的 fail-closed 檢查。
      expect(() => identifyAgent(`/usr/bin/${name} /Synthetic Folder/node_modules/@openai/codex/bin/codex.js`, name))
        .toThrow(/Cannot determine the Node agent script boundary/);
    }
    for (const name of ["node-gyp", "nodemon", "nodeenv", "node-red"]) {
      expect(identifyAgent(`/usr/bin/${name} ${npm}/@openai/codex/bin/codex.js`, name), name).toBeUndefined();
      expect(identifyAgent(`/usr/bin/${name} ${npm}/@openai/codex/bin/codex.js`), name).toBeUndefined();
    }
  });

  it("recognizes Linux install layouts by executable name and location", () => {
    const npm = "/home/fixture/.npm-global/lib/node_modules";
    expect(identifyAgent(`${npm}/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex resume`, "codex")).toBe("codex");
    expect(identifyAgent(`${npm}/@github/copilot-linux-x64/copilot --resume`, "copilot")).toBe("copilot");
    expect(identifyAgent(`/usr/bin/node ${npm}/@github/copilot/npm-loader.js`, "node")).toBe("copilot");
    expect(identifyAgent("opencode serve", "opencode.exe")).toBe("opencode");
    expect(identifyAgent("/home/fixture/.opencode/bin/opencode", "opencode")).toBe("opencode");
    expect(identifyAgent("claude --resume", "claude.exe")).toBe("claude");
    expect(identifyAgent("/home/fixture/.local/bin/claude --resume", "2.1.337")).toBe("claude");
    expect(identifyAgent("/usr/bin/claude-desktop --no-sandbox", "claude-desktop")).toBe("claude");
    expect(identifyAgent("/home/fixture/.local/bin/agy", "agy")).toBe("antigravity");
    expect(identifyAgent("/opt/Antigravity IDE/antigravity-ide --type=zygote", "antigravity-ide")).toBe("antigravity");
    expect(identifyAgent("/usr/share/antigravity/antigravity --type=renderer", "antigravity")).toBe("antigravity");
    expect(identifyAgent("/opt/antigravity-ide/resources/app/extensions/antigravity/bin/language_server_linux_x64 --port 1", "language_server_linux_x64")).toBe("antigravity");
    expect(identifyAgent("/opt/antigravity/resources/bin/language_server", "language_server")).toBe("antigravity");
    expect(identifyAgent("/opt/other/resources/bin/language_server", "language_server")).toBeUndefined();
    expect(identifyAgent("grok", "grok-linux-x86_64")).toBe("grok");
    expect(identifyAgent("/home/fixture/.grok/downloads/grok-linux-aarch64 chat", "grok-linux-aarch64")).toBe("grok");
    expect(identifyAgent("/home/fixture/.grok/downloads/grok-1.0.92-linux-x86_64", "grok-1.0.92-linux-x86_64")).toBe("grok");
    expect(identifyAgent("/home/fixture/.grok/bin/agent-host", "agent-host-1.0.92-linux-x86_64")).toBe("grok");
    expect(identifyAgent("/tmp/agent-host", "agent-host-1.0.92-linux-x86_64")).toBeUndefined();
    // 安裝位置未知的 ChatGPT 桌面程式只阻擋 Codex 清理，不當成可停止的已確認程序。
    expect(() => identifyAgent("/opt/ChatGPT/chatgpt --type=renderer", "chatgpt")).toThrow(/Cannot confirm the agent executable location/);
    expect(identifyAgent("/bin/sleep /home/fixture/.grok/downloads/grok-linux-x86_64", "sleep")).toBeUndefined();
  });

  it("fails closed on ambiguous native Node boundaries and ignores script paths in arguments", () => {
    expect(identifyAgent("/usr/local/bin/node /usr/local/lib/node_modules/@openai/codex/bin/codex.js app-server", "node")).toBe("codex");
    expect(identifyAgent("/usr/local/bin/node /tmp/other.js /usr/local/lib/node_modules/@openai/codex/bin/codex.js", "node")).toBeUndefined();
    expect(identifyAgent("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT", "node")).toBeUndefined();
    expect(() => identifyAgent("/usr/local/bin/node /Synthetic Folder/node_modules/@openai/codex/bin/codex.js", "node")).toThrow(/Cannot determine the Node agent script boundary/);
  });

  it("preserves provider order when multiple Node script boundaries are ambiguous", () => {
    const command = "node /Synthetic Folder/node_modules/@openai/codex/bin/codex.js " +
      "/opt/node_modules/@github/copilot/npm-loader.js /opt/node_modules/@anthropic-ai/claude-code/cli.js";
    let failure: unknown;
    try { identifyAgent(command, "node"); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(AgentIdentityError);
    expect(failure).toMatchObject({
      message: "Cannot determine the Node agent script boundary; operation canceled.",
      providers: ["codex", "copilot", "claude"]
    });
    expect(identifyAgent(`node /tmp/other.js ${command}`, "node")).toBeUndefined();
    expect(identifyAgent("node /opt/node_modules/@github/copilot/dist/cli.jsx", "node")).toBeUndefined();
  });

  it("fails closed for known process names with unsupported CLI paths", () => {
    expect(() => identifyAgent("/Synthetic Folder/bin/codex app-server", "codex")).toThrow(/Cannot confirm the agent executable location/);
  });

  macOnly("validates the process list for empty targets without identifying irrelevant agents", async () => {
    const output = row(300, 1, 501, "codex            /Synthetic Folder/bin/codex app-server");
    psRunner.mockReset().mockResolvedValue({ stdout: output, stderr: "" });

    await expect(findRunningAgents([], { platform: "darwin", uid: 501 })).resolves.toEqual([]);
    expect(psRunner).toHaveBeenCalledExactlyOnceWith("/bin/ps", expect.any(Array), expect.any(Object));

    psRunner.mockReset().mockResolvedValue({ stdout: output, stderr: "" });
    await expect(findRunningAgents(["codex"], { platform: "darwin", uid: 501 }))
      .rejects.toThrow("Cannot confirm the agent executable location; operation canceled.");
  });

  macOnly("finds launcher-based CLIs and the Antigravity IDE in a native snapshot", async () => {
    // ps 只保留 16 字元會計名稱；Helper 名稱會被截成 "Antigravity IDE "。
    const native = (pid: number, accounting: string, command: string) =>
      row(pid, 1, 501, `${accounting.slice(0, 16).padEnd(16)} ${command}`);
    const ide = "/Applications/Antigravity IDE.app/Contents";
    psRunner.mockReset().mockResolvedValue({ stdout: [
      native(410, "2.1.309", "claude --resume"),
      native(420, "agy", "agy"),
      native(430, "Electron", `${ide}/MacOS/Electron`),
      native(431, "Antigravity IDE Helper (Renderer)", `${ide}/Frameworks/Antigravity IDE Helper (Renderer).app/Contents/MacOS/Antigravity IDE Helper (Renderer) --type=renderer`),
      native(440, "Electron", "/Applications/Other.app/Contents/MacOS/Electron")
    ].join("\n"), stderr: "" });

    await expect(findRunningAgents(["claude"], { platform: "darwin", uid: 501 }))
      .resolves.toEqual([{ pid: 410, providerId: "claude" }]);
    await expect(findRunningAgents(["antigravity"], { platform: "darwin", uid: 501 })).resolves.toEqual([
      { pid: 420, providerId: "antigravity" }, { pid: 430, providerId: "antigravity" }, { pid: 431, providerId: "antigravity" }
    ]);
  });

  macOnly("limits unconfirmed agent locations to the provider they could belong to", async () => {
    const unconfirmed = row(300, 1, 501, "claude           /Synthetic Folder/bin/claude --resume");
    const ambiguousNode = row(301, 1, 501, "node             /usr/local/bin/node /Synthetic Folder/node_modules/@github/copilot/dist/cli.js");
    const grok = row(302, 1, 501, "grok             /usr/local/bin/grok chat");
    psRunner.mockReset().mockResolvedValue({ stdout: [unconfirmed, ambiguousNode, grok].join("\n"), stderr: "" });

    await expect(findRunningAgents(["codex"], { platform: "darwin", uid: 501 })).resolves.toEqual([]);
    await expect(findRunningAgents(["grok"], { platform: "darwin", uid: 501 })).resolves.toEqual([{ pid: 302, providerId: "grok" }]);
    await expect(findRunningAgents(["claude"], { platform: "darwin", uid: 501 }))
      .rejects.toThrow("Cannot confirm the agent executable location; operation canceled.");
    await expect(findRunningAgents(["copilot"], { platform: "darwin", uid: 501 }))
      .rejects.toThrow(/Cannot determine the Node agent script boundary/);
    await expect(findRunningAgents(["codex", "claude"], { platform: "darwin", uid: 501 }))
      .rejects.toThrow(/Cannot confirm the agent executable location/);
  });

  it("parses App paths with spaces and rejects incomplete ps output", () => {
    expect(parseAgentProcesses(row(100, 1, 501, "/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer)"))).toEqual([{
      pid: 100, ppid: 1, uid: 501, started,
      command: "/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer)"
    }]);
    expect(() => parseAgentProcesses("100 1 501 incomplete")).toThrow(/Cannot parse the system process list/);
  });
});

describe("stopAgents", () => {
  const own = row(200, 100, 501, "/usr/local/bin/node /tmp/ai-cleaner.js");
  const terminal = row(100, 1, 501, "/bin/zsh");
  const codex = row(300, 1, 501, "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT");

  function mockPs(lines: string[], signal: ReturnType<typeof vi.fn>, termSurvives = false) {
    const active = new Set(lines.filter((line) => line !== own && line !== terminal));
    const runPs = vi.fn(async () => [terminal, own, ...active].join("\n"));
    signal.mockImplementation((pid: number, kind: NodeJS.Signals) => {
      if (kind === "SIGKILL" || !termSurvives) {
        for (const line of active) if (line.startsWith(`${pid} `)) active.delete(line);
      }
    });
    return runPs;
  }

  macOnly("stops only the matching App process in the native snapshot, not a spoofed argument", async () => {
    const native = (pid: number, command: string, accounting: string) =>
      row(pid, 1, 501, `${accounting.padEnd(16)} ${command}`);
    const base = [native(100, "/bin/zsh", "zsh"), native(200, "/usr/local/bin/node /tmp/ai-cleaner.js", "node"),
      native(301, "/Synthetic Folder/ChatGPT.app/Contents/MacOS/ChatGPT", "sleep"),
      native(302, "/bin/zsh -c /Synthetic Folder/ChatGPT.app/Contents/MacOS/ChatGPT", "zsh"),
      row(400, 1, 502, "codex            /Other User Folder/bin/codex")].join("\n");
    const app = native(300, "/Synthetic Folder/ChatGPT.app/Contents/MacOS/ChatGPT", "ChatGPT");
    psRunner.mockReset().mockResolvedValue({ stdout: `${base}\n${app}`, stderr: "" });
    expect(await findRunningAgents(["codex"], { platform: "darwin", uid: 501 })).toEqual([{ pid: 300, providerId: "codex" }]);
    psRunner.mockReset().mockResolvedValueOnce({ stdout: `${base}\n${app}`, stderr: "" })
      .mockResolvedValueOnce({ stdout: `${base}\n${app}`, stderr: "" })
      .mockResolvedValue({ stdout: base, stderr: "" });
    const signal = vi.fn();
    expect(await stopAgents(["codex"], { platform: "darwin", uid: 501, pid: 200, signal, sleep: async () => {} }))
      .toEqual({ stopped: [{ pid: 300, providerId: "codex" }] });
    expect(signal).toHaveBeenCalledExactlyOnceWith(300, "SIGTERM");
  });

  macOnly("does not stop a new process when native accounting changes, even if argv0 matches", async () => {
    const base = `${row(100, 1, 501, "zsh              /bin/zsh")}\n${row(200, 100, 501, "node             /usr/local/bin/node /tmp/ai-cleaner.js")}`;
    const app = row(300, 1, 501, "ChatGPT          /Synthetic Folder/ChatGPT.app/Contents/MacOS/ChatGPT");
    const replaced = row(300, 1, 501, "sleep            /Synthetic Folder/ChatGPT.app/Contents/MacOS/ChatGPT");
    psRunner.mockReset().mockResolvedValueOnce({ stdout: `${base}\n${app}`, stderr: "" })
      .mockResolvedValue({ stdout: `${base}\n${replaced}`, stderr: "" });
    const signal = vi.fn();
    await stopAgents(["codex"], { platform: "darwin", uid: 501, pid: 200, signal });
    expect(signal).not.toHaveBeenCalled();
  });

  it("stops only the selected provider for the current user", async () => {
    const foreignCodex = row(301, 1, 502, "/usr/local/bin/codex app-server");
    const copilot = row(302, 1, 501, "/usr/local/bin/copilot chat");
    const unrelated = row(303, 1, 501, "/bin/zsh -c echo codex");
    const signal = vi.fn();
    const runPs = mockPs([codex, foreignCodex, copilot, unrelated], signal);
    const result = await stopAgents(["codex"], {
      platform: "darwin", uid: 501, pid: 200, runPs, signal, sleep: async () => {}
    });
    expect(result.stopped).toEqual([{ pid: 300, providerId: "codex" }]);
    expect(signal).toHaveBeenCalledExactlyOnceWith(300, "SIGTERM");
  });

  macOnly("stops the selected provider while another provider has an unconfirmed location", async () => {
    const native = (pid: number, ppid: number, accounting: string, command: string) =>
      row(pid, ppid, 501, `${accounting.padEnd(16)} ${command}`);
    const lines = [native(100, 1, "zsh", "/bin/zsh"), native(200, 100, "node", "/usr/local/bin/node /tmp/ai-cleaner.js"),
      native(305, 1, "claude", "/Synthetic Folder/bin/claude")];
    const app = native(300, 1, "ChatGPT", "/Synthetic Folder/ChatGPT.app/Contents/MacOS/ChatGPT");
    psRunner.mockReset().mockResolvedValueOnce({ stdout: [...lines, app].join("\n"), stderr: "" })
      .mockResolvedValueOnce({ stdout: [...lines, app].join("\n"), stderr: "" })
      .mockResolvedValue({ stdout: lines.join("\n"), stderr: "" });
    const signal = vi.fn();
    await expect(stopAgents(["codex"], { platform: "darwin", uid: 501, pid: 200, signal, sleep: async () => {} }))
      .resolves.toEqual({ stopped: [{ pid: 300, providerId: "codex" }] });
    expect(signal).toHaveBeenCalledExactlyOnceWith(300, "SIGTERM");

    psRunner.mockReset().mockResolvedValue({ stdout: [...lines, app].join("\n"), stderr: "" });
    signal.mockReset();
    await expect(stopAgents(["claude"], { platform: "darwin", uid: 501, pid: 200, signal }))
      .rejects.toThrow(/Cannot confirm the agent executable location/);
    expect(signal).not.toHaveBeenCalled();
  });

  it("escalates to SIGKILL and rechecks after SIGTERM fails", async () => {
    const signal = vi.fn();
    const runPs = mockPs([codex], signal, true);
    await expect(stopAgents(["codex"], {
      platform: "darwin", uid: 501, pid: 200, runPs, signal, sleep: async () => {}
    })).resolves.toEqual({ stopped: [{ pid: 300, providerId: "codex" }] });
    expect(signal).toHaveBeenCalledWith(300, "SIGTERM");
    expect(signal).toHaveBeenCalledWith(300, "SIGKILL");
  });

  it("refuses to signal when invoked from a selected agent's child process", async () => {
    const agentParent = row(100, 1, 501, "/usr/local/bin/codex app-server");
    const runPs = vi.fn(async () => [agentParent, own].join("\n"));
    const signal = vi.fn();
    await expect(stopAgents(["codex"], {
      platform: "darwin", uid: 501, pid: 200, runPs, signal
    })).rejects.toThrow(/separate terminal/i);
    expect(signal).not.toHaveBeenCalled();
  });

  it("does not signal a PID that has been reused by another process", async () => {
    const replaced = row(300, 1, 501, "/usr/local/bin/other", "Mon Sep 28 12:13:14 2026");
    const runPs = vi.fn().mockResolvedValueOnce([terminal, own, codex].join("\n"))
      .mockResolvedValueOnce([terminal, own, replaced].join("\n"))
      .mockResolvedValueOnce([terminal, own, replaced].join("\n"));
    const signal = vi.fn();
    await stopAgents(["codex"], { platform: "darwin", uid: 501, pid: 200, runPs, signal });
    expect(signal).not.toHaveBeenCalled();
  });

  it("blocks cleanup when an agent restarts with a new PID", async () => {
    const respawned = row(301, 1, 501, "/usr/local/bin/codex app-server");
    const runPs = vi.fn().mockResolvedValueOnce([terminal, own, codex].join("\n"))
      .mockResolvedValueOnce([terminal, own, codex].join("\n"))
      .mockResolvedValueOnce([terminal, own].join("\n"))
      .mockResolvedValueOnce([terminal, own, respawned].join("\n"));
    const signal = vi.fn();
    await expect(stopAgents(["codex"], {
      platform: "darwin", uid: 501, pid: 200, runPs, signal, sleep: async () => {}
    })).rejects.toThrow(/Agents restarted or are still running/);
    expect(signal).toHaveBeenCalledExactlyOnceWith(300, "SIGTERM");
  });

  it("blocks cleanup while agents are running or when ps fails", async () => {
    const signal = vi.fn();
    const runPs = vi.fn(async () => [terminal, own, codex].join("\n"));
    await expect(stopAgents(["codex"], {
      platform: "darwin", uid: 501, pid: 200, runPs, signal, sleep: async () => {}
    })).rejects.toThrow(/Agents are still running; cleanup canceled/);
    expect(signal).toHaveBeenCalledWith(300, "SIGKILL");
    await expect(stopAgents(["codex"], {
      platform: "darwin", uid: 501, pid: 200, runPs: async () => { throw new Error("ps failed"); }
    })).rejects.toThrow(/Cannot confirm agent process status/);
  });

  it("exposes only safe messages and preserves the cause when process checks or signaling fail", async () => {
    const secret = new Error("fixture-secret /Users/fixture --token=private");
    const psFailure = await stopAgents(["codex"], { platform: "darwin", uid: 501, pid: 200,
      runPs: async () => { throw secret; } }).catch((error: Error) => error);
    expect(psFailure).toBeInstanceOf(Error);
    expect((psFailure as Error).message).not.toContain("fixture-secret");
    expect((psFailure as Error).cause).toBe(secret);
    const signalFailure = await stopAgents(["codex"], { platform: "darwin", uid: 501, pid: 200,
      runPs: async () => [terminal, own, codex].join("\n"), signal: () => { throw secret; } }).catch((error: Error) => error);
    expect((signalFailure as Error).message).not.toContain("fixture-secret");
    expect((signalFailure as Error).cause).toBe(secret);
  });

  it("does not enumerate processes for empty targets and refuses unsupported platforms", async () => {
    const runPs = vi.fn(async () => "");
    expect(await stopAgents([], { platform: "darwin", runPs })).toEqual({ stopped: [] });
    expect(await stopAgents([], { platform: "linux", runPs })).toEqual({ stopped: [] });
    expect(runPs).not.toHaveBeenCalled();
    await expect(stopAgents(["grok" as ProviderId], { platform: "win32", runPs })).rejects.toThrow("Stopping agents is only supported on macOS and Linux.");
    await expect(findRunningAgents(["grok"], { platform: "win32", runPs })).rejects.toThrow("Agent process checks are only supported on macOS and Linux.");
  });

  it("reads Linux processes from procfs and stops only the selected agent", async () => {
    const proc = await procTree();
    await addProc(proc, 100, { ppid: 1, comm: "bash", cmdline: ["/bin/bash"], exe: "/usr/bin/bash" });
    await addProc(proc, 200, { ppid: 100, comm: "node", cmdline: ["/usr/bin/node", "/tmp/ai-cleaner.js"], exe: "/usr/bin/node" });
    await addProc(proc, 300, { ppid: 1, comm: "node", cmdline: ["/usr/bin/node", "/usr/lib/node_modules/@openai/codex/bin/codex.js"], exe: "/usr/bin/node" });
    await addProc(proc, 301, { ppid: 1, uid: 1001, comm: "node", cmdline: ["/usr/bin/node", "/usr/lib/node_modules/@openai/codex/bin/codex.js"], exe: "/usr/bin/node" });
    try {
      await expect(findRunningAgents(["codex"], { platform: "linux", uid: 1000, procRoot: proc })).resolves.toEqual([{ pid: 300, providerId: "codex" }]);
      const signal = vi.fn((pid: number) => { fixtureTrashSync(path.join(proc, String(pid)), { recursive: true }); });
      await expect(stopAgents(["codex"], { platform: "linux", uid: 1000, pid: 200, procRoot: proc, signal, sleep: async () => {} }))
        .resolves.toEqual({ stopped: [{ pid: 300, providerId: "codex" }] });
      expect(signal).toHaveBeenCalledExactlyOnceWith(300, "SIGTERM");
    } finally { await fixtureTrash(path.dirname(proc), { recursive: true, force: true }); }
  });
});

// 合成 procfs：stat 的 comm 可含空白與括號，第 22 欄為 starttime。
async function procTree(): Promise<string> {
  const root = await fixtureTemp(path.join(tmpdir(), "ai-cleaner-proc-"));
  await mkdir(path.join(root, "proc"));
  return path.join(root, "proc");
}

async function addProc(proc: string, pid: number, item: { ppid: number; uid?: number; comm: string; cmdline: string[]; exe?: string; start?: number; state?: string }) {
  const directory = path.join(proc, String(pid));
  await mkdir(directory);
  const rest = [item.state ?? "S", String(item.ppid), ...Array.from({ length: 17 }, () => "0"), String(item.start ?? pid * 10), "0", "0"];
  await writeFile(path.join(directory, "stat"), `${pid} (${item.comm}) ${rest.join(" ")}\n`);
  const uid = item.uid ?? 1000;
  await writeFile(path.join(directory, "status"), `Name:\t${item.comm}\nPPid:\t${item.ppid}\nUid:\t${uid + 5}\t${uid}\t${uid}\t${uid}\n`);
  await writeFile(path.join(directory, "cmdline"), item.cmdline.map((part) => `${part}\0`).join(""));
  if (item.exe !== undefined) await symlink(item.exe, path.join(directory, "exe"));
}

describe("readProcProcesses", () => {
  it.each([
    ["/opt/bin/codex", "resume"],
    ["/usr/bin/node", "--no-opt", "-r", "/proc/.reset", "/opt/node_modules/@openai/codex/bin/codex.js"],
    ["/usr/bin/node", "/opt/node_modules/@openai/codex/bin/codex.js"]
  ])("blocks only the translated agent and never signals Rosetta (%s)", async (...cmdline) => {
    const proc = await procTree();
    const options = { platform: "linux", uid: 1000, procRoot: proc };
    const signal = vi.fn();
    try {
      await addProc(proc, 20, { ppid: 1, comm: "node", cmdline: ["node", "/app/cleaner.js"], exe: "/run/rosetta/rosetta" });
      await addProc(proc, 30, { ppid: 1, comm: "codex", cmdline, exe: "/run/rosetta/rosetta" });
      await expect(assertAgentsStopped(["codex"], options)).rejects.toThrow(/agent/i);
      await expect(stopAgents(["codex"], { ...options, pid: 20, signal, sleep: async () => {} })).rejects.toThrow(/agent/i);
      expect(signal).not.toHaveBeenCalled();
      await expect(findRunningAgents(["copilot"], options)).resolves.toEqual([]);
      await expect(findRunningAgents(["codex"], { ...options, uid: 1001 })).resolves.toEqual([]);
    } finally { await fixtureTrash(path.dirname(proc), { recursive: true, force: true }); }
  });

  it("ignores agent paths passed as arguments to unrelated translated programs", async () => {
    const proc = await procTree();
    try {
      await addProc(proc, 30, { ppid: 1, comm: "node", exe: "/run/rosetta/rosetta",
        cmdline: ["node", "--no-opt", "-r", "/proc/.reset", "/app/other.js", "/opt/node_modules/@openai/codex/bin/codex.js"] });
      await addProc(proc, 31, { ppid: 1, comm: "sh", exe: "/run/rosetta/rosetta", cmdline: ["sh", "-c", "codex"] });
      await expect(findRunningAgents(["codex"], { platform: "linux", uid: 1000, procRoot: proc })).resolves.toEqual([]);
    } finally { await fixtureTrash(path.dirname(proc), { recursive: true, force: true }); }
  });

  it("parses comm, effective uid, cmdline, starttime, and executable names", async () => {
    const proc = await procTree();
    try {
      await addProc(proc, 10, { ppid: 1, comm: "Web (Content) x)", cmdline: ["/opt/app/bin/web", "--flag", "two words"], exe: "/opt/app/bin/web", start: 987654 });
      await addProc(proc, 11, { ppid: 10, comm: "kworker/0:1", cmdline: [] });
      await addProc(proc, 12, { ppid: 10, comm: "grok", cmdline: ["grok", "chat"], exe: "/home/u/.grok/downloads/grok-1.0.41-linux-x86_64 (deleted)" });
      await addProc(proc, 13, { ppid: 10, comm: "zombie", cmdline: [], exe: "/usr/bin/zombie" });
      // 尚未被回收的殭屍行程沿用代理名稱，但不算執行中。
      await addProc(proc, 14, { ppid: 10, comm: "codex", cmdline: [], state: "Z" });
      await addProc(proc, 15, { ppid: 10, comm: "codex", cmdline: [], state: "X" });
      await mkdir(path.join(proc, "self"));
      await writeFile(path.join(proc, "uptime"), "1 1\n");
      const processes = await readProcProcesses(proc);
      expect(processes.sort((a, b) => a.pid - b.pid)).toEqual([
        { pid: 10, ppid: 1, uid: 1000, started: "987654", command: "/opt/app/bin/web --flag two words", accounting: "web" },
        { pid: 11, ppid: 10, uid: 1000, started: "110", command: "[kworker/0:1]", accounting: "kworker/0:1" },
        { pid: 12, ppid: 10, uid: 1000, started: "120", command: "grok chat", accounting: "grok-1.0.41-linux-x86_64" },
        { pid: 13, ppid: 10, uid: 1000, started: "130", command: "[zombie]", accounting: "zombie" }
      ]);
    } finally { await fixtureTrash(path.dirname(proc), { recursive: true, force: true }); }
  });

  it("skips processes that exit while being read and rejects malformed status", async () => {
    const proc = await procTree();
    try {
      await addProc(proc, 20, { ppid: 1, comm: "bash", cmdline: ["bash"], exe: "/usr/bin/bash" });
      await mkdir(path.join(proc, "21"));
      await expect(readProcProcesses(proc)).resolves.toHaveLength(1);
      await mkdir(path.join(proc, "22"));
      await writeFile(path.join(proc, "22", "stat"), "22 no-comm S 1\n");
      await expect(readProcProcesses(proc)).rejects.toThrow("Cannot parse process status.");
    } finally { await fixtureTrash(path.dirname(proc), { recursive: true, force: true }); }
  });

  it("propagates unexpected errors while reading a process", async () => {
    const proc = await procTree();
    try {
      await writeFile(path.join(proc, "20"), "not a directory");
      await expect(readProcProcesses(proc)).rejects.toMatchObject({ code: "ENOTDIR" });
    } finally { await fixtureTrash(path.dirname(proc), { recursive: true, force: true }); }
  });
});
