import { isUtf8 } from "node:buffer";
import { constants, promises as fs } from "node:fs";
import { readBoundedFile } from "../fs/paths.js";

export const metadataByteLimit = 64 * 1024 * 1024;

// 解碼前先驗證，保留原本的 BOM 與合法 U+FFFD，不把損壞的位元組替換成文字。
export function decodeMetadata(bytes: Buffer, file: string, line?: number): string {
  if (!isUtf8(bytes)) {
    throw new Error(`Invalid UTF-8 in metadata${line === undefined ? "" : " at line " + line}: ${file}`);
  }
  return bytes.toString("utf8");
}

export async function readMetadataText(file: string): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bytes = await readBoundedFile(handle, metadataByteLimit, `JSON resource limit exceeded: ${file}`);
    return decodeMetadata(bytes, file);
  } finally {
    await handle.close();
  }
}

// 僅檢查已通過 JSON.parse 的原文。JSONL 保留原始數字文字，不會重新序列化。
export function assertUniqueKeys(text: string, label: string, file: string): void {
  if (hasDuplicateKeys(text)) {
    throw new Error(`${label} contains duplicate keys that cannot be rewritten exactly; update canceled: ${file}`);
  }
}

export function assertJsonRewritable(text: string, label: string, file: string): void {
  assertUniqueKeys(text, label, file);
  if (!numbersLossless(text)) {
    throw new Error(`${label} contains numbers that cannot be rewritten exactly; update canceled: ${file}`);
  }
}

// 掃描已通過 JSON.parse 的原文，檢查任何層級的物件是否有解碼後相同的鍵。
function hasDuplicateKeys(text: string): boolean {
  // 物件層記錄已見鍵；陣列層為 undefined。
  const stack: (Set<string> | undefined)[] = [];
  let expectKey = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (end >= text.length) throw new Error("Unterminated JSON string.");
      const keys = stack.at(-1);
      if (expectKey && keys) {
        const key = JSON.parse(text.slice(index, end + 1)) as string;
        if (keys.has(key)) return true;
        keys.add(key);
        expectKey = false;
      }
      index = end;
    } else if (char === "{") {
      stack.push(new Set());
      expectKey = true;
    } else if (char === "[") {
      stack.push(undefined);
      expectKey = false;
    } else if (char === "}" || char === "]") {
      stack.pop();
      expectKey = false;
    } else if (char === ",") expectKey = stack.at(-1) !== undefined;
  }
  return false;
}

// 以 reviver 的原始文字比對每個數字；環境不提供原始文字時視為有損。
function numbersLossless(text: string): boolean {
  let lossless = true;
  JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value === "number" && String(value) !== context?.source) lossless = false;
    return value;
  });
  return lossless;
}
