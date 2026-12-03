import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface CratesIoSearchItem {
  name: string;
  version: string;
  downloads: number;
  downloadsFormatted: string;
  description: string;
  cratesIoUrl: string;
}

export interface CratesIoDetails {
  name: string;
  versions: string[];
  features: string[];
}

interface CratesIoApiResponse {
  crates?: Array<{
    name?: string;
    max_stable_version?: string | null;
    newest_version?: string;
    downloads?: number;
    description?: string | null;
  }>;
}

interface CratesIoDetailApiResponse {
  versions?: Array<{
    num?: string;
    yanked?: boolean;
    features?: Record<string, string[]>;
  }>;
}

export function formatDownloads(count: number): string {
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(1)}M`;
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(1)}K`;
  }
  return String(count);
}

export async function searchCratesIo(
  query: string,
  perPage = 12
): Promise<CratesIoSearchItem[]> {
  const trimmed = query.trim();
  if (!trimmed) {
    return [];
  }
  const url = `https://crates.io/api/v1/crates?q=${encodeURIComponent(trimmed)}&per_page=${perPage}`;
  const resp = await fetch(url, {
    headers: {
      "User-Agent": "rustwhere-ide-extension/0.1.0 (https://github.com/rustwhere)",
      Accept: "application/json",
    },
  });
  if (!resp.ok) {
    throw new Error(`crates.io returned HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as CratesIoApiResponse;
  return (data.crates ?? [])
    .filter((c) => typeof c.name === "string" && c.name.length > 0)
    .map((c) => {
      const name = c.name!;
      const version = c.max_stable_version || c.newest_version || "*";
      const downloads = c.downloads ?? 0;
      return {
        name,
        version,
        downloads,
        downloadsFormatted: formatDownloads(downloads),
        description: (c.description ?? "").trim(),
        cratesIoUrl: `https://crates.io/crates/${encodeURIComponent(name)}`,
      };
    });
}

export async function fetchCrateDetails(crateName: string): Promise<CratesIoDetails> {
  const url = `https://crates.io/api/v1/crates/${encodeURIComponent(crateName)}`;
  const resp = await fetch(url, {
    headers: {
      "User-Agent": "rustwhere-ide-extension/0.1.0 (https://github.com/rustwhere)",
      Accept: "application/json",
    },
  });
  if (!resp.ok) {
    throw new Error(`crates.io returned HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as CratesIoDetailApiResponse;
  const activeVersions = (data.versions ?? []).filter((v) => v.num && !v.yanked);
  const versions = activeVersions.slice(0, 15).map((v) => v.num!);
  const latestFeatures = activeVersions[0]?.features ?? {};
  const features = Object.keys(latestFeatures)
    .filter((f) => f !== "default")
    .sort();
  return { name: crateName, versions, features };
}

export function buildCargoAddArgs(options: {
  crateName: string;
  version?: string;
  features?: string;
  dev?: boolean;
  packageName?: string;
}): string[] {
  const spec =
    options.version && options.version !== "*"
      ? `${options.crateName}@${options.version}`
      : options.crateName;
  const args = ["add", spec];
  if (options.packageName) {
    args.push("-p", options.packageName);
  }
  if (options.dev) {
    args.push("--dev");
  }
  if (options.features && options.features.trim().length > 0) {
    args.push("-F", options.features.trim());
  }
  return args;
}

export async function runCargoAdd(options: {
  manifestPath: string;
  packageName: string;
  crateName: string;
  version?: string;
  features?: string;
  dev?: boolean;
}): Promise<string> {
  const cwd = path.dirname(options.manifestPath);
  const args = buildCargoAddArgs({
    crateName: options.crateName,
    version: options.version,
    features: options.features,
    dev: options.dev,
    packageName: options.packageName,
  });
  const { stdout, stderr } = await execFileAsync("cargo", args, {
    cwd,
    timeout: 60_000,
  });
  return `${stdout}\n${stderr}`.trim();
}

export async function runCargoRemove(options: {
  manifestPath: string;
  packageName: string;
  crateName: string;
}): Promise<string> {
  const cwd = path.dirname(options.manifestPath);
  const args = ["remove", options.crateName, "-p", options.packageName];
  const { stdout, stderr } = await execFileAsync("cargo", args, {
    cwd,
    timeout: 30_000,
  });
  return `${stdout}\n${stderr}`.trim();
}

export async function runCargoUpdate(options: {
  manifestPath: string;
  packageName?: string;
}): Promise<string> {
  const cwd = path.dirname(options.manifestPath);
  const args = ["update"];
  if (options.packageName) {
    args.push("-p", options.packageName);
  }
  const { stdout, stderr } = await execFileAsync("cargo", args, {
    cwd,
    timeout: 60_000,
  });
  return `${stdout}\n${stderr}`.trim();
}
