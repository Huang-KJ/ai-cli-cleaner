import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fixtureTempSync, fixtureTrashSync } from "./helpers/fixture-trash.js";

const require = createRequire(import.meta.url);
const { assessAudit } = require("../scripts/audit-dependencies.cjs");
const documented = "https://github.com/advisories/GHSA-vfj7-8cjw-p6xm";
const chain = ["braces", "fast-glob", "globby", "micromatch", "trash"];

function knownReport() {
  const vulnerabilities: Record<string, { severity: string; via: Array<string | Record<string, unknown>> }> = {
    braces: { severity: "high", via: [{ name: "braces", dependency: "braces", severity: "high", url: documented }] },
    micromatch: { severity: "high", via: ["braces"] },
    "fast-glob": { severity: "high", via: ["micromatch"] },
    globby: { severity: "high", via: ["fast-glob"] },
    trash: { severity: "high", via: ["globby"] }
  };
  return { vulnerabilities };
}

describe("dependency advisory policy", () => {
  it.each([
    ["clean", 0, true],
    ["low", 1, true],
    ["moderate", 1, true],
    ["high", 1, false],
    ["clean", 1, false],
    ["low", 0, false],
    ["incomplete", 0, false],
    ["contradiction", 1, false]
  ] as const)("checks a %s npm report with exit status %d", (kind, status, accepted) => {
    const scratch = fixtureTempSync(join(tmpdir(), "ai-cleaner-audit-"));
    try {
      const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 };
      const vulnerabilities = kind === "low" || kind === "moderate" || kind === "high"
        ? { example: { severity: kind, via: [] } } : {};
      if (kind === "low" || kind === "moderate" || kind === "high") counts[kind] = counts.total = 1;
      if (kind === "contradiction") counts.high = counts.total = 1;
      const report = kind === "incomplete" ? { vulnerabilities }
        : { auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: counts } };
      writeFileSync(join(scratch, "npm"), `#!/usr/bin/env node\nconsole.log(JSON.stringify(${JSON.stringify(report)}));\nprocess.exitCode = ${status};\n`, { mode: 0o700 });
      const result = spawnSync(process.execPath, ["scripts/audit-dependencies.cjs"], {
        encoding: "utf8", timeout: 10_000, env: { ...process.env, PATH: scratch + delimiter + process.env.PATH }
      });
      expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
      if (!accepted) expect(result.stdout).toBe("");
    } finally {
      fixtureTrashSync(scratch);
    }
  });

  it("rejects a high count in an otherwise empty report", () => {
    expect(() => assessAudit({
      auditReportVersion: 2,
      vulnerabilities: {},
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 } }
    })).toThrow(/audit/i);
  });

  it.each([
    { high: 0, total: 1 },
    { low: 1, total: 0 },
    { low: 1, total: 2 },
    { low: 1, total: 1, critical: -1 },
    { low: 1, total: 1, moderate: "0" },
    { low: 1, total: 1, unknown: 1 }
  ])("rejects an inconsistent severity summary %j", (counts) => {
    expect(() => assessAudit({
      auditReportVersion: 2,
      vulnerabilities: { example: { severity: "low", via: [] } },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, ...counts } }
    })).toThrow(/audit/i);
  });

  it("rejects an unsupported report version", () => {
    expect(() => assessAudit({
      auditReportVersion: 1,
      vulnerabilities: {},
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } }
    })).toThrow(/audit/i);
  });

  it("blocks a five-package advisory chain without exceptions", () => {
    expect(assessAudit(knownReport())).toEqual(chain);
  });

  it("blocks an additional high advisory on the same package", () => {
    const report = knownReport();
    report.vulnerabilities.braces!.via.push({ url: "https://github.com/advisories/GHSA-new-issue", severity: "high" });
    expect(assessAudit(report)).toEqual(chain);
  });

  it("blocks a new high package even when it inherits the known advisory", () => {
    const report = knownReport();
    report.vulnerabilities["unexpected-package"] = { severity: "high", via: ["braces"] };
    expect(assessAudit(report)).toEqual([...chain, "unexpected-package"]);
  });

  it("blocks critical severity regardless of advisory URL", () => {
    expect(assessAudit({ vulnerabilities: {
      braces: { severity: "critical", via: [{ severity: "high", url: documented }] }
    } })).toEqual(["braces"]);
  });

  it("blocks an unknown critical package without requiring an advisory reference", () => {
    expect(assessAudit({ vulnerabilities: {
      unexpected: { severity: "critical", via: [] }
    } })).toEqual(["unexpected"]);
  });

  it.each([["low", "high"], ["moderate", "critical"]])("blocks a %s package with a %s advisory object", (severity, advisorySeverity) => {
    expect(assessAudit({ vulnerabilities: {
      unexpected: { severity, via: [{ severity: advisorySeverity, url: documented }] }
    } })).toEqual(["unexpected"]);
  });

  it("rejects invalid audit reports and package severity", () => {
    expect(() => assessAudit({ error: { code: "ENOTFOUND" } })).toThrow(/Dependency audit/);
    expect(() => assessAudit({})).toThrow(/Dependency audit/);
    expect(() => assessAudit({ vulnerabilities: [] })).toThrow(/Dependency audit/);
    expect(() => assessAudit({ vulnerabilities: { invalid: { severity: "unknown", via: [] } } })).toThrow(/severity format/);
  });

  it("rejects a non-array advisory list even for a low-severity package", () => {
    expect(() => assessAudit({ vulnerabilities: {
      malformed: { severity: "low", via: { severity: "critical" } }
    } })).toThrow(/advisory format/);
  });

  it("rejects malformed advisory elements rather than skipping low-severity packages", () => {
    const report = (via: unknown) => ({ vulnerabilities: { malformed: { severity: "low", via: [via] } } });
    expect(() => assessAudit(report({ url: documented }))).toThrow(/advisory format/);
    expect(() => assessAudit(report({ severity: "unknown" }))).toThrow(/advisory format/);
    expect(() => assessAudit(report([]))).toThrow(/advisory format/);
    expect(() => assessAudit(report(false))).toThrow(/advisory format/);
  });

  it("still blocks high/critical risk when dependency references are incomplete or cyclic", () => {
    expect(assessAudit({ vulnerabilities: {
      missing: { severity: "high", via: ["unknown"] },
      cycle: { severity: "critical", via: ["cycle"] }
    } })).toEqual(["cycle", "missing"]);
  });

  it("does not block valid low/moderate advisories when no high/critical risk is reported", () => {
    expect(assessAudit({ vulnerabilities: {
      lower: { severity: "moderate", via: [{ severity: "moderate", url: documented }] },
      low: { severity: "low", via: ["lower"] }
    } })).toEqual([]);
  });

  it("reports a clean audit without requiring an advisory exception", () => {
    expect(assessAudit({ vulnerabilities: {} })).toEqual([]);
  });
});
