import { randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import type { FileHandle } from "node:fs/promises";
import { containsPath, readBoundedFile } from "../fs/paths.js";
import { assertLinuxClaimMounts } from "../fs/open-files.js";

const privateFileLimit = 32 * 1024 * 1024;

// 一般檔名沿用原名。長檔名須預留 Linux 垃圾桶的碰撞尾碼與 .trashinfo。
export function claimSlotNames(index: number, source: string): { full: string; shortPrefix?: string } {
  const prefix = String(index).padStart(3, "0");
  const full = `${prefix}-${path.basename(source)}`;
  return Buffer.byteLength(`${full}.10000.trashinfo`) <= 255 ? { full } : { full, shortPrefix: `${prefix}-item-` };
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

// 預覽不建立復原區。從家目錄往下找最近的既有目錄，掛載點可能位於其中一層。
// 先檢查整份計畫，避免先搬走同卷資料才發現後續項目無法原子搬移。
export async function assertClaimFilesystem(
  home: string, targets: readonly { path: string; canonicalPath?: string; identity?: { device: number; canonicalPath?: string } }[]
): Promise<void> {
  if (!targets.some((target) => target.identity)) return;
  const state = path.join(home, ".ai-cli-cleaner");
  let storage = await fs.lstat(home);
  if (!storage.isDirectory()) throw new Error("Recovery home must be a regular directory.");
  for (const directory of [state, path.join(state, "recovery")]) {
    try {
      const next = await fs.lstat(directory);
      // 此處只判斷裝置，不跟隨連結。實際需要暫存時仍由 privateDirectory 驗證路徑和權限。
      if (!next.isDirectory()) break;
      storage = next;
    } catch (error) {
      if (isMissing(error)) break;
      throw error;
    }
  }
  if (targets.some(({ identity }) => identity && identity.device !== storage.dev)) {
    throw new Error("Cleanup requires the original data and private recovery storage on the same filesystem. Check the mounted volumes and preview again.");
  }
  if (process.platform === "linux") {
    const canonical = await fs.realpath(home);
    const sources = targets.flatMap((item) => item.identity
      ? [item.identity.canonicalPath ?? item.canonicalPath ?? path.join(canonical, path.relative(home, item.path))]
      : []);
    await assertLinuxClaimMounts(path.join(canonical, ".ai-cli-cleaner", "recovery"), sources);
  }
}

export async function trustedHome(home: string): Promise<string> {
  if (!path.isAbsolute(home)) throw new Error("Recovery home must be an absolute path.");
  const stat = await fs.lstat(home);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Recovery home must be a regular directory.");
  return fs.realpath(home);
}

// 每個家目錄以下的元件都須是本人持有的私有一般目錄。
export async function privateDirectory(home: string, directory: string, create = false): Promise<void> {
  const root = path.resolve(home);
  const target = path.resolve(directory);
  if (!containsPath(root, target) || root === target) throw new Error("Recovery directory is outside the home directory.");
  const canonical = await trustedHome(root);
  let current = root;
  for (const part of path.relative(root, target).split(path.sep)) {
    current = path.join(current, part);
    if (create) {
      try {
        await fs.mkdir(current, { mode: 0o700 });
        await syncDirectory(path.dirname(current));
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
      }
    }
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
      throw new Error(`Recovery path must be a directory owned by the current user with mode 0700: ${current}`);
    }
    const expected = path.join(canonical, path.relative(root, current));
    if (await fs.realpath(current) !== expected) throw new Error("Recovery directory was redirected.");
  }
}

export async function openPrivateFile(home: string, file: string): Promise<FileHandle> {
  await privateDirectory(home, path.dirname(file));
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    const current = await fs.lstat(file);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 ||
      current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) {
      throw new Error(`Recovery file must be a regular file owned by the current user with mode 0600: ${file}`);
    }
    await privateDirectory(home, path.dirname(file));
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readPrivateFile(home: string, file: string): Promise<Buffer> {
  const handle = await openPrivateFile(home, file);
  try {
    const contents = await readBoundedFile(handle, file, privateFileLimit, "Recovery record exceeds the size limit.");
    if (!isUtf8(contents)) throw new Error("Recovery record contains invalid UTF-8.");
    return contents;
  } finally {
    await handle.close();
  }
}

export async function syncPrivateFile(home: string, file: string): Promise<void> {
  const handle = await openPrivateFile(home, file);
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.open(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isDirectory()) throw new Error("Sync path must be a regular directory.");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function writePrivateSnapshot(home: string, file: string, value: unknown): Promise<void> {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(serialized) > privateFileLimit) throw new Error("Recovery record exceeds the size limit.");
  await privateDirectory(home, path.dirname(file));
  try {
    const existing = await openPrivateFile(home, file);
    await existing.close();
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const temporary = path.join(path.dirname(file), `${randomUUID()}.tmp`);
  const handle = await fs.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(serialized);
    await handle.sync();
  } finally {
    await handle.close();
  }
  // 同步失敗時保留暫存紀錄；不繼續修改來源資料。
  await privateDirectory(home, path.dirname(file));
  await fs.rename(temporary, file);
  await syncDirectory(path.dirname(file));
}
