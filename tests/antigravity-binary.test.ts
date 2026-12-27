import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";

const verifier = new URL("../scripts/antigravity-binary.mjs", import.meta.url).href;
// 這兩個值來自官方 1.3.5 封裝內的單一執行檔，與壓縮檔摘要不同。
const arm = "ebd71c4db14f79fca3fd0160332a38d9037146737422dcfc1f1d21ba01a13fff";
const intel = "cf09a8a34554d3c6d4d950362596acbdef8cd98af8c75b3d4a6def50c1a560a7";

describe("Antigravity CLI 1.3.5 verification", () => {
  it.each([
    ["arm64", arm, intel, "60b46713d0e7217b796560ffc1c3c569f4e0b3357076ee6b60d464832d6d4105"],
    ["x64", intel, arm, "c867ca21c9d90a4e67ce8200bd4471ad3df3df2f9481005804263732da991bbc"]
  ] as const)("accepts only the verified macOS %s executable digest", async (arch, expected, other, archive) => {
    const { assertAntigravityDigest } = await import(verifier);
    expect(() => assertAntigravityDigest("darwin", arch, expected)).not.toThrow();
    for (const invalid of [other, archive, expected.slice(1), "0" + expected.slice(1), ""]) {
      expect(() => assertAntigravityDigest("darwin", arch, invalid)).toThrow(/SHA-256/);
    }
  });

  it.each([["linux", "arm64"], ["linux", "x64"], ["darwin", "ia32"], ["darwin", "constructor"]])(
    "refuses unsupported %s/%s even with a recognized digest", async (platform, arch) => {
      const { assertAntigravityDigest } = await import(verifier);
      for (const digest of [arm, intel]) {
        expect(() => assertAntigravityDigest(platform, arch, digest)).toThrow(/unsupported/i);
      }
    });

  it("refuses an unverified executable containing all expected settings without launching it", async () => {
    const { verifyAntigravityBinary } = await import(verifier);
    const root = await fixtureTemp(path.join(tmpdir(), "ai-cleaner-agy-"));
    try {
      const file = path.join(root, "agy");
      await fs.writeFile(file, "#!/bin/sh\n# modelProvider GOOGLE_GEMINI_BASE_URL GEMINI_API_KEY AGY_CLI_DISABLE_AUTO_UPDATE\n" +
        'echo "1.3.5" > "$0.started"\n', { mode: 0o700 });
      expect(() => verifyAntigravityBinary(file, "darwin", "arm64")).toThrow(/SHA-256/);
      expect(await fs.readdir(root)).toEqual(["agy"]);
    } finally { await fixtureTrash(root); }
  });
});
