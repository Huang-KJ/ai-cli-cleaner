import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import path from "node:path";
import native from "../lib/native-helper.cjs";

const run = promisify(execFile);

export async function cleanBuild(directory = fileURLToPath(new URL("../dist", import.meta.url)), options = {}) {
  const absolute = path.resolve(directory);
  let info;
  try {
    info = await fs.lstat(absolute);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("Build cleanup only accepts a real dist directory; symlinks are not allowed.");
  }
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    throw new Error("Build cleanup only supports the macOS or Linux system Trash.");
  }
  const { binary, args } = native.trashCommand();
  // 固定使用原生 helper，失敗時保留資料並中止 build。
  await (options.run ?? ((helper, paths) => run(helper, [...args, ...paths], { timeout: 60_000 })))(binary, [absolute]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await cleanBuild();
}
