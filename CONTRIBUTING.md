# Contributing

Read the [compatibility guide](docs/compatibility.md) and [security policy](SECURITY.md) before changing data operations.

## Report an issue

Use [GitHub Issues](https://github.com/Huang-KJ/ai-cli-cleaner/issues) and the relevant template for reproducible bugs or feature requests. Include the CLI and agent versions, a minimal command sequence, expected and actual behavior, and redacted output.

Use synthetic examples. Do not attach real conversations, raw databases, complete logs, full personal paths, account identifiers, or secrets. Report vulnerabilities according to [SECURITY.md](SECURITY.md), rather than disclosing exploitable details in a general issue.

## Develop a change

Work from a repository checkout or source archive. The release tarball contains compiled code, documentation, bundled runtime dependencies, and native provenance rather than the development tree. Use a Node.js version supported by `package.json`; development uses npm 12, pinned through `packageManager`, and the [installation guide](docs/installation.md#requirements) includes the pinned npm bootstrap.

```bash
npm ci
npm run check
node scripts/audit-dependencies.cjs
node lib/native-helper.cjs
node lib/claim-helper.cjs
node lib/linux-helper.cjs
```

`npm run check` runs type checking and the complete test suite, including a build. Start with relevant behavior tests while editing, then complete the full check before delivery or packaging. Use synthetic fixtures for ownership, concurrent changes, unknown schemas, partial moves, and recovery records. Never use real conversations, accounts, or user databases as fixtures.

CLI tests share output collectors and dependency defaults in `tests/helpers/cli.ts`. Unexpected scans, conversation discovery/deletion, agent shutdown, diagnostics, recovery, and update calls throw by default; the stopped-agent check passes unless a case overrides it. Override only the dependencies a case needs, and retain explicit assertions for confirmation, process guards, and output channels.

Run the built CLI from the checkout with `node dist/index.js --help`. Use `npm run build` when you only need to rebuild. Development setup does not install a global command. `npm install --global .` can link a command to the checkout; retain the checkout and rebuild after source changes.

When contributing through GitHub, create a focused branch from `main` in a checkout or fork you can access. Open a pull request with the problem, resulting behavior, compatibility implications, and actual validation results. Run `npm run check` and the dependency audit before requesting review; use the upstream acceptance tests when a changed format or data flow needs them.

Keep changes focused on a concrete problem and preserve ownership, path, index, process, and recovery checks. Destructive tests must use synthetic fixtures and the isolated fixture sink. Never derive fixtures from private conversations or personal databases. Keep private test reports and unredacted logs out of Git.

For Codex layout changes, update the file definitions in `src/conversations/codex-paths.ts`. Discovery, file enumeration, and temporary copy mapping share that list. Review memory opt-in, bulk rewrite targets, and database schemas separately. Keep physical path checks in `storage-paths.ts` independent of provider inventory and ownership decisions.

JSONL preflight checks each parsed row while streaming. Inspectors can collect IDs in memory. Defer any writes until validation succeeds, since a later structural error takes precedence over an earlier ID error. Keep the separate inventory checks around moves and writes.

## Test data and Trash

Ordinary tests use isolated fixtures. Vitest creates a private fixture sink under the OS temporary directory and, after all test files finish, verifies its path and filesystem identity before moving only that sink to the system Trash (macOS Trash, or the FreeDesktop.org Trash on Linux) with the verified native helper. If validation or Trash cleanup fails, the test run fails and reports the path to inspect. Never use a real data root as a fixture sink.

To manage a sink yourself, set `AI_CLEANER_FIXTURE_TRASH` to an existing physical directory directly inside the OS temporary directory whose name starts with `ai-cleaner-fixture-trash-`. Vitest validates and uses that directory but leaves it untouched; the caller owns its cleanup. A forced `SIGKILL` can prevent global teardown and leave an automatically created `ai-cleaner-fixture-trash-*` directory in the temporary directory.

```bash
npm run verify:trash -- --run
```

Without `--run`, this command exits with status 2 before loading or rebuilding `dist`. With `--run`, it moves the previous build to Trash if present, builds the CLI, and exercises the native helper using synthetic files. It needs access to the system Trash. The four cases cover literal paths, duplicate names, committed SQLite WAL data and rollback when a group member disappears after its identity was recorded. The last case must restore the first file with its original identity and contents.

For cross-volume validation, use disposable volumes with synthetic homes. Keep a control case with all data and recovery storage on one volume. Put one later cleanup target on a second volume, then repeat with a mount below a whole-directory target. Both preview and execution must refuse the incompatible plan before the first move. On Linux include a bind mount of the same device. Separately, put only the private temporary root on the second volume and verify successful index cleanup, the journal's source-to-slot mappings and manual restoration. Check the original device, inode and content of moved files. For a restored SQLite backup, verify the manifest, committed rows and integrity. See [recovery across filesystems](docs/recovery.md#recovery-across-filesystems).

On Linux, the open-file tests read the test process's own `/proc` entries and check a hard link before and after closing a real file descriptor. The claim tests cover successful Trash movement and recovery from a refused move. For native builds, the builder and verifier both use `linuxHelperSources` in `lib/linux-helper.cjs` to enumerate and hash Go sources. After a reproducibility check, compare both executables, the provenance file and the verifier with their originals.

## Runtime matrix

The [CI configuration](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/.github/workflows/ci.yml) defines fifteen runtime checks covering the engines minimums and Node.js 22, 24, and 26 lines on macOS 26 and Ubuntu 24.04, plus Node.js 24 on macOS 26 Intel, Ubuntu 24.04 arm64, and Ubuntu 22.04. A separate [Linux helper workflow](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/.github/workflows/linux-helper.yml) runs `go vet` and `go test`, then rebuilds the helper and compares it with the committed artifacts. Both workflows run on pushes to `main`, pull requests, and manual `workflow_dispatch` requests. The release workflow calls both on `v*` tags and waits for both to succeed before creating a Draft. Feature and Dependabot branches use the pull-request run without a duplicate push run.

To run one configuration locally, select a supported Node.js version and npm 12.2.3, then run `npm ci` and `npm run check`. A local pass does not replace the full matrix. Verify the exact code, OS, runtime, architecture, and result for each run; a workflow definition alone is not execution evidence.

### Local validation baseline

The 2026/12/27 pre-release checks used Node.js 22.24.0, 24.24.0 and 26.15.1 with npm 12.2.3 and SQLite 3.54.1. The results below cover the cleanup implementation before the release metadata and documentation update. Consult [GitHub Actions](https://github.com/Huang-KJ/ai-cli-cleaner/actions/workflows/ci.yml) for the exact commit being released.

| Environment | Test files | Passed per runtime | Platform skips |
|---|---:|---:|---:|
| macOS 27.3.1 arm64 | 82 | 1,612 | 5 |
| Ubuntu 24.04.5 x64 under emulation | 82 | 1,608 | 8 |
| Debian Linux arm64 in a virtual machine | 82 | 1,608 | 8 |

The same checks passed on Ubuntu 22.04.5 x64 with Node.js 24.24.0. The Ubuntu 24.04.5 builds and the macOS build produced identical package archives. The Linux helper passed `go vet` and `go test` with Go 1.27.5. Both Linux binaries matched the shipped artifacts after rebuilding.

The cross-volume checks used disposable APFS volumes on macOS and two ext4 disks on Linux. Both Linux architectures completed 19 filesystem cases and five checks spanning an orderly shutdown and restart. These included a refused Trash move, recovery from private storage, backup verification and manual SQLite restoration. On macOS the journals and restored database were checked again after remounting both test volumes read-only. These checks do not establish recovery after sudden power loss.

### Earlier validation snapshots

The 2026/12/26 checks used synthetic fixtures, SQLite 3.54.1 and npm 12.2.3. The first three rows ran 78 test files. The picker changes added an operation-receipt suite, bringing the total to 79 files. All runs included offline archive installation. Skips are platform-specific.

| Source and environment | Node.js | Passed | Skipped |
|---|---|---:|---:|
| Before the changes, `9359452`, macOS 27.3.1 arm64 | 24.24.0 | 1,219 | 5 |
| Before the picker changes, macOS 27.3.1 arm64 | 22.24.0, 24.24.0, 26.15.1 | 1,386 each | 5 each |
| Before the picker changes, Ubuntu 24.04.5 arm64, kernel 6.12.28 | 22.24.0, 24.24.0, 26.15.1 | 1,382 each | 8 each |
| Updated picker, macOS 27.3.1 arm64 | 22.24.0, 24.24.0, 26.15.1 | 1,448 each | 5 each |
| Updated picker, Ubuntu 24.04.5 arm64, kernel 6.18.60 | 22.24.0, 24.24.0, 26.15.1 | 1,444 each | 8 each |
| Storage and CLI refactor, macOS 27.3.1 arm64 | 22.24.0, 24.24.0, 26.15.1 | 1,519 each | 5 each |
| Storage and CLI refactor, Ubuntu 24.04.5 arm64, kernel 6.18.60 | 22.24.0, 24.24.0, 26.15.1 | 1,515 each | 8 each |

The refactor started from the updated picker working tree. A separate macOS run with Node.js 24.24.0 reproduced its 1,448 passes and 5 platform skips before editing. Each refactored Linux run installed the macOS-built archive offline in a disposable guest. All 17 diagnostic checks passed. Cancelling the Grok prompt left all 48 fixtures and no journal. After confirmation the retained 47 conversations, settings and memory were byte-identical, and the selected file matched the Trash copy. A second case removed two OpenCode sessions while retaining the credential row, a matching backup in Trash and a successful journal. The [upstream CLI cases](docs/compatibility.md#agent-validation-cases) use a separate loopback-only check on Node.js 24.24.0.

In the updated Linux runs, each Node.js version exercised a 40×12 pseudo-terminal preview and a 72×18 confirmed deletion as an unprivileged user in a disposable VM. One of 48 synthetic Grok records was selected. The other 47 remained, the memory file was unchanged, the Trash copy matched the selected bytes, and the receipt, operation list and inspection identified the same successful operation. The claim was marked `trashed` with no uncertain paths.

Before the picker changes, the macOS-built archive installed offline with npm 10.9.9, 11.21.3 and 12.2.3 in isolated prefixes. On Linux each Node.js line passed all 17 `doctor --all` checks across six providers. A synthetic Grok bulk preview found one item. Cleanup moved that item to Trash, preserved the memory file and recorded one claim in the `trashed` state with no uncertain paths. On the minimal Ubuntu image, [Node.js 26 needed libatomic](docs/installation.md#requirements) in the system library search path.

That earlier Linux run on Node.js 24.24.0 also passed the four `verify:trash` cases, three long-name moves with inode, content and Trash metadata checks, and the [upstream cases](docs/compatibility.md#agent-validation-cases) for Codex, Copilot and OpenCode. With Go 1.27.5, `go vet ./...` and `go test -count=1 ./...` passed in `native/linux-helper`. Both rebuilt Linux architectures matched the committed executables byte for byte. Only arm64 ran natively.

### Reproduce the storage and startup checks

Use two trusted local builds with the same Node.js version and lockfile dependencies. The reference is the historical picker snapshot above. Its 48 compiled files matched the archive with SHA-256 `2a731db1e1f959abf580ede0a738901a4e61c2a1fa5b05012da815d3d0a66961`. Both historical builds report `0.1.0-beta.13`. For an archive, point the command at the extracted package directory containing `dist/`, `lib/`, `vendor/` and the bundled dependencies.

```bash
node scripts/measure-storage.mjs rows ../reference .
node scripts/measure-storage.mjs copilot ../reference .
```

The measurement script `scripts/measure-storage.mjs` alternates the order for five trials per build, with a fresh process for each trial. The rows case runs in memory. It times the two snapshots and the deletion of every fourth row out of 8,000, with 2,052 ASCII characters and a 128-byte BLOB per row. It verifies 6,000 retained rows. The Copilot case creates a temporary home, two sessions, 1,000 messages and 1,000 child rows. It times a one-session preview after discovery, checks the source bytes and moves synthetic copies and the temporary home to system Trash. This case needs access to Trash.

| macOS arm64, Node.js 24.24.0 | Reference median (range) | Updated median (range) |
|---|---:|---:|
| SQLite check and deletion, ms | 114.00 (113.88–114.46) | 37.61 (37.10–38.21) |
| SQLite process peak, KiB | 324,400 (324,256–324,480) | 170,928 (170,736–170,976) |
| Copilot preview, ms | 180.78 (179.44–182.04) | 58.19 (58.04–69.38) |

[Peak resident memory](https://nodejs.org/api/process.html#processresourceusage) covers the entire process, including fixture creation. Snapshots still store and sort the retained rows. Timings depend on the data, file system and Trash implementation. These observations apply to these fixtures only.

To count distinct file URLs resolved for help, run this probe from each build root. The [Node.js module hook](https://nodejs.org/api/module.html#moduleregisterhooksoptions) counted 59 in the reference and 29 after loading prompts on demand. The command prints the count on standard error. Use a separate wall-clock measurement for startup time.

```bash
node --input-type=module -e '
import { registerHooks } from "node:module";
const files = new Set();
registerHooks({ resolve(name, context, next) {
  const result = next(name, context);
  if (result.url.startsWith("file:")) files.add(result.url);
  return result;
}});
process.argv = [process.execPath, "dist/index.js", "--help"];
await import("./dist/index.js");
console.error(files.size);
'
```

### Reproduce the picker checks

The pre-picker reference is the local 2026/12/26 build with SHA-256 `af4209edd7b90f59857b3ad1a0e838237831bc045a33a956f3841f7fdc8f67ec`. Both historical snapshots have version `0.1.0-beta.13`. Identify local builds by content when comparing them. The reference was checked again on Node.js 24.24.0 and macOS before editing.

Use a private synthetic home. Give Grok 48 distinct `.grok/sessions/local/thread-NN/summary.json` files numbered 01 through 48, with matching `info.id` fields and timestamps in descending order. For row 26 use the following input.

```json
{"info":{"id":"thread-26","cwd":"/work/spatial-lab/metro/內湖"},"title":"Urban migration · 內湖專案","updated_at":"2026-12-22T04:55:00.000Z"}
```

With no other matches for `內湖`, run `node dist/index.js conversations -t grok --dry-run --timezone Asia/Taipei` in that environment. Type `/內湖`, press Enter, Space and Enter. Expect `Selected: thread-26` and exactly one successful preview. The same task required 25 Down or 23 Up presses before marking and submitting in the reference build. The new flow uses one query, independent of row position. The comparison measures navigation, excluding text input method costs.

Check the focused checkbox, ID, workspace and exit hint at 48×12 with `NO_COLOR=1`, then at 80×24 with color. With identical titles in different workspaces, redirect stdout and verify both workspaces and keys on stderr before cancelling. Check that cancellation leaves no journal. For a real Trash test, use a disposable account or isolated VM. Overriding `HOME` alone does not isolate system Trash.

Run `npm test -- tests/conversation-prompts.test.ts tests/operation-receipt.test.ts` for viewport, keyboard, paste, filtering, confirmation and receipt regressions. The navigation test checks how many rows are formatted, without a timing threshold. For a local comparison, provide two trusted build roots, each with its own `dist/` and runtime dependencies.

```bash
NO_COLOR=1 node scripts/measure-picker.mjs /path/to/reference-root .
```

On macOS 27.3.1 arm64 and Node.js 24.24.0, five alternating runs measured medians of 411.88 ms before and 4.02 ms after for 20 Down presses over 5,000 synthetic rows. The harness uses an 80×24 in-memory stream, warms both implementations and checks that both submit the same ID. It excludes discovery, terminal rendering and human input time. This measurement describes this fixture and machine only.

### Reproduce the Codex list check

The resource tests cover large unused SQLite integers, bounded metadata reads and ordered batches of up to 64 concurrent artifact checks. Run `npm test -- tests/security-resources.test.ts` to exercise them. For an optional peak-memory comparison, create a new, private synthetic home on Linux and use the following schema in its `.codex/state_5.sqlite`. The generated column stresses the list query without storing 64 MiB of payloads on disk.

```sql
CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, title TEXT,
  extras BLOB GENERATED ALWAYS AS (zeroblob(262144)) VIRTUAL);
WITH RECURSIVE series(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM series WHERE i<256)
INSERT INTO threads(id, rollout_path, title)
SELECT 'test-'||i, NULL, 'Synthetic '||i FROM series;
```

From each built checkout, use the same synthetic home and Node.js version. Set `FIXTURE_HOME` to the absolute fixture path. Run each sample in a fresh process, alternate the two builds and compare the median of three runs. The inventory must contain 256 enabled entries, no warnings and the same digest in every sample. Private database copies move to the test user's Trash.

In the Linux environment above, [Node's peak resident set size](https://nodejs.org/docs/latest-v24.x/api/process.html#processresourceusage) in KiB was 152184, 152332 and 152400 for `9359452`, and 91720, 80300 and 80456 for the updated code. The median changed from 156.0 MB to 82.4 MB. All six inventories had identical SHA-256 digests. These figures describe this synthetic workload with an unused large column. Other schemas and memory allocators can yield different results.

```bash
node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { discoverConversations } from './dist/conversations/discover.js';
const home = process.env.FIXTURE_HOME;
assert(home && isAbsolute(home));
const result = await discoverConversations(['codex'], { home });
assert.deepEqual(result.warnings, []);
assert.equal(result.conversations.length, 256);
assert(result.conversations.every(row => !row.disabledReason && row.title === 'Synthetic ' + row.id.slice(5)));
const digest = createHash('sha256').update(JSON.stringify(result)).digest('hex');
console.log(process.resourceUsage().maxRSS, result.conversations.length, digest);
NODE
```

## Real upstream CLI validation

```bash
npm run build
node scripts/verify-upstream.mjs
node scripts/verify-upstream.mjs --run --provider=codex,copilot,grok
```

Without `--run`, the script displays usage even before a build. On macOS, `--run` selects the installed Codex, Copilot, and Grok CLIs by default. Antigravity and OpenCode need explicit selection. On Linux, run as an unprivileged user and select one or more of Codex, Copilot, and OpenCode explicitly. For example, after building:

```bash
node scripts/verify-upstream.mjs --run --provider=codex,copilot,opencode --opencode-bin=/absolute/path/to/opencode
```

Use trusted installed binaries on an absolute PATH outside the checkout. OpenCode needs its own absolute path on either platform. The verifier does not install or upgrade agents. Use an isolated environment with loopback enabled and external connectivity disabled. A minimal Linux image needs a system CA bundle even for Copilot's local HTTP mock. The verifier denies Copilot shell and file-write tools using [GitHub's tool permission flags](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/allowing-tools).

Each case creates conversations in new isolated data roots using a local mock model or OpenCode's `noReply` API. It checks discovery, selected deletion, upstream rereading, and manual restoration after backup inspection. These tests do not use existing accounts or real conversations and do not validate cloud models or desktop GUIs. Test-only restoration does not add automatic recovery to the product.

### Antigravity CLI 1.3.5

On macOS, run `node scripts/verify-upstream.mjs --run --provider=antigravity` with the matching executable available as `agy` on PATH. The verifier checks the extracted executable against the SHA-256 for the architecture of the running Node.js process. A wrapper, a binary for another architecture or an unrecognized build is refused before execution. The version string alone is insufficient.

The [Google release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.3.5) provides separate macOS archives. The first digest in each pair covers the archive. The second covers the extracted executable.

```text
arm64
60b46713d0e7217b796560ffc1c3c569f4e0b3357076ee6b60d464832d6d4105  agy_cli_mac_arm64.tar.gz
ebd71c4db14f79fca3fd0160332a38d9037146737422dcfc1f1d21ba01a13fff  antigravity

x64
c867ca21c9d90a4e67ce8200bd4471ad3df3df2f9481005804263732da991bbc  agy_cli_mac_x64.tar.gz
cf09a8a34554d3c6d4d950362596acbdef8cd98af8c75b3d4a6def50c1a560a7  antigravity
```

On 2026/12/27 both archives matched the [release metadata](https://api.github.com/repos/google-antigravity/antigravity-cli/releases/tags/1.3.5) and the [historical Homebrew cask](https://github.com/Homebrew/homebrew-cask/blob/760f768dcc3bf61edea3673df35fb50ec577ed92/Casks/a/antigravity-cli.rb) for build `6164039479459840`. Both executables passed strict Apple code signature verification for Google LLC (team `EQHXZ8M8AV`, identifier `cli`). Only the arm64 executable ran in this check. Before changing either pin, independently verify the archive, architecture, signature and authentication isolation.

The case uses the official Gemini provider configuration, a fabricated API key, and a loopback model endpoint. The mock rejects requests carrying an authorization header or a different API key. Keep external networking and access to personal keychains disabled during verification. A proxy rejection alone cannot guarantee isolation. The case checks selected-deletion refusal, bulk movement, and manual Trash restoration after per-file hash verification. It does not rewrite protobuf summaries or create index-rewrite backups. Upstream may return `SUCCESS` for a nonexistent ID while creating another conversation, so verification must also check IDs, warnings, and whether the original synthetic content reached model context.

## Data-operation boundaries

Confirmation prompts, process guards, and ownership/index checks have distinct responsibilities. A new deletion entry point must use the runtime guards, operation journal, and Trash wrapper. A confirmation prompt alone is insufficient. Deletion requires stopped agents; only read-only dry runs may proceed while agents run, and their metadata plans cannot create backups or write. Open databases and SQLite sidecars must never bypass file or index checks.

Memory preservation is the default in both public commands and core APIs. Only explicit `includeMemories: true` may include supported memory stores or selected memory records. Keep discovery, preview, confirmation, movement, metadata changes, and completion checks aligned with that policy; `--all`, `--yes`, and `--force-stop` must not opt in. For mixed directory trees such as Claude projects, preserve memory children without moving their parent, and revalidate preserved boundaries before every move. Use synthetic fixtures to verify byte-for-byte retention and opt-in deletion.

Codex's dated workspace scope is limited to valid calendar-date directories named `YYYY-MM-DD` directly inside the current user's `~/Documents/Codex`. Preserve the root, ordinary named projects, and date-named files; refuse symbolic-link or redirected roots. Keep this scope out of selected deletion, and retain plan snapshots, open-file checks, revalidation before movement, the journal, and Trash handling. Use synthetic homes for date validity, retained siblings, and concurrent-change fixtures.

Keep journal directory/file permissions at `0700`/`0600` and stop operations when journal writes fail. Read-only diagnostics must not read conversations or execute agent binaries; doctor JSON must omit raw HOME values and process command lines. Refuse unknown formats until source evidence and synthetic fixtures establish support.

English is the default for user-facing output and repository documentation. Keep JSON keys, command names, operation kinds, IDs, data formats, and on-disk metadata stable when changing presentation. Code comments remain concise Traditional Chinese under the project contribution instructions.

### Shared implementation rules

`src/cleaners/roots.ts` defines the ordered provider IDs, ownership roots, environment checks and diagnostic locations. Manifests in `src/cleaners/manifests.ts` separately specify what may move. A valid ownership root alone never authorizes moving its contents.

`src/conversations/opencode.ts` shares schema, deletion order, event checks and transaction handling with bulk cleanup in `src/conversations/opencode-bulk.ts`. Selected deletion needs parent links. Bulk cleanup also supports older tables without those links and must distinguish shared events and permanent account data. Keep the preflight, movement and completion checks.

SQLite snapshots in `src/conversations/sqlite.ts` compare typed rows with multiplicity. When testing new schemas, include unrelated rows, foreign keys, triggers, BLOBs, integer limits and malformed text. The Copilot ownership check in `src/conversations/delete-copilot.ts` indexes candidate parents by the first column and checks every key component before accepting a match. Direct session ownership takes precedence. Metadata plans in `src/conversations/metadata-plan.ts` reject overlapping backup and execution steps on the same plan. A second sequential preparation must still validate the original inventory.

`src/conversations/codex-inventory.ts` defines supported Codex SQLite tables, ID columns, required columns, and host rules for discovery, validation, deletion, and recovery guards. Keep these consumers aligned. Preserve explicit handling for spawn edges with two thread IDs and migration records linked through a selected thread's rollout path. Local and remote rows must remain isolated, including App tables where the host column is optional.

`src/conversations/metadata-jsonl.ts` provides strict validation and filtered rewrites for Codex and Antigravity mutation paths. Parse every nonempty row before writing; preserve retained row text and leave the file untouched when no row is removed. Use the existing atomic rewrite and change notification hooks. Discovery may tolerate damaged data to display a disabled conversation; mutation must still reject it.

`src/fs/paths.ts` shares SQLite base/sidecar matching and filesystem traversal. Keep sidecar matching limited to supported suffixes and cleanup groups scoped by provider and database. Size estimates may treat disappearing paths as zero, but snapshots must reject disappearing children and retain deterministic fingerprints. Neither mode follows symbolic links. Sharing traversal or schema rules must preserve the separate ownership, preflight, backup, transaction, and completion checks around mutations.

## Dependencies and native artifacts

The 2026/12/26 toolchain review keeps the runtime bundle on Commander 15.1.0 and `@inquirer/core` 12.1.2. The picker uses `fast-string-width` 3.0.2 directly for terminal columns. This package was already bundled through Inquirer. Keep it declared and bundled explicitly so layout does not depend on npm hoisting. The [Inquirer change log](https://github.com/SBoudrias/Inquirer.js/blob/main/packages/core/CHANGELOG.md) records major API changes and a 14.1.0 release on 2026/12/25. Recheck keyboard handling, EOF and prompt layout before changing major versions. The lockfile uses [TypeScript 7.1.2](https://github.com/microsoft/TypeScript/releases/tag/v7.1.2), `@types/node` 22.20.8 and [Vitest 5.1.2](https://github.com/vitest-dev/vitest/releases/tag/v5.1.2). Keep the [Node.js runtime floor](docs/compatibility.md#runtime-and-architecture) and the [CI matrix](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/.github/workflows/ci.yml) aligned.

The source and test builds now check [indexed access](https://www.typescriptlang.org/tsconfig/noUncheckedIndexedAccess.html), [return paths](https://www.typescriptlang.org/tsconfig/noImplicitReturns.html) and [switch fallthrough](https://www.typescriptlang.org/tsconfig/noFallthroughCasesInSwitch.html) in the shared TypeScript configuration. The 2026/12/26 refactor raises the TypeScript [target to ES2024](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-7.html) for native `Map.groupBy`. Compiling the unchanged reference at both targets produced identical JavaScript. All three supported Node.js floors passed with [`node:sqlite`](https://nodejs.org/api/sqlite.html) and bundled SQLite 3.54.1. [SQLite 3.55.0](https://www.sqlite.org/releaselog/3_55_0.html) is available upstream. Verify the engine using `node -p process.versions.sqlite`. Updating a standalone SQLite executable does not update Node.js. Review the [engine security notices](https://www.sqlite.org/cves.html) separately from npm.

[Go 1.27.5](https://go.dev/doc/devel/release#go1.27.0) remains the Linux build baseline. The [macOS Trash 3.1.0 changes](https://github.com/sindresorhus/macos-trash/compare/v3.0.0...v3.1.0) concern argument handling. The cleaner supplies absolute paths and uses no interactive or empty-Trash options, so the verified 3.0.0 binary remains pinned. The [public repository advisory feed](https://api.github.com/repos/sindresorhus/macos-trash/security-advisories) returned no published advisories on 2026/12/26. Recheck it independently of the npm audit.

Follow [SECURITY.md](SECURITY.md) for audit policy and reporting.

The project-owned macOS claim helper is built from `native/claims.m`. After changing its source, run `npm run native:build` on macOS to rebuild the bundled Intel/Apple Silicon universal executable and update its pinned source and binary hashes. `node lib/claim-helper.cjs` verifies both hashes without executing the helper. Keep the source, executable, provenance, and verifier in the release; users do not need a compiler. Validate descriptor-relative claims, refusal and rollback, private-copy publication, the Trash boundary, and offline package installation after any native change.

In the 2026/12/26 check, two isolated builds of the unchanged macOS source with Apple Clang 21.0.0 and SDK 27.3 produced identical executables. Their SHA-256 differed from the pinned file. `otool -arch arm64 -l vendor/macos-claims` showed SDK 26.5 and linker 1267.0 in the shipped file and linker 27200.0 in the local builds. Selecting SDK 26.5 alone did not reproduce the shipped binary. The pinned file passed verification and stayed in the package. The local build separately passed 132 fixture tests with 3 platform skips. On Linux, Go vet and all 23 tests passed, and both architectures, provenance and verifier matched after rebuilding.

The project-owned Linux helper is built from `native/linux-helper/` (Go, standard library only) into `vendor/linux-helper-x64` and `vendor/linux-helper-arm64`. A single executable provides the `claims` and `trash` subcommands; the Trash subcommand follows the FreeDesktop.org Trash specification. After changing the source, run `npm run native:build:linux` (`scripts/build-linux-helper.mjs`), which cross-compiles both architectures with `CGO_ENABLED=0`, `-trimpath`, and a pinned Go version, and checks that the output is reproducible. The Go version, source hash, and each binary's SHA-256 and size are recorded in [vendor/linux-helper-provenance.json](vendor/linux-helper-provenance.json) and pinned in `lib/linux-helper.cjs`, which verifies them before every use, as the claim helper does on macOS. Commit the rebuilt executables and provenance together with any source change. The Go unit tests run only on Linux: use `go test ./...` in `native/linux-helper`. Release packaging still runs on macOS and checks both Linux executables' hashes. Validate descriptor-relative claims, refusal and rollback, the Trash boundary, and offline package installation after any native change.

Keep `@types/node` on the oldest supported Node.js major, currently 22, so type checking does not encourage APIs unavailable to supported users. Dependabot skips major updates for this package while continuing to propose minor and patch updates. Revisit the rule when raising the runtime minimum; passing CI alone is not a reason to widen the type surface.

The macOS Trash helper is `vendor/macos-trash` version 3.0.0. Its pinned upstream commit and SHA-256 are in [vendor/provenance.json](vendor/provenance.json); its complete MIT license is [vendor/license](vendor/license). Review [upstream releases](https://github.com/sindresorhus/macos-trash/releases), source, compatibility, and security implications before replacing the pinned binary.

`node lib/native-helper.cjs` checks the local binary's hash, size, executable permission, and license without downloading or executing it. Add `--upstream` to verify the pinned official tag/commit, release asset/archive, and license hashes in memory and report the latest version. It does not execute unknown binaries or change files. Ordinary `npm audit` does not cover vendored binaries. Source/hash verification is not a current advisory audit: maintainers must also review upstream security notices, release notes, and source changes. Native updates require updated provenance, license and hashes, synthetic Trash tests, platform CI, and offline package validation.

The Dependabot configuration schedules weekly npm and GitHub Actions update proposals and waits seven days after a release before proposing it; security updates are not delayed. Apply the same cooldown to manual upgrades, especially for bundled runtime dependencies, and change only the intended lockfile entries. The dependency-audit workflow is configured for Mondays at 09:17 UTC+8 and manual dispatch. It audits the lockfile and verifies the native source using Linux, Node.js, and source files, without installing macOS runtime packages or running cleanup. Its GitHub token is restricted to the native-source API check; the product's public updater does not need credentials. Consult workflow results for the relevant revision; configuration alone is not a successful run. Updates require compatibility and package validation and are not merged or published automatically.

## Prepare a release

```bash
npm run release:pack
```

Packaging verifies the native artifacts (including both Linux helper hashes) and dependency audit first, then runs the complete check and writes the versioned archive and `release/SHA256SUMS`. Package contract tests inspect bundled dependency versions and native files, install the actual archive globally with an empty npm cache in offline mode, and run non-destructive commands. See [releasing](docs/releasing.md) for version, tag, publication review, and Draft channel checks.

Pushing a `v*` tag publishes the release: the workflow packages it into a Draft, publishes the same archive to npm under `latest` through trusted publishing, and then publishes the Draft. Versions with a SemVer prerelease identifier are marked as GitHub prereleases. Pushing a release tag or changing repository visibility requires the maintainer's explicit authorization.
