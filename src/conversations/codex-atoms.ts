import { isLocalCodexHost } from "./codex-inventory.js";
import { isRecord } from "./metadata-values.js";

// Codex App 的 atom 儲存：SQLite 的 atom／electron-owner-atoms:<owner> scope，
// 以及舊 JSON 頂層的 electron-owner-atoms:<owner> 與 electron-persisted-atom-state 物件。
// 刻意不處理（不驗證、不變動）：
// - app-server-pinned-thread-order-v1、unified-sidebar-pinned-order-v1、composer-prompt-drafts-v2、
//   draft-thread-identities-v1：實機為空值，無法確認非空結構。
// - codex-rate-limit-reset-history、library-suggested-cache-v1、chatgpt-*：雲端或非對話內容。
// - 沒有 host 資訊且 ID 不在清除集合內的孤兒列。

export const codexAtomScope = /^electron-owner-atoms:[0-9a-f]{64}$/i;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 清除範圍：ids 已排除遠端；bulk 時帶本機 host 的項目除遠端 ID 外一律移除（本機證據）。
// remoteClients、keptClients 為跨所有 atom 儲存區彙整的 client 參照證據（見 collectClientEvidence）。
export interface CodexTargets {
  ids: ReadonlySet<string>;
  remote: ReadonlySet<string>;
  bulk: boolean;
  remoteClients: ReadonlySet<string>;
  keptClients: ReadonlySet<string>;
}

export const noCodexTargets: CodexTargets = {
  ids: new Set(), remote: new Set(), bulk: false, remoteClients: new Set(), keptClients: new Set()
};

// 項目明示 host 時的判斷；無 host 的項目只依 ids。
export function hostedRemoved(targets: CodexTargets, host: unknown, id: string): boolean {
  if (!isLocalCodexHost(host)) return false;
  return targets.ids.has(id) || (targets.bulk && !targets.remote.has(id));
}

// 以 host 分層的 thread 集合所用的篩選器。
export function hostedFilter(targets: CodexTargets, host: string): { has(id: string): boolean } {
  return { has: (id) => hostedRemoved(targets, host, id) };
}

// 鍵名帶 thread 參照、命中時整列刪除。
const rowPrefixes = [
  "thread-client-id-v1:",
  "thread-reference-capability:",
  "codex-writing-block-deleted-thread-v1:",
  "thread-workspace-state-v1:",
  "visualization-state-v3:",
  "sites-feedback-tags-v1:"
] as const;
type RowPrefix = typeof rowPrefixes[number];

// 值內含 thread 參照、命中時改寫值。
const valueKeys: ReadonlySet<string> = new Set([
  "thread-descriptions-v1",
  "heartbeat-thread-permissions-by-id",
  "thread-user-activity-times-v1",
  "prompt-history",
  "client-thread-bindings-v1",
  "recent-workspace-files-v3",
  "pull-request-attachment-records-v3",
  "pull-request-attachment-backfill-completed-v1"
]);

export interface CodexAtomPlan {
  deleted: string[];
  replaced: Map<string, unknown>;
}

export function globalFieldError(field: string): Error {
  return new Error(`Unrecognized Codex global state field ${field}.`);
}

export function isCodexAtomKey(key: string): boolean {
  return valueKeys.has(key) || rowPrefixes.some((prefix) => key.startsWith(prefix));
}

// client 參照的對應：removed 為指向清除對象的證據（僅限同一儲存區，選取刪除用），
// kept 為相反證據（選取刪除用），remote 為指向遠端的證據（整批清除用）。
interface ClientLinks {
  removed: Set<string>;
  kept: Set<string>;
  remote: Set<string>;
}

// 掃描單一儲存區的 thread-client-id 列與 bindings；列是否刪除與 planCodexAtoms 的判斷相同。
function scanClientLinks(atoms: ReadonlyMap<string, unknown>, targets: CodexTargets, links: ClientLinks): void {
  for (const [key, value] of atoms) {
    if (!key.startsWith("thread-client-id-v1:")) continue;
    const [host, id] = rowTarget("thread-client-id-v1:", key.slice("thread-client-id-v1:".length), key);
    if (typeof value !== "string") throw globalFieldError(key);
    (hostedRemoved(targets, host, id) ? links.removed : links.kept).add(value);
    // host 非本機的列，或對應到 membership 標為遠端的 ID，皆為遠端證據。
    if (targets.remote.has(id) || !isLocalCodexHost(host)) links.remote.add(value);
  }
  if (!atoms.has("client-thread-bindings-v1")) return;
  const bindings = atoms.get("client-thread-bindings-v1");
  if (!stringRecord(bindings)) throw globalFieldError("client-thread-bindings-v1");
  for (const [client, id] of Object.entries(bindings)) {
    (targets.ids.has(id) ? links.removed : links.kept).add(client);
    if (targets.remote.has(id)) links.remote.add(client);
  }
}

