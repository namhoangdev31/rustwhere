import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { discoverCargoWorkspaces } from "./workspace";

interface TestMeta {
  packageName: string;
  workspaceRoot: string;
  fnName: string;
  integrationTarget?: string;
}

const TEST_ATTR_RE =
  /^\s*#\[(?:[a-zA-Z0-9_]+::)*test(?:\([^\)]*\))?\]\s*$/;
const FN_NAME_RE = /^\s*(?:async\s+)?fn\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/;

export function registerRustWhereTestController(
  context: vscode.ExtensionContext
): vscode.TestController {
  const controller = vscode.tests.createTestController("rustwhereTests", "RustWhere Tests");
  const metadata = new WeakMap<vscode.TestItem, TestMeta>();

  const refreshTests = async () => {
    const workspaces = await discoverCargoWorkspaces();
    const seenPkgIds = new Set<string>();

    for (const ws of workspaces) {
      for (const pkg of ws.packages) {
        const pkgDir = path.dirname(pkg.manifest_path);
        const pkgId = `${ws.workspaceRoot}::${pkg.name}`;
        seenPkgIds.add(pkgId);

        let pkgItem = controller.items.get(pkgId);
        if (!pkgItem) {
          pkgItem = controller.createTestItem(pkgId, pkg.name, vscode.Uri.file(pkgDir));
          controller.items.add(pkgItem);
        }

        const discoveredTests = discoverTestsInPackage(pkgDir);
        const keepChildIds = new Set<string>();

        for (const t of discoveredTests) {
          const id = `${pkgId}::${t.file}::${t.line}::${t.fnName}`;
          keepChildIds.add(id);
          const existing = pkgItem.children.get(id);
          const item =
            existing ??
            controller.createTestItem(id, t.fnName, vscode.Uri.file(t.file));
          item.range = new vscode.Range(t.line, 0, t.line, 1);
          metadata.set(item, {
            packageName: pkg.name,
            workspaceRoot: ws.workspaceRoot,
            fnName: t.fnName,
            integrationTarget: t.integrationTarget,
          });
          pkgItem.children.add(item);
        }

        for (const [childId] of pkgItem.children) {
          if (!keepChildIds.has(childId)) {
            pkgItem.children.delete(childId);
          }
        }
      }
    }

    for (const [pkgId] of controller.items) {
      if (!seenPkgIds.has(pkgId)) {
        controller.items.delete(pkgId);
      }
    }
  };

  controller.refreshHandler = async () => {
    await refreshTests();
  };

  controller.createRunProfile(
    "Run Rust Tests",
    vscode.TestRunProfileKind.Run,
    async (request, token) => {
      await runTestRequest(controller, metadata, request, token);
    },
    true
  );

  controller.createRunProfile(
    "Debug Rust Test",
    vscode.TestRunProfileKind.Debug,
    async (request) => {
      await debugTestRequest(controller, metadata, request);
    },
    true
  );

  void refreshTests();

  context.subscriptions.push(
    controller,
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.languageId === "rust") {
        void refreshTests();
      }
    })
  );

  return controller;
}

interface DiscoveredTestFn {
  file: string;
  line: number;
  fnName: string;
  integrationTarget?: string;
}

