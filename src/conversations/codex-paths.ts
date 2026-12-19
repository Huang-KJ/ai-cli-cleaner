import path from "node:path";
import { promises as fs } from "node:fs";
import { createPathWalkBudget, pathExists, readDirectoryBounded, SQLITE_SIDECAR_SUFFIXES } from "../fs/paths.js";

export interface CodexMetadataPaths {
  stateDatabase: string;
  sessionIndex: string;
  historyFile?: string;
  globalStateFiles?: string[];
  // App 由 .codex-global-state.json 遷移而來的 settings 資料庫；兩者可能並存。
  globalStateDatabase?: string;
  threadHistoryDatabase?: string;
  turnMetadataDatabase?: string;
  logsDatabase?: string;
  goalsDatabase?: string;
  memoriesDatabase?: string;
  memoriesV2Database?: string;
  queueDatabase?: string;
  appDatabase?: string;
  devAppDatabase?: string;
  threadSummariesDatabase?: string;
  devThreadSummariesDatabase?: string;
  historySnapshotsDatabase?: string;
  devHistorySnapshotsDatabase?: string;
}

export interface CodexMemoryOptions {
  includeMemories?: boolean;
}

export function scopeCodexMetadata<T extends Partial<CodexMetadataPaths>>(
  paths: T,
  options: CodexMemoryOptions = {}
): T {
  if (options.includeMemories) return paths;
  const scoped = { ...paths };
  delete scoped.memoriesDatabase;
  delete scoped.memoriesV2Database;
  return scoped;
}

const codexFiles = {
  stateDatabase: "state_5.sqlite",
  sessionIndex: "session_index.jsonl",
  historyFile: "history.jsonl",
  globalStateFiles: [
    ".codex-global-state.json",
    ".codex-global-state.json.bak"
  ],
  globalStateDatabase: ".codex-global-state.sqlite",
  threadHistoryDatabase: "thread_history_1.sqlite",
  turnMetadataDatabase: "turn_metadata_1.sqlite",
  logsDatabase: "logs_2.sqlite",
  goalsDatabase: "goals_1.sqlite",
  memoriesDatabase: "memories_1.sqlite",
  memoriesV2Database: "memories_v2_1.sqlite",
  queueDatabase: "queue_1.sqlite",
  // App 依 BUILD_FLAVOR 命名：正式版無後綴，開發版加 -dev；兩者可能同時存在。
  appDatabase: "sqlite/codex.db",
  devAppDatabase: "sqlite/codex-dev.db",
  threadSummariesDatabase: "sqlite/codex-thread-summaries.db",
  devThreadSummariesDatabase: "sqlite/codex-thread-summaries-dev.db",
  historySnapshotsDatabase: "sqlite/codex-history-snapshots.db",
  devHistorySnapshotsDatabase: "sqlite/codex-history-snapshots-dev.db"
} satisfies Required<CodexMetadataPaths>;
const metadataKeys = Object.keys(codexFiles) as (keyof CodexMetadataPaths)[];

export function getCodexMetadataPaths(home: string, options: CodexMemoryOptions = {}): CodexMetadataPaths {
  const root = path.join(home, ".codex");
  return scopeCodexMetadata(mapCodexMetadataPaths(codexFiles, (file) => path.join(root, file)), options);
}

// 只處理已知欄位，維持固定順序。呼叫端也可能傳入含有 kind 等欄位的策略物件。
export function mapCodexMetadataPaths(paths: CodexMetadataPaths, map: (file: string) => string): CodexMetadataPaths;
export function mapCodexMetadataPaths(paths: Partial<CodexMetadataPaths>, map: (file: string) => string): Partial<CodexMetadataPaths>;
export function mapCodexMetadataPaths(paths: Partial<CodexMetadataPaths>, map: (file: string) => string): Partial<CodexMetadataPaths> {
  const mapped: Partial<CodexMetadataPaths> = {};
  for (const key of metadataKeys) {
    if (key === "globalStateFiles") mapped[key] = paths[key]?.map(map);
    else if (paths[key] !== undefined) mapped[key] = map(paths[key]);
  }
  return mapped;
}

export function codexMetadataFiles(paths: Partial<CodexMetadataPaths>): string[] {
  return metadataKeys.flatMap((key) => paths[key] ?? []).filter(Boolean);
}

export function codexJsonlIndexes(paths: Partial<CodexMetadataPaths>) {
  return [[paths.sessionIndex, "index"], [paths.historyFile, "history"]] as const;
}

export async function assertKnownCodexDatabases(home: string): Promise<void> {
  const root = path.resolve(home, ".codex");
  const turnCache = path.join(root, codexFiles.turnMetadataDatabase);
  const known = new Set(codexMetadataFiles(getCodexMetadataPaths(home, { includeMemories: true })).map((file) => path.resolve(file)));
  const unknown: string[] = [];
  const walkBudget = createPathWalkBudget();
  // 僅檢查已定義的儲存根；新的 App 子目錄視為未知格式，不深入讀取。
  for (const directory of [root, path.join(root, "sqlite")]) {
    let stat;
    try { stat = await fs.lstat(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error("Codex database directories cannot be symbolic links.");
    if (!stat.isDirectory()) throw new Error("Codex database storage must be a directory.");
    for await (const entry of readDirectoryBounded(directory, walkBudget)) {
      const file = path.join(directory, entry.name);
      const base = file.replace(/-(?:wal|shm|journal)$/i, "");
      if (/\.(?:sqlite|db)(?:-(?:wal|shm|journal))?$/i.test(entry.name)) {
        const invalidSidecar = base === turnCache && file !== base &&
          (!SQLITE_SIDECAR_SUFFIXES.some((suffix) => file === base + suffix) || !(await pathExists(base)));
        if (!known.has(base) || !entry.isFile() || invalidSidecar) unknown.push(path.relative(root, file));
      } else if (directory !== root && !entry.isFile()) {
        unknown.push(path.relative(root, file));
      }
    }
  }
  if (unknown.length) throw new Error(`Unsupported Codex conversation databases detected; nothing deleted: ${unknown.join(", ")}`);
}
