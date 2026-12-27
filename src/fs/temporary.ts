import { promises as fs, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { moveToSystemTrash } from "./trash.js";
import { trustedToolPath } from "./trusted-tools.js";
import { snapshotClaimIdentity } from "./claims.js";
import { haltOperation } from "../recovery/operations.js";

export async function createTemporaryDirectory(prefix: string): Promise<string> {
  if (!path.isAbsolute(prefix)) throw new Error("Temporary staging requires an absolute path.");
  // 來源副本稍後會重新開啟；父路徑必須阻止其他帳號替換整個 stage。
  const parent = await trustedToolPath(path.dirname(prefix), "directory");
  const directory = await fs.mkdtemp(path.join(parent, path.basename(prefix)));
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700) {
    throw new Error("Invalid private temporary staging directory.");
  }
  return trustedToolPath(directory, "directory");
}

// 預檢副本與未完成改寫可能含原始內容，僅使用系統垃圾桶清理。
export async function discardTemporary(paths: string[]): Promise<void> {
  const existing: string[] = [];
  try {
    for (const file of paths) {
      try {
        await fs.lstat(file);
        existing.push(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (existing.length) {
      const approved = new Map(existing.map((file) => [file, snapshotClaimIdentity(file)]));
      await moveToSystemTrash(existing, approved, { temporary: true });
    }
  } catch (error) {
    haltOperation(error);
    throw error;
  }
}

// Linux 的 /tmp 為共用 sticky 目錄，固定名稱的 .ai-cli-cleaner 會與其他使用者衝突；
// 改用每位使用者私有的子目錄。macOS 的 tmpdir 本來就是私有的，不做變更。
export function usePrivateTemporaryRoot(
  platform: string = process.platform, base: string = tmpdir(), mode: "create" | "existing" = "create"
): string | undefined {
  if (platform !== "linux") return undefined;
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Cannot identify the current user for temporary storage.");
  // 復原查詢只辨識既有目錄。舊暫存根消失時，讓檢查器將相關紀錄標為 pending。
  if (mode === "existing" && !lstatSync(base, { throwIfNoEntry: false })) return undefined;
  const canonical = realpathSync(base);
  const info = lstatSync(canonical);
  if (info.isDirectory() && info.uid === uid && (info.mode & 0o022) === 0) return canonical;
  const directory = path.join(canonical, `ai-cli-cleaner-${uid}`);
  if (mode === "create") {
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const created = lstatSync(directory, { throwIfNoEntry: mode === "create" });
  if (!created) return undefined;
  if (!created.isDirectory() || created.isSymbolicLink() || created.uid !== uid || (created.mode & 0o7777) !== 0o700) {
    throw new Error(`Temporary directory ${directory} must be a real directory owned by the current user with mode 700. Set TMPDIR to a private directory and try again.`);
  }
  process.env.TMPDIR = directory;
  return directory;
}
