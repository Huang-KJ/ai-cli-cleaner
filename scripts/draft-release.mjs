import { appendFileSync, lstatSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertReleaseChecksum, readReleaseArtifact, sha256, validateReleaseMetadata } from "./package-release.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const validSha = (value) => typeof value === "string" && value.length === 40 && /^[a-f0-9]{40}$/i.test(value);

export function validateReleaseContext(pkg, lock, tag, repository, commit) {
  const release = validateReleaseMetadata(pkg, lock, tag);
  if (tag === undefined || typeof repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
      !validSha(commit)) throw new Error("Missing or invalid release repository/tag/commit.");
  return release;
}

export function readReleaseFiles(filename, directory = path.join(root, "release")) {
  if (path.basename(filename) !== filename) throw new Error("Invalid release filename.");
  const read = (file) => {
    if (!lstatSync(directory).isDirectory()) throw new Error("Invalid release artifact directory.");
    return readReleaseArtifact(file);
  };
  const archivePath = path.join(directory, filename);
  const checksumPath = path.join(directory, "SHA256SUMS");
  const archive = read(archivePath);
  const checksums = read(checksumPath);
  // 外部工具會自行依路徑開檔，啟動前再次核對兩份檔案的內容。
  const assertUnchanged = () => {
    if (!archive.equals(read(archivePath)) || !checksums.equals(read(checksumPath))) {
      throw new Error("Release files changed after verification.");
    }
  };
  return { archive, checksums, assertUnchanged };
}

export function assertReleaseCommit(tag, commit, head, reference, readTag) {
  if (!validSha(commit) || head !== commit) throw new Error("Checked-out HEAD does not match the workflow commit.");
  if (!reference || reference.ref !== `refs/tags/${tag}`) throw new Error("Could not verify the exact remote release tag.");
  const seen = new Set();
  let object = reference.object;
  // 限制巢狀標籤深度，未知物件、循環與移動的標籤均停止寫入。
  for (let depth = 0; depth <= 5; depth++) {
    if (!object || !validSha(object.sha)) throw new Error("Invalid remote release tag object.");
    if (object.type === "commit") {
      if (object.sha !== commit) throw new Error("The remote release tag moved or does not match the workflow commit.");
      return;
    }
    if (object.type !== "tag" || depth === 5 || seen.has(object.sha)) throw new Error("Could not safely resolve the remote release tag.");
    seen.add(object.sha);
    const annotated = readTag(object.sha);
    if (!annotated || annotated.sha !== object.sha) throw new Error("Invalid annotated release tag object.");
    object = annotated.object;
  }
}

// 每次寫入前重新查詢，避免沿用前一次操作的 HEAD 或標籤。
export function verifyReleaseCommit(tag, commit, repository, readHead, run) {
  const head = readHead();
  const reference = JSON.parse(run(["api", `repos/${repository}/git/ref/tags/${encodeURIComponent(tag)}`]));
  assertReleaseCommit(tag, commit, head, reference, (sha) => JSON.parse(run(["api", `repos/${repository}/git/tags/${sha}`])));
}

export function readReleasePages(repository, run) {
  return JSON.parse(run(["api", "--paginate", "--slurp", `repos/${repository}/releases?per_page=100`]));
}

function findDraft(pages, tag, prerelease) {
  // 完整頁面及唯一標籤均須確認，不能把讀取失敗視為版本不存在。
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every((page) => Array.isArray(page) &&
      page.every((item) => item && typeof item.tag_name === "string"))) throw new Error("Could not parse the Release API response.");
  const matches = pages.flat().filter((item) => item.tag_name === tag);
  const existing = matches[0];
  if (matches.length > 1 || (existing && (existing.draft !== true || existing.prerelease !== prerelease ||
      existing.published_at !== null || !Number.isSafeInteger(existing.id) || existing.id < 1))) {
    throw new Error("The existing release is not an unpublished draft with the expected stable/prerelease channel.");
  }
  return existing;
}

