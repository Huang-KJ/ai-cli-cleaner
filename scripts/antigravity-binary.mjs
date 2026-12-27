import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readArtifact } from "../lib/artifact.cjs";

// Google 1.3.5 的兩份 macOS 封裝各含一個單架構執行檔。來源與封裝摘要見 CONTRIBUTING.md。
const binaries = new Map([
  ["arm64", "ebd71c4db14f79fca3fd0160332a38d9037146737422dcfc1f1d21ba01a13fff"],
  ["x64", "cf09a8a34554d3c6d4d950362596acbdef8cd98af8c75b3d4a6def50c1a560a7"]
]);

export function assertAntigravityDigest(platform, arch, digest) {
  assert(platform === "darwin" && binaries.has(arch), "Unsupported platform or architecture for Antigravity verification.");
  assert.equal(digest, binaries.get(arch),
    `Antigravity 1.3.5 SHA-256 mismatch for macOS ${arch}. Re-verify authentication isolation before testing a different binary.`);
}

export function verifyAntigravityBinary(file, platform = process.platform, arch = process.arch) {
  // 以上游較大的 Intel 版為讀取上限，拒絕讀取期間被替換的檔案。
  const bytes = readArtifact(file, 188_297_952, { executable: true });
  const digest = createHash("sha256").update(bytes).digest("hex");
  assertAntigravityDigest(platform, arch, digest);
  // 舊版本若不認得隔離 API 模式，必須在啟動前停止，避免回落至共用 keyring。
  for (const literal of ["modelProvider", "GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY", "AGY_CLI_DISABLE_AUTO_UPDATE"]) {
    assert(bytes.includes(Buffer.from(literal)), `This agy binary does not contain the isolation setting ${literal}.`);
  }
  return digest;
}
