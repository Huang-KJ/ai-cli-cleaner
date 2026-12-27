import { isUtf8 } from "node:buffer";
import { constants, promises as fs } from "node:fs";
import { readBoundedFile } from "../fs/paths.js";
import { assertUniqueKeys } from "../fs/json.js";
export { assertUniqueKeys, parseMetadataJson } from "../fs/json.js";

export const metadataByteLimit = 64 * 1024 * 1024;

// 解碼前先驗證，保留原本的 BOM 與合法 U+FFFD，不把損壞的位元組替換成文字。
export function decodeMetadata(bytes: Buffer, file: string, line?: number): string {
  if (!isUtf8(bytes)) {
    throw new Error(`Invalid UTF-8 in metadata${line === undefined ? "" : " at line " + line}: ${file}`);
  }
  return bytes.toString("utf8");
}

export async function readMetadataText(file: string, label = "JSON"): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bytes = await readBoundedFile(handle, file, metadataByteLimit, `${label} resource limit exceeded: ${file}`);
    return decodeMetadata(bytes, file);
  } finally {
    await handle.close();
  }
}

export function assertJsonRewritable(text: string, label: string, file: string): void {
  assertUniqueKeys(text, label, file);
  if (!numbersLossless(text)) {
    throw new Error(`${label} contains numbers that cannot be rewritten exactly; update canceled: ${file}`);
  }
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
