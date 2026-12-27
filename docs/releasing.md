# Releasing

Release artifacts contain the compiled CLI, bundled runtime dependencies, documentation, native helpers, and licenses. Source installation remains available independently of npm or GitHub release publication. Use a supported macOS/Node.js/npm environment from the [installation guide](installation.md).

## Version and channels

Keep `package.json` and the lockfile's root metadata at the same version. Tags use `v` followed by the exact SemVer, including any prerelease or build identifier. Packaging and the updater share validation in `lib/version.cjs`.

A SemVer prerelease produces a prerelease GitHub Draft; a stable version produces a stable Draft. npm dist-tags are separate: `publishConfig` selects the public npm registry, public access, and the `latest` tag, so every npm publication, prereleases included, becomes the default `npm install` version. The `beta` dist-tag is no longer updated.

## Verify and package

```bash
npm ci
npm run release:pack
```

`release:pack` validates release metadata, verifies native artifacts, audits dependencies, and runs the full type/build/test check before packing. A failed audit, invalid report, or high/critical advisory stops packaging. The command writes a versioned `.tgz` and `release/SHA256SUMS`; previous artifacts are moved to macOS Trash before replacement.

The packer and release jobs read regular files only. The archive limit is 64 MiB and the checksum file limit is 4 KiB. Keep both inside the physical `release/` directory. The checksum file must contain one lowercase SHA-256 digest, two spaces, the exact archive name and a final LF. The draft job checks this before calling GitHub. Each tool that uploads an archive also verifies the local bytes immediately before handing the path to `gh` or `npm`. These tools reopen the paths. Keep the workspace private and free of concurrent writers until the job finishes.

Inspect the package boundary from the repository root. Read the version from the package being released, then check that the digest and filename match before listing the archive.

```bash
version=$(node -p 'require("./package.json").version')
archive="ai-cli-cleaner-${version}.tgz"
(
  cd release &&
    actual=$(shasum -a 256 "$archive") &&
    test "$actual" = "$(cat SHA256SUMS)" &&
    tar -tzf "$archive"
)
```

The package allowlist and package-contract tests cover compiled files, bundled dependency versions, native artifacts, licenses, and documentation. They also install the actual archive globally with an empty npm cache in offline mode and run non-destructive commands. The archive excludes the Vitest suite, maintenance scripts, TypeScript sources, and development dependencies. It includes the native source and the Linux helper's Go tests for inspection.

`npm ci` follows the lockfile; bundled runtime dependencies preserve the verified versions in the release archive. Publish the verified archive rather than repacking a working directory. Any shipped-file change requires rebuilding and checking the archive again. Checksums establish byte integrity, not independent author authentication.

## Release workflow

Pushing a `v*` tag runs the [release workflow](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/.github/workflows/release.yml). Push the tag only after the complete [CI matrix](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/.github/workflows/ci.yml) passes for that commit, and after reviewing [compatibility](compatibility.md), [recovery](recovery.md), and the [security policy](../SECURITY.md).

Push one release tag at a time and wait for publication to finish before pushing the next. Runs for the same tag are serialized. Different tags can run concurrently, so an older version published later can move npm's `latest` tag backward.

The release workflow first runs the full CI matrix and the [Linux helper checks](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/.github/workflows/linux-helper.yml) for the tagged commit with read-only permissions. Both must succeed before the workflow can create a Draft or publish anything.

1. `draft-release` runs `npm ci` and `release:pack`, then `scripts/draft-release.mjs` creates an unpublished Draft or updates the unique unpublished Draft for the exact tag and channel. A rerun requests the workflow commit as `target_commitish` and replaces the archive and `SHA256SUMS`. GitHub ignores that field for an existing tag, so the script resolves the remote tag and checks it against the workflow commit and local HEAD before each write. After upload, the job records the Draft ID, the reported target, and both asset IDs.
2. `publish` is the only job with an npm OIDC token. It installs no project dependencies. `scripts/publish-release.mjs` checks the archive against `SHA256SUMS`, publishes the archive to npm under `latest` with provenance, then publishes the GitHub Draft by ID. Before each write, it rechecks the remote tag, the Draft's identity, target, publication status and channel, and both assets' IDs, names, upload status, byte counts and SHA-256 digests. A change stops the next write. A rerun skips npm when the registry already has identical bytes and stops if they differ. An invalid [npm version listing](https://docs.npmjs.com/cli/v12/commands/npm-view) stops the job before any publication attempt.

The privileged jobs disable [automatic npm caching](https://github.com/actions/setup-node/blob/v7.2.0/README.md#caching-global-packages-data). The workflow requires exactly the two expected assets. Review the GitHub [release](https://docs.github.com/en/rest/releases/releases) and [asset](https://docs.github.com/en/rest/releases/assets) API fields if verification fails. Keep the Draft and its assets unchanged while publication is running. The workflow rechecks the Draft ID before overwriting files on a rerun. [GitHub CLI replaces assets by deleting the previous files first](https://cli.github.com/manual/gh_release_upload), so a failed upload can leave the Draft incomplete. Recheck both files before retrying.

`ai-cleaner update` reports the npm `latest` version. It prints the install command when a newer version is available. The built-in updater of 0.1.0-beta.6 and earlier still reads published GitHub releases, so every release is also published there.

## npm trusted publishing

npm accepts the workflow's OIDC token only after the package's trusted publisher is configured on npmjs.com (package settings → Trusted publishing): GitHub Actions, owner `Huang-KJ`, repository `ai-cli-cleaner`, workflow `release.yml`, no environment. Trusted publishing needs npm 11.5.1 or later, which the pinned npm satisfies. After it works, set the package's publishing access to require two-factor authentication and disallow tokens.

If publication fails, check npm and GitHub separately. npm may already have the version when the final Draft check or publication fails. If the Draft or its assets changed, review the changes and rerun the full workflow to prepare a fresh snapshot. For a transient failure with the original Draft intact, rerun the failed job.

Use manual publication only when authorized and the version is still absent from npm. Check out the release revision in a separate working directory. Confirm the tag, commit, channel, Draft ID and both asset digests. Download the verified Draft attachments to its empty `release/` directory. Authenticate interactively and keep credentials and one-time codes out of files, commands and reports. From that checkout’s root, publish only if both the name and checksum match.

```bash
version=$(node -p 'require("./package.json").version')
archive="ai-cli-cleaner-${version}.tgz"
actual=$(cd release && shasum -a 256 "$archive") &&
  test "$actual" = "$(cat release/SHA256SUMS)" &&
  npm publish "./release/$archive" --tag latest --access public
```

A published name/version cannot be reused with different bytes. Verify the registry's version, dist-tag, integrity, and a real installation before announcing availability.

## Publication review

Before copying the notes into a Draft Release, check the CI run for that tag or commit. Include a CI result in the public notes only after verifying the reported jobs, platforms, and Node.js versions. Link to the run when reporting the result.

Review source and package contents for private data, credentials, conversations, raw databases, unredacted logs, personal paths, and local reports. Review any Git history, source archives, Actions logs/artifacts, discussions, and release assets that will become public; `.gitignore` and the package allowlist do not remove previously tracked content. Preserve valid attribution and native provenance.

Confirm that [private vulnerability reporting](https://github.com/Huang-KJ/ai-cli-cleaner/security/advisories/new) works and the maintainer receives reports. Keep sensitive security findings out of public issues. Repository visibility changes and publication follow the maintainer's authorization; do not announce an unavailable package, release, or update route.
