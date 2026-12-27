#!/usr/bin/env node
import { createRequire } from "node:module";
import { usePrivateTemporaryRoot } from "./fs/temporary.js";
import { moveToSystemTrash } from "./fs/trash.js";
import { listOperations, inspectOperation, withOperation, wrapOperationTrash } from "./recovery/operations.js";
import { runDoctor } from "./doctor.js";
import { assertAgentsStopped, stopAgents } from "./fs/agent-processes.js";
import { runCli } from "./cli.js";
import { findOpenPaths } from "./fs/open-files.js";
import { assertDefaultDataRoots } from "./cleaners/manifests.js";
import type { ProviderId } from "./cleaners/types.js";

// 資料操作才初始化私有暫存根，強制停止代理前也須先確認可用。
function prepareDataAccess(targets: ProviderId[]): void {
  assertDefaultDataRoots(targets);
  usePrivateTemporaryRoot();
}

const packageMetadata = createRequire(import.meta.url)("../package.json") as { version?: unknown };
if (typeof packageMetadata.version !== "string") {
  throw new Error("package.json does not contain a valid version.");
}

function showRecoveryCommand(id: string): void {
  console.log(`Recovery record: ai-cleaner recovery inspect ${id}`);
}

// 說明、診斷、復原與非互動清理不需要載入終端選單。
const prompts = () => import("./ui/conversation-prompts.js");
const terminal = { output: process.stderr };

process.exitCode = await runCli(process.argv, packageMetadata.version, {
  confirm: async (options) => (await prompts()).confirmConversationDeletion(options, terminal),
  selectAgent: async (options) => (await prompts()).selectConversationAgent(options, terminal),
  checkbox: async (options) => (await prompts()).selectConversations(options, terminal),
  checkForUpdate: async (currentVersion) => {
    const { checkForUpdate } = await import("./update.js");
    return checkForUpdate(currentVersion);
  },
  listRecovery: () => listOperations(),
  inspectRecovery: (id) => {
    usePrivateTemporaryRoot(undefined, undefined, "existing");
    return inspectOperation(id);
  },
  doctor: (targets) => runDoctor(targets),
  assertAgentsStopped: async (targets) => {
    assertDefaultDataRoots(targets);
    await assertAgentsStopped(targets);
  },
  stopAgents: async (targets) => {
    prepareDataAccess(targets);
    await stopAgents(targets);
  },
  prepareClean: async (targets, options) => {
    prepareDataAccess(targets);
    const { prepareClean } = await import("./cleaners/plan.js");
    const plan = await prepareClean(targets, { ...options, trash: wrapOperationTrash(moveToSystemTrash), checkOpenPaths: findOpenPaths });
    return { ...plan, execute: () => withOperation({ kind: "clean", target: targets, onStarted: showRecoveryCommand }, plan.execute) };
  },
  discoverConversations: async (targets, options) => {
    prepareDataAccess(targets);
    // 短暫讀取不閃爍。慢速掃描的提示只寫到互動終端，完成或失敗即清掉。
    let visible = false;
    const loading = setTimeout(() => {
      if (process.stderr.isTTY && process.stderr.columns >= 24 && process.env.TERM !== "dumb") {
        process.stderr.write("Reading conversations…");
        visible = true;
      }
    }, 350);
    try {
      const { discoverConversations } = await import("./conversations/discover.js");
      return await discoverConversations(targets, options);
    } finally {
      clearTimeout(loading);
      if (visible) {
        process.stderr.clearLine(0);
        process.stderr.cursorTo(0);
      }
    }
  },
  deleteConversations: async (conversations, options) => {
    prepareDataAccess(conversations.map((conversation) => conversation.providerId));
    const { deleteConversations } = await import("./conversations/delete.js");
    const execute = () => deleteConversations(conversations, {
      ...options,
      checkOpenPaths: findOpenPaths,
      trash: wrapOperationTrash(moveToSystemTrash)
    });
    return options.dryRun ? execute() : withOperation({
      kind: "conversations",
      target: [...new Set(conversations.map((conversation) => conversation.providerId))],
      onStarted: showRecoveryCommand
    }, execute);
  },
  log: console.log,
  warn: console.warn,
  error: console.error
});
