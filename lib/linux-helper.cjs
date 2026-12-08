const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const pinned = {"formatVersion":1,"goVersion":"go1.27.4","sourceSha256":"c7f887b476b6a08a2353dd0f2a7b005201f03bf6fbf4e8c846cef9cb0631ceb7","sources":["claims.go","go.mod","main.go","rename.go","sys.go","sys_amd64.go","sys_arm64.go","trash.go"],"binaries":{"x64":{"sha256":"26ff43d9173b1234a89be7d23f82024d2422a59453eb9f4aa494d7b1b3dc3a3b","bytes":2924668},"arm64":{"sha256":"f793e019a667e13711913bf8de831c383d013b76180d24626d005e5a0461c3e4","bytes":2818172}}};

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

// 依 build-linux-helper.mjs 的定義列出來源：go.mod 與非測試 .go 檔；出現其他檔案即拒絕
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
    physicalDirectory(sourceDir, "Linux helper source directory");
    const sources = listSources(sourceDir);
    if (JSON.stringify(sources) !== JSON.stringify(pinned.sources)) throw new Error("Linux helper source files differ from the built artifact.");
    const hash = createHash("sha256");
    for (const rel of sources) hash.update(rel).update("\0").update(readArtifact(path.join(sourceDir, ...rel.split("/")), 1024 * 1024)).update("\0");
    if (hash.digest("hex") !== pinned.sourceSha256) throw new Error("Linux helper source differs from the built artifact.");
    return binary;
  } catch (error) { throw new Error(`Linux helper artifact verification failed: ${error.message}`, { cause: error }); }
}

module.exports = { verifyLinuxHelper, linuxHelperArch };
if (require.main === module) {
  verifyLinuxHelper(undefined, "x64");
  verifyLinuxHelper(undefined, "arm64");
  console.log(JSON.stringify(pinned));
}