function discoverTestsInPackage(pkgDir: string): DiscoveredTestFn[] {
  const results: DiscoveredTestFn[] = [];
  for (const sub of ["src", "tests"]) {
    const dir = path.join(pkgDir, sub);
    if (!fs.existsSync(dir)) {
      continue;
    }
    const rsFiles = collectRsFiles(dir);
    for (const file of rsFiles) {
      const integrationTarget =
        sub === "tests" ? path.basename(file, ".rs") : undefined;
      let content: string;
      try {
        content = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const lines = content.split(/\r?\n/);
      let sawTestAttr = false;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (TEST_ATTR_RE.test(line)) {
          sawTestAttr = true;
          continue;
        }
        if (sawTestAttr) {
          if (line.trim().startsWith("#[") || line.trim().length === 0) {
            continue;
          }
          const fnMatch = FN_NAME_RE.exec(line);
          if (fnMatch) {
            results.push({
              file,
              line: i,
              fnName: fnMatch[1],
              integrationTarget,
            });
          }
          sawTestAttr = false;
        }
      }
    }
  }
  return results;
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

function collectLeafItems(
  controller: vscode.TestController,
  include?: readonly vscode.TestItem[]
): vscode.TestItem[] {
  const leaves: vscode.TestItem[] = [];
  const visit = (item: vscode.TestItem) => {
    if (item.children.size === 0) {
      leaves.push(item);
      return;
    }
    for (const [, child] of item.children) {
      visit(child);
    }
  };
  if (include && include.length > 0) {
    for (const item of include) {
      visit(item);
    }
  } else {
    for (const [, item] of controller.items) {
      visit(item);
    }
  }
  return leaves;
}

async function runTestRequest(
  controller: vscode.TestController,
  metadata: WeakMap<vscode.TestItem, TestMeta>,
  request: vscode.TestRunRequest,
  token: vscode.CancellationToken
): Promise<void> {
  const run = controller.createTestRun(request);
  const leaves = collectLeafItems(controller, request.include);
  for (const item of leaves) {
    run.enqueued(item);
  }

  // Group leaf tests by workspaceRoot + packageName
  const byPackage = new Map<string, { ws: string; pkg: string; items: vscode.TestItem[] }>();
  for (const item of leaves) {
    const meta = metadata.get(item);
    if (!meta) {
      run.skipped(item);
      continue;
    }
    const key = `${meta.workspaceRoot}::${meta.packageName}`;
    let group = byPackage.get(key);
    if (!group) {
      group = { ws: meta.workspaceRoot, pkg: meta.packageName, items: [] };
      byPackage.set(key, group);
    }
    group.items.push(item);
  }

  for (const group of byPackage.values()) {
    if (token.isCancellationRequested) {
      break;
    }
    for (const item of group.items) {
      run.started(item);
    }

    const filterSingle = group.items.length === 1 ? metadata.get(group.items[0]) : undefined;
    const args = ["test", "-p", group.pkg];
    if (filterSingle?.integrationTarget) {
      args.push("--test", filterSingle.integrationTarget);
    }
    if (filterSingle) {
      args.push(filterSingle.fnName);
    }

    const output = await execCargoTest(group.ws, args, token, (chunk) => {
      run.appendOutput(chunk.replace(/\r?\n/g, "\r\n"));
    });

    const parsedStatuses = parseCargoTestOutput(output.combined);
    for (const item of group.items) {
      const meta = metadata.get(item);
      if (!meta) {
        continue;
      }
      const match = findStatusForFn(parsedStatuses, meta.fnName);
      if (match?.status === "ok") {
        run.passed(item);
      } else if (match?.status === "failed") {
        const msg = new vscode.TestMessage(match.detail ?? `Test ${meta.fnName} failed`);
        if (item.uri && item.range) {
          msg.location = new vscode.Location(item.uri, item.range);
        }
        run.failed(item, msg);
      } else if (match?.status === "ignored") {
        run.skipped(item);
      } else if (output.exitCode === 0) {
        run.passed(item);
      } else {
        run.failed(item, new vscode.TestMessage("Test run exited with non-zero status"));
      }
    }
  }

  run.end();
}

async function debugTestRequest(
  controller: vscode.TestController,
  metadata: WeakMap<vscode.TestItem, TestMeta>,
  request: vscode.TestRunRequest
): Promise<void> {
  const leaves = collectLeafItems(controller, request.include);
  const first = leaves[0];
  if (!first) {
    return;
  }
  const meta = metadata.get(first);
  if (!meta) {
    return;
  }

  const cargoArgs = ["test", "--no-run", "-p", meta.packageName];
  if (meta.integrationTarget) {
    cargoArgs.push("--test", meta.integrationTarget);
  }
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(meta.workspaceRoot));
  await vscode.debug.startDebugging(folder, {
    type: "rustwhere",
    name: `Debug test ${meta.fnName}`,
    request: "launch",
    workspaceRoot: meta.workspaceRoot,
    cargo: {
      args: cargoArgs,
      cwd: meta.workspaceRoot,
    },
    args: [meta.fnName, "--nocapture"],
    cwd: meta.workspaceRoot,
  });
}

function execCargoTest(
  cwd: string,
  args: string[],
  token: vscode.CancellationToken,
  onOutput: (chunk: string) => void
): Promise<{ exitCode: number; combined: string }> {
  return new Promise((resolve) => {
    const child = spawn("cargo", args, { cwd });
    let combined = "";

    child.stdout.on("data", (d: Buffer) => {
      const s = d.toString();
      combined += s;
      onOutput(s);
    });
    child.stderr.on("data", (d: Buffer) => {
      const s = d.toString();
      combined += s;
      onOutput(s);
    });

    const cancelDisp = token.onCancellationRequested(() => {
      child.kill("SIGTERM");
    });

    child.on("close", (code) => {
      cancelDisp.dispose();
      resolve({ exitCode: code ?? 1, combined });
    });
  });
}

interface ParsedTestOutcome {
  name: string;
  status: "ok" | "failed" | "ignored";
  detail?: string;
}

function parseCargoTestOutput(output: string): ParsedTestOutcome[] {
  const outcomes: ParsedTestOutcome[] = [];
  const lineRe = /^test\s+([^\s]+)\s+\.\.\.\s+(ok|FAILED|ignored)\s*$/;
  for (const line of output.split(/\r?\n/)) {
    const m = lineRe.exec(line.trim());
    if (m) {
      const rawStatus = m[2];
      outcomes.push({
        name: m[1],
        status: rawStatus === "ok" ? "ok" : rawStatus === "FAILED" ? "failed" : "ignored",
      });
    }
  }

  for (const outcome of outcomes) {
    if (outcome.status === "failed") {
      const marker = `---- ${outcome.name} stdout ----`;
      const idx = output.indexOf(marker);
      if (idx !== -1) {
        const rest = output.slice(idx + marker.length);
        const end = rest.search(/\n(---- .* stdout ----|failures:)/);
        outcome.detail = (end === -1 ? rest : rest.slice(0, end)).trim();
      }
    }
  }
  return outcomes;
}

function findStatusForFn(
  outcomes: ParsedTestOutcome[],
  fnName: string
): ParsedTestOutcome | undefined {
  return outcomes.find(
    (o) => o.name === fnName || o.name.endsWith(`::${fnName}`)
  );
}
