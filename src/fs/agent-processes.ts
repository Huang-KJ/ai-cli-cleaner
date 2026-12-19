import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ProviderId } from "../cleaners/types.js";
import { systemTools, toolEnvironment, trustedToolPath } from "./trusted-tools.js";

const execFileAsync = promisify(execFile);
const PS_ARGS = ["-ww", "-axo", "pid=,ppid=,uid=,lstart=,ucomm=,command="];

export interface AgentProcess {
  pid: number;
  ppid: number;
  uid: number;
  started: string;
  command: string;
  accounting?: string;
  translatedExecutable?: string;
}

export interface StoppedAgent {
  pid: number;
  providerId: ProviderId;
}

export interface StopAgentOptions {
  platform?: string;
  uid?: number;
  pid?: number;
  runPs?: () => Promise<string>;
  procRoot?: string;
  signal?: (pid: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
}

// 記錄無法確認的程序可能所屬的 provider，讓檢查只阻擋相關代理。
export class AgentIdentityError extends Error {
  constructor(message: string, readonly providers: readonly ProviderId[]) {
    super(message);
    this.name = "AgentIdentityError";
  }
}

// Node 執行檔在各發行版可能叫 node、nodejs（Debian 系）、node-22 或 node22（Fedora 等）；
// 不接受 node-gyp、nodemon 等其他工具名稱。
const nodeName = String.raw`node(?:js)?(?:-?\d+(?:\.\d+)*)?`;
const nodeAccounting = new RegExp(`^${nodeName}$`);
const nodeLauncher = String.raw`^(?:\S*\/)?${nodeName}\s+`;
const nodeCodex = new RegExp(String.raw`${nodeLauncher}\S*\/node_modules\/@openai\/codex\/bin\/codex\.js(?:\s|$)`);
const nodeCopilot = new RegExp(String.raw`${nodeLauncher}\S*\/node_modules\/@github\/copilot\/(?:dist\/cli|npm-loader)\.js(?:\s|$)`);
const nodeClaude = new RegExp(String.raw`${nodeLauncher}\S*\/node_modules\/@anthropic-ai\/claude-code\/cli\.js(?:\s|$)`);
const nodeScript = new RegExp(String.raw`${nodeLauncher}(\S+)`);

const nodeAgentScripts: [ProviderId, RegExp][] = [
  ["codex", /\/node_modules\/@openai\/codex\/bin\/codex\.js(?:\s|$)/],
  ["copilot", /\/node_modules\/@github\/copilot\/(?:dist\/cli|npm-loader)\.js(?:\s|$)/],
  ["claude", /\/node_modules\/@anthropic-ai\/claude-code\/cli\.js(?:\s|$)/]
];

export function parseAgentProcesses(output: string, hasAccounting = false): AgentProcess[] {
  const processes: AgentProcess[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const fields = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.+)$/.exec(line);
    if (!fields) throw new Error("Cannot parse the system process list; stopping agents canceled.");
    const remainder = fields[5]!;
    // macOS ucomm 固定為 16 字元；command 必須是最後一欄才不會截短。
    const accounting = hasAccounting ? remainder.slice(0, 16).trimEnd() : undefined;
    const command = hasAccounting ? remainder.slice(17) : remainder;
    if (hasAccounting && (!accounting || remainder[16] !== " " || !command.trim())) {
      throw new Error("Cannot parse system process identity; stopping agents canceled.");
    }
    processes.push({
      pid: Number(fields[1]), ppid: Number(fields[2]), uid: Number(fields[3]),
      started: fields[4]!, command, ...(hasAccounting ? { accounting } : {})
    });
  }
  return processes;
}

// 行程中途結束（ENOENT/ESRCH）或屬於不可檢視的其他使用者（EACCES/EPERM）。
function skippableProcError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ESRCH" || code === "EACCES" || code === "EPERM";
}

