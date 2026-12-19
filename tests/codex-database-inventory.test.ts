import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";
import { assertKnownCodexDatabases } from "../src/conversations/codex-paths.js";

const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map((home) => fixtureTrash(home, { force: true }))); });

async function fixture() {
  const home = await fixtureTemp(path.join(tmpdir(), "ai-cleaner-db-inventory-"));
  homes.push(home);
  await fs.mkdir(path.join(home, ".codex", "sqlite"), { recursive: true });
  return home;
}

describe("Codex database format boundary", () => {
  it.each([
    "new_series_1.sqlite", "memories_v2_2.sqlite", "turn_metadata_2.sqlite", "turn_metadata_2.sqlite-shm",
    "turn_metadata_1.sqlite-wal", "turn_metadata_1.sqlite-shm", "turn_metadata_1.sqlite-journal",
    "sqlite/codex-prod.db", "sqlite/new.db-wal", "sqlite/v2/new.db",
    "sqlite/codex-thread-summaries-nightly.db", "sqlite/codex-history-snapshots-beta.db",
    ".codex-global-state-v2.sqlite", "sqlite/.codex-global-state.sqlite"
  ])(
    "rejects unrecognised database storage %s before changing any data", async (relative) => {
      const home = await fixture();
      const file = path.join(home, ".codex", relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, "untouched");
      await expect(assertKnownCodexDatabases(home)).rejects.toThrow(/Unsupported Codex conversation databases/);
      expect(await fs.readFile(file, "utf8")).toBe("untouched");
    }
  );

  it("allows known databases, their sidecars, and ordinary configuration files", async () => {
    const home = await fixture();
    for (const file of [
      "state_5.sqlite", "state_5.sqlite-wal", "memories_v2_1.sqlite", "memories_v2_1.sqlite-shm",
      "turn_metadata_1.sqlite", "turn_metadata_1.sqlite-wal", "turn_metadata_1.sqlite-shm", "turn_metadata_1.sqlite-journal",
      "memories_v2_1.sqlite-wal", "memories_v2_1.sqlite-journal", "config.toml",
      ".codex-global-state.sqlite", ".codex-global-state.sqlite-journal",
      "sqlite/codex-dev.db", "sqlite/codex-dev.db-shm",
      "sqlite/codex.db", "sqlite/codex.db-wal", "sqlite/codex.db-shm",
      "sqlite/codex-thread-summaries.db", "sqlite/codex-history-snapshots.db"
    ]) {
      await fs.writeFile(path.join(home, ".codex", file), "fixture");
    }
    await expect(assertKnownCodexDatabases(home)).resolves.toBeUndefined();
  });

  it("refuses a symlinked app database directory without following it", async () => {
    const home = await fixture();
    const directory = path.join(home, ".codex", "sqlite");
    await fs.rename(directory, path.join(home, "outside"));
    await fs.symlink(path.join(home, "outside"), directory);
      await expect(assertKnownCodexDatabases(home)).rejects.toThrow(/symbolic link/);
  });
});
