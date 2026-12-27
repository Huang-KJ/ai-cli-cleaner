import { homedir } from "node:os";
import path from "node:path";
import { cleanEntries, cleanupError, validateEntries } from "../cleaners/clean.js";
import { getCanonicalPath } from "../fs/paths.js";
import { assertClaimFilesystem } from "../recovery/storage.js";
import type { ScanEntry } from "../cleaners/types.js";
import { codexJsonlIndexes, codexMetadataFiles, scopeCodexMetadata, type CodexMemoryOptions, type CodexMetadataPaths } from "./codex-paths.js";
import { readCodexResidualIds } from "./codex-inventory.js";
import { validateJsonl } from "./metadata-jsonl.js";
import { prepareCodexThreadsMetadata } from "./codex-metadata.js";
import { codexDirectArtifact, codexJsonlId } from "./codex-artifacts.js";
import { attachMetadataFailure, withSqliteSidecars } from "./metadata-safety.js";
import {
  assertCodexConversationsPathsUnchanged, assertSafeHomePaths,
  snapshotConversationPaths, validateCodexConversationsPaths, validateCodexArtifactPaths
} from "./owned-paths.js";
import type { ConversationDeleteResult, ConversationRecord, DeleteConversationOptions } from "./types.js";

// 共用索引只預演、備份及更新一次；所有原始資料先完成檢查再開始搬移。
export async function deleteCodexConversations(
  conversations: ConversationRecord[],
  options: DeleteConversationOptions,
  result: ConversationDeleteResult,
  batch = true
): Promise<void> {
  const home = options.home ?? homedir();
  const entries: ScanEntry[] = [];
  const owners = new Map<string, ConversationRecord[]>();
  const deletedPaths: string[] = [];
  let plan: Awaited<ReturnType<typeof prepareCodexThreadsMetadata>> | undefined;
  try {
    const canonicalHome = await getCanonicalPath(home);
    const originalMetadata = mergeMetadata(conversations);
    const metadata = scopeCodexMetadata(originalMetadata, options);
    const metadataPaths = withSqliteSidecars(codexMetadataFiles(metadata));
    const originalMetadataSet = new Set(withSqliteSidecars(codexMetadataFiles(originalMetadata)).map((file) => path.resolve(file)));
    const assertIndexesClosed = async (): Promise<void> => {
      const indexes = await options.checkOpenPaths(metadataPaths);
      if (!indexes.supported) throw new Error("Cannot check whether index files are open.");
      if (indexes.openPaths.length) throw new Error(`Refusing to rewrite open Codex indexes; close the selected agents: ${indexes.openPaths.join(", ")}`);
    };
    const metadataSet = new Set(metadataPaths.map((file) => path.resolve(file)));
    const validated = await validateCodexConversationsPaths(conversations, home);
    for (const conversation of conversations) {
      const scanned = await snapshotConversationPaths(conversation, validated.get(conversation)!);
      for (const file of new Set(scanned.map((entry) => entry.path))) {
        const records = owners.get(file);
        if (records) records.push(conversation);
        else owners.set(file, [conversation]);
      }
      entries.push(...scanned);
    }
    await assertClaimFilesystem(home, entries);
    await assertCodexConversationsPathsUnchanged(conversations, home);
    const ownedPaths = [...new Set([
      ...entries.filter((entry) => entry.exists).map((entry) => entry.path),
      ...conversations.flatMap((item) => item.guardPaths)
        .filter((file) => !metadataSet.has(path.resolve(file)) && !originalMetadataSet.has(path.resolve(file)))
    ])];
    await assertSafeHomePaths([...ownedPaths, ...metadataPaths], home, "inspect");
    if (await getCanonicalPath(home) !== canonicalHome) {
      throw new Error("Codex home changed during ownership validation; refresh the conversation list.");
    }
    if (!options.dryRun) {
      const checked = await options.checkOpenPaths(ownedPaths);
      if (!checked.supported) throw new Error("Cannot check whether files are open; close the relevant agents, then retry.");
      if (checked.openPaths.length) throw new Error(`Refusing to delete open files: ${checked.openPaths.join(", ")}`);
      await assertIndexesClosed();
    }
    const ids = conversations.map((item) => item.id);
    plan = await prepareCodexThreadsMetadata(
      home, metadata, ids, options.trash,
      [...conversations.flatMap((item) => item.dataPaths), ...entries.filter((entry) => entry.exists).map((entry) => entry.path)],
      { includeMemories: options.includeMemories, preview: options.dryRun, conversations });
    await assertIndexOnlySelection(conversations.filter((item) => !item.dataPaths.length), originalMetadata, home, options);
    if (options.dryRun) {
      await assertCodexConversationsPathsUnchanged(conversations, home);
      result.previewed.push(...conversations);
      return;
    }
    await plan.validate();
    await validateCodexConversationsPaths(conversations, home);
    await validateEntries(entries);
    await plan.prepareRecovery();
    await plan.validate();
    await assertCodexConversationsPathsUnchanged(conversations, home);
    const cleaned = await cleanEntries(entries, {
      batch, checkOpenPaths: options.checkOpenPaths,
      trash: async (files, expected) => {
        await assertIndexesClosed();
        // 最後的占用檢查可能讓 metadata 改變；每批搬移前重讀所有 ID，僅重驗該批直接產物。
        const artifacts = files.filter((candidate) => codexDirectArtifact(candidate, canonicalHome)).flatMap((candidate) =>
          (owners.get(candidate) ?? []).map(({ id }) => ({ candidate, id })));
        const checked = await validateCodexArtifactPaths(artifacts, canonicalHome, ids);
        const invalid = checked.find((item) => item.status !== "valid");
        if (invalid) throw new Error(invalid.status === "invalid" ? invalid.reason : "Codex artifact disappeared before movement.");
        await options.trash(files, expected);
      }
    });
    deletedPaths.push(...cleaned.deleted.map((entry) => entry.path));
    const failure = cleanupError(cleaned, "selected");
    if (failure) throw attachMetadataFailure(failure, batch ? {} : { metadataChanged: false });
    await plan.validate();
    await assertIndexesClosed();
    await assertCodexConversationsPathsUnchanged(conversations, home,
      new Map(conversations.map((item) => [item.id, []])));
    await plan.execute();
    result.deleted.push(...conversations);
  } catch (error) {
    const failure = attachMetadataFailure(error, { recoveryPath: plan?.recoveryPath });
    const movedByOwner = new Map<ConversationRecord, string[]>();
    for (const file of deletedPaths) {
      for (const owner of owners.get(file) ?? []) {
        const moved = movedByOwner.get(owner);
        if (moved) moved.push(file);
        else movedByOwner.set(owner, [file]);
      }
    }
    for (const conversation of conversations) {
      const moved = movedByOwner.get(conversation) ?? [];
      const details = attachMetadataFailure(batch ? new Error(failure.message, { cause: failure }) : failure, {
        deletedPaths: moved, metadataChanged: failure.metadataChanged, recoveryPath: failure.recoveryPath
      });
      result.failures.push({ conversation, error: details, deletedPaths: batch ? moved : details.deletedPaths,
        metadataChanged: details.metadataChanged, recoveryPath: details.recoveryPath });
    }
  }
}

