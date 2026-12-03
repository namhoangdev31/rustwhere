import * as fs from "node:fs";
import * as path from "node:path";

export type RuntimePlatform = "darwin" | "linux" | "win32";
export type RuntimeArch = "arm64" | "x64";

export interface RuntimeBinaryOptions {
  platform?: string;
  arch?: string;
  exists?: (filePath: string) => boolean;
}

export function targetTriple(platform: string, arch: string): string {
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    throw new Error(`Unsupported RustWhere platform: ${platform}/${arch}`);
  }
  if (arch !== "arm64" && arch !== "x64") {
    throw new Error(`Unsupported RustWhere architecture: ${platform}/${arch}`);
  }
  return `${platform}-${arch}`;
}

export function bundledBinaryPath(
  extensionPath: string,
  options: RuntimeBinaryOptions = {}
): string {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const target = targetTriple(platform, arch);
  const executable = platform === "win32" ? "rustwhere.exe" : "rustwhere";
  const binary = path.join(extensionPath, "bin", target, executable);
  const exists = options.exists ?? fs.existsSync;
  if (!exists(binary)) {
    throw new Error(
      `RustWhere native binary is not bundled for ${target}. ` +
        "Install a supported VSIX or set rustwhere.binaryPath to a compatible executable."
    );
  }
  return binary;
}

export function resolveBinaryPath(
  extensionPath: string,
  configuredPath: string | undefined,
  options: RuntimeBinaryOptions = {}
): string {
  if (configuredPath && configuredPath.trim().length > 0) {
    return configuredPath;
  }
  return bundledBinaryPath(extensionPath, options);
}
