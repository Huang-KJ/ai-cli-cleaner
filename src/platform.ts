import { release } from "node:os";
import { createRequire } from "node:module";

const { engines, cpu } = createRequire(import.meta.url)("../package.json") as {
  engines: { node: string };
  cpu: string[];
};

export interface PlatformSupport {
  supported: boolean;
  message: string;
}

// 安裝、診斷與執行共用 package.json 的各主版本最低修補版。
export function getNodeSupport(version = process.versions.node, range = engines.node): PlatformSupport {
  const actual = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  const supported = !!actual && range.split("||").some((part) => {
    const minimum = /^\s*\^(\d+)\.(\d+)\.(\d+)\s*$/.exec(part);
    if (!minimum || actual[1] !== minimum[1]) return false;
    return Number(actual[2]) > Number(minimum[2]) ||
      Number(actual[2]) === Number(minimum[2]) && Number(actual[3]) >= Number(minimum[3]);
  });
  return { supported, message: `Node.js ${version}; supported: ${range}` };
}

const minimumVersion = "macOS 26";
const architectures = cpu.join(" or ");
// Node.js 22 的最低核心需求。
const linuxMinimum = [4, 18] as const;
const linuxRequirement = `Linux kernel 4.18 or later on ${architectures}`;

export function getPlatformSupport(
  platform: string = process.platform,
  kernelRelease: string = release(),
  arch: string = process.arch
): PlatformSupport {
  if (platform === "linux") return getLinuxSupport(kernelRelease, arch);
  if (platform !== "darwin") {
    return { supported: false, message: `${minimumVersion} or later, or Linux (kernel 4.18 or later, ${architectures}), is required.` };
  }
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(kernelRelease);
  if (!match || match.slice(1).some((part) => !Number.isSafeInteger(Number(part)))) {
    return { supported: false, message: `Cannot determine the macOS kernel version. ${minimumVersion} or later is required.` };
  }
  const kernelMajor = Number(match[1]);
  if (!cpu.includes(arch)) {
    return { supported: false, message: `macOS requires ${architectures} (current architecture: ${arch}).` };
  }
  if (kernelMajor < 25) {
    return {
      supported: false,
      message: `${minimumVersion} or later is required (current Darwin kernel: ${kernelRelease}).`
    };
  }
  return { supported: true, message: `Operating system: ${minimumVersion} or later (Darwin ${kernelRelease})` };
}

// 發行版核心字串只取開頭的 major.minor，例如 6.8.0-51-generic 或 5.15.167.4-microsoft-standard-WSL2。
function getLinuxSupport(kernelRelease: string, arch: string): PlatformSupport {
  const current = `current: kernel ${kernelRelease || "unknown"}, ${arch}`;
  const match = /^(\d+)\.(\d+)/.exec(kernelRelease);
  if (!match || match.slice(1).some((part) => !Number.isSafeInteger(Number(part)))) {
    return { supported: false, message: `Cannot determine the Linux kernel version. ${linuxRequirement} is required (${current}).` };
  }
  const [major, minor] = [Number(match[1]), Number(match[2])];
  const kernelOk = major > linuxMinimum[0] || (major === linuxMinimum[0] && minor >= linuxMinimum[1]);
  if (!kernelOk || !cpu.includes(arch)) {
    return { supported: false, message: `${linuxRequirement} is required (${current}).` };
  }
  return { supported: true, message: `Operating system: Linux kernel ${kernelRelease} (${arch})` };
}

export function assertSupportedPlatform(
  platform: string = process.platform,
  kernelRelease: string = release(),
  arch: string = process.arch
): void {
  const support = getPlatformSupport(platform, kernelRelease, arch);
  if (!support.supported) throw new Error(support.message);
}
