import { homedir } from "node:os";
import path from "node:path";

const xdg = { data: ".local/share", state: ".local/state", cache: ".cache" };

// 這是歸屬與備份驗證的邊界。實際可搬移的項目仍須符合 manifest 或對話歸屬規則。
const roots = {
  codex: ".codex",
  copilot: ".copilot",
  antigravity: ".gemini",
  opencode: `${xdg.data}/opencode`,
  grok: ".grok",
  claude: ".claude"
} as const;

export type ProviderId = keyof typeof roots;
export const providerIds = Object.freeze(Object.keys(roots) as ProviderId[]);

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && Object.hasOwn(roots, value);
}

export function providerRoot(home: string, id: ProviderId): string {
  return path.join(home, roots[id]);
}

// doctor 只列出支援的診斷位置，不展開使用者的真實家目錄。
export function diagnosticRoots(id: ProviderId): string[] {
  const root = providerRoot("~", id);
  if (id === "antigravity") return ["antigravity-cli", "antigravity-ide", "antigravity"].map((name) => `${root}/${name}`);
  if (id === "opencode") return [root, `~/${xdg.state}/opencode`];
  return [root];
}

export function assertDefaultDataRoots(
  targets: ProviderId[],
  environment: NodeJS.ProcessEnv = process.env,
  home = homedir()
): void {
  const defaults: Partial<Record<ProviderId, Record<string, string | string[]>>> = {
    codex: { CODEX_HOME: providerRoot(home, "codex") },
    copilot: { COPILOT_HOME: providerRoot(home, "copilot") },
    grok: { GROK_HOME: providerRoot(home, "grok") },
    claude: {
      CLAUDE_CONFIG_DIR: providerRoot(home, "claude"),
      CLAUDE_USER_DATA_DIR: ["Claude", "Claude-3p"].map((name) => path.join(home, "Library", "Application Support", name))
    },
    opencode: {
      OPENCODE_DB: path.join(providerRoot(home, "opencode"), "opencode.db"),
      XDG_DATA_HOME: path.join(home, xdg.data),
      XDG_STATE_HOME: path.join(home, xdg.state),
      XDG_CACHE_HOME: path.join(home, xdg.cache)
    }
  };
  for (const target of new Set(targets)) {
    for (const [name, expected] of Object.entries(defaults[target] ?? {})) {
      const value = environment[name];
      const allowed = Array.isArray(expected) ? expected : [expected];
      // 經過上層目錄或附帶斜線的資料庫檔名，不能只靠字串正規化判定相同。
      if (value && (!path.isAbsolute(value) || value.split(path.sep).includes("..") ||
          !allowed.includes(name === "OPENCODE_DB" ? value : path.resolve(value)))) {
        throw new Error(
          `Only the default ${target} data directory is supported. A custom ${name} was detected; cleanup stopped to avoid deleting the wrong location.`
        );
      }
    }
  }
}
