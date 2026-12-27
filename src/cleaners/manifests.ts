import { withSqliteSidecars } from "../fs/paths.js";
import type { CleanerManifest, ProviderId } from "./types.js";
import { isProviderId, providerIds } from "./roots.js";
export { assertDefaultDataRoots } from "./roots.js";

const codexFiles = [
  "~/.codex/history.jsonl",
  "~/.codex/session_index.jsonl",
  "~/.codex/transcription-history.jsonl",
  "~/.codex/logs_2.sqlite*",
  "~/.codex/goals_1.sqlite*",
  "~/.codex/queue_1.sqlite*",
  "~/.codex/state_5.sqlite*",
  "~/.codex/thread_history_1.sqlite*",
  "~/.codex/turn_metadata_1.sqlite*",
  "~/.codex/..codex-global-state.json.tmp-*",
  "~/Documents/Codex/.DS_Store"
];
const codexMemoryFiles = ["~/.codex/memories_1.sqlite*", "~/.codex/memories_v2_1.sqlite*"];
const copilotFiles = [
  "~/.copilot/session-store.db*",
  "~/.copilot/command-history-state.json",
  "~/.copilot/vscode.session.metadata.cache.json"
];
// 同一個快取目錄也存放初始設定與預設專案，僅選擇已知的最近對話索引。
const antigravityCacheIndexes = [
  "~/.gemini/antigravity-cli/cache/last_conversations.json",
  "~/.gemini/antigravity-cli/cache/lastConversations.json"
];
const antigravityFiles = [
  "~/.gemini/antigravity-cli/conversation_summaries.db*",
  "~/.gemini/antigravity-cli/jetbox_summaries_proto.pb",
  "~/.gemini/antigravity-cli/history.jsonl",
  // 較早的 CLI 版本使用 ~/.gemini/antigravity，摘要資料庫與 antigravity-cli 同格式。
  "~/.gemini/antigravity/conversation_summaries.db*",
  "~/.gemini/antigravity/agyhub_summaries_proto.pb",
  "~/.gemini/antigravity-ide/jetbox_summaries_proto.pb",
  ...antigravityCacheIndexes
];
const opencodeFiles = [
  "~/.local/share/opencode/opencode.db*",
  "~/.local/state/opencode/prompt-history.jsonl"
];
const grokFiles = [
  "~/.grok/active_sessions.json",
  "~/.grok/active_sessions.json.tmp",
  "~/.grok/active_sessions.lock"
];
const claudeFiles = ["~/.claude/history.jsonl", "~/.claude/stats-cache.json"];

