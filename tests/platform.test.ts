import { describe, expect, it } from "vitest";
import { assertSupportedPlatform, getPlatformSupport } from "../src/platform.js";
import { runDoctor } from "../src/doctor.js";
import { createCliTestFixture, runCliCommand } from "./helpers/cli.js";

describe("macOS minimum supported version", () => {
  it.each([
    ["22.22.1"], ["23.0.0"], ["24.14.9"]
  ])("rejects Darwin kernel version %s", (kernelRelease) => {
    const support = getPlatformSupport("darwin", kernelRelease);
    expect(support.supported).toBe(false);
    expect(support.message).toContain("macOS 26");
  });

  it.each([["25.6.0"], ["26.0.0"]])("accepts Darwin kernel version %s", (kernelRelease) => {
    expect(getPlatformSupport("darwin", kernelRelease).supported).toBe(true);
  });

  it.each(["", "unknown", "25", "25.6", "25.6.0.1"])("rejects invalid Darwin version strings %j", (kernelRelease) => {
    expect(getPlatformSupport("darwin", kernelRelease).supported).toBe(false);
  });

  it("rejects unsupported platforms even when the version string meets the minimum", () => {
    const support = getPlatformSupport("win32", "25.6.0", "x64");
    expect(support.supported).toBe(false);
    expect(support.message).toBe("macOS 26 or later, or Linux (kernel 4.18 or later, x64 or arm64), is required.");
  });

  it("supports both Darwin architectures declared in the package", () => {
    expect(getPlatformSupport("darwin", "25.6.0", "x64")).toEqual(getPlatformSupport("darwin", "25.6.0", "arm64"));
    expect(getPlatformSupport("darwin", "25.6.0", "x64").supported).toBe(true);
  });

  it.each(["ia32", "arm", "ppc64", "s390x", "riscv64"])("rejects unsupported Darwin architecture %s", (arch) => {
    expect(getPlatformSupport("darwin", "25.6.0", arch).supported).toBe(false);
    expect(() => assertSupportedPlatform("darwin", "25.6.0", arch)).toThrow("x64 or arm64");
  });

  it("reports an unsupported Darwin architecture and stops before discovery or agent shutdown", async () => {
    const report = await runDoctor(["codex"], {
      platform: "darwin", osRelease: "25.6.0", arch: "ia32", home: "/fixture", environment: {},
      pathExists: async () => false, executableAvailable: async () => true, findAgents: async () => []
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "platform")?.ok).toBe(false);
    const { dependencies } = createCliTestFixture({
      assertSupportedPlatform: () => assertSupportedPlatform("darwin", "25.6.0", "ia32")
    });
    expect(await runCliCommand(["clean", "--all", "--force-stop", "--yes"], dependencies)).toBe(1);
    expect(await runCliCommand(["conversations", "--target", "codex", "--dry-run"], dependencies)).toBe(1);
    expect(dependencies.stopAgents).not.toHaveBeenCalled();
    expect(dependencies.prepareClean).not.toHaveBeenCalled();
    expect(dependencies.discoverConversations).not.toHaveBeenCalled();
  });

  it("uses the supplied environment and returns a readable error", () => {
    expect(() => assertSupportedPlatform("darwin", "24.6.0")).toThrow("macOS 26");
    expect(() => assertSupportedPlatform("darwin", "25.6.0")).not.toThrow();
  });
});

describe("Linux minimum supported version", () => {
  it.each([
    ["6.8.0-51-generic", "x64"],
    ["5.15.167.4-microsoft-standard-WSL2", "x64"],
    ["4.18.0-553.el8_10.x86_64", "x64"],
    ["6.1.0-rpi7-rpi-v8", "arm64"],
    ["10.0.0", "arm64"]
  ])("accepts kernel %s on %s", (kernelRelease, arch) => {
    expect(getPlatformSupport("linux", kernelRelease, arch)).toEqual({
      supported: true, message: `Operating system: Linux kernel ${kernelRelease} (${arch})`
    });
  });

  it.each([["4.17.19", "x64"], ["3.10.0-1160.el7.x86_64", "x64"], ["4.9.0", "arm64"]])("rejects old kernel %s", (kernelRelease, arch) => {
    const support = getPlatformSupport("linux", kernelRelease, arch);
    expect(support.supported).toBe(false);
    expect(support.message).toBe(`Linux kernel 4.18 or later on x64 or arm64 is required (current: kernel ${kernelRelease}, ${arch}).`);
  });

  it.each(["ia32", "arm", "ppc64", "s390x", "riscv64"])("rejects unsupported architecture %s", (arch) => {
    const support = getPlatformSupport("linux", "6.8.0-51-generic", arch);
    expect(support.supported).toBe(false);
    expect(support.message).toContain(`current: kernel 6.8.0-51-generic, ${arch}`);
  });

  it.each(["", "unknown", "6", "v6.8.0", "-6.8"])("rejects unparseable kernel version %j", (kernelRelease) => {
    const support = getPlatformSupport("linux", kernelRelease, "x64");
    expect(support.supported).toBe(false);
    expect(support.message).toMatch(/^Cannot determine the Linux kernel version\. Linux kernel 4\.18 or later on x64 or arm64 is required/);
  });

  it("passes the architecture through the assertion", () => {
    expect(() => assertSupportedPlatform("linux", "6.8.0-51-generic", "arm64")).not.toThrow();
    expect(() => assertSupportedPlatform("linux", "6.8.0-51-generic", "ia32")).toThrow("x64 or arm64");
    expect(() => assertSupportedPlatform("win32", "10.0.0", "x64")).toThrow("macOS 26 or later, or Linux");
  });
});
