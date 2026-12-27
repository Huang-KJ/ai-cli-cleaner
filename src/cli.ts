import { Command, CommanderError } from "commander";
import os from "node:os";
import { getProviderName as providerName, manifests, parseTargets } from "./cleaners/manifests.js";
import { providerIds } from "./cleaners/roots.js";
import type { CleanPlan } from "./cleaners/plan.js";
import type { ProviderId } from "./cleaners/types.js";
import {
  PreflightChangeError,
  type ConversationDeleteResult,
  type ConversationDiscovery,
  type ConversationRecord
} from "./conversations/types.js";
import type { OperationInspection, OperationSummary } from "./recovery/operations.js";
import { displayJson, displayText, formatBytes } from "./ui/display.js";
import type {
  ConversationAgentPromptOptions,
  ConversationCheckboxPromptOptions,
  ConversationConfirmPromptOptions
} from "./ui/conversation-prompts.js";
import { assertSupportedPlatform, getNodeSupport } from "./platform.js";
import type { UpdateResult } from "./update.js";

export interface CliDependencies {
  isInteractive?: () => boolean;
  confirm: (options: ConversationConfirmPromptOptions) => Promise<boolean>;
  selectAgent: (options: ConversationAgentPromptOptions) => Promise<ProviderId | undefined>;
  checkbox: (options: ConversationCheckboxPromptOptions) => Promise<string[] | undefined>;
  assertSupportedPlatform?: () => void | Promise<void>;
  assertAgentsStopped: (targets: ProviderId[]) => Promise<void>;
  doctor: (targets: ProviderId[]) => Promise<{ ok: boolean; checks: { id: string; ok: boolean; message: string }[]; agents: unknown[] }>;
  listRecovery: () => Promise<OperationSummary[]>;
  inspectRecovery: (id: string) => Promise<OperationInspection>;
  stopAgents: (targets: ProviderId[]) => Promise<void>;
  checkForUpdate: (currentVersion: string) => Promise<UpdateResult>;
  prepareClean: (targets: ProviderId[], options: { includeMemories: boolean }) => Promise<CleanPlan>;
  discoverConversations: (targets: ProviderId[], options: { includeMemories: boolean }) => Promise<ConversationDiscovery>;
  deleteConversations: (
    conversations: ConversationRecord[],
    options: { dryRun: boolean; includeMemories: boolean }
  ) => Promise<ConversationDeleteResult>;
  log: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

// clean 準備階段遇到外部變動時的重試間隔；總嘗試次數為間隔數加一。
const retryDelays = [1500, 3000];

const changeGuidance = `Cleanup stopped after ${retryDelays.length + 1} checks: another program opened or changed this data while it was being checked. Common causes are usage monitors that launch agents on their own, such as CodexBar, and terminal plugins that restart agents automatically. Quit them, then run the command again. No original data was deleted.`;

export async function runCli(
  argv: string[],
  version: string,
  dependencies: CliDependencies
): Promise<number> {
  let exitCode = 0;
  let commanderErrorOutput = "";
  const fail = (error: unknown): void => {
    if (error instanceof Error && error.name === "ExitPromptError") {
      dependencies.error("Operation interrupted.");
      exitCode = 130;
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const recoveryPath = error && typeof error === "object" && "recoveryPath" in error
      && typeof error.recoveryPath === "string" ? error.recoveryPath : undefined;
    dependencies.error(`${displayText(message)}${recoveryPath ? `\nRecovery data: ${displayText(recoveryPath)}` : ""}`);
    exitCode = 1;
  };
  const program = new Command();
  const assertPlatform = dependencies.assertSupportedPlatform ?? assertSupportedPlatform;
  const sleep = dependencies.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const requireTerminal = (message: string): void => {
    if (!(dependencies.isInteractive?.() ?? Boolean(process.stdin.isTTY && process.stderr.isTTY))) {
      throw new Error(message);
    }
  };
  program.exitOverride();
  program.hook("preAction", (_program, action) => {
    if (action.name() === "doctor") return;
    const runtime = getNodeSupport();
    if (!runtime.supported) throw new Error(`${runtime.message}. Upgrade Node.js before continuing.`);
  });
  program.configureOutput({
    writeOut: (message) => dependencies.log(message.trimEnd()),
    writeErr: (message) => { commanderErrorOutput += message; }
  });
  program.name("ai-cleaner")
    .description("Clean up local AI agent conversations and related data.")
    .version(version)
    .addHelpText("after", `
Safe first steps
  ai-cleaner conversations --dry-run   Check a selection
  ai-cleaner clean --all --dry-run     Preview all agents
  ai-cleaner doctor --all              Check readiness

Memories are kept by default. Full Codex cleanup includes dated project folders.
Run ai-cleaner <command> --help for options.`);

  program.command("clean")
    .description("Clean full histories and related data.")
    .option("--all", "Clean up every supported agent; keep memories unless explicitly included.")
    .option("-t, --target <targets>", targetHelp())
    .option("--dry-run", "Preview the cleanup plan without deleting original data.", false)
    .option("--include-memories", "Also move supported memory stores to Trash.", false)
    .option("-v, --verbose", "Show the full cleanup scope, paths, and index updates.", false)
    .option("--force-stop", "Stop selected agents first; may close their desktop apps.", false)
    .option("-y, --yes", "Skip stop-agent and cleanup confirmation prompts.", false)
    .addHelpText("after", `
Preview the paths for one agent
  ai-cleaner clean --target codex --dry-run --verbose

Full cleanup includes all project files in
~/Documents/Codex/YYYY-MM-DD when Codex is selected.
For individual threads, try ai-cleaner conversations --dry-run.`)
    .action(async (options: { all?: boolean; target?: string; dryRun: boolean; includeMemories: boolean; verbose: boolean; forceStop: boolean; yes: boolean }) => {
      await assertPlatform();
      if (options.all && options.target !== undefined) throw new Error("Use either --all or --target, not both.");
      if (!options.all && options.target === undefined) throw new Error("Specify --all or --target to choose what to clean up. Try ai-cleaner clean --all --dry-run.");
      const targets = options.all ? [...providerIds] : parseTargets(options.target)!;
      if (!options.dryRun && !options.yes) {
        requireTerminal("Cleanup confirmation requires an interactive terminal. Use --dry-run to preview, or --yes to explicitly authorize non-interactive cleanup.");
      }
      dependencies.log(`Agents: ${targets.join(", ")}`);
      dependencies.log(memoryNotice(options.includeMemories));
      if (!options.verbose) dependencies.log(options.dryRun ? "Details: add --verbose." : "Details: add --verbose; use --dry-run to preview.");
      const stopping = options.forceStop && !options.dryRun;
      if (stopping) {
        const impact = stopImpact(targets);
        if (options.yes) dependencies.warn(impact);
        else if (!await dependencies.confirm({
          message: `Stop agents? ${impact}`,
          details: [`Agents: ${targets.join(", ")}`, "Save your work first. Cancelling cleanup later will not restart apps."]
        })) {
          dependencies.log("Agent shutdown cancelled; cleanup has not started.");
          return;
        }
        dependencies.log("Stopping agents…");
        await dependencies.stopAgents(targets);
      } else if (options.forceStop) {
        dependencies.log("Dry-run does not stop running agents.");
      }
      if (!options.dryRun) await dependencies.assertAgentsStopped(targets);
      if (options.verbose) dependencies.log(`Cleanup scope: ${cleanScope(targets, options.includeMemories)}`);
      dependencies.log("Checking cleanup data…");
      const prepare = async (): Promise<CleanPlan | undefined> => {
        for (let attempt = 1; ; attempt++) {
          try {
            // 每次都從頭完整準備，不沿用前次清冊或中間結果。
            return await dependencies.prepareClean(targets, { includeMemories: options.includeMemories });
          } catch (error) {
            // dry-run 不停止也不檢查代理，變動可能來自使用者自己的代理，維持原行為。
            if (!(error instanceof PreflightChangeError) || options.dryRun) throw error;
            if (attempt > retryDelays.length) {
              fail(error);
              dependencies.error(changeGuidance);
              return undefined;
            }
            dependencies.log(`Cleanup data changed during checks; ${stopping ? "stopping agents and " : ""}checking again (${attempt + 1}/${retryDelays.length + 1})…`);
            await sleep(retryDelays[attempt - 1]!);
            // 重試前重新確認代理狀態；未授權停止時代理在執行中即照既有訊息中止。
            if (stopping) await dependencies.stopAgents(targets);
            await dependencies.assertAgentsStopped(targets);
          }
        }
      };
      const plan = await prepare();
      if (!plan) return;
      const entries = plan.entries.filter((entry) => entry.exists);
      if (!entries.length && plan.operations.length === 0) {
        dependencies.log("No conversation data to clean up.");
        return;
      }
      const { total, groups } = summarizeCleanup(targets, entries, plan);
      dependencies.log(total);
      if (groups.length > 1) dependencies.log(groups.join("\n"));
      if (!entries.length) {
        dependencies.log(options.dryRun
          ? "Cleanup would update local indexes in place. Temporary copies may go to Trash."
          : "Only local indexes change. Successful updates send backups to Trash.");
      }
      const workspaceRisk = entries.some((entry) => entry.providerId === "codex" && entry.pattern === "~/Documents/Codex")
        ? "! ~/Documents/Codex/YYYY-MM-DD: all files inside, including project files." : undefined;
      if (workspaceRisk) dependencies.warn(workspaceRisk);
      if (options.verbose) {
        for (const entry of entries) {
          dependencies.log(`[${displayText(entry.providerName)}] ${displayText(entry.path)} (${formatBytes(entry.sizeBytes)})`);
        }
        for (const operation of plan.operations) dependencies.log(`Index updates: ${displayText(operation)}`);
      }
      if (options.dryRun) {
        dependencies.log("Preview complete. No original data was deleted.");
        return;
      }
      if (!options.yes && !await dependencies.confirm({
        message: !entries.length
          ? `Update ${plan.operations.length} local ${plan.operations.length === 1 ? "index" : "indexes"} in place? ${options.includeMemories ? "Include supported memory records." : "Memories will be kept."}`
          : options.includeMemories
            ? "Move selected history, related data, and memories to Trash?"
            : "Move selected history and related data to Trash? Memories will be kept.",
        details: [
          ...groups,
          ...(plan.operations.length ? ["Update local indexes in place. Backups go to Trash after success."] : []),
          ...(workspaceRisk ? [workspaceRisk] : [])
        ]
      })) {
        dependencies.log("Deletion cancelled.");
        return;
      }
      await dependencies.assertAgentsStopped(targets);
      dependencies.log("Cleaning…");
      const result = await plan.execute();
      if (entries.length) dependencies.log(`Moved to Trash: ${countLabel(result.deleted.length, "item")}. Agents failed: ${result.failures.length}.`);
      if (plan.operations.length && !result.failures.length) dependencies.log(`Index updates completed: ${plan.operations.length}.`);
      for (const failure of result.failures) {
        dependencies.error(`[${providerName(failure.providerId)}] ${displayText(failure.message)}`);
        if (failure.recoveryPath) dependencies.error(`Recovery data: ${displayText(failure.recoveryPath)}`);
      }
      if (result.failures.length > 0) {
        dependencies.error("Cleanup incomplete. Inspect the recovery record before retrying.");
        exitCode = 1;
      }
    });

  program.command("conversations")
    .description("Browse or delete individual conversations.")
    .option("-t, --target <target>", `One agent: ${providerIds.join(", ")}`)
    .option("--dry-run", "Preview without deleting originals.", false)
    .option("--include-memories", "Include supported memory records for selected Codex threads.", false)
    .option("--timezone <zone>", "IANA zone, e.g. UTC. Defaults to system time.")
    .option("--force-stop", "Stop the agent before deletion. May close its desktop app.", false)
    .addHelpText("after", `
Try the picker
  ai-cleaner conversations --dry-run
  / Find by title, ID, date or workspace. Enter applies.
  Space marks a row. Tab shows details and shortcuts.
  Esc clears the filter or goes back.
  Enter submits all selections, including hidden rows.
  No matches? Edit the filter or press Esc to clear it.
  Only y on the last review page confirms deletion.`)
    .action(async (options: { target?: string; dryRun: boolean; includeMemories: boolean; forceStop: boolean; timezone?: string }) => {
      await assertPlatform();
      const formatter = dateFormatter(options.timezone);
      const targets = parseTargets(options.target);
      if (targets && targets.length !== 1) throw new Error("Conversation selection requires exactly one agent in --target.");
      const fixedTarget = targets?.[0];
      requireTerminal("Conversation selection requires an interactive terminal. Run this command in a terminal; use clean --dry-run to preview bulk cleanup without prompts.");
      do {
        const target = fixedTarget ?? await dependencies.selectAgent({
          message: options.dryRun ? "Choose an agent to preview" : "Choose an agent to review",
          choices: manifests.map((manifest) => ({
            name: manifest.id === "claude" ? `${manifest.name}  (browse only)` : manifest.name, value: manifest.id
          }))
        });
        if (!target) return;
        const includeRecords = target === "codex" && options.includeMemories;
        dependencies.log(target === "codex" ? memoryNotice(includeRecords, true)
          : options.includeMemories ? "Memories: kept. Only Codex supports per-conversation memory removal." : "Memories: kept.");
        if (!options.dryRun && !options.forceStop) await dependencies.assertAgentsStopped([target]);
        const discovery = await dependencies.discoverConversations([target], { includeMemories: options.includeMemories });
        const readOnly = discovery.conversations.length > 0 && discovery.conversations.every((conversation) => conversation.disabledReason);
        const readOnlyHint = readOnly && target === "claude" ? "ai-cleaner clean -t claude --dry-run" : undefined;
        for (const warning of discovery.warnings) {
          // 唯讀清單固定顯示原因，Tab 可查完整說明。其餘警告仍逐筆輸出。
          if (readOnlyHint && discovery.conversations.every((item) => item.disabledReason === warning)) continue;
          dependencies.warn(`Warning: ${displayText(warning)}`);
        }
        if (discovery.conversations.some((conversation) => conversation.providerId !== target)) {
          throw new Error("Discovery returned data from another agent. Operation stopped.");
        }
        if (discovery.conversations.length === 0) {
          if (discovery.warnings.length) {
            dependencies.error(`Could not verify the ${providerName(target)} conversation list. Review the warnings.\nCheck the environment: ai-cleaner doctor --target ${target}`);
            exitCode = 1;
          } else {
            dependencies.log(`No local conversations found for ${providerName(target)}.`);
          }
          continue;
        }
        const selectedKeys = await dependencies.checkbox({
          message: `Select ${providerName(target)} conversations to ${options.dryRun ? "preview" : "delete"}`,
          heading: `${readOnly ? "History" : options.dryRun ? "Preview" : "Select"}${includeRecords ? " + memories" : ""} · ${providerName(target)}`,
          preview: options.dryRun,
          backLabel: fixedTarget ? "Exit" : "Back",
          readOnlyHint,
          choices: discovery.conversations.map((conversation) => formatConversationChoice(conversation, formatter)),
          pageSize: 18
        });
        if (selectedKeys === undefined || readOnly) continue;
        const keys = new Set(selectedKeys);
        const selected = discovery.conversations.filter((conversation) =>
          !conversation.disabledReason && keys.has(conversation.key)
        );
        if (selected.length === 0) {
          dependencies.log("No conversations selected.");
          continue;
        }
        for (const warning of new Set(selected.flatMap((conversation) => conversation.warnings))) {
          dependencies.warn(`Warning: ${displayText(warning)}`);
        }
        const scope = selected.length === 1 ? "conversation and its index entries" : "conversations and their index entries";
        if (!options.dryRun && !await dependencies.confirm({
          message: (options.forceStop
            ? `Stop all running ${providerName(target)} agents and delete ${selected.length} ${scope}? ${stopImpact([target])}`
            : `Delete ${selected.length} ${providerName(target)} ${scope}?`)
            + (includeRecords ? " Include supported memory records." : " Keep memories.")
            + "\n" + selected.map((conversation, index) => [
              `${index + 1}. ${displayText(conversation.title)}${conversation.updatedAt ? "  ·  " + formatDate(conversation.updatedAt, formatter) : ""}`,
              conversation.workspace ? `Workspace: ${displayText(conversation.workspace)}` : "",
              `ID: ${displayText(conversation.id)} | Key: ${displayText(conversation.key)}`
            ].filter(Boolean).join("\n")).join("\n\n")
        })) {
          dependencies.log("Deletion cancelled.");
          continue;
        }
        for (const conversation of selected) {
          dependencies.log(`Selected: ${displayText(conversation.id)}  ${displayText(conversation.title)}`);
        }
        if (options.forceStop && !options.dryRun) {
          dependencies.log(`Stopping running agents for ${providerName(target)}…`);
          await dependencies.stopAgents([target]);
        } else if (options.forceStop) {
          dependencies.log("Dry-run does not stop running agents.");
        }
        if (!options.dryRun) await dependencies.assertAgentsStopped([target]);
        dependencies.log(options.dryRun ? "Checking selected conversations…" : "Deleting selected conversations…");
        const result = await dependencies.deleteConversations(selected, {
          dryRun: options.dryRun, includeMemories: options.includeMemories
        });
        writeConversationResult(result, options.dryRun, dependencies.log, dependencies.error);
        if (result.failures.length > 0) exitCode = 1;
      } while (!fixedTarget);
    });

  program.command("doctor")
    .description("Check tools, data roots and running agents.")
    .option("--all", "Check every supported agent.")
    .option("-t, --target <targets>", targetHelp())
    .option("--json", "Print JSON with ~ for data roots and no process command lines.", false)
    .action(async (options: { all?: boolean; target?: string; json: boolean }) => {
      if (options.all && options.target !== undefined) throw new Error("Use either --all or --target, not both.");
      const targets = parseTargets(options.target) ?? [...providerIds];
      const report = await dependencies.doctor(targets);
      if (options.json) dependencies.log(displayJson(report));
      else {
        const failed = report.checks.filter((check) => !check.ok);
        const passed = report.checks.filter((check) => check.ok);
        if (failed.length) {
          dependencies.log(`Needs attention · ${failed.length} of ${report.checks.length} checks`);
          for (const check of failed) dependencies.log(`[ATTENTION] ${displayText(check.message)}`);
        }
        if (passed.length) dependencies.log(`Passed · ${passed.length} of ${report.checks.length} checks`);
        for (const check of passed) dependencies.log(`[OK] ${displayText(check.message)}`);
        dependencies.log(report.ok ? "Checks complete." : "Some checks need attention. No data was changed.");
        const affected = targets.filter((target) => failed.some((check) =>
          check.id === `agents:${target}` || check.id === `roots:${target}`));
        if (affected.length) dependencies.log(`Recheck: ai-cleaner doctor --target ${affected.join(",")}`);
      }
      if (!report.ok) exitCode = 1;
    });

  program.command("update")
    .description("Check npm for a newer version.")
    .action(async () => {
      dependencies.log("Checking the npm registry…");
      const release = await dependencies.checkForUpdate(version);
      dependencies.log(`Installed: ${displayText(release.currentVersion)}; latest: ${displayText(release.latestVersion)}.`);
      dependencies.log(release.available ? `To update, run: ${release.installCommand}` : "No newer version is available.");
    });

  const recovery = program.command("recovery")
    .description("Inspect records, backups and recovery steps.");
  recovery.command("list")
    .description("List operation summaries without reading conversation content.")
    .option("--json", "Print JSON.", false)
    .option("--timezone <zone>", "IANA time zone for timestamps; defaults to the system time zone.")
    .action(async (options: { json: boolean; timezone?: string }) => {
      const formatter = dateFormatter(options.timezone);
      const records = await dependencies.listRecovery();
      if (options.json) dependencies.log(displayJson(records));
      else if (!records.length) dependencies.log("No cleanup operations recorded.");
      else {
        for (const record of records) {
          dependencies.log(`${formatDate(record.startedAt, formatter)}  ${displayText(record.id)}  ${displayText(record.kind)}  ${record.target.map(displayText).join(", ")}  ${displayText(record.status)}`);
        }
        dependencies.log(`Inspect latest: ai-cleaner recovery inspect ${displayText(records[0]!.id)}`);
      }
    });
  recovery.command("inspect <id>")
    .description("Inspect an operation and its backups; does not restore data.")
    .option("--json", "Print JSON, including recovery paths.", false)
    .action(async (id: string, options: { json: boolean }) => {
      const report = await dependencies.inspectRecovery(id);
      dependencies.log(displayJson(options.json ? report : { operation: report.operation, backups: report.backups, claims: report.claims }));
      if (!options.json) {
        const { operation, backups } = report;
        dependencies.log(`Status: ${displayText(operation.status)} · ${operation.target.map(displayText).join(", ")}`);
        dependencies.log(`At last check: ${operation.movedPaths.length} absent, ${operation.remainingPaths.length} remaining, ${operation.uncertainPaths.length} uncertain.`);
        if (backups.length) dependencies.log(`Backups verified at their recorded locations: ${backups.filter((item) => item.status === "verified").length} of ${backups.length}.`);
        for (const instruction of report.instructions) dependencies.log(displayText(instruction));
      }
    });

  if (argv.length <= 2) {
    program.outputHelp();
    return 0;
  }

  try {
    await program.parseAsync(argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.code === "commander.helpDisplayed" || error.code === "commander.version") return exitCode;
      dependencies.error(displayText(commanderErrorOutput.trim() || error.message));
      return 1;
    }
    fail(error);
  }
  return exitCode;
}

function targetHelp(): string {
  return `Comma-separated agents: ${providerIds.join(", ")}`;
}

function stopImpact(targets: ProviderId[]): string {
  const apps = [targets.includes("codex") ? "ChatGPT/Codex" : "", targets.includes("claude") ? "Claude" : ""].filter(Boolean);
  const affected = [];
  if (apps.length) affected.push(`${apps.join(" and ")} desktop app${apps.length > 1 ? "s" : ""}`);
  if (targets.includes("antigravity")) affected.push("Antigravity IDE");
  if (targets.some((id) => id === "copilot" || id === "opencode" || id === "grok")) {
    affected.push(apps.length ? "other apps" : "selected desktop apps");
  }
  return `Interrupts current work. May close ${new Intl.ListFormat("en").format(affected)}.`;
}

function formatConversationChoice(conversation: ConversationRecord, formatter: Intl.DateTimeFormat) {
  const date = formatDate(conversation.updatedAt, formatter);
  const size = conversation.sizeKnown === false ? "size unknown" : formatBytes(conversation.sizeBytes);
  const title = displayText(conversation.title);
  const id = displayText(conversation.id);
  const workspace = conversation.workspace ? displayText(conversation.workspace) : undefined;
  return {
    name: `${date}  ${title}  (${size})`, value: conversation.key,
    title, id, date, size, workspace,
    description: `ID: ${id}${workspace ? ` | Workspace: ${workspace}` : ""}`,
    disabled: conversation.disabledReason ? displayText(conversation.disabledReason) : undefined
  };
}

function countLabel(count: number, label: string): string {
  return `${count} ${label}${count === 1 ? "" : "s"}`;
}

function summarizeCleanup(targets: ProviderId[], entries: CleanPlan["entries"], plan: CleanPlan) {
  const totals = new Map(targets.map((id) => [id, { items: 0, bytes: 0, updates: plan.updatesByProvider?.[id] ?? 0 }]));
  let bytes = 0;
  for (const entry of entries) {
    const group = totals.get(entry.providerId);
    bytes += entry.sizeBytes;
    if (group) {
      group.items++;
      group.bytes += entry.sizeBytes;
    }
  }
  const affected = [...totals].filter(([, group]) => group.items || group.updates);
  const width = Math.max(0, ...affected.map(([id]) => providerName(id).length));
  const groups = affected.map(([id, group]) => {
    const counts = [];
    if (group.items) counts.push(`${countLabel(group.items, "item")} (${formatBytes(group.bytes)})`);
    if (group.updates) counts.push(countLabel(group.updates, "index update"));
    return `  ${providerName(id).padEnd(width)}  ${counts.join(", ")}`;
  });
  const single = targets.length > 1 && affected.length === 1 ? `${providerName(affected[0]![0])} · ` : "";
  const files = entries.length ? `${countLabel(entries.length, "item")} (${formatBytes(bytes)}), ` : "";
  return { total: `${single}Cleanup: ${files}${countLabel(plan.operations.length, "index update")}.`, groups };
}

function writeConversationResult(
  result: ConversationDeleteResult,
  dryRun: boolean,
  log: (message: string) => void,
  error: (message: string) => void
): void {
  if (dryRun) {
    const count = result.previewed.length;
    const summary = result.failures.length
      ? `Preview incomplete: ${count} checked, ${result.failures.length} failed.`
      : `Preview complete: ${countLabel(count, "conversation")} selected.`;
    log(`${summary} No original data was deleted.`);
  } else {
    log(`Deleted: ${result.deleted.length}; failed: ${result.failures.length}.`);
  }
  for (const failure of result.failures) {
    error(`- [${displayText(failure.conversation.providerName)}] ${displayText(failure.conversation.title)}: ${displayText(failure.error.message)}`);
    if (failure.deletedPaths?.length) error(`  Moved to Trash: ${failure.deletedPaths.map(displayText).join(", ")}`);
    if (failure.metadataChanged) error("  Some indexes may have changed. Check the recovery record.");
    if (failure.recoveryPath) error(`  Recovery data: ${displayText(failure.recoveryPath)}`);
  }
}

function dateFormatter(timezone?: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    });
  } catch {
    throw new Error(`Invalid time zone "${displayText(timezone ?? "system default")}". Use an IANA time zone, such as UTC or America/New_York.`);
  }
}

