# AI CLI Cleaner

[![CI on main](https://github.com/Huang-KJ/ai-cli-cleaner/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Huang-KJ/ai-cli-cleaner/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/ai-cli-cleaner?label=npm)](https://www.npmjs.com/package/ai-cli-cleaner) [![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/LICENSE)

Preview and remove local conversation history on **macOS and Linux**. Search by title, ID, date or workspace, review individual conversations, or clean an agent’s full local history.

Supports Codex, GitHub Copilot, Google Antigravity, OpenCode, Grok and Claude Code. The cleaner keeps recognized memory stores by default and preserves known sign-in, settings, MCP, skill and plugin paths.

> **Beta software.** Make an independent backup before deleting anything. Files go to the system Trash. Shared indexes may be updated in place after a backup. [Recovery is manual](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/recovery.md).

## Install

Use npm 10, 11 or 12 with **Node.js 22.24.0, 24.24.0 or 26.15.1**, or a newer release in the same major line. The minimums include the [December 2026 Node.js security fixes](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/compatibility.md#runtime-and-architecture).

```bash
npm install --global --engine-strict ai-cli-cleaner@latest
ai-cleaner --version
```

- **macOS 26 or later** on Apple Silicon or Intel. The cleaner uses the system `ps` and `lsof`.
- **Linux** on x64 or arm64 with kernel 4.18 or later and `/proc` mounted. No separate `lsof`, `gio` or `trash-cli` is required. Official Node.js 26 builds also need `libatomic`.

The npm package includes the compiled CLI, runtime dependencies and native helpers. The `latest` tag can point to a beta. Rerun the installation command to update, or see [runtime setup, source installation, verified archives and removal](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/installation.md).

## Quick start

### Preview individual conversations

Run these commands in an interactive terminal. Replace `codex` with a target from the table below, or omit `--target codex` from the second command to choose an agent.

```bash
ai-cleaner doctor --target codex
ai-cleaner conversations --target codex --dry-run
```

1. Press `/`, enter a search term and press **Enter** to apply the filter.
2. Press **Space** to mark a conversation. **Tab** shows its details or explains why it is unavailable.
3. Press **Enter** to preview every marked conversation, including those hidden by the filter. Check the reported counts and warnings.

A preview leaves the originals in place. Temporary copies of indexes can still go to Trash. If `doctor` reports a running agent, you can preview while it is running, but an open file can block a check.

To delete, close the agent and run `ai-cleaner conversations --target codex` without `--dry-run`. Select the conversations again and review each title, workspace, ID and key. **Enter cancels at the final review. Only `y` on the last page confirms deletion.** The cleaner checks the selection again before deleting. If the data changed, refresh the list and review it again.

### Preview a full history

> **Codex full cleanup includes every file in valid `~/Documents/Codex/YYYY-MM-DD` folders, including project source code.** This applies on both macOS and Linux. Use individual selection to leave these folders in place.

```bash
ai-cleaner clean --target codex --dry-run --verbose
ai-cleaner clean --all --dry-run
```

The first command lists paths and index changes. The second summarizes all six agents and shows a breakdown when more than one is affected. An item can be an entire directory. An index-only update can remove conversation rows even when no files are listed for Trash.

Full cleanup may include attachments, voice records, goals, queues, images, visualizations, logs and caches. For Codex, it also includes `~/Documents/Codex/.DS_Store`. The root directory, ordinary named projects, invalid dates and date-named files stay in place.

After reviewing the preview and making a backup, close the agent. Run `ai-cleaner clean --target codex` to review and confirm the cleanup.

### Choose whether to include memories

**Memories are kept by default**, even with `--all`, `--yes` or `--force-stop`. Retained memories may contain context from deleted conversations.

```bash
ai-cleaner clean --all --include-memories --dry-run --verbose
```

For full cleanup, `--include-memories` adds supported Codex, Grok and Claude memory stores. For individual conversations, it adds only supported Codex database records belonging to the selection. Shared memory files stay in place during individual deletion. The [memory policy](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/compatibility.md#memory-preservation) covers recognized stores. It does not protect arbitrary notes inside a directory being removed.

## Supported agents

| Agent | Target | Individual cleanup | Full cleanup |
|---|---|---|---|
| Codex CLI and App | `codex` | Local conversations and indexes | Includes dated workspaces |
| GitHub Copilot CLI | `copilot` | Sessions and indexes | Local history and related data |
| Google Antigravity CLI and IDE | `antigravity` | Depends on shared indexes | CLI, IDE and legacy CLI history |
| OpenCode | `opencode` | Supported SQLite formats | Preserves account and settings rows in mixed databases |
| Grok Build CLI | `grok` | Sessions and indexes | Local history and related data |
| Claude Code | `claude` | Browse only | Local history and artifacts, plus supported Desktop Code sidebar records on macOS |

Antigravity’s populated shared protobuf summaries and legacy recent-conversation cache block individual deletion. Use its built-in `/resume` interface in that case. OpenCode’s legacy JSON storage supports full cleanup of known conversation directories only. See [supported formats, data locations and validation limits](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/compatibility.md).

## Commands

| Command | What it does |
|---|---|
| `ai-cleaner conversations --dry-run` | Choose an agent and preview a selection. |
| `ai-cleaner clean --target codex,copilot --dry-run` | Preview full cleanup for two agents. |
| `ai-cleaner clean --all --dry-run` | Preview all supported agents. |
| `ai-cleaner clean --target claude --dry-run` | Review Claude Code history and related files. |
| `ai-cleaner doctor --all` | Check the platform, tools, data roots and running agents. |
| `ai-cleaner recovery list` | List local operation records. |
| `ai-cleaner recovery inspect <id>` | Check a specific record, backup integrity and recovery instructions. |
| `ai-cleaner update` | Check npm and print the install command if a newer version is available. |

Run `ai-cleaner <command> --help` for options. Conversation and recovery lists use the system time zone. Override it with `--timezone Asia/Taipei` or another IANA zone. `doctor`, `recovery list` and `recovery inspect` accept `--json`.

## Data handling and recovery

**Keep the recovery command printed when cleanup starts.** If cleanup stops partway through, preserve the current files and Trash items. Follow the [manual recovery guide](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/recovery.md#inspect-an-operation) to identify originals and verify backups. Restoring an item from Trash may return it to the cleaner’s private holding directory. Check its original path in the operation record before moving it back.

- **Local scope.** The cleaner works on [known data roots](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/compatibility.md#default-data-roots). It does not search the entire disk or call cloud-history APIs. External sync services may propagate local deletions. Unsupported custom roots, redirected paths, unknown formats and ambiguous ownership can stop cleanup.
- **Open or changing files.** Close the selected agent and any program holding its data open. During full cleanup, certain index changes can trigger up to two fresh preflight checks. Dry runs and operations that have already begun deleting never retry automatically. See [when a check repeats](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/recovery.md#when-a-check-repeats).
- **Multiple volumes.** The original files and the private recovery directory must support an atomic move between them. Incompatible bulk plans stop before the first original moves. [Cross-filesystem recovery](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/recovery.md#recovery-across-filesystems) explains Linux bind mounts and temporary copies.
- **Retained data.** Private SQLite copies, backups and journals can contain sensitive data. The system Trash, including [FreeDesktop Trash on Linux](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/recovery.md#linux-trash), retains files until disposal. The cleaner never empties Trash or securely erases data.
- **Agent shutdown.** Save your work before using `--force-stop`. It can stop matching desktop apps, including Antigravity IDE, ChatGPT, Codex and Claude. For full cleanup it runs before planning. Cancelling the second prompt leaves the agents stopped. With `clean`, `--yes` skips confirmations while keeping warnings and safety checks.

## Terminal and scripting

Interactive selection and confirmation require a terminal on both standard input and standard error. Prompts and errors go to standard error. Results go to standard output. For scripts, preview with `clean --dry-run`. Use `clean --yes` only when you intend to skip confirmation.

| Task | Keys |
|---|---|
| Choose an agent | ↑ / ↓ and Enter, or its number. Esc exits. |
| Move | ↑ / ↓ move one row. ← / → or Page Up / Page Down move a page. Home / End jump to the first or last result. |
| Find | `/` searches title, ID, date and workspace. Words match across fields, ignoring case. Enter applies, Ctrl+U clears input and Esc cancels editing. |
| Show details | Tab shows the record, restrictions and keyboard guide. Tab or Esc returns. |
| Mark rows | Space toggles the focused row. `1`–`9` toggle numbered results. `[x]` means selected and `[-]` means unavailable. |
| Change a group | `a` selects or clears available matches across pages. `i` inverts matches. Both preserve hidden selections. |
| Submit a selection | Enter or `y` submits all marked rows. With no matches, edit or clear the filter first. Esc clears the filter, then goes back or exits a fixed target. |
| Review deletion | ← / → change pages. End jumps to the last page. Only `y` there confirms. Enter, `n` or Esc cancels from any page. |

Use `NO_COLOR=1` for text markers without highlighting. In terminals with bracketed paste, pasted text goes only into the search field. Other terminals may treat pasted text as keystrokes. Avoid pasting into a confirmation prompt.

The exit code is `0` for success or deliberate cancellation, `1` for errors or incomplete operations, and `130` for an interrupted prompt (Ctrl+C or terminal EOF). An empty list with read warnings or a preview with failed selections returns `1`, even after exiting the menu. Check the warnings and run `ai-cleaner doctor --target codex` with the affected target.

## Documentation and community

[Installation](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/installation.md) · [Compatibility](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/compatibility.md) · [Recovery](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/docs/recovery.md) · [Releases](https://github.com/Huang-KJ/ai-cli-cleaner/releases) · [Contributing](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/CONTRIBUTING.md)

Report reproducible bugs and feature requests through [GitHub Issues](https://github.com/Huang-KJ/ai-cli-cleaner/issues) with synthetic examples and redacted output. Omit real conversations, databases, account identifiers, personal paths, credentials and complete logs. Use the [security policy](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/SECURITY.md) for private reports.

[MIT license](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/LICENSE). The macOS Trash helper has its own [MIT license](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/vendor/license) and [provenance](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/vendor/provenance.json). The project also publishes provenance for its [macOS claim helper](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/vendor/claims-provenance.json) and [Linux helper](https://github.com/Huang-KJ/ai-cli-cleaner/blob/main/vendor/linux-helper-provenance.json).
