import { createReadStream } from "node:fs";
import { readJsonlLines } from "./metadata-jsonl.js";
import { createPathWalkBudget, readDirectoryBounded } from "../fs/paths.js";
import path from "node:path";
import { readCodexResidualIds } from "./codex-inventory.js";
import { assertKnownCodexDatabases, codexJsonlIndexes, getCodexMetadataPaths } from "./codex-paths.js";
import { firstDate, firstString, isRecord, toError } from "./metadata-values.js";
import { validateExactStoragePath, type OwnedPathValidation } from "./storage-paths.js";
import { assertConversationId } from "./types.js";

const MAX_ROLLOUT_HEADER_BYTES = 64 * 1024;

export function isCodexRolloutName(name: string): boolean {
  return name.toLowerCase().endsWith(".jsonl");
}

// 每個點號都是可能的 ID 邊界；完整名稱也可能是 ID，不能優先猜測擁有者。
export function codexArtifactOwners(name: string, ids: ReadonlySet<string>): string[] {
  const owners: string[] = [];
  for (let end = name.indexOf("."); end >= 0; end = name.indexOf(".", end + 1)) {
    const id = name.slice(0, end);
    if (ids.has(id)) owners.push(id);
  }
  if (ids.has(name)) owners.push(name);
  return owners;
}

export function codexDirectArtifact(candidate: string, home: string): { root: string; name: string } | undefined {
  for (const root of ["shell_snapshots", "visualizations"]) {
    const name = path.relative(path.resolve(home, ".codex", root), path.resolve(candidate));
    if (name && name !== "." && name !== ".." && !name.includes(path.sep) && !path.isAbsolute(name)) {
      return { root, name };
    }
  }
  return undefined;
}

export function codexJsonlId(value: unknown, kind: "index" | "history"): string {
  if (!isRecord(value)) throw new Error("Codex conversation index row must be an object.");
  const fields = kind === "index" ? ["id", "thread_id"] : ["session_id", "thread_id"];
  const ids = fields.map((key) => value[key]).filter((id) => id !== undefined);
  if (!ids.length) throw new Error("Codex conversation index row is missing a complete conversation ID.");
  for (const id of ids) {
    if (typeof id !== "string") throw new Error("Codex conversation ID must be a string.");
    assertConversationId(id);
  }
  if (new Set(ids).size !== 1) throw new Error("Codex conversation ID fields do not match.");
  return ids[0] as string;
}

