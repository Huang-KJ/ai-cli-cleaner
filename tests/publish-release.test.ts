import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

const { verifyReleaseArchive, publishCommands, publishRelease } = await import(new URL("../scripts/publish-release.mjs", import.meta.url).href) as {
  verifyReleaseArchive: (filename: string, archive: Buffer, checksums: string) => string;
  publishCommands: (release: { filename: string }, integrity: string, publishedIntegrity: string | undefined,
    draftId: number, repository: string) => [string, string[]][];
  publishRelease: (options: {
    release: { name: string; filename: string; version: string; prerelease: boolean };
    tag: string; repository: string; commit: string; snapshot: string;
    archive: Buffer; checksums: string; run: (binary: string, args: string[]) => string;
  }) => void;
};
const repository = "Huang-KJ/ai-cli-cleaner";
const filename = "ai-cli-cleaner-1.2.3.tgz";
const archive = Buffer.from("synthetic archive");
const checksums = `${createHash("sha256").update(archive).digest("hex")}  ${filename}\n`;
const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
const commit = "a".repeat(40);
const tag = "v1.2.3";
const release = { name: "ai-cli-cleaner", filename, version: "1.2.3", prerelease: false };
const asset = (id: number, name: string, bytes: Buffer) => ({
  id, name, size: bytes.length, state: "uploaded", digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`
});
const draft = {
  id: 42, tag_name: tag, target_commitish: "main", draft: true, prerelease: false, published_at: null,
  assets: [asset(1, filename, archive), asset(2, "SHA256SUMS", Buffer.from(checksums))] as const
};

const expected = JSON.stringify({ id: 42, target: "main", archiveId: 1, checksumsId: 2 });
const publishDraft = `gh api --method PATCH repos/${repository}/releases/42 -F draft=false --silent`;

function publication(snapshots: unknown[], published = false, snapshot = expected, secondCommit = commit) {
  const writes: string[] = [];
  let reads = 0;
  const run = (binary: string, args: string[]) => {
    if (binary === "git" && args.join(" ") === "rev-parse HEAD") return commit;
    if (binary === "npm" && args[0] === "view") {
      return args.includes("versions") ? JSON.stringify(published ? [release.version] : []) : integrity;
    }
    if (binary === "gh" && args[0] === "api" && args[1] === `repos/${repository}/git/ref/tags/${tag}`) {
      return JSON.stringify({ ref: `refs/tags/${tag}`, object: { type: "commit", sha: reads ? secondCommit : commit } });
    }
    if (binary === "gh" && args.join(" ") === `api --paginate --slurp repos/${repository}/releases?per_page=100`) {
      return JSON.stringify(snapshots[reads++]);
    }
    writes.push([binary, ...args].join(" "));
    return "";
  };
  return {
    writes,
    publish: () => publishRelease({ release, tag, repository, commit, snapshot, archive, checksums, run })
  };
}

describe("draft verification before each publication", () => {
  it("rejects mismatched archive bytes before any registry or GitHub request", () => {
    const run = vi.fn(() => "[]");
    expect(() => publishRelease({ release, tag, repository, commit, snapshot: expected,
      archive: Buffer.from("other bytes"), checksums, run })).toThrow("does not match SHA256SUMS");
    expect(run).not.toHaveBeenCalled();
  });

  it("publishes the verified draft by ID after both checks, regardless of asset order", () => {
    const { publish, writes } = publication([[[draft]], [[{ ...draft, assets: [...draft.assets].reverse() }]]]);
    publish();
    expect(writes).toEqual([`npm publish ./release/${filename} --tag latest --access public`, publishDraft]);
  });

  it.each(["null", "{}", "[null]", '[["1.2.3"]]', '["1.2.3","not-a-version"]'])(
    "refuses invalid npm version data before making a write (%s)", (versions) => {
      const run = vi.fn(() => versions);
      expect(() => publishRelease({ release, tag, repository, commit, snapshot: expected, archive, checksums, run }))
        .toThrow(/npm version list/);
      expect(run.mock.calls).toEqual([["npm", ["view", release.name, "versions", "--json"]]]);
    }
  );

  it("publishes only the verified draft on an npm rerun", () => {
    const { publish, writes } = publication([[[draft]]], true);
    publish();
    expect(writes).toEqual([publishDraft]);
  });

  it.each([
    { id: 43 }, { tag_name: "v1.2.4" }, { target_commitish: "b".repeat(40) },
    { draft: false }, { prerelease: true }, { published_at: "2026-10-14T00:00:00Z" },
    { assets: [draft.assets[0]] }, { assets: [...draft.assets, draft.assets[1]] },
    { assets: [{ ...draft.assets[0], size: archive.length + 1 }, draft.assets[1]] },
    { assets: [draft.assets[0], { ...draft.assets[1], digest: null }] },
    { assets: [draft.assets[0], { ...draft.assets[1], id: 3 }] },
    { assets: [draft.assets[0], { ...draft.assets[1], size: checksums.length - 1 }] },
    { assets: [draft.assets[0], { ...draft.assets[1], digest: draft.assets[0].digest }] },
    { assets: [{ ...draft.assets[0], state: "starter" }, draft.assets[1]] },
    { assets: [{ ...draft.assets[0], digest: "sha256:" + "0".repeat(64) }, draft.assets[1]] }
  ])("blocks both writes for a changed draft (%j)", (change) => {
    const { publish, writes } = publication([[[{ ...draft, ...change }]]]);
    expect(publish).toThrow(/draft/i);
    expect(writes).toEqual([]);
  });

  it("blocks a duplicate tag across API pages", () => {
    const { publish, writes } = publication([[[draft], [{ ...draft, id: 43 }]]]);
    expect(publish).toThrow(/draft/i);
    expect(writes).toEqual([]);
  });

  it("blocks publication when the draft lookup returns a malformed page", () => {
    const { publish, writes } = publication([[[draft], null]]);
    expect(publish).toThrow("Could not parse");
    expect(writes).toEqual([]);
  });

  it("stops before publishing on GitHub when the remote tag moves after npm publication", () => {
    const { publish, writes } = publication([[[draft]], [[draft]]], false, expected, "b".repeat(40));
    expect(publish).toThrow("remote release tag moved");
    expect(writes).toEqual([`npm publish ./release/${filename} --tag latest --access public`]);
  });

  it("stops before publishing on GitHub when the archive changes after npm publication", () => {
    const changed = { ...draft, assets: [{ ...draft.assets[0], id: 3 }, draft.assets[1]] };
    const { publish, writes } = publication([[[draft]], [[changed]]]);
    expect(publish).toThrow(/draft/i);
    expect(writes).toEqual([`npm publish ./release/${filename} --tag latest --access public`]);
  });

  it("checks the original draft even on an npm rerun", () => {
    const { publish, writes } = publication([[[{ ...draft, id: 43 }]]], true);
    expect(publish).toThrow(/draft/i);
    expect(writes).toEqual([]);
  });

  it("rejects an absent draft ID before any write", () => {
    const { publish, writes } = publication([[[draft]]], false, "");
    expect(publish).toThrow(/draft/i);
    expect(writes).toEqual([]);
  });
});

describe("automatic npm publication contract", () => {
  it("returns npm's sha512 integrity only for the archive named in SHA256SUMS", () => {
    expect(verifyReleaseArchive(filename, archive, checksums)).toBe(integrity);
    expect(() => verifyReleaseArchive(filename, Buffer.from("other bytes"), checksums)).toThrow("does not match SHA256SUMS");
    expect(() => verifyReleaseArchive("ai-cli-cleaner-1.2.4.tgz", archive, checksums)).toThrow("does not match SHA256SUMS");
    expect(() => verifyReleaseArchive(filename, archive, `${checksums}extra\n`)).toThrow("does not match SHA256SUMS");
  });

  it("publishes the verified archive under latest before publishing the GitHub draft", () => {
    expect(publishCommands({ filename }, integrity, undefined, 42, repository)).toEqual([
      ["npm", ["publish", `./release/${filename}`, "--tag", "latest", "--access", "public"]],
      ["gh", ["api", "--method", "PATCH", `repos/${repository}/releases/42`, "-F", "draft=false", "--silent"]]
    ]);
  });

  it("only publishes the GitHub draft when a rerun finds identical bytes on npm", () => {
    expect(publishCommands({ filename }, integrity, integrity, 42, repository)).toEqual([
      ["gh", ["api", "--method", "PATCH", `repos/${repository}/releases/42`, "-F", "draft=false", "--silent"]]
    ]);
  });

  it("stops before any write when npm has different bytes for the version", () => {
    expect(() => publishCommands({ filename }, integrity, "sha512-other", 42, repository)).toThrow("different contents");
  });
});
