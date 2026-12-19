# Recovery and data handling

AI CLI Cleaner acts on local data only. It cannot delete provider-side cloud copies. Selected files are moved to the system Trash (macOS Trash, or the FreeDesktop.org Trash on Linux), and supported index updates create separate backups. Trash items and index backups serve different purposes. Recovery is manual; the tool does not promise complete restoration for every agent version or data format.

## Review the scope first

Full `clean` covers more than conversation text: it can include indexes, attachments, logs, caches, and snapshots, and for Codex the dated workspace folders in `~/Documents/Codex` with all their files. Memories are kept unless `--include-memories` is given, and retained memories may still contain information from deleted conversations. The [supported roots](compatibility.md#default-data-roots) and [memory preservation](compatibility.md#memory-preservation) sections define the exact scope; read the actual preview and confirmation before deleting anything.

`doctor` does not read conversation content or change data. A dry run does not delete original data or stop agents. Provider SQLite data is read through private temporary copies without opening SQLite connections to the original files; SQLite may create WAL/SHM files within those copies. Temporary copies may contain private information and are moved to Trash after use. Trash retains data; it is not secure erasure.

Codex bulk preflight permits read-coordination changes confined to an existing, same-sized SHM file with the same filesystem identity. Main databases, WAL contents, and rollback journals still require an unchanged snapshot, and open files still block cleanup. Private read snapshots rebuild their SHM from the copied database and WAL instead of copying the mutable source SHM. Any other SHM change, including replacement, changed links or permissions, and added or missing sidecars, is refused. While a non-dry-run `clean` is still preparing its plan, some of these changes first trigger the automatic recheck described below, and cleanup stops if the recheck cannot pass; after deletion begins, they stop cleanup immediately as before.

The automatic recheck applies only to the preparation step of `clean` without `--dry-run`. It starts only when preparation refuses a metadata file it checks (an index, database, or sidecar) because, since the file was first inventoried, it has new contents, a new size or modification time, or a new regular file in its place on the same volume, even one with different permissions, or when such a file newly appeared as a regular file or disappeared. Cleanup then repeats the whole preparation from scratch, with no checks relaxed and nothing reused from the earlier attempt, for at most three checks in total. Before each new check it stops the selected agents again if `--force-stop` was given, or confirms they are still stopped otherwise; a running agent without `--force-stop`, or a failure to stop agents, ends cleanup with that error. Every other refusal is reported at once without a recheck, including symbolic links, hard links or changed link counts, files that are not regular files, files moved to another volume, permission changes on the same file, unsupported formats, a file that vanishes between the inventory and the opening of its private copy, changed Codex rollout files, errors while scanning the cleanup paths, a Codex index problem that is not solely such a change, and every error after deletion begins. A dry run never rechecks: it does not stop or check agents, so the change may come from an agent you are still using. If the data keeps changing, cleanup stops without deleting anything and names the likely cause: a program that starts agents on its own, such as a usage monitor or terminal plugin. Each preparation makes its own private temporary copies, which are moved to Trash afterward, so every automatic recheck adds another set of copies to Trash.

Close the selected agents before deletion; nothing bypasses the process or open-file checks, and read-only dry runs remain available while agents run. If a database or sidecar reopens during cleanup, preserve any recovery records and inspect the reported result before retrying.

## Inspect an operation

```bash
ai-cleaner recovery list
ai-cleaner recovery list --json
ai-cleaner recovery list --timezone Asia/Taipei
ai-cleaner recovery inspect <id>
ai-cleaner recovery inspect <id> --json
```

`list` shows the operation ID, start time, targets, kind, and status. Use a UUID from that list with `inspect` to check the record, backup integrity, and manual recovery instructions. Inspection does not rerun deletion. JSON timestamps remain in ISO format; human-readable lists default to the system time zone. Inspection can display full data paths, so redact its output before sharing it.

Journals are stored in `~/.ai-cli-cleaner/operations/`, with directory permissions `0700` and file permissions `0600`. Each journal is limited to 32 MiB so any successfully saved record remains readable by the recovery commands. The initial journal is written in a private sibling staging directory and published to `operations/` only after its file has been synchronized. If that initial save fails, the operation stops before its first data change and the staging directory remains at `~/.ai-cli-cleaner/.operation-<id>` as diagnostic evidence. It does not appear in `recovery list` because no operation has started. Journals contain paths and operation IDs and are not uploaded automatically. Use the backup locations shown by inspection; a filename alone does not establish ownership.

| Status | Meaning and next step |
|---|---|
| `succeeded` | The operation completed. Keep Trash items and backups as long as recovery is needed. |
| `failed` | A known failure occurred. Check the record and current source state. |
| `partial` | Some changes occurred. Preserve the current state and inspect each affected item. |
| `incomplete` | The process was interrupted or the journal was not completed. Do not treat this as success. |

Fields such as `uncertainPaths` and `possibly-partial` indicate unresolved results. A missing source path does not prove that its destination in Trash was confirmed. Inspect the system Trash manually rather than assuming that path disappearance establishes recoverability.

Inspection also lists linked private claims under `~/.ai-cli-cleaner/recovery/`. Each `claim.json` records the original `source`, its `slot` inside the claim's `original/` directory, and the claim state. The operation journal links this directory before the first source is moved. A `held`, `partial`, or interrupted `claiming` or `publishing` state requires manual inspection; preserve the whole directory and every current source. A source may have left its original location while its original bytes are still held locally and have not reached Trash.

<a id="linux-trash"></a>

## Linux Trash

On Linux, items go to the FreeDesktop.org Trash (Trash specification 1.0). The home Trash is `$XDG_DATA_HOME/Trash`, or `~/.local/share/Trash` when `XDG_DATA_HOME` is unset. Each item is in `files/`, and `info/<name>.trashinfo` records its path and deletion time. GNOME Files, KDE Dolphin, `gio trash --list`, and `trash-cli` read this location; on a host without a desktop environment, inspect or move items back directly in that directory.

When the source is on a different filesystem from the home Trash, the item goes to that filesystem's top-level `.Trash/$uid` (if `.Trash` exists and has the sticky bit) or `.Trash-$uid`. If neither is usable, the operation fails and keeps the data; it never copies across filesystems and then deletes.

As on macOS, each item is first moved into `~/.ai-cli-cleaner/recovery/<id>/original/` and then into Trash. The `Path=` line in a `.trashinfo` file therefore names that private recovery location, not the data's original location. Restoring to the original path still requires the operation record and `claim.json` described in this guide. Emptying the Trash permanently deletes its items.

If the Trash helper fails after claiming a source, `recovery inspect <id>` can show a `partial` operation with a `claimed` entry and an uncertain path. Check the matching `original/<slot>` inside the claim directory as well as Trash. A claim may contain multiple items, and only some may have reached Trash. Verify the source-to-slot mapping for each item before restoring it.

## Restore manually

Close the relevant agents and CLIs first. Preserve current source data, operation records, and backups before deciding what to restore. Do not overwrite a current index with an older backup: new conversations or indexes may have been created since cleanup. Archive the current state, compare times and ownership, then merge or restore the intended items manually.

Files reach Trash through a private holding directory. On macOS, Finder's **Put Back** may restore an item to that holding directory with its numbered slot name, rather than to the provider's original path. Use the operation's linked `claim.json` source-to-slot mapping to identify the original, verify its identity and available backup hashes, then restore it manually to the recorded `source` only after preserving any newer object there. For SQLite, inspect and restore the complete approved database and sidecar group together. A successful Trash move does not promise automatic restoration to the original provider path. A Linux file manager's restore action behaves the same way, as explained in [Linux Trash](#linux-trash).

Before restoring SQLite data, preserve the current database together with its `-wal`, `-shm`, and `-journal` files and close all connections. Do not mix a main database and sidecars from different times. If an integrity or ownership check fails, preserve the evidence; changing the journal or deleting sidecars to bypass the check can make recovery harder.

Sensitive content may remain in Trash, backups, and preflight copies. Once you have checked the outcome and no longer need recovery, handle those retained copies according to your own retention policy. AI CLI Cleaner never automatically empties Trash or erases backups.
