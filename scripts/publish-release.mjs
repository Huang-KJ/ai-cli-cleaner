import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { draftSnapshot, readReleaseFiles, readReleasePages, validateReleaseContext, verifyReleaseCommit } from "./draft-release.mjs";
import { assertReleaseChecksum } from "./package-release.mjs";
import { parseVersion } from "../lib/version.cjs";

const root = fileURLToPath(new URL("../", import.meta.url));

// 只發布同一次執行打包並寫入 SHA256SUMS 的 archive，回傳 npm 用來比對內容的 sha512 完整性值。
export function verifyReleaseArchive(filename, archive, checksums) {
  assertReleaseChecksum(filename, archive, checksums);
  return `sha512-${createHash("sha512").update(archive).digest("base64")}`;
}

// 重跑工作時，npm 上已有且內容相同的版本視為已發布；內容不同則停止，不公開 Draft。
export function publishCommands(release, integrity, publishedIntegrity, draftId, repository) {
  if (!Number.isSafeInteger(draftId) || draftId < 1) throw new Error("Missing or invalid draft ID.");
  if (publishedIntegrity !== undefined && publishedIntegrity !== integrity) {
    throw new Error("npm already has this version with different contents.");
  }
  return [
    ...(publishedIntegrity === undefined
      // 必須保留 ./ 前綴；npm 會把 release/x.tgz 這種寫法當成 GitHub 的 user/repo 簡寫。
      ? [["npm", ["publish", `./release/${release.filename}`, "--tag", "latest", "--access", "public"]]]
      : []),
    ["gh", ["api", "--method", "PATCH", `repos/${repository}/releases/${draftId}`, "-F", "draft=false", "--silent"]]
  ];
}

function main() {
  if (process.argv.length !== 2) throw new Error("This script does not accept arguments.");
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const tag = process.env.RELEASE_TAG;
  const repository = process.env.GITHUB_REPOSITORY;
  const commit = process.env.GITHUB_SHA;
  const release = { name: pkg.name, ...validateReleaseContext(pkg, lock, tag, repository, commit) };
  const { archive, checksums, assertUnchanged } = readReleaseFiles(release.filename);
  const run = (binary, args) => {
    if (binary === "npm" && args[0] === "publish") assertUnchanged();
    return execFileSync(binary, args, {
      cwd: root, encoding: "utf8", timeout: binary === "git" ? 10_000 : 300_000, maxBuffer: 8 * 1024 * 1024
    });
  };
  publishRelease({ release, tag, repository, commit, snapshot: process.env.DRAFT_SNAPSHOT,
    archive, checksums: checksums.toString("utf8"), run });
}

export function publishRelease({ release, tag, repository, commit, snapshot, archive, checksums, run }) {
  const integrity = verifyReleaseArchive(release.filename, archive, checksums);
  const draftId = JSON.parse(snapshot || "null")?.id;
  // npm 對尚未發布的版本回傳錯誤，因此先讀版本清單，其他錯誤仍會停止工作。
  const response = JSON.parse(run("npm", ["view", release.name, "versions", "--json"]));
  const versions = typeof response === "string" ? [response] : response;
  if (!Array.isArray(versions) || versions.some((value) => !parseVersion(value))) {
    throw new Error("Invalid npm version list. Publication stopped.");
  }
  const published = versions.includes(release.version)
    ? run("npm", ["view", `${release.name}@${release.version}`, "dist.integrity"]).trim()
    : undefined;
  const readHead = () => run("git", ["rev-parse", "HEAD"]).trim();
  const gh = (args) => run("gh", args);
  for (const [binary, args] of publishCommands(release, integrity, published, draftId, repository)) {
    verifyReleaseCommit(tag, commit, repository, readHead, gh);
    const pages = readReleasePages(repository, gh);
    const current = draftSnapshot(pages, release, tag, archive, Buffer.from(checksums));
    if (JSON.stringify(current) !== snapshot) throw new Error("The draft ID, target, or asset IDs changed after upload.");
    process.stdout.write(run(binary, args));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