// 從 procfs 建立與 ps 相同欄位的快照；accounting 取實際執行檔檔名，對應 macOS kernel 會計名稱。
export async function readProcProcesses(procRoot = "/proc"): Promise<AgentProcess[]> {
  const processes: AgentProcess[] = [];
  for (const name of await fs.readdir(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    const base = path.join(procRoot, name);
    try {
      const stat = await fs.readFile(path.join(base, "stat"), "utf8");
      // comm 可能含空白與括號，以最後一個 ")" 定界。
      const open = stat.indexOf("(");
      const close = stat.lastIndexOf(")");
      if (open < 0 || close < open) throw new Error("Cannot parse process status.");
      const comm = stat.slice(open + 1, close);
      const fields = stat.slice(close + 1).trim().split(/\s+/);
      // 殭屍與已終止的行程不再執行、也不持有檔案，只是等待父行程回收；cmdline 為空會讓身分無法確認。
      if (fields[0] === "Z" || fields[0] === "X") continue;
      const ppid = fields[1];
      const started = fields[19];
      const uid = /^Uid:\s+\d+\s+(\d+)/m.exec(await fs.readFile(path.join(base, "status"), "utf8"))?.[1];
      if (!ppid || !/^\d+$/.test(ppid) || !started || !/^\d+$/.test(started) || uid === undefined) {
        throw new Error("Cannot parse process status.");
      }
      const cmdline = await fs.readFile(path.join(base, "cmdline"), "utf8");
      const command = cmdline.replaceAll("\0", " ").trimEnd();
      let accounting = comm;
      try {
        const exe = await fs.readlink(path.join(base, "exe"));
        accounting = path.basename(exe.endsWith(" (deleted)") ? exe.slice(0, -" (deleted)".length) : exe);
      } catch (error) {
        if (!skippableProcError(error)) throw error;
      }
      // Rosetta 會取代 /proc/<pid>/exe；只用原始 argv[0] 判斷是否應阻擋清理。
      const translatedExecutable = accounting === "rosetta" ? path.basename(cmdline.split("\0", 1)[0]!) : undefined;
      processes.push({ pid: Number(name), ppid: Number(ppid), uid: Number(uid), started, command: command || `[${comm}]`, accounting,
        ...(translatedExecutable ? { translatedExecutable } : {}) });
    } catch (error) {
      if (skippableProcError(error)) continue;
      throw error;
    }
  }
  return processes;
}

export function identifyAgent(command: string, accounting?: string): ProviderId | undefined {
  if (accounting !== undefined) {
    const nativeClaude = /^\/[^\r\n]*\/\.local\/share\/claude\/versions\/(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\s|$)/.exec(command)?.[1];
    if (nativeClaude && accounting === nativeClaude) return "claude";
    // 原生安裝經 ~/.local/bin/claude 連結啟動時，kernel 會計名稱取自實際版本檔名，argv0 仍是 claude。
    if (/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(accounting) &&
        /^(?:claude|\/[^\r\n]*\/\.local\/bin\/claude)(?:\s|$)/.test(command)) return "claude";
    // Grok 安裝器的 ~/.grok/bin/agent 與 grok 都連到 downloads 內的版本檔，會計名稱取自該檔名。
    if (/^grok-/.test(accounting) && (/^(?:agent|grok)(?:\s|$)/.test(command) ||
        /^\/[^\r\n]*\/\.grok\/(?:bin\/(?:agent|grok)|downloads\/grok-(?:[^/\s]+-)?(?:macos|linux)-(?:x86_64|arm64|aarch64))(?:\s|$)/.test(command))) return "grok";
    // 統一安裝器把 agent-host 版本檔放在同一個 downloads 目錄，連結在 ~/.grok/bin。
    if (/^agent-host-/.test(accounting) &&
        /^\/[^\r\n]*\/\.grok\/(?:bin\/agent-host|downloads\/agent-host-[^/\s]+)(?:\s|$)/.test(command)) return "grok";
    // argv0 與 comm 都可偽造；先以 kernel 會計名稱限制 provider，再放寬 App 前綴空格。
    const provider = /^(?:ChatGPT$|chatgpt$|Codex(?: |$)|codex(?:-|$))/.test(accounting) ? "codex"
      : /^(?:Antigravity(?: |$)|antigravity(?:-ide)?$|agy$)/.test(accounting) ? "antigravity"
        : /^(?:OpenCode(?: |$)|opencode(?:\.exe)?$)/.test(accounting) ? "opencode"
          : /^(?:Grok(?: |$)|grok(?:-|$))/.test(accounting) ? "grok"
            : /^(?:Copilot(?: |$)|copilot$)/.test(accounting) ? "copilot"
              : /^(?:Claude(?: |$)|claude(?:\.exe|-desktop)?$)/.test(accounting) ? "claude" : undefined;
    const detected = identifyAgent(command);
    if (detected && detected === provider) return detected;
    if (nodeAccounting.test(accounting)) {
      if (nodeCodex.test(command)) return "codex";
      if (nodeCopilot.test(command)) return "copilot";
      if (nodeClaude.test(command)) return "claude";
      const script = nodeScript.exec(command)?.[1];
      const mentioned = nodeAgentScripts.filter(([, pattern]) => pattern.test(command)).map(([id]) => id);
      if (mentioned.length && (!script || !/\.[cm]?js$/.test(script))) {
        throw new AgentIdentityError("Cannot determine the Node agent script boundary; operation canceled.", mentioned);
      }
      return undefined;
    }
    // Antigravity IDE 沿用 Electron 預設執行檔名；language server 由 App bundle 內的固定路徑啟動。
    if ((accounting === "Electron" && /^\/[^\r\n]*\/Antigravity IDE\.app\/Contents\/MacOS\/Electron(?:\s|$)/.test(command)) ||
        (accounting === "language_server" &&
          /^\/[^\r\n]*\/Antigravity(?: IDE)?\.app\/Contents\/Resources\/bin\/language_server(?:\s|$)/.test(command))) return "antigravity";
    // Linux tarball 的解壓目錄名可含空格（Antigravity IDE/antigravity-ide），language server 在安裝目錄內的固定相對路徑。
    if ((/^antigravity(?:-ide)?$/.test(accounting) && /^\/[^\r\n]*\/antigravity(?:-ide)?(?:\s|$)/.test(command)) ||
        (/^language_server(?:_linux_\w+)?$/.test(accounting) &&
          /^\/[^\r\n]*\/(?:resources\/app\/extensions\/antigravity\/bin|[Aa]ntigravity[^/\r\n]*\/resources\/bin)\/language_server(?:_linux_\w+)?(?:\s|$)/.test(command))) return "antigravity";
    if (!provider) return undefined;
    if (provider === "codex" && (/^\/[^\r\n]*\/Codex\.app\/Contents\//.test(command) ||
        /^\/[^\r\n]*\/ChatGPT\.app\/Contents\/(?:MacOS\/ChatGPT(?:\s|$)|Frameworks\/Codex Framework\.framework\/|Resources\/codex-cli\/)/.test(command))) return provider;
    // Claude Desktop 內建的 Claude Code CLI 依版本與 build 雜湊放在 Application Support。
    if (provider === "claude" && accounting === "claude" &&
        /^\/[^\r\n]*\/Library\/Application Support\/Claude(?:-3p)?\/claude-code\/\d+\.\d+\.\d+(?:-[\w.-]+)?\/[0-9a-f]+\/claude\.app\/Contents\/MacOS\/claude(?:\s|$)/.test(command)) return provider;
    const app = { antigravity: "Antigravity(?: IDE)?", opencode: "OpenCode", grok: "Grok", copilot: "Copilot", claude: "Claude" }[provider as Exclude<ProviderId, "codex">];
    if (app && new RegExp(`^/[^\\r\\n]*/${app}\\.app/Contents/`).test(command)) return provider;
    throw new AgentIdentityError("Cannot confirm the agent executable location; operation canceled.", [provider]);
  }
  // 僅辨識實際執行檔位置；參數或 shell 指令提到代理名稱不算。
  if (/^\S*\/Codex\.app\/Contents\//.test(command) ||
      /^\S*\/ChatGPT\.app\/Contents\/(?:MacOS\/ChatGPT(?:\s|$)|Frameworks\/Codex Framework\.framework\/|Resources\/codex-cli\/)/.test(command) ||
      /^\S*\/codex(?:\s|$)/.test(command) || /^codex(?:\s|$)/.test(command) ||
      /^\S*\/codex-code-mode-host(?:\s|$)/.test(command) ||
      nodeCodex.test(command)) return "codex";
  if (/^\S*\/Antigravity\.app\/Contents\//.test(command) ||
      /^(?:\S*\/)?(?:antigravity(?:-ide)?|agy)(?:\s|$)/.test(command)) return "antigravity";
  if (/^\S*\/OpenCode\.app\/Contents\//.test(command) ||
      /^(?:\S*\/)?opencode(?:\.exe)?(?:\s|$)/.test(command)) return "opencode";
  if (/^\S*\/Grok\.app\/Contents\//.test(command) ||
      /^\/(?:usr\/local|opt\/homebrew)\/Caskroom\/grok-build\/[^/\s]+\/grok-[^/\s]+-macos-(?:x86_64|arm64)(?:\s|$)/.test(command) ||
      /^(?:\S*\/)?grok(?:\s|$)/.test(command)) return "grok";
  if (/^\S*\/Copilot\.app\/Contents\//.test(command) ||
      /^(?:\S*\/)?copilot(?:\s|$)/.test(command) ||
      nodeCopilot.test(command)) return "copilot";
  if (/^\S*\/Claude\.app\/Contents\//.test(command) ||
      /^(?:\S*\/)?claude(?:\.exe|-desktop)?(?:\s|$)/.test(command) ||
      /^\S*\/\.local\/share\/claude\/versions\/\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\s|$)/.test(command) ||
      nodeClaude.test(command)) return "claude";
  return undefined;
}