const rules: Record<ProviderId, Omit<CleanerManifest, "id">> = {
  codex: {
    name: "Codex",
    fileOnlyPatterns: [...codexFiles, ...codexMemoryFiles],
    deletePatterns: [
      ...codexFiles,
      "~/.codex/sessions",
      "~/.codex/archived_sessions",
      "~/.codex/attachments",
      "~/.codex/dictation-history",
      "~/.codex/generated_images",
      "~/.codex/visualizations",
      "~/.codex/thread-writer-locks",
      "~/.codex/rollout-migrations",
      "~/.codex/shell_snapshots"
    ],
    memoryDeletePatterns: [...codexMemoryFiles, "~/.codex/memories"],
    datedDirectoryRoots: ["~/Documents/Codex"],
    preservedPaths: [
      "~/.codex/.codex-global-state.json",
      "~/.codex/.codex-global-state.json.bak",
      ...withSqliteSidecars(["~/.codex/.codex-global-state.sqlite"]),
      "~/.codex/AGENTS.md",
      "~/.codex/agents",
      "~/.codex/auth.json",
      "~/.codex/chrome-native-hosts-v2.json",
      "~/.codex/chrome-native-hosts.json",
      "~/.codex/computer-use",
      "~/.codex/config.toml",
      "~/.codex/installation_id",
      "~/.codex/sqlite",
      "~/.codex/plugins",
      "~/.codex/process_manager",
      "~/.codex/skills",
      "~/.codex/state",
      "~/.codex/rules",
      "~/.codex/vendor_imports"
    ]
  },
  copilot: {
    name: "GitHub Copilot CLI",
    fileOnlyPatterns: copilotFiles,
    deletePatterns: [
      "~/.copilot/session-state",
      ...copilotFiles,
      "~/.copilot/command-history-state",
    ],
    preservedPaths: [
      "~/.copilot/agents",
      "~/.copilot/config.json",
      "~/.copilot/copilot-instructions.md",
      "~/.copilot/data.db",
      "~/.copilot/extensions",
      "~/.copilot/hooks",
      "~/.copilot/settings.json",
      "~/.copilot/mcp-config.json",
      "~/.copilot/mcp-oauth-config",
      "~/.copilot/mcp-secrets",
      "~/.copilot/permissions-config.json",
      "~/.copilot/ide",
      "~/.copilot/installed-plugins",
      "~/.copilot/instructions",
      "~/.copilot/plugin-data",
      "~/.copilot/pkg",
      "~/.copilot/providers.json",
      "~/.copilot/skills",
      "~/.config/github-copilot"
    ]
  },
  antigravity: {
    name: "Google Antigravity",
    fileOnlyPatterns: antigravityFiles,
    contentCheckPatterns: antigravityCacheIndexes,
    deletePatterns: [
      ...antigravityFiles,
      "~/.gemini/antigravity-cli/annotations",
      "~/.gemini/antigravity-cli/conversations",
      "~/.gemini/antigravity-cli/brain",
      "~/.gemini/antigravity-cli/implicit",
      "~/.gemini/antigravity-cli/scratch",
      "~/.gemini/antigravity/conversations",
      "~/.gemini/antigravity/brain",
      "~/.gemini/antigravity-ide/annotations",
      "~/.gemini/antigravity-ide/brain",
      "~/.gemini/antigravity-ide/code_tracker",
      "~/.gemini/antigravity-ide/context_state",
      "~/.gemini/antigravity-ide/conversations",
      "~/.gemini/antigravity-ide/html_artifacts",
      "~/.gemini/antigravity-ide/implicit",
      "~/.gemini/antigravity-ide/scratch",
    ],
    preservedPaths: [
      "~/.antigravity",
      "~/.gemini/antigravity/antigravity_state.pbtxt",
      "~/.gemini/antigravity/bin",
      "~/.gemini/antigravity/builtin",
      "~/.gemini/antigravity/installation_id",
      "~/.gemini/antigravity/knowledge",
      "~/.gemini/antigravity/lib",
      "~/.gemini/antigravity/mcp",
      "~/.gemini/antigravity/settings.json",
      "~/.gemini/antigravity-cli/bin",
      "~/.gemini/antigravity-cli/builtin",
      "~/.gemini/antigravity-cli/installation_id",
      "~/.gemini/antigravity-cli/jetski_state.pbtxt",
      "~/.gemini/antigravity-cli/knowledge",
      "~/.gemini/antigravity-cli/mcp",
      "~/.gemini/antigravity-cli/settings.json",
      "~/.gemini/antigravity-cli/updater",
      "~/.gemini/antigravity-ide/bin",
      "~/.gemini/antigravity-ide/browserAllowlist.txt",
      "~/.gemini/antigravity-ide/builtin",
      "~/.gemini/antigravity-ide/installation_id",
      "~/.gemini/antigravity-ide/knowledge",
      "~/.gemini/antigravity-ide/mcp",
      "~/.gemini/antigravity-ide/mcp_config.json",
      "~/.gemini/antigravity-ide/plugins",
      "~/.gemini/antigravity-ide/user_settings.pb",
      "~/Library/Application Support/Antigravity",
      "~/.config/Antigravity",
      "~/.config/Antigravity IDE",
      "~/Library/HTTPStorages/com.google.antigravity",
      "~/Library/Preferences/com.google.antigravity.plist"
    ]
  },
  opencode: {
    name: "OpenCode",
    fileOnlyPatterns: opencodeFiles,
    deletePatterns: [
      "~/.local/share/opencode/project",
      "~/.local/share/opencode/repos",
      "~/.local/share/opencode/snapshot",
      "~/.local/share/opencode/storage/session",
      "~/.local/share/opencode/storage/message",
      "~/.local/share/opencode/storage/part",
      "~/.local/share/opencode/storage/todo",
      "~/.local/share/opencode/storage/session_share",
      "~/.local/share/opencode/storage/session_diff",
      ...opencodeFiles,
      "~/.local/state/opencode/locks"
    ],
    preservedPaths: [
      "~/.config/opencode",
      "~/.local/share/opencode/auth.json",
      "~/.local/share/opencode/account.json",
      "~/.local/share/opencode/bin",
      "~/.local/share/opencode/opencode.jsonc",
      "~/.local/share/opencode/storage/permission",
      "~/.local/share/opencode/storage/project",
      "~/.local/state/opencode/kv.json",
      "~/.local/state/opencode/model.json"
    ]
  },
  grok: {
    name: "Grok Build CLI",
    fileOnlyPatterns: grokFiles,
    deletePatterns: ["~/.grok/sessions", ...grokFiles],
    memoryDeletePatterns: ["~/.grok/memory"],
    preservedPaths: [
      "~/.grok/auth.json",
      "~/.grok/config.toml",
      "~/.grok/managed_config.toml",
      "~/.grok/requirements.toml",
      "~/.grok/bin",
      "~/.grok/completions",
      "~/.grok/docs",
      "~/.grok/downloads",
      "~/.grok/installed-plugins",
      "~/.grok/plugins",
      "~/.grok/hooks",
      "~/.grok/skills",
      "~/.grok/workflows",
      "~/.grok/worktrees",
      "~/.grok/agent_id",
      "~/.grok/version.json"
    ]
  },
  claude: {
    name: "Claude Code",
    fileOnlyPatterns: claudeFiles,
    deletePatterns: [
      ...claudeFiles,
      "~/.claude/file-history",
      "~/.claude/plans",
      "~/.claude/debug",
      "~/.claude/paste-cache",
      "~/.claude/image-cache",
      "~/.claude/uploads",
      "~/.claude/dev-mods",
      "~/.claude/session-env",
      "~/.claude/sessions",
      "~/.claude/tasks",
      "~/.claude/todos",
      "~/.claude/shell-snapshots",
      "~/.claude/feedback-bundles",
      "~/.claude/feedback/drafts",
      "~/.claude/usage-data",
      "~/.claude/statsig",
      "~/.claude/logs"
    ],
    memoryDeletePatterns: ["~/.claude/agent-memory"],
    protectedChildRoots: [{ root: "~/.claude/projects", childNames: ["memory"] }],
    preservedPaths: [
      "~/.claude.json",
      "~/.claude/.credentials.json",
      "~/.claude/CLAUDE.md",
      "~/.claude/AGENTS.md",
      "~/.claude/settings.json",
      "~/.claude/settings.local.json",
      "~/.claude/keybindings.json",
      "~/.claude/agents",
      "~/.claude/backups",
      "~/.claude/commands",
      "~/.claude/daemon",
      "~/.claude/hooks",
      "~/.claude/jobs",
      "~/.claude/output-styles",
      "~/.claude/plugins",
      "~/.claude/rules",
      "~/.claude/skills",
      "~/.claude/themes",
      "~/.claude/workflows"
    ]
  }
};

