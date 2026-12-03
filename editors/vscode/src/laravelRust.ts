import * as fs from "node:fs";
import * as path from "node:path";
import { DiscoveredWorkspace } from "./workspace";

export interface LaravelConsoleCommand {
  name: string;
  description?: string;
  file: string;
  line: number;
  workspaceRoot: string;
  packageName: string;
}

export interface LaravelRustInfo {
  detected: boolean;
  commands: LaravelConsoleCommand[];
  skillsCount: number;
  configSectionsCount: number;
  singletonsCount: number;
}

export function detectLaravelRust(workspaces: DiscoveredWorkspace[]): LaravelRustInfo {
  let detected = false;
  const commands: LaravelConsoleCommand[] = [];
  let skillsCount = 0;
  let configSectionsCount = 0;
  let singletonsCount = 0;

  for (const ws of workspaces) {
    const hasLaravelDep = ws.packages.some((pkg) =>
      (pkg.dependencies ?? []).some((d) =>
        d.name === "laravel-rust" || d.name === "laravel" || d.name === "laravel_rust_macros"
      )
    );
    if (!hasLaravelDep) {
      continue;
    }
    detected = true;

    const skillsDir = path.join(ws.workspaceRoot, ".agents", "skills");
    if (fs.existsSync(skillsDir)) {
      try {
        skillsCount += fs
          .readdirSync(skillsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory()).length;
      } catch {
        // Ignore
      }
    }

    for (const pkg of ws.packages) {
      const pkgDir = path.dirname(pkg.manifest_path);
      const srcDir = path.join(pkgDir, "src");
      if (!fs.existsSync(srcDir)) {
        continue;
      }
      for (const file of collectRsFiles(srcDir)) {
        let content: string;
        try {
          content = fs.readFileSync(file, "utf8");
        } catch {
          continue;
        }
        const parsed = scanLaravelRustFile(content, file, ws.workspaceRoot, pkg.name);
        commands.push(...parsed.commands);
        configSectionsCount += parsed.configSectionsCount;
        singletonsCount += parsed.singletonsCount;
      }
    }
  }

  return {
    detected,
    commands,
    skillsCount,
    configSectionsCount,
    singletonsCount,
  };
}

export function scanLaravelRustFile(
  content: string,
  file: string,
  workspaceRoot: string,
  packageName: string
): {
  commands: LaravelConsoleCommand[];
  configSectionsCount: number;
  singletonsCount: number;
} {
  const lines = content.split(/\r?\n/);
  const commands: LaravelConsoleCommand[] = [];
  let configSectionsCount = 0;
  let singletonsCount = 0;

  let pendingCmdAttr: string | undefined;
  let pendingDoc: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();

    if (trimmed.includes("#[laravel::config::section") || trimmed.includes("derive(Section)")) {
      configSectionsCount++;
    }
    if (
      trimmed.includes("#[laravel::container::singleton") ||
      trimmed.includes("#[laravel::container::bind")
    ) {
      singletonsCount++;
    }

    if (trimmed.startsWith("///")) {
      const docLine = trimmed.slice(3).trim();
      if (docLine.length > 0 && !pendingDoc) {
        pendingDoc = docLine;
      }
      continue;
    }

    const cmdMatch = /#\[laravel::console::command(?:\(([^)]*)\))?\]/.exec(trimmed);
    if (cmdMatch) {
      const attrArgs = cmdMatch[1] ?? "";
      const named =
        /(?:name\s*=\s*"([^"]+)"|^\s*"([^"]+)")/.exec(attrArgs);
      pendingCmdAttr = named ? (named[1] ?? named[2]) : "";
      continue;
    }

    if (pendingCmdAttr !== undefined) {
      if (trimmed.startsWith("#[") || trimmed.length === 0) {
        continue;
      }
      const fnMatch = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-zA-Z_][a-zA-Z0-9_]*)/.exec(
        trimmed
      );
      if (fnMatch) {
        const cmdName = pendingCmdAttr.length > 0 ? pendingCmdAttr : fnMatch[1].replace(/_/g, ":");
        commands.push({
          name: cmdName,
          description: pendingDoc,
          file,
          line: i + 1,
          workspaceRoot,
          packageName,
        });
      }
      pendingCmdAttr = undefined;
      pendingDoc = undefined;
      continue;
    }

    if (!trimmed.startsWith("#[")) {
      pendingDoc = undefined;
    }
  }

  return { commands, configSectionsCount, singletonsCount };
}

function collectRsFiles(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".rs")) {
        out.push(full);
      }
    }
  }
  return out;
}