export interface AgentInspectionOptions {
  platform?: string;
  uid?: number;
  runPs?: () => Promise<string>;
  procRoot?: string;
}

function supportedPlatform(platform: string): boolean {
  return platform === "darwin" || platform === "linux";
}

// 注入的 runPs 使用無會計欄位的測試格式；Linux 讀 procfs，macOS 讀固定路徑的 ps。
async function listProcesses(platform: string, options: { runPs?: () => Promise<string>; procRoot?: string }): Promise<AgentProcess[]> {
  if (options.runPs) return parseAgentProcesses(await options.runPs(), false);
  if (platform === "linux") return readProcProcesses(options.procRoot);
  return parseAgentProcesses(await defaultPs(), true);
}

function processSource(platform: string): string {
  return platform === "linux" ? "/proc" : "ps";
}

export async function findRunningAgents(
  targets: ProviderId[],
  options: AgentInspectionOptions = {}
): Promise<StoppedAgent[]> {
  const platform = options.platform ?? process.platform;
  if (!supportedPlatform(platform)) {
    throw new Error("Agent process checks are only supported on macOS and Linux.");
  }
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) throw new Error("Cannot identify the current user; operation canceled.");
  const selected = new Set(targets);
  let processes: AgentProcess[];
  try {
    processes = await listProcesses(platform, options);
    if (!processes.length) throw new Error("The process list is empty.");
  } catch {
    // 不回傳原始 stderr 或命令列，避免洩漏帳號、路徑及參數。
    throw new Error(`Cannot confirm agent process status; operation canceled. Run doctor to check ${processSource(platform)} first.`);
  }
  if (selected.size === 0) return [];
  return processes.flatMap((item) => {
    if (item.uid !== uid) return [];
    const providerId = identifySelectedAgent(item, selected);
    return providerId ? [{ pid: item.pid, providerId }] : [];
  });
}

