import { constants, promises as fs } from "node:fs";
import { pathExists } from "../fs/paths.js";
import { assertUniqueKeys, decodeMetadata, metadataByteLimit } from "./metadata-json.js";
import { atomicRewrite, type MetadataInventory } from "./metadata-safety.js";
import { isRecord, toError } from "./metadata-values.js";

// 上限保留大型本機索引的空間，同時限制每次解析與保留資料的總工作量。
export const JSONL_LIMITS = { bytes: metadataByteLimit, lineBytes: 1024 * 1024, lines: 200_000 } as const;

export async function* readJsonlLines(file: string): AsyncGenerator<{ line: string; index: number }> {
  for await (const { row, index, terminated } of readJsonlBytes(file)) {
    const line = decodeMetadata(row, file, index);
    yield { line: terminated ? line.replace(/\r$/, "") : line, index };
  }
}

// 每列在下一次讀取前完成解碼，避免重用的 chunk 覆寫尚未處理的資料。
async function* readJsonlBytes(file: string): AsyncGenerator<{ row: Buffer; index: number; terminated: boolean }> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`Metadata must be a regular file: ${file}`);
    if (stat.size > JSONL_LIMITS.bytes) throw resourceError(file);
    const chunk = Buffer.alloc(64 * 1024);
    const pending: Buffer[] = [];
    let pendingBytes = 0;
    let bytes = 0;
    let index = 0;
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      bytes += bytesRead;
      if (bytes > JSONL_LIMITS.bytes) throw resourceError(file);
      const data = chunk.subarray(0, bytesRead);
      let offset = 0;
      for (let cursor = data.indexOf(10); cursor !== -1; cursor = data.indexOf(10, offset)) {
        if (pendingBytes + cursor - offset > JSONL_LIMITS.lineBytes || ++index > JSONL_LIMITS.lines) {
          throw resourceError(file);
        }
        const part = data.subarray(offset, cursor);
        const row = pendingBytes ? Buffer.concat([...pending, part]) : part;
        yield { row, index, terminated: true };
        pending.length = 0;
        pendingBytes = 0;
        offset = cursor + 1;
      }
      // 下一次讀取會覆寫 chunk。只複製未完的片段，整列到齊才合併。
      pendingBytes += bytesRead - offset;
      if (pendingBytes > JSONL_LIMITS.lineBytes) throw resourceError(file);
      if (offset < bytesRead) pending.push(Buffer.from(data.subarray(offset)));
    }
    if (pendingBytes > 0) {
      if (++index > JSONL_LIMITS.lines) throw resourceError(file);
      yield { row: Buffer.concat(pending), index, terminated: false };
    }
  } finally { await handle.close(); }
}

function resourceError(file: string): Error {
  return new Error(`JSONL resource limit exceeded; refusing incomplete metadata: ${file}`);
}

function parseJsonlRow(line: string, index: number, label: string, file: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error(`Invalid ${label} JSONL at line ${index}: ${file}`);
  }
  if (!isRecord(value)) throw new Error(`${label} JSONL line ${index} must be an object: ${file}`);
  assertUniqueKeys(line, `${label} JSONL line ${index}`, file);
  return value;
}

// 清單保留所有可驗證的列。共用索引有錯時，沿用預檢的格式錯誤優先序停用刪除。
export async function readJsonlForDiscovery(
  file: string,
  label: string,
  inspect: (value: Record<string, unknown>) => void
): Promise<void> {
  let formatError: Error | undefined;
  let recordError: Error | undefined;
  for await (const { index, row } of readJsonlBytes(file)) {
    let value: Record<string, unknown>;
    try {
      const line = decodeMetadata(row, file, index);
      if (!line.trim()) continue;
      value = parseJsonlRow(line, index, label, file);
    } catch (error) {
      formatError ??= toError(error);
      continue;
    }
    try { inspect(value); }
    catch (error) { recordError ??= toError(error); }
  }
  if (formatError) throw formatError;
  if (recordError) throw recordError;
}

async function* jsonlRows(file: string, label: string): AsyncGenerator<{
  line: string;
  value: Record<string, unknown>;
}> {
  for await (const { index, line } of readJsonlLines(file)) {
    if (!line.trim()) continue;
    yield { line, value: parseJsonlRow(line, index, label, file) };
  }
}

export async function validateJsonl(
  file: string | undefined,
  label: string,
  inspect?: (value: Record<string, unknown>) => void
): Promise<void> {
  if (!file || !(await pathExists(file))) return;
  // 原本先檢查整份格式，再檢查 ID。維持錯誤優先序，檢查期間不得寫入。
  let failure: { error: unknown } | undefined;
  for await (const { value } of jsonlRows(file, label)) {
    if (!inspect || failure) continue;
    try { inspect(value); }
    catch (error) { failure = { error }; }
  }
  if (failure) throw failure.error;
}

export async function rewriteJsonl(
  file: string | undefined,
  label: string,
  keep: (value: Record<string, unknown>) => boolean,
  inventory?: MetadataInventory,
  markChanged?: () => void
): Promise<void> {
  if (!file || !(await pathExists(file))) return;
  let changed = false;
  for await (const { value } of jsonlRows(file, label)) {
    if (!keep(value)) changed = true;
  }
  // 保留原始內容列；實際移除資料時才套用既有空白列與尾端換行規則。
  if (changed) {
    async function* retained(): AsyncGenerator<string> {
      // 依序合併短列，避免每一列都等待一次檔案寫入。
      let batch = "";
      let bytes = 0;
      for await (const { line, value } of jsonlRows(file!, label)) {
        if (!keep(value)) continue;
        batch += `${line}\n`;
        bytes += Buffer.byteLength(line) + 1;
        if (bytes >= 64 * 1024) {
          yield batch;
          batch = "";
          bytes = 0;
        }
      }
      if (batch) yield batch;
    }
    await atomicRewrite(file, retained(), inventory);
    markChanged?.();
  }
}
