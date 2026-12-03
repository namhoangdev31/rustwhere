import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
} from "vscode-languageclient/node";
import { RustWhereMainPanelProvider } from "./mainPanelView";
import { resolveBinaryPath } from "./runtime";
import { RuntimeMonitor } from "./runtimeMonitor";
import { registerRustWhereTestController } from "./testController";
import {
  computeCheckTargetDirs,
  discoverCargoWorkspaces,
  TargetRunSpec,
} from "./workspace";

interface Runnable {
  label: string;
  location?: {
    targetRange: vscode.Range;
    targetSelectionRange?: vscode.Range;
  };
  kind: "cargo" | string;
  args: {
    workspaceRoot?: string;
    cargoArgs: string[];
    executableArgs?: string[];
  };
}

let client: LanguageClient | undefined;
let lspRunning = false;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
  statusBar.text = "$(tools) rustwhere";
  statusBar.tooltip = "RustWhere LSP & DAP (Click for actions & controls)";
  statusBar.command = "rustwhere.showMenu";
  statusBar.show();
  context.subscriptions.push(statusBar);

  const monitor = new RuntimeMonitor();
  context.subscriptions.push(monitor);

  const mainPanel = new RustWhereMainPanelProvider(
    () => getBinaryPath(context),
    () => lspRunning,
    monitor
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      RustWhereMainPanelProvider.viewType,
      mainPanel
    )
  );

  registerRustWhereTestController(context);
  await startLanguageClient(context, mainPanel);

  context.subscriptions.push(
    vscode.commands.registerCommand("rustwhere.refreshSidebar", () => {
      mainPanel.refresh();
    }),

    vscode.commands.registerCommand("rustwhere.showMenu", async () => {
      const cfg = vscode.workspace.getConfiguration("rustwhere");
      const mode = cfg.get<string>("targetDirMode", "auto");
      const picked = await vscode.window.showQuickPick(
        [
          { label: "$(play) Run Target", command: "rustwhere.runActiveCrate" },
          { label: "$(debug-alt) Debug Target", command: "rustwhere.debugActiveCrate" },
          { label: "$(checklist) Run Cargo Clippy", command: "rustwhere.runClippy" },
          { label: "$(beaker) Run All Workspace Tests", command: "rustwhere.runAllTests" },
          { label: "$(pulse) Run Environment Doctor", command: "rustwhere.doctor" },
          { label: "$(refresh) Restart Language Server", command: "rustwhere.restartServer" },
          {
            label: `$(zap) Cycle Check Target Mode (currently ${mode})`,
            command: "rustwhere.toggleTmpTarget",
          },
          { label: "$(pass-all) Index All Crates", command: "rustwhere.indexAllCrates" },
          { label: "$(trash) Clear Check Cache", command: "rustwhere.clearCheckCache" },
          { label: "$(sparkle) Copy MCP Server Config", command: "rustwhere.copyMcpConfig" },
          { label: "$(device-mobile) Build Android JNI (.so)", command: "rustwhere.androidBuild" },
        ],
        { placeHolder: "RustWhere Core Controls" }
      );
      if (picked) {
        await vscode.commands.executeCommand(picked.command);
      }
    }),

    vscode.commands.registerCommand("rustwhere.toggleTmpTarget", async () => {
      const cfg = vscode.workspace.getConfiguration("rustwhere");
      const current = cfg.get<string>("targetDirMode", "auto");
      const next =
        current === "auto" ? "tmp" : current === "tmp" ? "workspace" : "auto";
      await cfg.update("targetDirMode", next, vscode.ConfigurationTarget.Global);
      mainPanel.refresh();
      const choice = await vscode.window.showInformationMessage(
        `RustWhere check target mode set to "${next}". Restart LSP to apply?`,
        "Restart LSP"
      );
      if (choice === "Restart LSP") {
        await vscode.commands.executeCommand("rustwhere.restartServer");
      }
    }),

    vscode.commands.registerCommand(
      "rustwhere.toggleCrateIndexing",
      async (item?: { manifestPath?: string }) => {
        const manifest = item?.manifestPath;
        if (!manifest) {
          return;
        }
        const cfg = vscode.workspace.getConfiguration("rustwhere");
        const workspaces = await discoverCargoWorkspaces();
        const allManifests = Array.from(
          new Set(
            workspaces.flatMap((ws) =>
              ws.packages.map((p) => p.manifest_path)
            )
          )
        );
        const current = cfg.get<string[]>("linkedProjects", []);
        const activeSet = new Set(
          Array.isArray(current) && current.length > 0 ? current : allManifests
        );

        if (activeSet.has(manifest)) {
          if (activeSet.size <= 1) {
            vscode.window.showWarningMessage("Keep at least one crate indexed.");
            return;
          }
          activeSet.delete(manifest);
        } else {
          activeSet.add(manifest);
        }

        const nextList =
          activeSet.size >= allManifests.length ? [] : Array.from(activeSet);
        await cfg.update("linkedProjects", nextList, vscode.ConfigurationTarget.Workspace);
        mainPanel.refresh();

        const choice = await vscode.window.showInformationMessage(
          nextList.length === 0
            ? "Indexing all crates in workspace. Restart LSP to apply?"
            : `Indexing ${nextList.length}/${allManifests.length} crate(s). Restart LSP to apply?`,
          "Restart LSP"
        );
        if (choice === "Restart LSP") {
          await vscode.commands.executeCommand("rustwhere.restartServer");
        }
      }
    ),

    vscode.commands.registerCommand("rustwhere.indexAllCrates", async () => {
      const cfg = vscode.workspace.getConfiguration("rustwhere");
      await cfg.update("linkedProjects", [], vscode.ConfigurationTarget.Workspace);
      mainPanel.refresh();
      const choice = await vscode.window.showInformationMessage(
        "Reset crate filter: indexing all workspace crates. Restart LSP to apply?",
        "Restart LSP"
      );
      if (choice === "Restart LSP") {
        await vscode.commands.executeCommand("rustwhere.restartServer");
      }
    }),

    vscode.commands.registerCommand("rustwhere.toggleCheckCommand", async () => {
      const cfg = vscode.workspace.getConfiguration("rustwhere");
      const current = cfg.get<string>("checkCommand", "check");
      const next = current === "clippy" ? "check" : "clippy";
      await cfg.update("checkCommand", next, vscode.ConfigurationTarget.Global);
      mainPanel.refresh();
      const choice = await vscode.window.showInformationMessage(
        `RustWhere background check mode set to "${next}". Restart LSP to apply?`,
        "Restart LSP"
      );
      if (choice === "Restart LSP") {
        await vscode.commands.executeCommand("rustwhere.restartServer");
      }
    }),

    vscode.commands.registerCommand("rustwhere.toggleInlayHints", async () => {
      const cfg = vscode.workspace.getConfiguration("rustwhere");
      const current = cfg.get<boolean>("inlayHints", true);
      await cfg.update("inlayHints", !current, vscode.ConfigurationTarget.Global);
      mainPanel.refresh();
      const choice = await vscode.window.showInformationMessage(
        `RustWhere Inlay Hints ${!current ? "enabled" : "disabled"}. Restart LSP to apply?`,
        "Restart LSP"
      );
      if (choice === "Restart LSP") {
        await vscode.commands.executeCommand("rustwhere.restartServer");
      }
    }),

    vscode.commands.registerCommand("rustwhere.clearCheckCache", async () => {
      const workspaces = await discoverCargoWorkspaces();
      const root =
        workspaces[0]?.workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!root) {
        vscode.window.showWarningMessage("No Cargo workspace open.");
        return;
      }
      const { workspaceSubdir, tmpDir } = computeCheckTargetDirs(root);
      let removed = 0;
      for (const dir of [workspaceSubdir, tmpDir]) {
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true });
          removed++;
        }
      }
      mainPanel.refresh();
      vscode.window.showInformationMessage(
        removed > 0
          ? `Cleared ${removed} RustWhere check cache folder(s).`
          : "No RustWhere check cache found."
      );
    }),

    vscode.commands.registerCommand("rustwhere.runClippy", async () => {
      const workspaces = await discoverCargoWorkspaces();
      const ws =
        workspaces[0]?.workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!ws) {
        vscode.window.showWarningMessage("Open a Rust workspace first.");
        return;
      }
      const task = new vscode.Task(
        { type: "rustwhere", command: "clippy" },
        vscode.TaskScope.Workspace,
        "cargo clippy",
        "RustWhere",
        new vscode.ProcessExecution("cargo", ["clippy", "--all-targets"], { cwd: ws })
      );
      await vscode.tasks.executeTask(task);
    }),

    vscode.commands.registerCommand("rustwhere.runAllTests", async () => {
      const workspaces = await discoverCargoWorkspaces();
      const ws =
        workspaces[0]?.workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!ws) {
        vscode.window.showWarningMessage("Open a Rust workspace first.");
        return;
      }
      const task = new vscode.Task(
        { type: "rustwhere", command: "test" },
        vscode.TaskScope.Workspace,
        "cargo test --workspace",
        "RustWhere",
        new vscode.ProcessExecution("cargo", ["test", "--workspace"], { cwd: ws })
      );
      await vscode.tasks.executeTask(task);
    }),

    vscode.commands.registerCommand("rustwhere.installMcpAntigravity", async () => {
      const confirm = await vscode.window.showInformationMessage(
        "Register `rustwhere mcp` in ~/.gemini/antigravity/mcp_config.json?",
        { modal: true },
        "Install MCP"
      );
      if (confirm !== "Install MCP") {
        return;
      }
      const workspaces = await discoverCargoWorkspaces();
      const ws =
        workspaces[0]?.workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const args = ["mcp", "--install"];
      if (ws) {
        args.push("--workspace", ws);
      }
      const task = new vscode.Task(
        { type: "rustwhere", command: "mcp-install" },
        vscode.TaskScope.Workspace,
        "RustWhere Install MCP",
        "RustWhere",
        new vscode.ProcessExecution(getBinaryPath(context), args)
      );
      await vscode.tasks.executeTask(task);
    }),

    vscode.commands.registerCommand("rustwhere.copyMcpConfig", async () => {
      const bin = getBinaryPath(context);
      const workspaces = await discoverCargoWorkspaces();
      const ws =
        workspaces[0]?.workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const args = ws ? ["mcp", "--workspace", ws] : ["mcp"];
      const snippet = JSON.stringify(
        {
          mcpServers: {
            rustwhere: {
              command: bin,
              args,
            },
          },
        },
        null,
        2
      );
      await vscode.env.clipboard.writeText(snippet);
      vscode.window.showInformationMessage("Copied RustWhere MCP config JSON to clipboard.");
    }),

    vscode.commands.registerCommand("rustwhere.androidBuild", async () => {
      const workspaces = await discoverCargoWorkspaces();
      const ws =
        workspaces[0]?.workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!ws) {
        vscode.window.showWarningMessage("Open a Rust workspace first.");
        return;
      }
      const abi = await vscode.window.showQuickPick(
        ["arm64-v8a", "x86_64", "armeabi-v7a"],
        { placeHolder: "Select Android ABI to build with cargo-ndk" }
      );
      if (!abi) {
        return;
      }
      const task = new vscode.Task(
        { type: "rustwhere", command: "android" },
        vscode.TaskScope.Workspace,
        `RustWhere Android (${abi})`,
        "RustWhere",
        new vscode.ProcessExecution(getBinaryPath(context), [
          "android",
          "build",
          "--workspace",
          ws,
          "--abi",
          abi,
        ])
      );
      await vscode.tasks.executeTask(task);
    }),

    vscode.commands.registerCommand("rustwhere.androidAttach", async () => {
      const workspaces = await discoverCargoWorkspaces();
      const ws =
        workspaces[0]?.workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!ws) {
        vscode.window.showWarningMessage("Open a Rust workspace first.");
        return;
      }
      const pkgId = await vscode.window.showInputBox({
        prompt: "Android applicationId / package name (e.g. com.example.myapp)",
        placeHolder: "com.example.myapp",
      });
      if (!pkgId) {
        return;
      }
      const abi = await vscode.window.showQuickPick(
        ["arm64-v8a", "x86_64", "armeabi-v7a"],
        { placeHolder: "Select target device ABI" }
      );
      if (!abi) {
        return;
      }
      const task = new vscode.Task(
        { type: "rustwhere", command: "android-attach" },
        vscode.TaskScope.Workspace,
        `RustWhere Android Attach (${pkgId})`,
        "RustWhere",
        new vscode.ProcessExecution(getBinaryPath(context), [
          "android",
          "attach",
          "--workspace",
          ws,
          "--package",
          pkgId,
          "--abi",
          abi,
        ])
      );
      await vscode.tasks.executeTask(task);
    }),

    vscode.commands.registerCommand("rustwhere.bootstrapDap", async () => {
      const task = new vscode.Task(
        { type: "rustwhere", command: "dap-bootstrap" },
        vscode.TaskScope.Workspace,
        "RustWhere Bootstrap DAP",
        "RustWhere",
        new vscode.ProcessExecution(getBinaryPath(context), ["dap", "--bootstrap"])
      );
      await vscode.tasks.executeTask(task);
    }),

    vscode.commands.registerCommand("rustwhere.copyAndroidSymbolDir", async () => {
      const workspaces = await discoverCargoWorkspaces();
      const ws =
        workspaces[0]?.workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!ws) {
        vscode.window.showWarningMessage("Open a Rust workspace first.");
        return;
      }
      const abi = await vscode.window.showQuickPick(
        [
          { label: "arm64-v8a", triple: "aarch64-linux-android" },
          { label: "x86_64", triple: "x86_64-linux-android" },
          { label: "armeabi-v7a", triple: "armv7-linux-androideabi" },
        ],
        { placeHolder: "Select Android ABI for Symbol Directory path" }
      );
      if (!abi) {
        return;
      }
      const symbolDir = path.join(ws, "target", abi.triple, "debug");
      await vscode.env.clipboard.writeText(symbolDir);
      vscode.window.showInformationMessage(`Copied Symbol Directory path: ${symbolDir}`);
    }),

    vscode.commands.registerCommand("rustwhere.expandMacro", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== "rust") {
        vscode.window.showWarningMessage("Open a .rs file and place the cursor on a macro first.");
        return;
      }
      if (!client) {
        vscode.window.showWarningMessage("RustWhere LSP is not running yet.");
        return;
      }
      try {
        const pos = editor.selection.active;
        const res = await client.sendRequest<{ name?: string; expansion?: string } | null>(
          "rust-analyzer/expandMacro",
          {
            textDocument: { uri: editor.document.uri.toString() },
            position: { line: pos.line, character: pos.character },
          }
        );
        if (!res || !res.expansion) {
          vscode.window.showInformationMessage("No macro found at the current cursor position.");
          return;
        }
        const doc = await vscode.workspace.openTextDocument({
          language: "rust",
          content: `// Expanded macro: ${res.name ?? "macro"}\n\n${res.expansion}\n`,
        });
        await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
      } catch (err) {
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }),

    vscode.commands.registerCommand("rustwhere.openUrl", async (url?: string) => {
      if (typeof url === "string" && url.length > 0) {
        await vscode.env.openExternal(vscode.Uri.parse(url));
      }
    }),

    vscode.commands.registerCommand("rustwhere.runTarget", async (item?: { targetSpec?: TargetRunSpec }) => {
      const spec = item?.targetSpec;
      if (!spec) {
        return;
      }
      const args = buildCargoArgsForSpec(spec, false);
      await monitor.startManagedRun(spec.targetName, spec.workspaceRoot, args);
    }),

    vscode.commands.registerCommand("rustwhere.debugTarget", async (item?: { targetSpec?: TargetRunSpec }) => {
      const spec = item?.targetSpec;
      if (!spec) {
        return;
      }
      const cargoArgs = buildCargoArgsForSpec(spec, true);
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(spec.workspaceRoot));
      await vscode.debug.startDebugging(folder, {
        type: "rustwhere",
        name: `Debug ${spec.targetName}`,
        request: "launch",
        workspaceRoot: spec.workspaceRoot,
        cargo: {
          args: cargoArgs,
          cwd: spec.workspaceRoot,
        },
        args: [],
        cwd: spec.workspaceRoot,
      });
    }),

    vscode.commands.registerCommand("rustwhere.restartServer", async () => {
      if (client) {
        await client.restart();
        lspRunning = true;
        vscode.window.showInformationMessage("RustWhere language server restarted.");
      } else {
        await startLanguageClient(context, mainPanel);
      }
      mainPanel.refresh();
    }),

    vscode.commands.registerCommand("rustwhere.doctor", async () => {
      const task = new vscode.Task(
        { type: "rustwhere", command: "doctor" },
        vscode.TaskScope.Workspace,
        "RustWhere Doctor",
        "RustWhere",
        new vscode.ProcessExecution(getBinaryPath(context), ["doctor"])
      );
      await vscode.tasks.executeTask(task);
    }),

    vscode.commands.registerCommand("rustwhere.runActiveCrate", async () => {
      const spec = await pickActiveTargetSpec();
      if (spec) {
        await vscode.commands.executeCommand("rustwhere.runTarget", { targetSpec: spec });
      }
    }),

    vscode.commands.registerCommand("rustwhere.debugActiveCrate", async () => {
      const spec = await pickActiveTargetSpec();
      if (spec) {
        await vscode.commands.executeCommand("rustwhere.debugTarget", { targetSpec: spec });
      }
    }),

    vscode.commands.registerCommand("rustwhere.runRunnable", async (runnable: Runnable) => {
      const args = [...runnable.args.cargoArgs];
      if (runnable.args.executableArgs && runnable.args.executableArgs.length > 0) {
        args.push("--", ...runnable.args.executableArgs);
      }
      const cwd =
        runnable.args.workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ".";
      await monitor.startManagedRun(runnable.label, cwd, args);
    }),

    vscode.commands.registerCommand("rustwhere.debugRunnable", async (runnable: Runnable) => {
      const cargoArgs = [...runnable.args.cargoArgs];
      if (cargoArgs[0] === "run") {
        cargoArgs[0] = "build";
      } else if (cargoArgs[0] === "test" && !cargoArgs.includes("--no-run")) {
        cargoArgs.splice(1, 0, "--no-run");
      }

      const folder = runnable.args.workspaceRoot
        ? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(runnable.args.workspaceRoot))
        : vscode.workspace.workspaceFolders?.[0];
      const workspaceRoot = runnable.args.workspaceRoot ?? folder?.uri.fsPath;
      await vscode.debug.startDebugging(folder, {
        type: "rustwhere",
        name: `Debug ${runnable.label}`,
        request: "launch",
        workspaceRoot,
        cargo: {
          args: cargoArgs,
          cwd: workspaceRoot,
        },
        args: runnable.args.executableArgs ?? [],
        cwd: workspaceRoot,
      });
    }),

    vscode.debug.registerDebugConfigurationProvider(
      "rustwhere",
      new RustWhereDebugConfigProvider(),
      vscode.DebugConfigurationProviderTriggerKind.Initial
    ),
    vscode.debug.registerDebugConfigurationProvider(
      "rustwhere",
      new RustWhereDebugConfigProvider(),
      vscode.DebugConfigurationProviderTriggerKind.Dynamic
    ),

    vscode.debug.registerDebugAdapterTrackerFactory("rustwhere", {
      createDebugAdapterTracker(session: vscode.DebugSession): vscode.DebugAdapterTracker {
        return monitor.registerDebugSession(session);
      },
    }),

    vscode.debug.onDidStartDebugSession((session) => {
      if (
        session.type === "rustwhere" &&
        vscode.workspace
          .getConfiguration("rustwhere")
          .get<boolean>("stayInSidebarOnDebug", true)
      ) {
        setTimeout(() => {
          void vscode.commands.executeCommand("workbench.view.extension.rustwhere");
        }, 250);
      }
    }),

    vscode.debug.onDidTerminateDebugSession((session) => {
      monitor.markDebugSessionTerminated(session);
    }),

    vscode.debug.registerDebugAdapterDescriptorFactory("rustwhere", {
      createDebugAdapterDescriptor(session: vscode.DebugSession): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
        const bin = getBinaryPath(context);
        const ws = typeof session.configuration.workspaceRoot === "string"
          ? session.configuration.workspaceRoot
          : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const args = ws ? ["dap", "--workspace", ws] : ["dap"];
        return new vscode.DebugAdapterExecutable(bin, args);
      },
    }),

    vscode.languages.registerCodeLensProvider(
      { language: "rust", scheme: "file" },
      new RustWhereRunnablesCodeLensProvider()
    )
  );
}

