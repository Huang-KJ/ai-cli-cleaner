const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const pinned = {"formatVersion":1,"goVersion":"go1.27.5","sourceSha256":"e5f933e3eab94297737747c0a85ce6c33904a21f7dd5fb1ee99c071c81a589e0","sources":["claims.go","go.mod","main.go","rename.go","sys.go","sys_amd64.go","sys_arm64.go","trash.go"],"binaries":{"x64":{"sha256":"1b0abfade517fb8dfaf9d616f909c4488bebdce763aab86e479622632b733a56","bytes":2928764},"arm64":{"sha256":"25fc7ff28e389bcb0eadc196e17fd06a6b61b70216ac0a5e9d903e4af8ca1575","bytes":2818172}}};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function linuxHelperArch(arch = process.arch) {
  if (arch !== "x64" && arch !== "arm64") throw new Error(`No bundled Linux helper for architecture ${arch}.`);
  return arch;
}

function physicalDirectory(directory, label) {
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${label} must be a physical directory.`);
}

// 以 O_NOFOLLOW 開啟並限制大小
function readArtifact(file, limit, executable = false) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > limit || (executable && !(info.mode & 0o111))) throw new Error(`Invalid Linux helper artifact format or size: ${path.basename(file)}`);
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

// 建置與執行期只接受 go.mod 與 Go 來源檔，雜湊排除測試檔。
function listSources(directory, prefix = "") {
  const found = [];
  for (const name of fs.readdirSync(directory)) {
    // Go 建置會忽略以 . 或 _ 開頭的項目（例如 macOS 的 .DS_Store），不影響產物。
    if (name.startsWith(".") || name.startsWith("_")) continue;
    const rel = prefix + name;
    const info = fs.lstatSync(path.join(directory, name));
    if (info.isSymbolicLink()) throw new Error("Linux helper sources must not contain symbolic links.");
    if (info.isDirectory()) { found.push(...listSources(path.join(directory, name), `${rel}/`)); continue; }
    if (!info.isFile() || (rel !== "go.mod" && !name.endsWith(".go"))) throw new Error(`Unexpected file in Linux helper sources: ${rel}`);
    if (!name.endsWith("_test.go")) found.push(rel);
  }
  return prefix ? found : found.sort();
}

function linuxHelperSources(directory, expected) {
  physicalDirectory(directory, "Linux helper source directory");
  const sources = listSources(directory);
  if (expected && JSON.stringify(sources) !== JSON.stringify(expected)) {
    throw new Error("Linux helper source files differ from the built artifact.");
  }
  const hash = createHash("sha256");
  for (const rel of sources) {
    hash.update(rel).update("\0").update(readArtifact(path.join(directory, rel), 1024 * 1024)).update("\0");
  }
  return { sources, sourceSha256: hash.digest("hex") };
}

function verifyLinuxHelper(root = path.resolve(__dirname, ".."), arch = process.arch) {
  const name = linuxHelperArch(arch);
  try {
    const base = fs.realpathSync(root);
    const vendor = path.join(base, "vendor");
    physicalDirectory(vendor, "Linux helper artifact directory");
    const metadata = JSON.parse(readArtifact(path.join(vendor, "linux-helper-provenance.json"), 16 * 1024).toString("utf8"));
    if (JSON.stringify(metadata) !== JSON.stringify(pinned)) throw new Error("Linux helper provenance differs from the pinned artifact.");
    const expected = pinned.binaries[name];
    const binary = path.join(vendor, `linux-helper-${name}`);
    const bytes = readArtifact(binary, expected.bytes, true);
    if (bytes.length !== expected.bytes || sha256(bytes) !== expected.sha256) throw new Error("Linux helper artifact hash differs.");
    const sourceDir = path.join(base, "native", "linux-helper");
    const { sourceSha256 } = linuxHelperSources(sourceDir, pinned.sources);
    if (sourceSha256 !== pinned.sourceSha256) throw new Error("Linux helper source differs from the built artifact.");
    return binary;
  } catch (error) { throw new Error(`Linux helper artifact verification failed: ${error.message}`, { cause: error }); }
}

module.exports = { verifyLinuxHelper, linuxHelperArch, linuxHelperSources };
if (require.main === module) {
  verifyLinuxHelper(undefined, "x64");
  verifyLinuxHelper(undefined, "arm64");
  console.log(JSON.stringify(pinned));
}
