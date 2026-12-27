# Installation and updates

For the usual npm installation, start with [README](../README.md#install). This guide covers prerequisites, source and archive installations, update channels, and removal. The executable is named `ai-cleaner`.

## Requirements

| Component | Requirement |
|---|---|
| Operating system | macOS 26 or later, or Linux with kernel 4.18 or later and procfs mounted at `/proc` |
| Processor | x64 or arm64 (Intel or Apple Silicon on macOS) |
| Node.js | `^22.24.0`, `^24.24.0`, or `^26.15.1` |
| npm | 10, 11, or 12 for installation (the npm bundled with supported Node.js works); development and CI pin 12.2.3 |
| System tools | macOS: executable `/bin/ps` and `/usr/sbin/lsof`. Linux: none; `lsof`, `gio`, and `trash-cli` are not needed |

Install compatible Node.js and npm versions separately, then check them before installing the CLI. On Linux, the official Node.js builds for supported architectures require glibc 2.28 or later and libstdc++ with `GLIBCXX_3.4.25` or later. [Official Node.js 26 binaries](https://github.com/nodejs/node/blob/v26.15.1/BUILDING.md#official-binary-platforms-and-toolchains) also require the `libatomic` runtime. On a minimal image, an error about `libatomic.so.1` at `node --version` means Node.js cannot start. Include your distribution's runtime package (`libatomic1` on Ubuntu 24.04) in the image before installing the CLI. Use a standard library search path so programs started with a clean environment can also launch Node.js. The bundled Linux helper is statically linked. WSL 2 follows the Linux requirements. WSL 1 is refused because its kernel is older than the minimum.

```bash
node --version
npm --version
```

Use a [supported Node.js version](compatibility.md#runtime-and-architecture) even if npm allowed an older installation. The CLI checks the active runtime before `clean`, `conversations`, `recovery`, and `update`. If it refuses to run, switch Node.js versions and rerun `ai-cleaner doctor --all`. Help, version output, and diagnostics remain available when the runtime can load the CLI. On an unsupported operating system with a supported Node.js version, read-only recovery remains available. Cleanup and conversation selection stop before reading conversations or stopping agents.

<a id="install-from-npm"></a>
<a id="update-an-npm-installation"></a>

## npm installation and updates

The package includes compiled code, bundled runtime dependencies and native helpers. You can install it without a compiler. The `latest` tag can point to a beta. To pin a release, replace `@latest` with the exact version, such as `@0.1.0-beta.16`. The `--engine-strict` flag rejects unsupported Node.js or npm versions.

```bash
npm install --global --engine-strict ai-cli-cleaner@latest
```

Rerun the install command to update, then run `ai-cleaner --version` and `ai-cleaner doctor --all`. If npm reports a global-prefix permission error, use a Node installation or user-owned prefix with appropriate permissions. Do not run cleanup as an administrator. Continue with the [quick start](../README.md#quick-start) and [recovery guidance](recovery.md).

## Install from source

A source checkout includes the development tools. First obtain it:

```bash
git clone https://github.com/Huang-KJ/ai-cli-cleaner.git
cd ai-cli-cleaner
```

If your supported Node.js installation has an older npm, optionally bootstrap pinned npm 12.2.3 **before** installing dependencies. This downloads and verifies the archive's SHA-512. Choose a new absolute destination that does not exist:

```bash
npm_runtime="$PWD/../ai-cleaner-npm-12.2.3"
node scripts/bootstrap-npm.cjs "$npm_runtime"
export PATH="$npm_runtime/node_modules/.bin:$PATH"
npm --version
```

The PATH change applies to the current shell; this optional tooling directory is separate from the CLI runtime. With npm 12 available, install locked dependencies, build, and install the command:

```bash
npm ci
npm run build
npm install --global .
ai-cleaner --version
ai-cleaner doctor --all
```

Network access is needed unless dependencies are cached. A global local-directory installation may link to the checkout, so retain its directory and built files. To avoid a global installation, replace `ai-cleaner` with `node dist/index.js` after building. `npm run check` runs full validation; a build or local installation alone does not replace it. npm also runs that check through `prepack` when packing the project.

Update a source installation by updating the checkout, reinstalling locked dependencies, and rebuilding:

```bash
git pull --ff-only
npm ci
npm run build
npm install --global .
ai-cleaner --version
```

Review upstream changes before updating a checkout with your own modifications. `ai-cleaner update` also works in a checkout or linked installation. It only queries the registry. Use the source workflow above to update the checkout.

## Install a release archive

Download the versioned `.tgz` archive and `SHA256SUMS` from the same [GitHub release](https://github.com/Huang-KJ/ai-cli-cleaner/releases) into an empty directory. Use the package attachment, not GitHub’s automatic source archive. Run the following commands from that directory. Change `version` if you chose a different release.

```bash
version=0.1.0-beta.16
archive="ai-cli-cleaner-${version}.tgz"
actual=$(shasum -a 256 "$archive") &&
  test "$actual" = "$(cat SHA256SUMS)" &&
  npm install --global --engine-strict --ignore-scripts --no-audit --no-fund "./$archive" &&
  ai-cleaner --version
```

On Linux, you can replace `shasum -a 256` with `sha256sum`. The comparison checks both the digest and the filename. If they differ, installation stops before npm runs. If no version appears, check the two downloaded files before continuing. Run `ai-cleaner doctor --all` after installation.

The checksum detects a mismatch with the release file. Independent verification of authorship requires a separate trust source. The package includes runtime dependencies, native helpers, their source, Go tests and documentation. It excludes TypeScript sources, the Vitest suite and development dependencies. With Node.js and npm already installed, add `--offline` to install without a network connection.

To try the verified archive without changing your usual command or prefix, choose a new directory under a writable working directory. Run the executable by its explicit path. This isolates the installation only. The CLI still works with your account's local data and Trash.

```bash
version=0.1.0-beta.16
archive="ai-cli-cleaner-${version}.tgz"
actual=$(shasum -a 256 "$archive") &&
  test "$actual" = "$(cat SHA256SUMS)" &&
  npm install --offline --global --prefix "$PWD/cleaner-local" \
    --engine-strict --ignore-scripts --no-audit --no-fund "./$archive" &&
  ./cleaner-local/bin/ai-cleaner --version
```

For a direct HTTPS archive URL, npm 12 requires the additional `--allow-remote=all` option for that invocation. Downloading and checking the archive first makes the verification step explicit.

## Update checks

`ai-cleaner update` asks the npm registry for the `latest` version and, when it is newer, prints the command that installs it:

```bash
ai-cleaner update
npm install --global --engine-strict ai-cli-cleaner@latest
```

The check has a 30-second deadline and accepts up to 64 KiB of UTF-8 JSON. It sends no credentials, never runs during cleanup, and installs nothing itself. Source checkouts update through the source workflow above.

## Uninstall

```bash
npm uninstall --global ai-cli-cleaner
```

Uninstalling the command retains agent data, Trash items, operation journals, and recovery backups. Keep those copies while recovery is needed. If you dispose of a source checkout or optional npm tooling directory, move it to the system Trash after confirming that no linked command still depends on it.