export async function deactivate(): Promise<void> {
  lspRunning = false;
  if (client) {
    await client.stop();
  }
}

function getBinaryPath(context?: vscode.ExtensionContext): string {
  const configured = vscode.workspace
    .getConfiguration("rustwhere")
    .get<string>("binaryPath", "");
  return resolveBinaryPath(context?.extensionPath ?? __dirname, configured);
}

async function startLanguageClient(
  context: vscode.ExtensionContext,
  mainPanel: RustWhereMainPanelProvider
): Promise<void> {
  const cfg = vscode.workspace.getConfiguration("rustwhere");
  const bin = getBinaryPath(context);
  const discovered = await discoverCargoWorkspaces();
  const ws =
    discovered[0]?.workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  const args = ["lsp", "--max-threads", String(cfg.get<number>("maxThreads", 8))];
  if (ws) {
    args.push("--workspace", ws);
  }
  const targetDirMode = cfg.get<string>("targetDirMode", "auto");
  if (targetDirMode === "tmp") {
    args.push("--tmp-target");
  } else if (targetDirMode === "workspace") {
    args.push("--no-tmp-target");
  }
  if (!cfg.get<boolean>("autoIgnore", true)) {
    args.push("--no-auto-ignore");
  }
  const checkCmd = cfg.get<string>("checkCommand", "check");
  if (checkCmd) {
    args.push("--check-command", checkCmd);
  }
  if (!cfg.get<boolean>("inlayHints", true)) {
    args.push("--no-inlay-hints");
  }

  const configuredLinked = cfg.get<string[]>("linkedProjects", []);
  const linkedPaths =
    Array.isArray(configuredLinked) && configuredLinked.length > 0
      ? configuredLinked
      : discovered.length > 1
        ? discovered.map((d) => path.join(d.workspaceRoot, "Cargo.toml"))
        : [];
  for (const manifest of linkedPaths) {
    args.push("--linked-project", manifest);
  }

  const allFeatures = cfg.get<boolean>("allFeatures", false);
  if (allFeatures) {
    args.push("--all-features");
  }
  const cargoFeatures = cfg.get<string[]>("cargoFeatures", []);
  if (Array.isArray(cargoFeatures)) {
    for (const feat of cargoFeatures) {
      if (feat.trim().length > 0) {
        args.push("--cargo-feature", feat.trim());
      }
    }
  }

  const extraArgs = cfg.get<string[]>("extraLspArgs", []);
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push(...extraArgs);
  }

  const serverOptions: ServerOptions = {
    command: bin,
    args,
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: "file", language: "rust" }],
  };

  client = new LanguageClient("rustwhere", "RustWhere LSP", serverOptions, clientOptions);
  await client.start();
  lspRunning = true;
  mainPanel.refresh();
  context.subscriptions.push({
    dispose: () => {
      lspRunning = false;
      void client?.stop();
    },
  });
}

