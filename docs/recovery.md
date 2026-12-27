# Recovery and data handling

AI CLI Cleaner acts on local data only. It cannot delete provider-side cloud copies. Selected files are moved to the system Trash (macOS Trash, or the FreeDesktop.org Trash on Linux), and supported index updates create separate backups. Trash items and index backups serve different purposes. Recovery is manual; the tool does not promise complete restoration for every agent version or data format.

## Review the scope first

Full `clean` covers more than conversation text: it can include indexes, attachments, logs, caches, and snapshots, and for Codex the dated workspace folders in `~/Documents/Codex` with all their files. Memories are kept unless `--include-memories` is given, and retained memories may still contain information from deleted conversations. The [supported roots](compatibility.md#default-data-roots) and [memory preservation](compatibility.md#memory-preservation) sections define the exact scope; read the actual preview and confirmation before deleting anything.

`doctor` does not read conversation content or change data. A dry run does not delete original data or stop agents. Provider SQLite data is read through private temporary copies without opening SQLite connections to the original files; SQLite may create WAL/SHM files within those copies. Temporary copies may contain private information and are moved to Trash after use. Trash retains data; it is not secure erasure.

Codex bulk preflight permits read-coordination changes confined to an existing, same-sized SHM file with the same filesystem identity. Main databases, WAL contents, and rollback journals still require an unchanged snapshot, and open files still block cleanup. Private read snapshots rebuild their SHM from the copied database and WAL instead of copying the mutable source SHM. Any other SHM change, including replacement, changed links or permissions, and added or missing sidecars, is refused. While a non-dry-run `clean` is still preparing its plan, some of these changes first trigger the automatic recheck described below, and cleanup stops if the recheck cannot pass; after deletion begins, they stop cleanup immediately as before.

### When a check repeats

A full `clean` can repeat its preflight twice, for a maximum of three attempts. Each attempt starts with a fresh inventory and private copies. Every temporary copy goes to Trash after use. Before retrying, the cleaner checks that the selected agents are still stopped or stops them again if you requested `--force-stop`.

A retry can occur when an index, database or sidecar changes during preparation. Examples include a change in contents, size or modification time, a new regular file, a missing file, or a replacement on the same volume. A replacement can have different permissions from the previous file.

The following conditions stop cleanup immediately.

- A symbolic link, a hard link, a changed link count, an unexpected file type, a move to another volume or a permission change on the same file.
- An unsupported format, a scan error, a changed Codex conversation file or an unrelated Codex index error.
- A file that vanishes between inventory and opening its private copy, or an agent that cannot be stopped or confirmed closed.

A dry run skips process checks and automatic retries. Once deletion begins, errors are never retried automatically. Close the agent and any program that might restart it, such as a usage monitor or terminal plugin. If a database or sidecar reopens during cleanup, keep the recovery record and inspect the reported outcome before trying again.

## What gets replaced

A rewrite may need to read several related indexes to prove ownership. The cleaner only replaces the indexes that changed during rehearsal, together with their SQLite sidecars. Other indexes stay at their original paths. A change to a retained source or an unexpected edit outside the preview stops publication. A plan with no source indexes skips the empty temporary copy and still checks for newly created files before writing.

## Inspect an operation

When cleanup starts, the CLI prints `Recovery record: ai-cleaner recovery inspect <id>` on standard output with the actual operation ID. Copy that command to inspect the same operation after a failure or interruption. A preview, cancellation or failure before the initial record is published produces no new ID. If you lost the command, use `list` and match the time, agent and operation type. The latest record may belong to another cleanup.

```bash
ai-cleaner recovery list
ai-cleaner recovery list --json
ai-cleaner recovery list --timezone Asia/Taipei
```

Replace the example UUID with the ID of the operation you want to inspect.

```bash
id=12345678-1234-4567-89ab-123456789abc
ai-cleaner recovery inspect "$id"
ai-cleaner recovery inspect "$id" --json
```

`list` shows the operation ID, start time, targets, kind, and status. Use a UUID from that list with `inspect` to check the record, backup integrity, and manual recovery instructions. The text view includes the recorded status, counts of paths last observed as absent, remaining or uncertain, and verification results for recorded backups. Those counts can overlap. A backup missing from its recorded location may already be in Trash. Inspection does not rerun deletion. JSON timestamps remain in ISO format; human-readable lists default to the system time zone. Inspection can display full data paths, so redact its output before sharing it.

Journals are stored in `~/.ai-cli-cleaner/operations/`, with directory permissions `0700` and file permissions `0600`. Each journal is limited to 32 MiB so any successfully saved record remains readable by the recovery commands. The initial journal is written in a private sibling staging directory and published to `operations/` only after its file has been synchronized. If that initial save fails, the operation stops before its first data change and the staging directory remains at `~/.ai-cli-cleaner/.operation-<id>` as diagnostic evidence. It does not appear in `recovery list` because no operation has started. Journals contain paths and operation IDs and are not uploaded automatically. Use the backup locations shown by inspection; a filename alone does not establish ownership.

| Status | Meaning and next step |
|---|---|
| `succeeded` | The operation completed. Keep Trash items and backups as long as recovery is needed. |
| `failed` | A known failure occurred. Check the record and current source state. |
| `partial` | Some changes occurred or their outcome is uncertain. Preserve the current state and inspect each affected item. |
| `incomplete` | The process was interrupted or the journal was not completed. Do not treat this as success. |

Fields such as `uncertainPaths` and `possibly-partial` indicate unresolved results. A missing source path does not prove that its destination in Trash was confirmed. Inspect the system Trash manually rather than assuming that path disappearance establishes recoverability.

Inspection also lists linked private claims under `~/.ai-cli-cleaner/recovery/`. Each `claim.json` records the original `source`, its `slot` inside the claim's `original/` directory, and the claim state. The operation journal links this directory before the first source is moved. A `held`, `partial`, or interrupted `claiming` or `publishing` state requires manual inspection; preserve the whole directory and every current source. A source may have left its original location while its original bytes are still held locally and have not reached Trash.

Multiple selections can update the same database in succession. Inspect each backup in operation order. Each has its own directory and digest. If cleanup was interrupted during `preparing`, the backup directory may never have been created. Inspection reports `missing` when the directory is absent. When it exists, inspection reports `incomplete` with an empty file list even if a manifest is present. Older journals can contain a previous backup's digest at this stage. Never use it to verify a later copy. A completed manifest must cover each planned source exactly once. The inspector checks the path and file identity again after reading each backup. If a file changes or a completed manifest disagrees with the journal, keep the whole backup directory and inspect it before considering a manual restore.

If the original path now contains a different filesystem object, both `remainingPaths` and `uncertainPaths` can include it. Preserve the new object while checking the original claim. If the temporary root has changed, its old claims appear as `pending` without opening that location. The remaining records can still be inspected. A temporary-copy cleanup failure stops subsequent changes in the operation.

The inspector checks each claim's target count, source order, and numbered filenames against the operation journal. Ambiguous JSON keys, invalid record types, or inconsistent mappings stop inspection. A legacy temporary root that can no longer be confirmed stays pending. Very long filenames may have a shortened, numbered slot with a unique suffix to leave room for Trash metadata. Use the full `source` path from `claim.json` to recover the original name.

## Recovery across filesystems

For each item going to Trash, the cleaner first moves the original into private recovery storage using an atomic rename. The system Trash then receives the item from that location. Original files and indexes that need replacement must share a filesystem with their recovery storage. On Linux the cleaner also rejects moves between separate bind mounts and refuses to move a mount point or a directory containing one.

If the bulk plan detects an incompatible mount, it stops before moving any originals. Preflight can still send private temporary copies to Trash. Each rename is atomic, but a later failure can leave a batch partially complete. The native helpers check the actual moves and attempt rollback on claim failure. Inspect the operation record after a failure, and preview again if the mount configuration changes.

A private temporary directory may be on another volume, even under the home directory. Temporary copies use recovery storage in that temporary root. Keep the same temporary root available when inspecting the operation. A change in the location of the home Trash is a separate case covered below.

<a id="linux-trash"></a>

## Linux Trash

On Linux, items go to the FreeDesktop.org Trash (Trash specification 1.0). With an absolute `XDG_DATA_HOME`, the helper uses `$XDG_DATA_HOME/Trash`. Otherwise it uses `.local/share/Trash` in the signed-in account's home directory, as reported by the operating system. Overriding only `HOME` for the CLI does not redirect the helper's Trash. Each item is in `files/`, and `info/<name>.trashinfo` records its path and deletion time. GNOME Files, KDE Dolphin, `gio trash --list`, and `trash-cli` read this location; on a host without a desktop environment, inspect or move items back directly in that directory.

When the source is on a different filesystem from the home Trash, the item goes to that filesystem's top-level `.Trash/$uid` (if `.Trash` exists and has the sticky bit) or `.Trash-$uid`. If neither is usable, the operation fails and keeps the data; it never copies across filesystems and then deletes.

As on macOS, each item is first moved into `~/.ai-cli-cleaner/recovery/<id>/original/` and then into Trash. The `Path=` line in a `.trashinfo` file therefore names that private recovery location, not the data's original location. Restoring to the original path still requires the operation record and `claim.json` described in this guide. Emptying the Trash permanently deletes its items.

If the Trash helper fails after claiming a source, `recovery inspect <id>` can show a `partial` operation with a `claimed` entry and an uncertain path. Check the matching `original/<slot>` inside the claim directory as well as Trash. A claim may contain multiple items, and only some may have reached Trash. Verify the source-to-slot mapping for each item before restoring it.

## Restore manually

Close the relevant agents and CLIs first. Preserve current source data, operation records, and backups before deciding what to restore. Do not overwrite a current index with an older backup: new conversations or indexes may have been created since cleanup. Archive the current state, compare times and ownership, then merge or restore the intended items manually.

Files reach Trash through a private holding directory. On macOS, Finder's **Put Back** may restore an item to that holding directory with its numbered slot name, rather than to the provider's original path. Use the operation's linked `claim.json` source-to-slot mapping to identify the original, verify its identity and available backup hashes, then restore it manually to the recorded `source` only after preserving any newer object there. For SQLite, inspect and restore the complete approved database and sidecar group together. A successful Trash move does not promise automatic restoration to the original provider path. A Linux file manager's restore action behaves the same way, as explained in [Linux Trash](#linux-trash).

Before restoring SQLite data, preserve the current database together with its `-wal`, `-shm`, and `-journal` files and close all connections. Do not mix a main database and sidecars from different times. If an integrity or ownership check fails, preserve the evidence; changing the journal or deleting sidecars to bypass the check can make recovery harder.

Sensitive content may remain in Trash, backups, and preflight copies. Once you have checked the outcome and no longer need recovery, handle those retained copies according to your own retention policy. AI CLI Cleaner never automatically empties Trash or erases backups.