// 彙整一個儲存區的相反證據與遠端證據；呼叫端須先確定 ids 與 remote，並掃描所有儲存區後再規劃。
export function collectClientEvidence(
  atoms: ReadonlyMap<string, unknown>,
  targets: CodexTargets,
  evidence: { remote: Set<string>; kept: Set<string> }
): void {
  const links: ClientLinks = { removed: new Set(), kept: evidence.kept, remote: evidence.remote };
  scanClientLinks(atoms, targets, links);
}

// 輸入同一儲存區的「鍵 → 已解析值」；targets 為空時僅驗證。bulk 另清空共用的 prompt 歷史。
export function planCodexAtoms(atoms: ReadonlyMap<string, unknown>, targets: CodexTargets): CodexAtomPlan {
  const deleted: string[] = [];
  const replaced = new Map<string, unknown>();
  for (const [key, value] of atoms) {
    const prefix = rowPrefixes.find((candidate) => key.startsWith(candidate));
    if (!prefix) continue;
    const [host, id] = rowTarget(prefix, key.slice(prefix.length), key);
    if (!rowValueValid(prefix, value, host, id)) throw globalFieldError(key);
    if (host === undefined ? targets.ids.has(id) : hostedRemoved(targets, host, id)) deleted.push(key);
  }
  // 正面證據只取本儲存區；相反與遠端證據另併入跨儲存區的彙整結果。
  const links: ClientLinks = {
    removed: new Set(), kept: new Set(targets.keptClients), remote: new Set(targets.remoteClients)
  };
  scanClientLinks(atoms, targets, links);
  for (const [key, value] of atoms) {
    if (!valueKeys.has(key)) continue;
    const [next, changed] = rewriteAtom(key, value, targets, links);
    if (changed) replaced.set(key, next);
  }
  return { deleted, replaced };
}

// 解析鍵名後綴為 [host, threadId]；無 host 的鍵 host 為 undefined。
function rowTarget(prefix: RowPrefix, suffix: string, key: string): [string | undefined, string] {
  if (prefix === "thread-client-id-v1:") {
    let decoded: string;
    try { decoded = decodeURIComponent(suffix); }
    catch { throw globalFieldError(key); }
    const split = decoded.lastIndexOf(":");
    if (split <= 0) throw globalFieldError(key);
    const id = decoded.slice(split + 1);
    // 實機 thread ID 皆為 UUID；其他格式無法確認切分位置是否正確。
    if (!uuidPattern.test(id)) throw globalFieldError(key);
    return [decoded.slice(0, split), id];
  }
  if (prefix === "visualization-state-v3:") {
    const [host, id] = parseTuple(suffix, 2, key);
    return [host!, id!];
  }
  if (!suffix) throw globalFieldError(key);
  return [undefined, suffix];
}

function rowValueValid(prefix: RowPrefix, value: unknown, host: string | undefined, id: string): boolean {
  switch (prefix) {
    case "thread-client-id-v1:":
      return typeof value === "string";
    case "thread-reference-capability:":
    case "codex-writing-block-deleted-thread-v1:":
      return typeof value === "boolean";
    case "visualization-state-v3:":
      // 值為 { [path]: { hostId, threadId, path, state } }，每項的 hostId、threadId 須等於鍵 tuple。
      return isRecord(value) && Object.values(value).every((item) =>
        isRecord(item) && item.hostId === host && item.threadId === id);
    default:
      return isRecord(value);
  }
}

// 鍵名內嵌的 JSON 字串陣列，例如 [host, threadId]；前兩項不可為空。
export function parseTuple(text: string, length: number, field: string): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { throw globalFieldError(field); }
  if (!Array.isArray(parsed) || parsed.length !== length || !parsed.every((item) => typeof item === "string") ||
    !parsed[0] || !parsed[1]) throw globalFieldError(field);
  return parsed as string[];
}

function stringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function filterEntries(
  value: Record<string, unknown>,
  removed: (key: string, item: unknown) => boolean
): [Record<string, unknown>, boolean] {
  const entries = Object.entries(value).filter(([key, item]) => !removed(key, item));
  return [Object.fromEntries(entries), entries.length !== Object.keys(value).length];
}

function filterAttachments(value: unknown, targets: CodexTargets, field: string): [unknown, boolean] {
  if (!Array.isArray(value) || !value.every((item) =>
    isRecord(item) && typeof item.conversationId === "string" && typeof item.hostId === "string")) {
    throw globalFieldError(field);
  }
  const output = value.filter((item: { conversationId: string; hostId: string }) =>
    !hostedRemoved(targets, item.hostId, item.conversationId));
  return [output, output.length !== value.length];
}

// recent-workspace-files-v3 的 client 參照：選取刪除需有證據且無相反證據；整批清除除有遠端證據者外移除。
function clientRemoved(client: string, targets: CodexTargets, links: ClientLinks): boolean {
  // 參照本身即為遠端 ID 時同樣保留。
  if (targets.bulk) return !links.remote.has(client) && !targets.remote.has(client);
  return links.removed.has(client) && !links.kept.has(client);
}

function rewriteAtom(
  key: string,
  value: unknown,
  targets: CodexTargets,
  links: ClientLinks
): [unknown, boolean] {
  const { ids } = targets;
  switch (key) {
    case "thread-descriptions-v1":
      if (!stringRecord(value)) throw globalFieldError(key);
      return filterEntries(value, (id) => ids.has(id));
    case "heartbeat-thread-permissions-by-id":
      if (!isRecord(value) || !Object.values(value).every(isRecord)) throw globalFieldError(key);
      return filterEntries(value, (id) => ids.has(id));
    case "thread-user-activity-times-v1": {
      if (!isRecord(value)) throw globalFieldError(key);
      const tuples = new Map(Object.keys(value).map((tuple) => [tuple, parseTuple(tuple, 2, key)]));
      if (!Object.values(value).every((time) => typeof time === "number" && Number.isFinite(time))) throw globalFieldError(key);
      return filterEntries(value, (tuple) => {
        const [host, id] = tuples.get(tuple)!;
        return hostedRemoved(targets, host, id!);
      });
    }
    case "prompt-history": {
      if (!isRecord(value) || !Object.values(value).every(Array.isArray)) throw globalFieldError(key);
      // global 為所有對話共用的輸入歷史，只在整批清除時清空。
      const [output, changed] = filterEntries(value, (id) => id !== "global" && ids.has(id));
      const shared = output.global;
      if (targets.bulk && Array.isArray(shared) && shared.length > 0) return [{ ...output, global: [] }, true];
      return [output, changed];
    }
    case "client-thread-bindings-v1":
      if (!stringRecord(value)) throw globalFieldError(key);
      return filterEntries(value, (_client, id) => ids.has(id as string));
    case "recent-workspace-files-v3": {
      if (!isRecord(value)) throw globalFieldError(key);
      const tuples = new Map(Object.keys(value).map((tuple) => [tuple, parseTuple(tuple, 3, key)]));
      // 值的 hostId、threadId、path 須逐項等於鍵 tuple，否則無法確定項目歸屬。
      if (!Object.entries(value).every(([tuple, file]) => {
        const [host, thread, location] = tuples.get(tuple)!;
        return isRecord(file) && file.hostId === host && file.threadId === thread && file.path === location &&
          (typeof file.updatedAt === "number" || typeof file.updatedAt === "string");
      })) throw globalFieldError(key);
      return filterEntries(value, (tuple) => {
        const [host, thread] = tuples.get(tuple)!;
        if (!isLocalCodexHost(host)) return false;
        // local: 參照直接帶 thread ID，不再比對 client 參照。
        if (thread!.startsWith("local:")) return hostedRemoved(targets, host, thread!.slice("local:".length));
        return clientRemoved(thread!, targets, links);
      });
    }
    case "pull-request-attachment-records-v3":
    case "pull-request-attachment-backfill-completed-v1":
      return filterAttachments(value, targets, key);
  }
  throw globalFieldError(key);
}
