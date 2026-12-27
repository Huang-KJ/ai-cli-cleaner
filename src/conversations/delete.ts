import { homedir } from "node:os";
import { cleanEntries, cleanupError, validateEntries } from "../cleaners/clean.js";
import { pathExists } from "../fs/paths.js";
import { assertOperationActive } from "../recovery/operations.js";
import { assertClaimFilesystem } from "../recovery/storage.js";
import { deleteCopilotConversation } from "./delete-copilot.js";
import { deleteAntigravityConversation } from "./delete-antigravity.js";
import { deleteCodexConversations } from "./delete-codex.js";
import { prepareOpenCodeDeletion } from "./opencode.js";
import { prepareGrokDeletion } from "./grok.js";
import { CLAUDE_SELECTED_REFUSAL } from "./claude.js";
import { assertSafeHomePaths, snapshotConversationPaths } from "./owned-paths.js";
import { attachMetadataFailure } from "./metadata-safety.js";
import { assertConversationId } from "./types.js";
import type {
  ConversationDeleteResult,
  ConversationRecord,
  DeleteConversationOptions
} from "./types.js";

function orderedConversations(conversations: ConversationRecord[]): ConversationRecord[] {
  const unique = [...new Map(conversations.map((item) => [item.key, item])).values()];
  const parents = new Map(unique.filter((item) => item.providerId === "opencode" || item.providerId === "grok")
    .map((item) => [item.key, item.parentId ? `${item.providerId}:${item.parentId}` : undefined]));
  const depths = new Map<string, number>();
  for (const { key } of unique) {
    if (depths.has(key)) continue;
    const chain = new Set<string>();
    let parent: string | undefined = key;
    while (parent && !depths.has(parent) && !chain.has(parent)) {
      chain.add(parent);
      parent = parents.get(parent);
    }
    // 維持原本的相異節點計數。缺少的父項也算一層，環內各項的深度相同。
    let depth = chain.size + (parent ? depths.get(parent) ?? 0 : 0);
    let inCycle = false;
    for (const id of chain) {
      if (id === parent) inCycle = true;
      depths.set(id, depth);
      if (!inCycle) depth--;
    }
  }
  return unique.sort((a, b) => (depths.get(b.key) ?? 0) - (depths.get(a.key) ?? 0));
}

export async function deleteConversations(
  conversations: ConversationRecord[],
  options: DeleteConversationOptions
): Promise<ConversationDeleteResult> {
  const result: ConversationDeleteResult = {
    deleted: [], previewed: [], failures: []
  };
  const unique = orderedConversations(conversations);
  const previews = new Map<string, string[]>();
  const codex = unique.filter((item) => item.providerId === "codex" && item.deleteStrategy.kind === "local");
  const batched = new Set(codex.length > 1 ? codex : []);
  if (batched.size) {
    const eligible: ConversationRecord[] = [];
    for (const conversation of batched) {
      try {
        assertConversationId(conversation.id);
        if (conversation.disabledReason) throw new Error(conversation.disabledReason);
        eligible.push(conversation);
      } catch (error) {
        const failure = attachMetadataFailure(error);
        result.failures.push({ conversation, error: failure });
      }
    }
    if (eligible.length) await deleteCodexConversations(eligible, options, result);
  }
  for (const conversation of unique) {
    if (batched.has(conversation)) continue;
    try {
      assertOperationActive();
      assertConversationId(conversation.id);
      if (conversation.disabledReason) throw new Error(conversation.disabledReason);
      if (conversation.providerId === "claude") throw new Error(CLAUDE_SELECTED_REFUSAL);
      if (conversation.providerId === "antigravity") {
        await deleteAntigravityConversation(conversation, options);
      } else if (conversation.providerId === "codex" && conversation.deleteStrategy.kind === "local") {
        await deleteCodexConversations([conversation], options, result, false);
        continue;
      } else if (conversation.deleteStrategy.kind === "indexed") {
        const provider = conversation.providerId;
        // 依子項到父項的順序，只有預檢成功的子項才能視為已移除。
        const passed = options.dryRun ? previews.get(provider) ?? [] : undefined;
        await deleteIndexedConversation(conversation, options, passed);
        if (passed) {
          passed.push(conversation.id);
          previews.set(provider, passed);
        }
      } else {
        await deleteCopilotConversation(conversation, options);
      }
      (options.dryRun ? result.previewed : result.deleted).push(conversation);
    } catch (error) {
      const failure = attachMetadataFailure(error);
      result.failures.push({ conversation, error: failure, deletedPaths: failure.deletedPaths,
        metadataChanged: failure.metadataChanged, recoveryPath: failure.recoveryPath });
    }
  }
  return result;
}

async function deleteIndexedConversation(
  conversation: ConversationRecord,
  options: DeleteConversationOptions,
  previewIds?: string[]
): Promise<void> {
  const home = options.home ?? homedir();
  if (conversation.providerId !== "opencode" && conversation.providerId !== "grok") {
    throw new Error("Unsupported index deletion strategy for this conversation.");
  }
  const plan = conversation.providerId === "opencode"
    ? await prepareOpenCodeDeletion(conversation, home, previewIds)
    : await prepareGrokDeletion(conversation, home, previewIds);
  const guards = [...new Set([...plan.guardPaths, ...plan.dataPaths])];
  await assertSafeHomePaths(guards, home, "inspect");
  const entries = await snapshotConversationPaths(conversation, plan.dataPaths);
  await assertClaimFilesystem(home, entries);
  await plan.validate();
  if (options.dryRun) return;
  const assertClosed = async (): Promise<void> => {
    const check = await options.checkOpenPaths(guards);
    if (!check.supported || check.openPaths.length > 0) {
      throw new Error("Deletion refused: conversation data is open or its open-file status cannot be checked; close the relevant agents, then retry.");
    }
  };
  let deletedPaths: string[] = [];
  try {
    await assertClosed();
    await plan.validate();
    await validateEntries(entries);
    await plan.prepareRecovery();
    const cleaned = await cleanEntries(entries, { checkOpenPaths: options.checkOpenPaths, trash: options.trash });
    deletedPaths = cleaned.deleted.map((entry) => entry.path);
    const failure = cleanupError(cleaned, "selected");
    if (failure) throw failure;
    await assertClosed();
    for (const file of plan.dataPaths) {
      if (await pathExists(file)) throw new Error("Selected conversation data reappeared after being moved; indexes were not updated. Refresh the conversation list.");
    }
    await plan.execute(options.trash);
  } catch (error) {
    throw attachMetadataFailure(error, { deletedPaths, recoveryPath: plan.recoveryPath });
  }
}
