import assert from "node:assert/strict";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";

// 兩個目錄都必須是可信任的本機建置。只把合成資料及模擬按鍵送入選單。
const roots = process.argv.slice(2);
if (roots.length !== 2) {
  console.error("Usage: node scripts/measure-picker.mjs <reference-root> <candidate-root>");
  process.exit(2);
}
const prompts = [];
for (const root of roots) {
  const file = path.resolve(root, "dist/ui/conversation-prompts.js");
  prompts.push((await import(pathToFileURL(file).href)).selectConversations);
}

const turn = () => new Promise((resolve) => setImmediate(resolve));
async function measure(prompt, size) {
  const choices = Array.from({ length: size }, (_, index) => {
    const id = "thread-" + index;
    const title = "台北市工作記錄 · Compare population counts from two censuses";
    return {
      value: id, id, title, name: "2026/12/20 12:00  " + title + "  (100 B)", date: "2026/12/20 12:00",
      size: "100 B", description: "ID: " + id + " | Workspace: /work/census", workspace: "/work/census"
    };
  });
  const input = new PassThrough();
  const output = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  let bytes = 0;
  output.on("data", (chunk) => { bytes += chunk.length; });
  const result = prompt({ message: "Select conversations to preview", choices, pageSize: 18, preview: true }, { input, output });
  await turn();
  await turn();
  assert.ok(bytes > 0);
  const down = () => { input.write("\x1b[B"); return turn(); };
  for (let i = 0; i < 4; i++) await down();
  const start = performance.now();
  for (let i = 0; i < 20; i++) await down();
  const duration = performance.now() - start;
  input.write(" \r");
  assert.deepEqual(await result, ["thread-24"]);
  return Number(duration.toFixed(2));
}

// 先暖機。兩版交錯執行，只比較接收按鍵與重繪，不計探索、建立清單或送出時間。
for (const prompt of prompts) await measure(prompt, 140);
const times = [[], []];
for (let round = 0; round < 5; round++) {
  for (const i of round % 2 ? [1, 0] : [0, 1]) times[i].push(await measure(prompts[i], 5000));
}
console.log(process.version, process.platform, process.arch, "5000 rows, 20 moves, 80x24");
for (const [i, values] of times.entries()) {
  console.log(i ? "Candidate" : "Reference", values, "median (ms)", values.toSorted((a, b) => a - b)[2]);
}