export const manifests: CleanerManifest[] = providerIds.map((id) => ({ id, ...rules[id] }));

export function getManifests(targets?: ProviderId[], options: { includeMemories?: boolean } = {}): CleanerManifest[] {
  const requested = targets === undefined ? undefined : new Set(targets);
  const selected = manifests.filter((manifest) => requested === undefined || requested.has(manifest.id));
  if (!options.includeMemories) return selected;
  return selected.map(({ memoryDeletePatterns, protectedChildRoots, ...manifest }) => ({
    ...manifest,
    deletePatterns: [...manifest.deletePatterns, ...(memoryDeletePatterns ?? []),
      ...(protectedChildRoots ?? []).map(({ root }) => root)]
  }));
}

export function getProviderName(id: ProviderId): string {
  return manifests.find((manifest) => manifest.id === id)?.name ?? id;
}

export function parseTargets(value?: string): ProviderId[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  const targets = value
    .split(",")
    .map((target) => target.trim().toLowerCase())
    .filter(Boolean);

  if (targets.length === 0) {
    throw new Error("Target list cannot be empty.");
  }

  const unique = new Set<ProviderId>();
  for (const target of targets) {
    if (!isProviderId(target)) {
      throw new Error(`Unknown target "${target}". Expected one of: ${providerIds.join(", ")}`);
    }
    unique.add(target);
  }
  return [...unique];
}
