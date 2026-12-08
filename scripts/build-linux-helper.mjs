import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

const goVersion = "go1.27.4";
const root = fileURLToPath(new URL("../", import.meta.url));
const sourceDir = path.join(root, "native", "linux-helper");
const targets = { x64: { GOARCH: "amd64", GOAMD64: "v1" }, arm64: { GOARCH: "arm64" } };

// 依序找 GO、MacPorts、官方安裝位置、PATH
function findGo() {
  const candidates = [process.env.GO, "/opt/local/bin/go", "/usr/local/go/bin/go",
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, "go"))];
  for (const file of candidates) {
    if (!file) continue;
    try { accessSync(file, constants.X_OK); return file; } catch { /* 下一個 */ }
  }
  throw new Error("Go toolchain not found.");
}

// go.mod 與非測試 .go 檔，以 / 分隔的相對路徑排序；其他檔案（.s、.syso、go.sum…）可能影響建置卻不在雜湊內，一律中止
function listSources(dir = sourceDir, prefix = "") {
  const found = [];
  for (const name of readdirSync(dir)) {
    // Go 建置會忽略以 . 或 _ 開頭的項目（例如 macOS 的 .DS_Store），不影響產物。
    if (name.startsWith(".") || name.startsWith("_")) continue;
    const rel = prefix + name;
    const info = lstatSync(path.join(dir, name));
    if (info.isSymbolicLink()) throw new Error(`Linux helper sources must not contain symbolic links: ${rel}`);
    if (info.isDirectory()) { found.push(...listSources(path.join(dir, name), `${rel}/`)); continue; }
    if (!info.isFile() || (rel !== "go.mod" && !name.endsWith(".go"))) throw new Error(`Unexpected file in Linux helper sources: ${rel}`);
    if (!name.endsWith("_test.go")) found.push(rel);
  }
  return prefix ? found : found.sort();
}

const go = findGo();
const env = { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOTOOLCHAIN: "local", GOFLAGS: "-mod=readonly", GOEXPERIMENT: "", GOWORK: "off" };
delete env.GOAMD64;
delete env.GOARM64;
const reported = execFileSync(go, ["version"], { env, encoding: "utf8" }).trim().split(/\s+/)[2];
if (reported !== goVersion) throw new Error(`Expected ${goVersion} but ${go} reports ${reported}.`);

const sources = listSources();
const sourceHash = createHash("sha256");
for (const rel of sources) sourceHash.update(rel).update("\0").update(readFileSync(path.join(sourceDir, rel))).update("\0");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const scratch = mkdtempSync(path.join(tmpdir(), "linux-helper-"));
const binaries = {};
try {
  for (const [arch, vars] of Object.entries(targets)) {
    const build = (output, extra = []) => {
      execFileSync(go, ["build", ...extra, "-trimpath", "-buildvcs=false", "-ldflags", "-s -w -buildid=", "-o", output, "."],
        { cwd: sourceDir, env: { ...env, ...vars }, stdio: "inherit" });
      return readFileSync(output);
    };
    // 第二次以 -a 強制全部重新編譯，確認輸出可重現
    const first = build(path.join(scratch, `${arch}-1`));
    const second = build(path.join(scratch, `${arch}-2`), ["-a"]);
    if (!first.equals(second)) throw new Error(`Linux helper build for ${arch} is not reproducible.`);
    const output = path.join(root, "vendor", `linux-helper-${arch}`);
    writeFileSync(output, first, { mode: 0o755 });
    chmodSync(output, 0o755);
    binaries[arch] = { sha256: sha256(first), bytes: first.length };
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

const pinned = { formatVersion: 1, goVersion, sourceSha256: sourceHash.digest("hex"), sources, binaries };
writeFileSync(path.join(root, "vendor", "linux-helper-provenance.json"), `${JSON.stringify(pinned)}\n`);
const verifier = path.join(root, "lib", "linux-helper.cjs");
writeFileSync(verifier, readFileSync(verifier, "utf8").replace(/^const pinned = .*;$/m, `const pinned = ${JSON.stringify(pinned)};`));
console.log(JSON.stringify(pinned));
