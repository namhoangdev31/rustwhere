import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";

const execFileAsync = promisify(execFile);

export interface CargoTarget {
  name: string;
  kind: string[];
  src_path: string;
}

export interface CargoDependency {
  name: string;
  req: string;
  kind: string | null;
}

export interface CargoPackage {
  name: string;
  version: string;
  manifest_path: string;
  targets: CargoTarget[];
  dependencies: CargoDependency[];
  features?: Record<string, string[]>;
}

export interface TargetRunSpec {
  packageName: string;
  targetName: string;
  kind: string;
  workspaceRoot: string;
}

export interface DiscoveredWorkspace {
  workspaceRoot: string;
  packages: CargoPackage[];
}

export async function discoverCargoWorkspaces(): Promise<DiscoveredWorkspace[]> {
  const folderRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const manifestRoots = new Set<string>();

  if (folderRoot && fs.existsSync(path.join(folderRoot, "Cargo.toml"))) {
    manifestRoots.add(folderRoot);
  } else {
    const found = await vscode.workspace.findFiles("**/Cargo.toml", "**/target/**", 8);
    for (const uri of found) {
      manifestRoots.add(path.dirname(uri.fsPath));
    }
  }

  const seenWorkspaceRoots = new Set<string>();
  const results: DiscoveredWorkspace[] = [];

  for (const dir of manifestRoots) {
    try {
      const { stdout } = await execFileAsync(
        "cargo",
        ["metadata", "--format-version", "1", "--no-deps"],
        { cwd: dir, timeout: 15_000 }
      );
      const meta = JSON.parse(stdout) as { workspace_root: string; packages: CargoPackage[] };
      if (!seenWorkspaceRoots.has(meta.workspace_root)) {
        seenWorkspaceRoots.add(meta.workspace_root);
        results.push({
          workspaceRoot: meta.workspace_root,
          packages: meta.packages,
        });
      }
    } catch {
      // Skip invalid or unreachable Cargo manifests
    }
  }

  return results;
}

export function isExternalVolume(fsPath: string): boolean {
  let resolved = fsPath;
  try {
    resolved = fs.realpathSync(fsPath);
  } catch {
    // Keep input path
  }
  if (process.platform === "darwin") {
    return resolved.startsWith("/Volumes/") && !resolved.startsWith("/Volumes/Macintosh HD/");
  }
  if (process.platform === "linux") {
    return resolved.startsWith("/mnt/") || resolved.startsWith("/media/");
  }
  return false;
}

export function resolveEffectiveTmpTarget(workspaceRoot: string, mode: string): boolean {
  if (mode === "tmp") {
    return true;
  }
  if (mode === "workspace") {
    return false;
  }
  return isExternalVolume(workspaceRoot);
}

export function workspaceHash(workspaceRoot: string): string {
  const realRoot = fs.existsSync(workspaceRoot)
    ? fs.realpathSync(workspaceRoot)
    : workspaceRoot;
  return crypto.createHash("sha256").update(realRoot).digest("hex").slice(0, 12);
}

export function computeCheckTargetDirs(workspaceRoot: string): {
  workspaceSubdir: string;
  tmpDir: string;
  udsSocket: string;
} {
  const hash = workspaceHash(workspaceRoot);
  return {
    workspaceSubdir: path.join(workspaceRoot, "target", "rustwhere-check"),
    tmpDir: path.join(os.tmpdir(), `rustwhere-${hash}`),
    udsSocket: path.join(os.tmpdir(), `rustwhere-${hash}.sock`),
  };
}

export function formatDirectorySize(dirPath: string): string {
  if (!fs.existsSync(dirPath)) {
    return "0 MB";
  }
  let totalBytes = 0;
  const stack = [dirPath];
  let visited = 0;
  // Cap traversal so large target directories never stall the extension host
  while (stack.length > 0 && visited < 5000) {
    const cur = stack.pop()!;
    visited++;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          totalBytes += fs.statSync(full).size;
        } catch {
          // Ignore transient files
        }
      }
    }
  }
  const mb = totalBytes / (1024 * 1024);
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(2)} GB${visited >= 5000 ? "+" : ""}`;
  }
  return `${mb.toFixed(1)} MB${visited >= 5000 ? "+" : ""}`;
}
