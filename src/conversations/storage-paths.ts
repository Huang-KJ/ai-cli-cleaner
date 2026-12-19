import { promises as fs } from "node:fs";
import path from "node:path";
import { isRecord, toError } from "./metadata-values.js";

export type OwnedPathValidation =
  | { status: "valid"; path: string }
  | { status: "missing" }
  | { status: "invalid"; reason: string };

export async function validateExactStoragePath(
  candidate: string,
  base: string,
  relativeParts: string[],
  expectedKind: "file" | "directory" | "either"
): Promise<OwnedPathValidation> {
  if (!path.isAbsolute(candidate) || relativeParts.some((part) => !part || part === "." || part === "..")) {
    return { status: "invalid", reason: `Invalid data path format: ${candidate}` };
  }
  const canonicalHome = await fs.realpath(path.dirname(base)).catch(() => path.resolve(path.dirname(base)));
  const relativeBase = path.relative(path.resolve(path.dirname(base)), path.resolve(base));
  const root = path.resolve(path.dirname(base), relativeBase);
  const expectedCanonicalPath = path.resolve(canonicalHome, relativeBase, ...relativeParts);
  // realpath 結果與預期完全相同時，每一層祖先必然是真實目錄而非連結，可省去逐層 lstat；
  // 其他情況一律交由完整檢查判定，拒絕原因維持不變。走訪深層目錄時因此不再是 O(depth²)。
  if (path.resolve(candidate) === path.join(root, ...relativeParts) &&
      await matchesCanonicalPath(candidate, expectedCanonicalPath, expectedKind)) {
    return { status: "valid", path: expectedCanonicalPath };
  }
  let current = root;
  try {
    const rootInfo = await fs.lstat(current);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      return { status: "invalid", reason: `Refusing a symbolic link or non-directory storage root: ${current}` };
    }
    for (const part of relativeParts) {
      current = path.join(current, part);
      let info;
      try {
        info = await fs.lstat(current);
      } catch (error) {
        if (isMissing(error)) return { status: "missing" };
        throw error;
      }
      if (info.isSymbolicLink()) return { status: "invalid", reason: `Refusing a symbolic link data path: ${current}` };
      if (current !== path.resolve(candidate) && !info.isDirectory()) {
        return { status: "invalid", reason: `An intermediate data path component is not a directory: ${current}` };
      }
      if (current === path.resolve(candidate)) {
        const isFile = info.isFile();
        const isDirectory = info.isDirectory();
        if (expectedKind === "file" && !isFile) {
          return { status: "invalid", reason: `Data path must be a regular file: ${current}` };
        }
        if (expectedKind === "directory" && !isDirectory) {
          return { status: "invalid", reason: `Data path must be a directory: ${current}` };
        }
        if (expectedKind === "either" && !isFile && !isDirectory) {
          return { status: "invalid", reason: `Refusing a special-file data path: ${current}` };
        }
      }
    }
    const canonicalPath = await fs.realpath(candidate);
    if (canonicalPath !== expectedCanonicalPath) {
      return { status: "invalid", reason: `Canonical path was redirected: ${candidate}` };
    }
    return { status: "valid", path: canonicalPath };
  } catch (error) {
    if (isMissing(error)) return { status: "missing" };
    return { status: "invalid", reason: `Cannot validate data path ${candidate}: ${toError(error).message}` };
  }
}

async function matchesCanonicalPath(
  candidate: string,
  expectedCanonicalPath: string,
  expectedKind: "file" | "directory" | "either"
): Promise<boolean> {
  try {
    const info = await fs.lstat(candidate);
    if (info.isSymbolicLink()) return false;
    const kindMatches = expectedKind === "file" ? info.isFile()
      : expectedKind === "directory" ? info.isDirectory() : info.isFile() || info.isDirectory();
    return kindMatches && await fs.realpath(candidate) === expectedCanonicalPath;
  } catch {
    return false;
  }
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}