// 無法確認的程序仍讓其可能所屬的代理 fail closed；未選取的代理不受影響。
function identifySelectedAgent(item: AgentProcess, selected: ReadonlySet<ProviderId>): ProviderId | undefined {
  try {
    if (item.translatedExecutable) {
      // Docker Desktop 可能在 Node 腳本前插入這組參數。轉譯後無法驗證原執行檔，禁止據此送訊號。
      const command = nodeAccounting.test(item.translatedExecutable)
        ? item.command.replace(/^(\S+) --no-opt -r \/proc\/\.reset /, "$1 ") : item.command;
      const possible = identifyAgent(command, item.translatedExecutable) ?? identifyAgent(command);
      if (possible) throw new AgentIdentityError("Cannot verify a translated agent executable. Close it manually before cleanup.", [possible]);
      return undefined;
    }
    const providerId = identifyAgent(item.command, item.accounting);
    return providerId && selected.has(providerId) ? providerId : undefined;
  } catch (error) {
    if (error instanceof AgentIdentityError && !error.providers.some((id) => selected.has(id))) return undefined;
    throw error;
  }
}

export async function assertAgentsStopped(
  targets: ProviderId[],
  options: AgentInspectionOptions = {}
): Promise<void> {
  const running = await findRunningAgents(targets, options);
  if (running.length > 0) {
    throw new Error(`Selected agents are still running; cleanup stopped. Close the agents or use --force-stop. Processes: ${running.map((item) => `${item.providerId} (PID ${item.pid})`).join(", ")}`);
  }
}

