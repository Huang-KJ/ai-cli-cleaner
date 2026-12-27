# Security policy

AI CLI Cleaner operates on local conversation data. Never include private conversations, indexes, account data, full personal paths, credentials, or unredacted logs in a report.

## Report a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/Huang-KJ/ai-cli-cleaner/security/advisories/new) to submit a report to the maintainers. You can also open **Security → Advisories → Report a vulnerability** in the repository.

If that route is unavailable, ask the maintainer for a restricted channel before sharing vulnerability details. Do not post exploitable details or sensitive data in public Issues.

A useful report includes the affected release, operating system (macOS version, or Linux distribution and kernel version), architecture, Node.js version, synthetic reproduction steps, expected and actual behavior, and minimal redacted output. Maintainers should establish impact and reproduction conditions before sharing remediation status under the agreed disclosure scope.

For data-operation refusals or compatibility problems, preserve original data and follow [recovery guidance](docs/recovery.md). General issues must still omit real conversation content.

## Supported scope and retained data

This is beta software. Supported formats, validation cases, and limits are documented in [compatibility](docs/compatibility.md); there is no security-support commitment for other versions.

Cleanup and recovery data remain local. Operation journals contain paths and IDs, use `0700`/`0600` permissions, and are not uploaded automatically. Trash, backups, and preflight copies may retain sensitive data. Moving data to Trash is not secure erasure. Doctor JSON omits raw HOME values and process command lines; recovery inspection can contain full paths.

`ai-cleaner update` is an explicit, read-only request for the npm registry's `latest` version. It sends no credentials, reads no agent conversations, never runs during cleanup, and installs nothing; updates are installed with npm. Release checksums detect byte mismatches but do not provide independent author authentication.

## Dependency policy

The CLI requires patched [Node.js LTS versions](docs/compatibility.md#runtime-and-architecture) before processing agent data, reading recovery records, or querying the registry. If your installation predates these requirements, check the active runtime with `node --version` and update it before running the cleaner.

Review dependency alerts alongside the lockfile audit; an empty alert list does not replace release checks.

`scripts/audit-dependencies.cjs` has no advisory exceptions. Any high/critical advisory, invalid report, or failed audit blocks the check. The [dependency workflow](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/.github/workflows/dependency-audit.yml) runs scheduled and manual checks. Consult its results for the revision under review. A passing audit does not establish that the project or its dependencies are vulnerability-free.

The macOS release bundles the native Trash binary, its complete MIT license, and [provenance](vendor/provenance.json). `lib/native-helper.cjs` verifies the pinned local artifact before use. Ordinary `npm audit` does not cover that binary and cannot replace native-source or security review. The weekly dependency workflow checks pinned upstream source and hashes; maintainers must also review current upstream security notices, release notes, and version differences. Native updates require Trash and release-package validation as described in [development](CONTRIBUTING.md).

The release also includes the project-owned macOS claim helper, its [source](native/claims.m), and [provenance](vendor/claims-provenance.json). `lib/claim-helper.cjs` verifies the pinned executable and source before use. It moves approved objects into private recovery storage with descriptor-relative operations before Trash or private-copy metadata mutation. This boundary assumes an attacker can modify provider storage but cannot modify the cleaner's private `0700` recovery storage or installed code; it does not isolate arbitrary malicious code running as the same user.

On Linux, the project-owned helper (`vendor/linux-helper-x64` and `vendor/linux-helper-arm64`, built from [native/linux-helper](native/linux-helper) with the Go standard library only) provides the same claim boundary and moves items to the FreeDesktop.org Trash. It is a statically linked executable built reproducibly; its source hash, binary hashes, and Go version are in [provenance](vendor/linux-helper-provenance.json), and `lib/linux-helper.cjs` verifies them before every use. Linux process and open-file checks read `/proc` and cover only processes the current user can read, so processes of other users and non-dumpable processes cannot be checked for open files. Ordinary `npm audit` does not cover the helper binaries.