export function draftSnapshot(pages, release, tag, archive, checksums) {
  const draft = findDraft(pages, tag, release.prerelease);
  if (!draft || typeof draft.target_commitish !== "string" || !draft.target_commitish ||
      !Array.isArray(draft.assets) || draft.assets.length !== 2) {
    throw new Error("Missing or invalid release draft or assets.");
  }
  const assetId = (name, bytes) => {
    const asset = draft.assets.find((item) => item?.name === name);
    const digest = `sha256:${sha256(bytes)}`;
    if (!asset || !Number.isSafeInteger(asset.id) || asset.id < 1 || asset.state !== "uploaded" ||
        asset.size !== bytes.length || asset.digest !== digest) {
      throw new Error(`The draft asset ${name} does not match the local file.`);
    }
    return asset.id;
  };
  const archiveId = assetId(release.filename, archive);
  const checksumsId = assetId("SHA256SUMS", checksums);
  if (archiveId === checksumsId) throw new Error("Duplicate draft asset ID.");
  // 標籤已存在時 GitHub 可能忽略 target_commitish，實際提交由遠端標籤與 HEAD 確認。
  return { id: draft.id, target: draft.target_commitish, archiveId, checksumsId };
}

export function draftReleaseCommands(pages, pkg, lock, tag, repository, commit) {
  const release = validateReleaseContext(pkg, lock, tag, repository, commit);
  return draftCommands(findDraft(pages, tag, release.prerelease), release, tag, repository, commit);
}

function draftCommands(existing, release, tag, repository, commit) {
  const files = [path.join("release", release.filename), path.join("release", "SHA256SUMS")];
  return existing
    ? [["api", "--method", "PATCH", `repos/${repository}/releases/${existing.id}`,
      "-f", `tag_name=${tag}`, "-f", `target_commitish=${commit}`, "-f", `name=${typeof existing.name === "string" ? existing.name : tag}`,
      "-F", "draft=true", "-F", `prerelease=${release.prerelease}`],
    ["release", "upload", tag, ...files, "--repo", repository, "--clobber"]]
    : [["release", "create", tag, ...files, "--repo", repository, "--draft", "--target", commit,
      ...(release.prerelease ? ["--prerelease"] : []), "--verify-tag", "--generate-notes", "--title", tag]];
}

function main() {
  if (process.argv.length !== 2) throw new Error("This script does not accept arguments.");
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const tag = process.env.RELEASE_TAG;
  const repository = process.env.GITHUB_REPOSITORY;
  const commit = process.env.GITHUB_SHA;
  const { archive, checksums, assertUnchanged } = readReleaseFiles(validateReleaseMetadata(pkg, lock, tag).filename);
  const run = (args) => {
    if (args[0] === "release") assertUnchanged();
    return execFileSync("gh", args, { cwd: root, encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
  };
  const readHead = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", timeout: 10_000 }).trim();
  const snapshot = prepareDraft({ pkg, lock, tag, repository, commit, run, readHead, archive, checksums });
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `snapshot=${JSON.stringify(snapshot)}\n`);
}

export function prepareDraft({ pkg, lock, tag, repository, commit, run, readHead, archive, checksums }) {
  const release = validateReleaseContext(pkg, lock, tag, repository, commit);
  assertReleaseChecksum(release.filename, archive, checksums.toString("utf8"));
  const readPages = () => readReleasePages(repository, run);
  const existing = findDraft(readPages(), tag, release.prerelease);
  for (const command of draftCommands(existing, release, tag, repository, commit)) {
    verifyReleaseCommit(tag, commit, repository, readHead, run);
    // gh release upload 依標籤尋找草稿，覆蓋附件前再次確認仍是同一份未發布的草稿。
    if (command[1] === "upload" && findDraft(readPages(), tag, release.prerelease)?.id !== existing?.id) {
      throw new Error("The draft changed before upload. The existing assets were not replaced.");
    }
    const output = run(command);
    if (command[0] === "release") process.stdout.write(output);
  }
  const snapshot = draftSnapshot(readPages(), release, tag, archive, checksums);
  if (existing && snapshot.id !== existing.id) throw new Error("The draft ID changed during upload.");
  return snapshot;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