export async function stopAgents(
  targets: ProviderId[],
  options: StopAgentOptions = {}
): Promise<{ stopped: StoppedAgent[] }> {
  const platform = options.platform ?? process.platform;
  if (!supportedPlatform(platform)) {
    throw new Error("Stopping agents is only supported on macOS and Linux.");
  }
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) throw new Error("Cannot identify the current user; stopping agents canceled.");
  const selfPid = options.pid ?? process.pid;
  const readPs = async (): Promise<AgentProcess[]> => {
    try { return await listProcesses(platform, options); }
    catch (error) { throw new Error(`Cannot confirm agent process status; stopping agents canceled. Run doctor to check ${processSource(platform)} first.`, { cause: error }); }
  };
  const signal = options.signal ?? process.kill;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const chosen = new Set(targets);
  if (chosen.size === 0) return { stopped: [] };

  const initial = await readPs();
  const byPid = new Map(initial.map((item) => [item.pid, item]));
  if (!byPid.has(selfPid)) throw new Error("Cannot determine the cleaner's process relationships; stopping agents canceled.");
  const candidates = initial.filter((item) => item.uid === uid)
    .map((item) => ({ item, providerId: identifySelectedAgent(item, chosen) }))
    .filter((entry): entry is { item: AgentProcess; providerId: ProviderId } => entry.providerId !== undefined);
  const selected = new Set(candidates.map((entry) => entry.item.pid));

  let ancestor: AgentProcess | undefined = byPid.get(selfPid);
  const visited = new Set<number>();
  while (ancestor && !visited.has(ancestor.pid)) {
    if (selected.has(ancestor.pid)) {
      throw new Error("The cleaner was started by an agent that would be stopped. Run this command from a separate terminal.");
    }
    visited.add(ancestor.pid);
    ancestor = byPid.get(ancestor.ppid);
  }

  const stillSame = async (): Promise<AgentProcess[]> => {
    const current = new Map((await readPs()).map((item) => [item.pid, item]));
    return candidates.map(({ item }) => current.get(item.pid))
      .filter((item): item is AgentProcess => item !== undefined)
      .filter((item) => {
        const original = byPid.get(item.pid)!;
        return item.uid === original.uid && item.started === original.started &&
          item.command === original.command && item.accounting === original.accounting;
      });
  };

  let alive = await stillSame();
  for (const item of alive) sendSignal(signal, item.pid, "SIGTERM");
  for (let attempt = 0; attempt < 12 && alive.length > 0; attempt++) {
    await sleep(250);
    alive = await stillSame();
  }
  if (alive.length > 0) {
    // SIGKILL 前重新確認 PID、啟動時間與命令列，避免 PID 重用。
    for (const item of alive) sendSignal(signal, item.pid, "SIGKILL");
    for (let attempt = 0; attempt < 8 && alive.length > 0; attempt++) {
      await sleep(250);
      alive = await stillSame();
    }
  }
  if (alive.length > 0) {
    throw new Error(`Agents are still running; cleanup canceled. PIDs: ${alive.map((item) => item.pid).join(", ")}`);
  }
  const remaining = (await readPs()).filter((item) => item.uid === uid && identifySelectedAgent(item, chosen) !== undefined);
  if (remaining.length > 0) {
    throw new Error(`Agents restarted or are still running; cleanup canceled. PIDs: ${remaining.map((item) => item.pid).join(", ")}`);
  }
  return { stopped: candidates.map(({ item, providerId }) => ({ pid: item.pid, providerId })) };
}

function sendSignal(signal: (pid: number, signal: NodeJS.Signals) => void, pid: number, kind: NodeJS.Signals): void {
  try {
    signal(pid, kind);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH") return;
    throw new Error(`Cannot stop agent process ${pid}; operation canceled.`, { cause: error });
  }
}

async function defaultPs(): Promise<string> {
  const binary = await trustedToolPath(systemTools.ps, "executable", true);
  const { stdout, stderr } = await execFileAsync(binary, PS_ARGS, {
    maxBuffer: 16 * 1024 * 1024, timeout: 10_000,
    env: toolEnvironment()
  });
  if (stderr.trim()) throw new Error("Cannot read the process list.", { cause: new Error(stderr.trim()) });
  return stdout;
}