class RustWhereRunnablesCodeLensProvider implements vscode.CodeLensProvider {
  async provideCodeLenses(
    document: vscode.TextDocument,
    token: vscode.CancellationToken
  ): Promise<vscode.CodeLens[]> {
    if (!client) {
      return [];
    }
    try {
      const runnables = await client.sendRequest<Runnable[]>(
        "experimental/runnables",
        {
          textDocument: { uri: document.uri.toString() },
          position: null,
        },
        token
      );
      if (!Array.isArray(runnables)) {
        return [];
      }

      const lenses: vscode.CodeLens[] = [];
      for (const r of runnables) {
        if (!r.location || r.kind !== "cargo") {
          continue;
        }
        const range = r.location.targetSelectionRange ?? r.location.targetRange;
        lenses.push(
          new vscode.CodeLens(range, {
            title: "▶ Run",
            command: "rustwhere.runRunnable",
            arguments: [r],
          }),
          new vscode.CodeLens(range, {
            title: "🐞 Debug",
            command: "rustwhere.debugRunnable",
            arguments: [r],
          })
        );
      }
      return lenses;
    } catch {
      return [];
    }
  }
}

function buildCargoArgsForSpec(spec: TargetRunSpec, forDebug: boolean): string[] {
  if (spec.kind === "test") {
    return forDebug
      ? ["test", "--no-run", "-p", spec.packageName, "--test", spec.targetName]
      : ["test", "-p", spec.packageName, "--test", spec.targetName];
  }
  if (spec.kind === "example") {
    return forDebug
      ? ["build", "-p", spec.packageName, "--example", spec.targetName]
      : ["run", "-p", spec.packageName, "--example", spec.targetName];
  }
  return forDebug
    ? ["build", "-p", spec.packageName, "--bin", spec.targetName]
    : ["run", "-p", spec.packageName, "--bin", spec.targetName];
}