async function assertIndexOnlySelection(
  conversations: ConversationRecord[],
  metadata: CodexMetadataPaths,
  home: string,
  options: CodexMemoryOptions
): Promise<void> {
  if (!conversations.length) return;
  // 共用索引只讀一次，逐一核對沒有獨立資料檔的對話 ID。
  const residual = await readCodexResidualIds(home, metadata, options);
  if (residual.disabledReason) throw new Error(residual.warnings.join("\n"));
  const ids = new Set(residual.ids);
  for (const [file, kind] of codexJsonlIndexes(metadata)) {
    await validateJsonl(file, "Codex", (row) => { ids.add(codexJsonlId(row, kind)); });
  }
  const missing = conversations.find((item) => !ids.has(item.id));
  if (!missing) return;
  const memoryHint = !options.includeMemories && (metadata.memoriesDatabase || metadata.memoriesV2Database)
    ? " Memory-only conversations are preserved; use --include-memories to delete their memory records." : "";
  throw new Error(`Codex conversation ${missing.id} no longer exists in the selected indexes; rescan.${memoryHint}`);
}

function mergeMetadata(conversations: ConversationRecord[]): CodexMetadataPaths {
  const merged: Partial<CodexMetadataPaths> = {};
  for (const conversation of conversations) {
    const strategy = conversation.deleteStrategy;
    if (conversation.providerId !== "codex" || strategy.kind !== "local" || strategy.metadata?.kind !== "codex") {
      throw new Error("Conversation metadata does not match the Codex target.");
    }
    const { kind: _kind, globalStateFiles, ...files } = strategy.metadata;
    for (const key of Object.keys(files) as Array<Exclude<keyof CodexMetadataPaths, "globalStateFiles">>) {
      const file = files[key];
      if (file === undefined) continue;
      if (merged[key] !== undefined && path.resolve(merged[key]) !== path.resolve(file)) {
        throw new Error("Selected Codex conversations have inconsistent shared index paths; refresh the conversation list.");
      }
      merged[key] = file;
    }
    if (globalStateFiles) merged.globalStateFiles = [...new Set([...(merged.globalStateFiles ?? []), ...globalStateFiles])];
  }
  if (!merged.stateDatabase || !merged.sessionIndex) throw new Error("Codex metadata is missing required index paths.");
  return { ...merged, stateDatabase: merged.stateDatabase, sessionIndex: merged.sessionIndex };
}