function memoryNotice(includeMemories: boolean, selected = false): string {
  return includeMemories
    ? `Memories: included${selected ? " where individually supported" : ""}.`
    : "Memories: kept (use --include-memories to include).";
}

function cleanScope(targets: ProviderId[], includeMemories: boolean): string {
  const scopes: Record<ProviderId, string> = {
    codex: `Codex: conversations, indexes, attachments, voice records, ${includeMemories ? "memories, " : ""}goals, queue, generated_images, visualizations, logs, execution snapshots, ~/Documents/Codex/.DS_Store, and valid YYYY-MM-DD workspace folders in ~/Documents/Codex with all contained files (including generated and project files)`,
    copilot: "Copilot: conversation state, indexes, and command history",
    antigravity: "Antigravity: conversations, indexes, brain, working files, generated HTML, and recent-conversation cache files, including the legacy ~/.gemini/antigravity root",
    opencode: "OpenCode: conversation databases, storage, project snapshots, and prompt history",
    grok: `Grok: conversations${includeMemories ? ", memories," : ""} and the active conversation index`,
    claude: `Claude Code: conversations, ${os.platform() === "darwin" ? "supported local Desktop Code sidebar records, " : ""}prompt history, ${includeMemories ? "project and subagent memories, " : ""}file snapshots, plans, tasks, attachments, session state, shell snapshots, logs, and usage/feedback data`
  };
  return targets.map((target) => scopes[target]).join("; ");
}

function formatDate(input: string | undefined, formatter: Intl.DateTimeFormat): string {
  const value = input ? new Date(input) : undefined;
  return value && !Number.isNaN(value.valueOf())
    ? formatter.format(value).replaceAll("-", "/")
    : "time unknown";
}