async function pickActiveTargetSpec(): Promise<TargetRunSpec | undefined> {
  const workspaces = await discoverCargoWorkspaces();
  const specs: TargetRunSpec[] = [];
  for (const ws of workspaces) {
    for (const pkg of ws.packages) {
      for (const t of pkg.targets) {
        const primaryKind = t.kind[0] ?? "lib";
        if (primaryKind === "bin" || primaryKind === "example" || primaryKind === "test") {
          specs.push({
            packageName: pkg.name,
            targetName: t.name,
            kind: primaryKind,
            workspaceRoot: ws.workspaceRoot,
          });
        }
      }
    }
  }

  if (specs.length === 0) {
    vscode.window.showWarningMessage("No runnable Rust bin/test/example targets found in workspace.");
    return undefined;
  }
  if (specs.length === 1) {
    return specs[0];
  }

  const activeFile = vscode.window.activeTextEditor?.document.uri.fsPath;
  const sorted = [...specs].sort((a, b) => {
    const aMatch = activeFile && activeFile.startsWith(a.workspaceRoot) ? 0 : 1;
    const bMatch = activeFile && activeFile.startsWith(b.workspaceRoot) ? 0 : 1;
    return aMatch - bMatch;
  });

  const picked = await vscode.window.showQuickPick(
    sorted.map((spec) => ({
      label: `${spec.targetName} (${spec.kind})`,
      description: spec.packageName,
      spec,
    })),
    { placeHolder: "Select Rust target to run/debug" }
  );
  return picked?.spec;
}

