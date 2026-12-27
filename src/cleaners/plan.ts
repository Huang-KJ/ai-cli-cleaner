import os, { homedir } from "node:os";
import { assertDefaultDataRoots, getManifests } from "./manifests.js";
import { cleanEntries, cleanupError, validateEntries, type OpenFileCheckFn, type TrashFn } from "./clean.js";
import type { ProviderId, ScanEntry } from "./types.js";
import { scanManifests } from "../fs/scan.js";
import { assertClaimFilesystem } from "../recovery/storage.js";
import { codexConversationMetadataPaths, prepareCodexConversationMetadata } from "../conversations/codex-metadata.js";
import { assertKnownCodexDatabases } from "../conversations/codex-paths.js";
import { attachMetadataFailure } from "../conversations/metadata-safety.js";
import { prepareOpenCodeBulkMetadata } from "../conversations/opencode-bulk.js";
import { prepareClaudeDesktop } from "../conversations/claude-desktop.js";

export interface CleanPlan {
  entries: ScanEntry[];
  operations: string[];
  updatesByProvider?: Partial<Record<ProviderId, number>>;
  execute: () => Promise<{
    deleted: ScanEntry[];
    failures: { providerId: ProviderId; message: string; recoveryPath?: string }[];
  }>;
}

export async function prepareClean(
  targets: ProviderId[],
  options: { home?: string; trash: TrashFn; checkOpenPaths: OpenFileCheckFn; includeMemories?: boolean }
): Promise<CleanPlan> {
  const home = options.home ?? homedir();
  const memoryOptions = { includeMemories: options.includeMemories ?? false };
  const manifests = getManifests(targets, memoryOptions);
  if (!targets.length || manifests.length !== new Set(targets).size) throw new Error("Select at least one valid agent.");
  const openCode = targets.includes("opencode") ? await prepareOpenCodeBulkMetadata(home, options.trash) : undefined;
  const metadata = targets.includes("codex")
    ? await prepareCodexConversationMetadata(home, options.trash, memoryOptions)
    : undefined;
  if (metadata) await assertKnownCodexDatabases(home);
  // Linux 只清理 CLI，仍須檢查自訂資料根目錄。
  const claude = targets.includes("claude") && os.platform() === "darwin"
    ? await prepareClaudeDesktop(home) : undefined;
  if (targets.includes("claude") && !claude) assertDefaultDataRoots(["claude"], process.env, home);
  // 預檢只操作私有副本；搬移清單仍依來源當下的資料庫及 sidecar 建立。
  const scanned = await scanManifests(manifests, { home });
  const errors = scanned.filter((entry) => entry.error);
  if (errors.length) throw new Error(errors.map((entry) => `${entry.path}: ${entry.error!.message}`).join("\n"));
  const retainedPaths = new Set(openCode?.retainDatabase ? openCode.paths : []);
  const baseEntries = scanned.filter((entry) => entry.exists && !retainedPaths.has(entry.path));
  const entries = [...baseEntries, ...(claude?.entries ?? [])];
  await assertClaimFilesystem(home, entries);
  const guardPaths = [...new Set([
    ...entries.map((entry) => entry.path),
    ...(metadata ? codexConversationMetadataPaths(home, memoryOptions) : []),
    ...(openCode?.paths ?? []),
    ...(claude?.paths ?? [])
  ])];
  const checkClosed = async (): Promise<void> => {
    if (!entries.length && !metadata?.operations.length && !openCode?.operations.length && !claude?.paths.length) return;
    const check = await options.checkOpenPaths(guardPaths);
    if (!check.supported) throw new Error(`Cannot check open-file status; ensure ${openFileTool()} and close the relevant agents, then retry.`);
    if (check.openPaths.length) throw new Error(
      `Quit the relevant agents completely, or add --force-stop for cleanup only. A dry run never stops agents. Close the files before previewing again. Open files: ${check.openPaths.join(", ")}`
    );
  };
  await checkClosed();
  let executed = false;

  return {
    entries,
    operations: [...(metadata?.operations ?? []), ...(openCode?.operations ?? [])],
    updatesByProvider: { codex: metadata?.operations.length ?? 0, opencode: openCode?.operations.length ?? 0 },
    execute: async () => {
      if (executed) throw new Error("This deletion plan has already been executed; refresh the list.");
      executed = true;
      await openCode?.validate();
      await checkClosed();
      if (metadata) await assertKnownCodexDatabases(home);
      await metadata?.validate();
      await openCode?.validate();
      await claude?.validate();
      // 重新確認整份清單，包含預覽時尚不存在的路徑與 wildcard 新增項目。
      const current = await scanManifests(manifests, { home });
      const currentErrors = current.filter((entry) => entry.error);
      if (currentErrors.length) {
        throw new Error(currentErrors.map((entry) => `${entry.path}: ${entry.error!.message}`).join("\n"));
      }
      const plannedPaths = new Set(baseEntries.map((entry) => `${entry.providerId}\0${entry.path}`));
      const currentPaths = new Set(current.filter((entry) => entry.exists && !retainedPaths.has(entry.path))
        .map((entry) => `${entry.providerId}\0${entry.path}`));
      if (plannedPaths.size !== currentPaths.size ||
        [...plannedPaths].some((entry) => !currentPaths.has(entry))) {
        throw new Error("Cleanup data was added or removed after preview; refresh the list.");
      }
      await validateEntries(entries);
      await assertClaimFilesystem(home, entries);
      await metadata?.prepareRecovery();
      if (openCode?.retainDatabase) await openCode.prepareRecovery();
      await openCode?.validate();
      const deleted: ScanEntry[] = [];
      const failures: Awaited<ReturnType<CleanPlan["execute"]>>["failures"] = [];

      for (const manifest of manifests) {
        const selected = baseEntries.filter((entry) => entry.providerId === manifest.id);
        try {
          if (manifest.id === "opencode") await openCode?.validate();
          const result = await cleanEntries(selected, {
            trash: options.trash,
            checkOpenPaths: options.checkOpenPaths
          });
          deleted.push(...result.deleted);
          const failure = cleanupError(result, "bulk");
          if (failure) throw failure;
          if (manifest.id === "codex" && metadata) {
            const current = await options.checkOpenPaths(metadata.paths);
            if (!current.supported || current.openPaths.length) throw new Error("Codex indexes are open or their open-file status cannot be checked; updates stopped.");
            await metadata.execute();
            await assertKnownCodexDatabases(home);
          }
          if (manifest.id === "opencode" && openCode?.retainDatabase) {
            const current = await options.checkOpenPaths(openCode.paths);
            if (!current.supported || current.openPaths.length) throw new Error("OpenCode indexes are open or their open-file status cannot be checked; updates stopped.");
            await openCode.execute();
            await openCode.assertComplete();
          }
          if (manifest.id === "claude" && claude) {
            // 對話清理成功後才移除桌面清單，避免留下無法從介面找到的對話。
            await checkClosed();
            await claude.validate();
            const desktop = await cleanEntries(claude.entries, {
              checkOpenPaths: options.checkOpenPaths,
              trash: async (paths, expected) => {
                await claude.validateFiles(paths);
                await options.trash(paths, expected);
              }
            });
            deleted.push(...desktop.deleted);
            const desktopFailure = cleanupError(desktop, "bulk");
            if (desktopFailure) throw desktopFailure;
            await claude.assertComplete();
          }
          // 成功必須以實際路徑消失為準，避免 helper 無動作卻回報完成。
          const remaining = await scanManifests([manifest], { home });
          const unresolved = remaining.filter((entry) => entry.error || (entry.exists && !retainedPaths.has(entry.path)));
          if (unresolved.length) throw new Error(`Conversation data remains: ${unresolved.map((entry) => entry.path).join(", ")}`);
        } catch (error) {
          const failure = attachMetadataFailure(error, {
            recoveryPath: manifest.id === "codex" ? metadata?.recoveryPath
              : manifest.id === "opencode" ? openCode?.recoveryPath : undefined
          });
          failures.push({ providerId: manifest.id, message: failure.message, recoveryPath: failure.recoveryPath });
        }
      }
      return { deleted, failures };
    }
  };
}

// Linux 以 procfs 檢查開檔狀態，macOS 使用 lsof。
function openFileTool(): string {
  return process.platform === "linux" ? "/proc is mounted and readable" : "lsof is available";
}