// 呼叫端只有在同階段已完整掃描 rollout 時，才能提供該次掃描的 ID 集合。
export async function readCodexArtifactIds(
  home: string,
  selectedIds: readonly string[],
  rolloutIds?: ReadonlySet<string>
): Promise<Set<string>> {
  const root = path.join(home, ".codex");
  selectedIds.forEach(assertConversationId);
  await assertKnownCodexDatabases(home);
  // 直接產物的點號名稱可能與僅存於記憶庫的 ID 碰撞，保留完整唯讀歸屬查核。
  const paths = getCodexMetadataPaths(home, { includeMemories: true });
  const residual = await readCodexResidualIds(home, paths, { includeMemories: true });
  if (residual.disabledReason) throw new Error(residual.warnings.join("\n"));
  const ids = new Set([...selectedIds, ...residual.ids]);
  for (const [file, kind] of codexJsonlIndexes(paths)) {
    if (!file) continue;
    const checked = await validateExactStoragePath(file, root, [path.basename(file)], "file");
    if (checked.status === "missing") continue;
    if (checked.status === "invalid") throw new Error(checked.reason);
    for await (const { line } of readJsonlLines(checked.path)) {
      if (line.trim()) ids.add(codexJsonlId(JSON.parse(line), kind));
    }
  }
  if (rolloutIds) {
    for (const id of rolloutIds) ids.add(id);
    return ids;
  }
  const budget = createPathWalkBudget();
  const walk = async (parts: string[]): Promise<void> => {
    const checked = await validateExactStoragePath(path.join(root, ...parts), root, parts, "directory");
    if (checked.status === "missing") return;
    if (checked.status === "invalid") throw new Error(checked.reason);
    for await (const entry of readDirectoryBounded(checked.path, budget, parts.length - 1)) {
      const file = path.join(root, ...parts, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Cannot determine complete Codex artifact ownership through a symbolic link.");
      if (entry.isDirectory()) await walk([...parts, entry.name]);
      else if (isCodexRolloutName(entry.name)) {
        const rollout = await validateCodexRolloutPath(file, home);
        if (rollout.status !== "valid" || !rollout.header.id) {
          throw new Error(rollout.status === "invalid" ? rollout.reason : "Codex rollout disappeared while validating artifact ownership.");
        }
        ids.add(rollout.header.id);
      }
    }
  };
  await walk(["sessions"]);
  await walk(["archived_sessions"]);
  return ids;
}

interface CodexRolloutHeader {
  id?: string;
  workspace?: string;
  updatedAt?: string;
}

export type CodexRolloutValidation =
  | { status: "valid"; path: string; header: CodexRolloutHeader }
  | { status: "missing" }
  | { status: "invalid"; reason: string };

async function readCodexRolloutHeader(file: string): Promise<CodexRolloutHeader> {
  const stream = createReadStream(file, {
    encoding: "utf8",
    highWaterMark: 16 * 1024
  });
  let line = "";
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      const text = String(chunk);
      const end = text.indexOf("\n");
      const part = end < 0 ? text : text.slice(0, end);
      bytes += Buffer.byteLength(part, "utf8");
      if (bytes > MAX_ROLLOUT_HEADER_BYTES) {
        throw new Error(`The first rollout line exceeds the 64 KiB (${MAX_ROLLOUT_HEADER_BYTES} bytes) limit.`);
      }
      line += part;
      if (end >= 0) break;
    }
  } finally {
    stream.destroy();
  }
  if (!line.trim()) return {};

  const value: unknown = JSON.parse(line.replace(/\r$/, ""));
  if (!isRecord(value)) return {};
  const payload = isRecord(value.payload) ? value.payload : value;
  return {
    id: firstString(payload, ["id", "session_id", "thread_id"]),
    workspace: firstString(payload, ["cwd", "workspace"]),
    updatedAt: firstDate(payload, ["timestamp", "updated_at", "created_at"]) ??
      firstDate(value, ["timestamp"])
  };
}

export async function validateCodexRolloutPath(
  file: string,
  home: string,
  expectedId?: string
): Promise<CodexRolloutValidation> {
  const ownership = await inspectCodexRolloutStoragePath(file, home);
  if (ownership.status !== "valid") return ownership;

  let header: CodexRolloutHeader;
  try {
    header = await readCodexRolloutHeader(ownership.path);
  } catch (error) {
    return { status: "invalid", reason: `Cannot validate the first rollout line: ${toError(error).message}` };
  }
  if (!header.id) return { status: "invalid", reason: "The first rollout line is missing a complete conversation ID." };
  try {
    assertConversationId(header.id);
  } catch (error) {
    return { status: "invalid", reason: toError(error).message };
  }
  if (expectedId !== undefined && header.id !== expectedId) {
    return { status: "invalid", reason: `First rollout line ID does not match the conversation ID (${header.id}).` };
  }
  return { status: "valid", path: ownership.path, header };
}

async function inspectCodexRolloutStoragePath(
  candidate: string,
  home: string,
): Promise<OwnedPathValidation> {
  if (!path.isAbsolute(candidate)) {
    return { status: "invalid", reason: `Rollout path must be absolute: ${candidate}` };
  }
  const storage = ["sessions", "archived_sessions"].find((name) => {
    const root = path.join(home, ".codex", name);
    const relative = path.relative(path.resolve(root), path.resolve(candidate));
    return relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative) && isCodexRolloutName(relative);
  });
  if (!storage) return { status: "invalid", reason: `Rollout path is outside .codex/sessions or archived_sessions: ${candidate}` };
  const relative = path.relative(path.resolve(path.join(home, ".codex", storage)), path.resolve(candidate));
  return validateExactStoragePath(candidate, path.join(home, ".codex"), [storage, ...relative.split(path.sep)], "file");
}