class RustWhereDebugConfigProvider implements vscode.DebugConfigurationProvider {
  async provideDebugConfigurations(
    folder: vscode.WorkspaceFolder | undefined
  ): Promise<vscode.DebugConfiguration[]> {
    const workspaces = await discoverCargoWorkspaces();
    const configs: vscode.DebugConfiguration[] = [];

    for (const ws of workspaces) {
      if (folder && !ws.workspaceRoot.startsWith(folder.uri.fsPath)) {
        continue;
      }
      for (const pkg of ws.packages) {
        for (const t of pkg.targets) {
          const kind = t.kind[0];
          if (kind === "bin") {
            configs.push({
              type: "rustwhere",
              request: "launch",
              name: `RustWhere: Debug ${t.name}`,
              workspaceRoot: ws.workspaceRoot,
              cargo: {
                args: ["build", "-p", pkg.name, "--bin", t.name],
                cwd: ws.workspaceRoot,
              },
              args: [],
              cwd: ws.workspaceRoot,
            });
          } else if (kind === "test") {
            configs.push({
              type: "rustwhere",
              request: "launch",
              name: `RustWhere: Debug test ${t.name}`,
              workspaceRoot: ws.workspaceRoot,
              cargo: {
                args: ["test", "--no-run", "-p", pkg.name, "--test", t.name],
                cwd: ws.workspaceRoot,
              },
              args: [],
              cwd: ws.workspaceRoot,
            });
          }
        }
      }
    }

    if (configs.length === 0) {
      const wsPath = folder?.uri.fsPath ?? "${workspaceFolder}";
      configs.push({
        type: "rustwhere",
        request: "launch",
        name: "RustWhere: Debug Binary",
        workspaceRoot: wsPath,
        cargo: {
          args: ["build"],
          cwd: wsPath,
        },
        args: [],
        cwd: wsPath,
      });
    }

    return configs;
  }

  resolveDebugConfiguration(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration
  ): vscode.ProviderResult<vscode.DebugConfiguration> {
    if (!config.type && !config.request && !config.name) {
      const wsPath = folder?.uri.fsPath;
      if (!wsPath) {
        return undefined;
      }
      return {
        type: "rustwhere",
        request: "launch",
        name: "RustWhere: Debug Binary",
        workspaceRoot: wsPath,
        cargo: {
          args: ["build"],
          cwd: wsPath,
        },
        args: [],
        cwd: wsPath,
      };
    }

    if (!config.workspaceRoot && folder) {
      config.workspaceRoot = folder.uri.fsPath;
    }
    return config;
  }
}
