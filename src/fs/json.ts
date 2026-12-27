// 部分 JSON 解析錯誤會夾帶原文。只回報來源，不顯示對話內容。
export function parseMetadataJson(text: string, label: string, file?: string): unknown {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new Error(file ? `Invalid ${label} JSON: ${file}` : `Invalid ${label} JSON.`); }
  assertUniqueKeys(text, label, file);
  return value;
}

// 僅檢查已通過 JSON.parse 的原文。JSONL 保留原始數字文字，不會重新序列化。
export function assertUniqueKeys(text: string, label: string, file?: string): void {
  if (hasDuplicateKeys(text)) {
    if (!file) throw new Error(`Invalid ${label} JSON with duplicate keys.`);
    throw new Error(`${label} contains duplicate keys that cannot be rewritten exactly; update canceled: ${file}`);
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
