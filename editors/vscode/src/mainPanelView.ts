import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import {
  CratesIoSearchItem,
  fetchCrateDetails,
  runCargoAdd,
  runCargoRemove,
  runCargoUpdate,
  searchCratesIo,
} from "./cratesRegistry";
import { detectLaravelRust, LaravelRustInfo } from "./laravelRust";
import { RuntimeMonitor, RuntimeSessionSnapshot } from "./runtimeMonitor";
import {
  CargoDependency,
  CargoTarget,
  computeCheckTargetDirs,
  discoverCargoWorkspaces,
  DiscoveredWorkspace,
  formatDirectorySize,
  isExternalVolume,
  resolveEffectiveTmpTarget,
  TargetRunSpec,
} from "./workspace";

const execFileAsync = promisify(execFile);

interface DoctorCheck {
  name: string;
  status: "Ok" | "Warn" | "Missing";
  detail: string;
  hint?: string;
}

interface WorkspaceStateSnapshot {
  lspRunning: boolean;
  udsOnline: boolean;
  targetDirMode: string;
  usingTmp: boolean;
  cacheSize: string;
  checkCommand: string;
  inlayHints: boolean;
  maxThreads: number;
  linkedProjects: string[];
  cargoFeatures: string[];
  allFeatures: boolean;
  workspaces: Array<{
    workspaceRoot: string;
    packages: Array<{
      name: string;
      version: string;
      manifest_path: string;
      indexed: boolean;
      targets: CargoTarget[];
      dependencies: CargoDependency[];
      features: string[];
    }>;
  }>;
  laravel: LaravelRustInfo;
  doctor: DoctorCheck[];
}

export class RustWhereMainPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "rustwhere.mainView";
  private view?: vscode.WebviewView;
  private cachedDoctor: DoctorCheck[] = [];

  constructor(
    private readonly getBinary: () => string,
    private readonly isLspRunning: () => boolean,
    private readonly monitor: RuntimeMonitor
  ) {
    this.monitor.onDidChange((snapshots) => {
      void this.postMessage({ type: "sessionsUpdate", sessions: snapshots });
    });
  }

  refresh(): void {
    void this.pushFullState();
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
    };
    webviewView.webview.html = this.getHtml();

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        void this.pushFullState();
      }
    });

    webviewView.webview.onDidReceiveMessage(
      async (msg: {
        type: string;
        args?: string;
        release?: boolean;
        watch?: boolean;
        id?: string;
        url?: string;
        variablesReference?: number;
        frameId?: number;
        manifestPath?: string;
        file?: string;
        line?: number;
        spec?: TargetRunSpec;
        cmdName?: string;
        cwd?: string;
        pkgName?: string;
        forDebug?: boolean;
        query?: string;
        crateName?: string;
        version?: string;
        features?: string;
        dev?: boolean;
      }) => {
        switch (msg.type) {
          case "ready":
            await this.postMessage({
              type: "sessionsUpdate",
              sessions: this.monitor.getSnapshots(),
            });
            await this.pushFullState(true);
            break;
          case "refreshAll":
            await this.pushFullState(true);
            break;
          case "runCustom":
            await this.launchCustom(
              false,
              msg.args ?? "",
              Boolean(msg.release),
              Boolean(msg.watch)
            );
            break;
          case "debugCustom":
            await this.launchCustom(true, msg.args ?? "", false, false);
            break;
          case "runSpec":
            if (msg.spec) {
              await vscode.commands.executeCommand("rustwhere.runTarget", {
                targetSpec: msg.spec,
              });
            }
            break;
          case "debugSpec":
            if (msg.spec) {
              await vscode.commands.executeCommand("rustwhere.debugTarget", {
                targetSpec: msg.spec,
              });
            }
            break;
          case "runLaravelCmd":
            if (msg.cmdName && msg.cwd && msg.pkgName) {
              await this.runLaravelCommand(
                msg.pkgName,
                msg.cwd,
                msg.cmdName,
                Boolean(msg.forDebug)
              );
            }
            break;
          case "openFile":
            if (msg.file) {
              const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(msg.file));
              const editor = await vscode.window.showTextDocument(doc);
              if (typeof msg.line === "number" && msg.line > 0) {
                const pos = new vscode.Position(msg.line - 1, 0);
                editor.selection = new vscode.Selection(pos, pos);
                editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
              }
            }
            break;
          case "toggleCrate":
            if (msg.manifestPath) {
              await vscode.commands.executeCommand("rustwhere.toggleCrateIndexing", {
                manifestPath: msg.manifestPath,
              });
              await this.pushFullState(false);
            }
            break;
          case "indexAllCrates":
            await vscode.commands.executeCommand("rustwhere.indexAllCrates");
            await this.pushFullState(false);
            break;
          case "stopSession":
            if (msg.id) await this.monitor.stopSession(msg.id);
            break;
          case "restartSession":
            if (msg.id) await this.monitor.restartSession(msg.id);
            break;
          case "toggleWatch":
            if (msg.id) this.monitor.toggleWatch(msg.id);
            break;
          case "removeSession":
            if (msg.id) this.monitor.removeSession(msg.id);
            break;
          case "openUrl":
            if (msg.url) await vscode.commands.executeCommand("rustwhere.openUrl", msg.url);
            break;
          case "openDebugView":
            await vscode.commands.executeCommand("workbench.view.debug");
            break;
          case "toggleVar":
            if (msg.id && typeof msg.variablesReference === "number") {
              await this.monitor.toggleVariableNode(msg.id, msg.variablesReference);
            }
            break;
          case "selectFrame":
            if (msg.id && typeof msg.frameId === "number") {
              await this.monitor.selectFrame(msg.id, msg.frameId);
            }
            break;
          case "evalExpr":
            if (msg.id && typeof msg.args === "string") {
              await this.monitor.evaluateExpression(msg.id, msg.args);
            }
            break;
          case "copyText":
            if (typeof msg.args === "string") {
              await vscode.env.clipboard.writeText(msg.args);
              vscode.window.showInformationMessage(`Copied: ${msg.args}`);
            }
            break;
          case "execCommand":
            if (msg.cmdName) {
              await vscode.commands.executeCommand(msg.cmdName);
              await this.pushFullState(false);
            }
            break;
          case "openSettings":
            await vscode.commands.executeCommand("workbench.action.openSettings", "rustwhere");
            break;
          case "searchCrates":
            await this.handleSearchCrates(msg.query ?? "");
            break;
          case "fetchCrateDetails":
            if (msg.crateName) {
              await this.handleFetchCrateDetails(msg.crateName);
            }
            break;
          case "updateCrate":
            if (msg.manifestPath) {
              await this.handleUpdateCrate(msg.manifestPath, msg.pkgName);
            }
            break;
          case "toggleFeature":
            if (msg.args) {
              await this.handleToggleWorkspaceFeature(msg.args);
            }
            break;
          case "addCrate":
            if (msg.crateName && msg.manifestPath && msg.pkgName) {
              await this.handleAddCrate({
                manifestPath: msg.manifestPath,
                packageName: msg.pkgName,
                crateName: msg.crateName,
                version: msg.version,
                features: msg.features,
                dev: Boolean(msg.dev),
              });
            }
            break;
          case "removeCrate":
            if (msg.crateName && msg.manifestPath && msg.pkgName) {
              await this.handleRemoveCrate({
                manifestPath: msg.manifestPath,
                packageName: msg.pkgName,
                crateName: msg.crateName,
              });
            }
            break;
        }
      }
    );
  }

  private async postMessage(payload: unknown): Promise<void> {
    await this.view?.webview.postMessage(payload);
  }

  private async handleSearchCrates(query: string): Promise<void> {
    const trimmed = query.trim();
    if (!trimmed) {
      await this.postMessage({ type: "crateSearchResults", items: [], query: "" });
      return;
    }
    try {
      const items: CratesIoSearchItem[] = await searchCratesIo(trimmed, 12);
      await this.postMessage({ type: "crateSearchResults", items, query: trimmed });
    } catch (err) {
      await this.postMessage({
        type: "crateSearchResults",
        items: [],
        query: trimmed,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleAddCrate(options: {
    manifestPath: string;
    packageName: string;
    crateName: string;
    version?: string;
    features?: string;
    dev?: boolean;
  }): Promise<void> {
    try {
      await runCargoAdd(options);
      vscode.window.showInformationMessage(
        `Added ${options.crateName} to ${options.packageName}.`
      );
      await this.postMessage({
        type: "crateActionDone",
        crateName: options.crateName,
        ok: true,
      });
      await this.pushFullState(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`cargo add failed: ${msg}`);
      await this.postMessage({
        type: "crateActionDone",
        crateName: options.crateName,
        ok: false,
        error: msg,
      });
    }
  }

  private async handleRemoveCrate(options: {
    manifestPath: string;
    packageName: string;
    crateName: string;
  }): Promise<void> {
    try {
      await runCargoRemove(options);
      vscode.window.showInformationMessage(
        `Removed ${options.crateName} from ${options.packageName}.`
      );
      await this.pushFullState(false);
    } catch (err) {
      vscode.window.showErrorMessage(
        `cargo remove failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleFetchCrateDetails(crateName: string): Promise<void> {
    try {
      const details = await fetchCrateDetails(crateName);
      await this.postMessage({ type: "crateDetails", details });
    } catch (err) {
      await this.postMessage({
        type: "crateDetails",
        details: { name: crateName, versions: [], features: [] },
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleUpdateCrate(manifestPath: string, packageName?: string): Promise<void> {
    try {
      await runCargoUpdate({ manifestPath, packageName });
      vscode.window.showInformationMessage(
        `Updated Cargo lockfile${packageName ? ` for ${packageName}` : ""}.`
      );
      await this.pushFullState(false);
    } catch (err) {
      vscode.window.showErrorMessage(
        `cargo update failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleToggleWorkspaceFeature(featureName: string): Promise<void> {
    const cfg = vscode.workspace.getConfiguration("rustwhere");
    const current = cfg.get<string[]>("cargoFeatures", []);
    const set = new Set(Array.isArray(current) ? current : []);
    if (set.has(featureName)) {
      set.delete(featureName);
    } else {
      set.add(featureName);
    }
    await cfg.update("cargoFeatures", Array.from(set), vscode.ConfigurationTarget.Workspace);
    await this.pushFullState(false);
    const choice = await vscode.window.showInformationMessage(
      `Cargo features updated (${set.size} enabled). Restart LSP to apply?`,
      "Restart LSP"
    );
    if (choice === "Restart LSP") {
      await vscode.commands.executeCommand("rustwhere.restartServer");
    }
  }

  private async pushFullState(refreshDoctor = false): Promise<void> {
    if (!this.view) {
      return;
    }
    const cfg = vscode.workspace.getConfiguration("rustwhere");
    const targetDirMode = cfg.get<string>("targetDirMode", "auto");
    const checkCommand = cfg.get<string>("checkCommand", "check");
    const inlayHints = cfg.get<boolean>("inlayHints", true);
    const maxThreads = cfg.get<number>("maxThreads", 8);
    const linkedProjects = cfg.get<string[]>("linkedProjects", []);
    const cargoFeatures = cfg.get<string[]>("cargoFeatures", []);
    const allFeatures = cfg.get<boolean>("allFeatures", false);

    const discovered = await discoverCargoWorkspaces();
    const wsRoot =
      discovered[0]?.workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

    let udsOnline = false;
    let usingTmp = false;
    let cacheSize = "0 MB";
    if (wsRoot) {
      const dirs = computeCheckTargetDirs(wsRoot);
      udsOnline = fs.existsSync(dirs.udsSocket);
      usingTmp = resolveEffectiveTmpTarget(wsRoot, targetDirMode);
      cacheSize = formatDirectorySize(usingTmp ? dirs.tmpDir : dirs.workspaceSubdir);
    }

    if (refreshDoctor || this.cachedDoctor.length === 0) {
      this.cachedDoctor = await this.runDoctorJson();
    }

    const hasFilter = Array.isArray(linkedProjects) && linkedProjects.length > 0;
    const linkedSet = new Set(linkedProjects);

    const workspaces = discovered.map((ws: DiscoveredWorkspace) => {
      const wsManifest = path.join(ws.workspaceRoot, "Cargo.toml");
      return {
        workspaceRoot: ws.workspaceRoot,
        packages: ws.packages.map((pkg) => ({
          name: pkg.name,
          version: pkg.version,
          manifest_path: pkg.manifest_path,
          indexed: !hasFilter || linkedSet.has(pkg.manifest_path) || linkedSet.has(wsManifest),
          targets: pkg.targets.filter((t) =>
            t.kind.some((k) => k === "bin" || k === "example" || k === "test" || k === "lib")
          ),
          dependencies: (pkg.dependencies ?? []).filter((d) => !d.kind || d.kind === "normal"),
          features: Object.keys(pkg.features ?? {}).filter((f) => f !== "default").sort(),
        })),
      };
    });

    const laravel = detectLaravelRust(discovered);

    const state: WorkspaceStateSnapshot = {
      lspRunning: this.isLspRunning(),
      udsOnline,
      targetDirMode:
        targetDirMode === "auto" && wsRoot
          ? isExternalVolume(wsRoot)
            ? "auto (/tmp)"
            : "auto (local)"
          : targetDirMode,
      usingTmp,
      cacheSize,
      checkCommand,
      inlayHints,
      maxThreads,
      linkedProjects: Array.isArray(linkedProjects) ? linkedProjects : [],
      cargoFeatures: Array.isArray(cargoFeatures) ? cargoFeatures : [],
      allFeatures,
      workspaces,
      laravel,
      doctor: this.cachedDoctor,
    };

    await this.postMessage({ type: "stateUpdate", state });
  }

  private async runDoctorJson(): Promise<DoctorCheck[]> {
    try {
      const { stdout } = await execFileAsync(this.getBinary(), ["doctor", "--json"], {
        timeout: 15_000,
      });
      const parsed = JSON.parse(stdout) as { checks?: DoctorCheck[] };
      return parsed.checks ?? [];
    } catch {
      return [];
    }
  }

  private async runLaravelCommand(
    packageName: string,
    workspaceRoot: string,
    cmdName: string,
    forDebug: boolean
  ): Promise<void> {
    const tokens = cmdName.trim().split(/\s+/).filter(Boolean);
    if (forDebug) {
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(workspaceRoot));
      await vscode.debug.startDebugging(folder, {
        type: "rustwhere",
        name: `${packageName} ${cmdName}`,
        request: "launch",
        workspaceRoot,
        cargo: {
          args: ["build", "-p", packageName],
          cwd: workspaceRoot,
        },
        args: tokens,
        cwd: workspaceRoot,
      });
      return;
    }

    await this.monitor.startManagedRun(
      `${packageName} ${cmdName}`,
      workspaceRoot,
      ["run", "-p", packageName, "--", ...tokens],
      false
    );
  }

  private async launchCustom(
    forDebug: boolean,
    rawArgs: string,
    release: boolean,
    watch: boolean
  ): Promise<void> {
    const workspaces = await discoverCargoWorkspaces();
    const specs: TargetRunSpec[] = [];
    for (const ws of workspaces) {
      for (const pkg of ws.packages) {
        for (const t of pkg.targets) {
          const kind = t.kind[0] ?? "lib";
          if (kind === "bin" || kind === "example" || kind === "test") {
            specs.push({
              packageName: pkg.name,
              targetName: t.name,
              kind,
              workspaceRoot: ws.workspaceRoot,
            });
          }
        }
      }
    }

    if (specs.length === 0) {
      vscode.window.showWarningMessage("No runnable Rust targets found.");
      return;
    }

    let selected = specs[0];
    if (specs.length > 1) {
      const activeFile = vscode.window.activeTextEditor?.document.uri.fsPath;
      const sorted = [...specs].sort((a, b) => {
        const aMatch = activeFile && activeFile.startsWith(a.workspaceRoot) ? 0 : 1;
        const bMatch = activeFile && activeFile.startsWith(b.workspaceRoot) ? 0 : 1;
        return aMatch - bMatch;
      });
      const picked = await vscode.window.showQuickPick(
        sorted.map((s) => ({
          label: `${s.targetName} (${s.kind})`,
          description: s.packageName,
          spec: s,
        })),
        { placeHolder: forDebug ? "Select target to Debug" : "Select target to Run" }
      );
      if (!picked) {
        return;
      }
      selected = picked.spec;
    }

    const extraArgs = rawArgs
      .trim()
      .split(/\s+/)
      .filter((s) => s.length > 0);

    if (forDebug) {
      const cargoArgs =
        selected.kind === "test"
          ? ["test", "--no-run", "-p", selected.packageName, "--test", selected.targetName]
          : ["build", "-p", selected.packageName, "--bin", selected.targetName];
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(selected.workspaceRoot));
      await vscode.debug.startDebugging(folder, {
        type: "rustwhere",
        name: selected.targetName,
        request: "launch",
        workspaceRoot: selected.workspaceRoot,
        cargo: { args: cargoArgs, cwd: selected.workspaceRoot },
        args: extraArgs,
        cwd: selected.workspaceRoot,
      });
      return;
    }

    const cargoArgs =
      selected.kind === "test"
        ? ["test", "-p", selected.packageName, "--test", selected.targetName]
        : ["run", "-p", selected.packageName, "--bin", selected.targetName];
    if (release) {
      cargoArgs.push("--release");
    }
    if (extraArgs.length > 0) {
      cargoArgs.push("--", ...extraArgs);
    }

    await this.monitor.startManagedRun(
      selected.targetName,
      selected.workspaceRoot,
      cargoArgs,
      watch
    );
  }

  private getHtml(): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  :root {
    --bg: var(--vscode-sideBar-background);
    --surface: var(--vscode-editor-background);
    --surface-2: rgba(128, 128, 128, 0.08);
    --border: var(--vscode-panel-border, rgba(128, 128, 128, 0.2));
    --fg: var(--vscode-foreground);
    --muted: var(--vscode-descriptionForeground);
    --accent: var(--vscode-focusBorder, #3b82f6);
    --green: #3fb950;
    --blue: #58a6ff;
    --amber: #d29922;
    --red: #f85149;
    --purple: #a371f7;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--vscode-font-family);
    font-size: 12px;
    line-height: 1.4;
  }

  /* JetBrains / Claude Code Header Toolbar */
  .topbar {
    position: sticky;
    top: 0;
    z-index: 10;
    background: var(--bg);
    border-bottom: 1px solid var(--border);
    padding: 8px 10px 0;
  }
  .header-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-bottom: 8px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex: 0 0 auto;
    background: var(--muted);
  }
  .dot.ok, .dot.running { background: var(--green); box-shadow: 0 0 0 2px rgba(63,185,80,0.18); }
  .dot.debugging { background: var(--blue); box-shadow: 0 0 0 2px rgba(88,166,255,0.18); }
  .dot.building, .dot.warn { background: var(--amber); }
  .dot.failed, .dot.missing { background: var(--red); }
  .dot.stopped { background: #8b949e; }
  .brand-title {
    font-weight: 600;
    font-size: 12px;
    letter-spacing: -0.01em;
  }
  .pill {
    font-size: 10px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--muted);
    border: 1px solid var(--border);
    white-space: nowrap;
  }
  .pill.laravel {
    color: var(--purple);
    border-color: rgba(163, 113, 247, 0.35);
    background: rgba(163, 113, 247, 0.12);
  }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .icon-btn {
    width: 24px;
    height: 24px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    padding: 0;
  }
  .icon-btn:hover {
    color: var(--fg);
    background: var(--surface-2);
  }
  .icon-btn.play:hover { color: var(--green); }
  .icon-btn.debug:hover { color: var(--blue); }
  .icon-btn.danger:hover { color: var(--red); }

  /* Segmented Tab Bar */
  .tabs {
    display: flex;
    gap: 2px;
  }
  .tab {
    flex: 1;
    border: none;
    background: transparent;
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 500;
    padding: 6px 4px;
    cursor: pointer;
    border-bottom: 2px solid transparent;
    transition: color 0.12s, border-color 0.12s;
  }
  .tab:hover { color: var(--fg); }
  .tab.active {
    color: var(--fg);
    font-weight: 600;
    border-bottom-color: var(--accent);
  }

  .content {
    padding: 10px;
  }
  .tab-pane { display: none; }
  .tab-pane.active { display: block; }

  /* Cards & Sections */
  .section-label {
    font-size: 10.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    margin: 12px 0 6px;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .section-label:first-child { margin-top: 2px; }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 8px 10px;
    margin-bottom: 8px;
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .card-title-wrap {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .card-title {
    font-weight: 600;
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .card-sub {
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
  }

  /* Endpoint Banner */
  .endpoint {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-top: 7px;
    padding: 5px 8px;
    border-radius: 5px;
    background: rgba(63, 185, 80, 0.09);
    border: 1px solid rgba(63, 185, 80, 0.25);
  }
  .endpoint-url {
    font-family: var(--vscode-editor-font-family);
    font-size: 11.5px;
    color: var(--green);
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .endpoint-url:hover { text-decoration: underline; }

  /* Inputs & Buttons */
  .input-box {
    width: 100%;
    height: 28px;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, var(--border));
    border-radius: 5px;
    padding: 0 9px;
    font-family: var(--vscode-editor-font-family);
    font-size: 11.5px;
    outline: none;
  }
  .input-box:focus { border-color: var(--accent); }
  .row { display: flex; gap: 6px; align-items: center; }
  .btn {
    height: 26px;
    padding: 0 10px;
    border-radius: 5px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--fg);
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
  }
  .btn:hover { background: rgba(128, 128, 128, 0.18); }
  .btn.primary {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    border-color: transparent;
  }
  .btn.primary:hover { background: var(--vscode-button-hoverBackground); }
  .btn.xs { height: 21px; padding: 0 7px; font-size: 10.5px; border-radius: 4px; }
  .btn.grow { flex: 1; }

  .checks {
    display: flex;
    gap: 12px;
    margin: 7px 0;
  }
  .check {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    color: var(--muted);
    cursor: pointer;
  }

  /* List rows */
  .list-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 4px 6px;
    border-radius: 5px;
  }
  .list-row:hover { background: var(--surface-2); }
  .list-left {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    cursor: pointer;
    flex: 1;
  }
  .list-name {
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .list-meta {
    font-size: 10.5px;
    color: var(--muted);
    font-family: var(--vscode-editor-font-family);
  }
  .dimmed { opacity: 0.55; }

  /* Debug Inspector Tree */
  .paused-box {
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--border);
  }
  .paused-head {
    display: flex;
    justify-content: space-between;
    font-size: 11px;
    color: var(--blue);
    margin-bottom: 5px;
  }
  select.frame-select {
    width: 100%;
    height: 24px;
    background: var(--vscode-dropdown-background, var(--vscode-input-background));
    color: var(--vscode-dropdown-foreground, var(--fg));
    border: 1px solid var(--border);
    border-radius: 4px;
    font-size: 11px;
    padding: 0 6px;
    margin-bottom: 6px;
  }
  .var-tree {
    font-family: var(--vscode-editor-font-family);
    font-size: 11px;
    max-height: 210px;
    overflow: auto;
  }
  .var-row {
    display: flex;
    align-items: baseline;
    gap: 4px;
    padding: 2px 4px;
    border-radius: 3px;
  }
  .var-row.expandable { cursor: pointer; }
  .var-row.expandable:hover { background: var(--surface-2); }
  .var-twist { width: 10px; flex: 0 0 auto; color: var(--muted); font-size: 9px; text-align: center; }
  .var-name { color: var(--vscode-debugTokenExpression-name, #9cdcfe); flex: 0 0 auto; }
  .var-val { color: var(--vscode-debugTokenExpression-string, #ce9178); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .var-type { color: var(--muted); font-size: 10px; margin-left: auto; flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  details { margin-top: 6px; }
  summary { font-size: 11px; color: var(--muted); cursor: pointer; user-select: none; }
  summary:hover { color: var(--fg); }
  pre {
    margin: 5px 0 0;
    padding: 6px 8px;
    background: var(--vscode-textCodeBlock-background);
    border: 1px solid var(--border);
    border-radius: 5px;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--vscode-editor-font-family);
    font-size: 11px;
    max-height: 140px;
    overflow: auto;
  }

  .grid-2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }
  .kv-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 5px 0;
    border-bottom: 1px solid var(--border);
  }
  .kv-row:last-child { border-bottom: none; }
  .empty { font-size: 11.5px; color: var(--muted); padding: 4px 0; }
  .err { color: var(--red); font-size: 11px; }
</style>
</head>
<body>
  <div class="topbar">
    <div class="header-row">
      <div class="brand">
        <span id="lspDot" class="dot"></span>
        <span class="brand-title">RustWhere</span>
        <span id="crateCountPill" class="pill">0 crates</span>
        <span id="laravelPill" class="pill laravel" style="display:none;">Laravel</span>
      </div>
      <div class="toolbar">
        <button id="tbRun" class="icon-btn play" title="Run Active Crate">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M4 3.2v9.6l8.2-4.8L4 3.2z"/></svg>
        </button>
        <button id="tbDebug" class="icon-btn debug" title="Debug Active Crate">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M5 6.5h6v3.8a3 3 0 0 1-6 0V6.5z"/><path d="M6.2 6.5V5a1.8 1.8 0 0 1 3.6 0v1.5"/><path d="M3 8h2M11 8h2M3.5 5.2L5 6.5M12.5 5.2L11 6.5M3.5 11L5 9.8M12.5 11L11 9.8"/></svg>
        </button>
        <button id="tbRestart" class="icon-btn" title="Restart Language Server">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M13 8a5 5 0 1 1-1.3-3.4"/><path d="M13 2.5v2.6h-2.6"/></svg>
        </button>
        <button id="tbRefresh" class="icon-btn" title="Refresh Workspace & Doctor">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2.5 8a5.5 5.5 0 0 1 9.4-3.9M13.5 8a5.5 5.5 0 0 1-9.4 3.9"/><path d="M12 1.8v2.5H9.5M4 14.2v-2.5h2.5"/></svg>
        </button>
        <button id="tbSettings" class="icon-btn" title="RustWhere Settings">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"/></svg>
        </button>
      </div>
    </div>
    <div class="tabs">
      <button class="tab active" data-tab="run">Run</button>
      <button class="tab" data-tab="workspace">Workspace</button>
      <button class="tab" data-tab="tools">Tools</button>
    </div>
  </div>

  <div class="content">
    <div id="tab-run" class="tab-pane active">
      <div class="section-label"><span>Active Sessions</span></div>
      <div id="sessionsList"><div class="empty">No active sessions. Click ▶ or 🐞 to launch.</div></div>

      <div class="section-label"><span>Quick Launch</span></div>
      <div class="card">
        <input id="argsInput" class="input-box" type="text" placeholder="Arguments (e.g. serve --port 8001)" />
        <div class="checks">
          <label class="check"><input id="releaseCheck" type="checkbox" /> Release</label>
          <label class="check"><input id="watchCheck" type="checkbox" /> Watch on save</label>
        </div>
        <div class="row">
          <button id="runBtn" class="btn primary grow">▶ Run</button>
          <button id="debugBtn" class="btn grow">🐞 Debug</button>
        </div>
      </div>

      <div id="laravelSection" style="display:none;">
        <div class="section-label">
          <span>Laravel-Rust Console</span>
          <span id="laravelStats" class="list-meta"></span>
        </div>
        <div id="laravelCommandsCard" class="card"></div>
      </div>
    </div>

    <div id="tab-workspace" class="tab-pane">
      <div class="section-label"><span>Add from crates.io</span></div>
      <div class="card">
        <div class="row" style="margin-bottom:6px;">
          <input id="crateSearchInput" class="input-box" type="text" placeholder="Search crates.io (e.g. serde, sqlx, reqwest)" />
          <button id="crateSearchBtn" class="btn primary">Search</button>
        </div>
        <div class="row" style="margin-bottom:6px;">
          <select id="targetPkgSelect" class="frame-select" style="margin:0;flex:1;"></select>
          <input id="crateFeaturesInput" class="input-box" style="height:24px;flex:1;font-size:11px;" type="text" placeholder="features (a,b)" />
          <label class="check" style="white-space:nowrap;"><input id="crateDevCheck" type="checkbox" /> --dev</label>
        </div>
        <div id="crateSearchStatus" class="empty" style="display:none;"></div>
        <div id="crateSearchResults"></div>
      </div>

      <div class="section-label">
        <span>Crates & Targets</span>
        <button id="indexAllBtn" class="btn xs" style="display:none;">Index All</button>
      </div>
      <div id="cratesList"><div class="empty">Scanning Cargo workspace...</div></div>
    </div>

    <div id="tab-tools" class="tab-pane">
      <div class="section-label"><span>Indexing & Server</span></div>
      <div id="serverConfigCard" class="card"></div>

      <div class="section-label"><span>Toolchain Health</span></div>
      <div id="doctorCard" class="card"><div class="empty">Checking toolchain...</div></div>

      <div class="section-label"><span>Workflows & Integrations</span></div>
      <div class="grid-2">
        <button class="btn" data-cmd="rustwhere.runClippy">Run Clippy</button>
        <button class="btn" data-cmd="rustwhere.runAllTests">Run All Tests</button>
        <button class="btn" data-cmd="rustwhere.installMcpAntigravity">Install MCP</button>
        <button class="btn" data-cmd="rustwhere.copyMcpConfig">Copy MCP JSON</button>
        <button class="btn" data-cmd="rustwhere.androidBuild">Android Build</button>
        <button class="btn" data-cmd="rustwhere.androidAttach">Android Attach</button>
        <button class="btn" data-cmd="rustwhere.copyAndroidSymbolDir">Symbol Dir</button>
        <button class="btn" data-cmd="rustwhere.doctor">Doctor Terminal</button>
      </div>
    </div>
  </div>

  <script>
    const vscode = acquireVsCodeApi();
    let currentSessions = [];
    let currentState = null;

    function esc(s) {
      return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }

    // Tabs
    document.querySelectorAll(".tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
        document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
        btn.classList.add("active");
        document.getElementById("tab-" + btn.getAttribute("data-tab")).classList.add("active");
      });
    });

    // Topbar buttons
    document.getElementById("tbRun").addEventListener("click", () => vscode.postMessage({ type: "execCommand", cmdName: "rustwhere.runActiveCrate" }));
    document.getElementById("tbDebug").addEventListener("click", () => vscode.postMessage({ type: "execCommand", cmdName: "rustwhere.debugActiveCrate" }));
    document.getElementById("tbRestart").addEventListener("click", () => vscode.postMessage({ type: "execCommand", cmdName: "rustwhere.restartServer" }));
    document.getElementById("tbRefresh").addEventListener("click", () => vscode.postMessage({ type: "refreshAll" }));
    document.getElementById("tbSettings").addEventListener("click", () => vscode.postMessage({ type: "openSettings" }));

    document.getElementById("runBtn").addEventListener("click", () => {
      vscode.postMessage({
        type: "runCustom",
        args: document.getElementById("argsInput").value,
        release: document.getElementById("releaseCheck").checked,
        watch: document.getElementById("watchCheck").checked
      });
    });
    document.getElementById("debugBtn").addEventListener("click", () => {
      vscode.postMessage({
        type: "debugCustom",
        args: document.getElementById("argsInput").value
      });
    });
    document.getElementById("indexAllBtn").addEventListener("click", () => vscode.postMessage({ type: "indexAllCrates" }));

    document.querySelectorAll("[data-cmd]").forEach((el) => {
      el.addEventListener("click", () => vscode.postMessage({ type: "execCommand", cmdName: el.getAttribute("data-cmd") }));
    });

    function renderVarNodes(sessionId, nodes, depth) {
      if (!nodes || nodes.length === 0) return '<div class="empty">No variables in scope.</div>';
      return nodes.map((v) => {
        const canExpand = v.variablesReference > 0;
        const twist = canExpand ? (v.expanded ? "▼" : "▶") : "·";
        const pad = depth * 11;
        const childrenHtml = canExpand && v.expanded && v.children ? renderVarNodes(sessionId, v.children, depth + 1) : "";
        return \`
          <div class="var-row \${canExpand ? "expandable" : ""}" style="padding-left:\${pad}px;" \${canExpand ? \`data-var-session="\${esc(sessionId)}" data-var-ref="\${v.variablesReference}"\` : ""} title="\${esc((v.type ? v.type + ": " : "") + v.value)}">
            <span class="var-twist">\${twist}</span>
            <span class="var-name">\${esc(v.name)}:</span>
            <span class="var-val">\${esc(v.value)}</span>
            \${v.type ? \`<span class="var-type">\${esc(v.type)}</span>\` : ""}
          </div>\${childrenHtml}\`;
      }).join("");
    }

    function renderPausedBox(s) {
      if (!s.paused) return "";
      const framesOpts = (s.paused.frames || []).map((f) => {
        const loc = f.sourcePath ? " (" + f.sourcePath.split("/").pop() + ":" + (f.line || "") + ")" : "";
        const sel = f.id === s.paused.activeFrameId ? "selected" : "";
        return \`<option value="\${f.id}" \${sel}>\${esc(f.name + loc)}</option>\`;
      }).join("");
      const evalHtml = s.paused.evalResult
        ? renderVarNodes(s.id, [s.paused.evalResult], 0)
        : (s.paused.evalError ? \`<div class="err" style="margin-bottom:4px;">\${esc(s.paused.evalError)}</div>\` : "");
      return \`
        <div class="paused-box">
          <div class="paused-head">
            <span>Paused (\${esc(s.paused.reason)})</span>
            <span>Inspect nodes</span>
          </div>
          \${framesOpts ? \`<select class="frame-select" data-frame-session="\${esc(s.id)}">\${framesOpts}</select>\` : ""}
          <div class="row" style="margin-bottom:6px;">
            <input class="input-box" style="height:23px;font-size:11px;" type="text" data-eval-input="\${esc(s.id)}" placeholder="Evaluate expr..." />
            <button class="btn xs" data-eval-btn="\${esc(s.id)}">Eval</button>
          </div>
          \${evalHtml}
          <div class="var-tree">\${renderVarNodes(s.id, s.paused.locals || [], 0)}</div>
        </div>\`;
    }

    function renderSessions(sessions) {
      currentSessions = sessions || [];
      const container = document.getElementById("sessionsList");
      if (currentSessions.length === 0) {
        container.innerHTML = '<div class="empty">No active sessions. Click ▶ or 🐞 to launch.</div>';
        return;
      }

      container.innerHTML = currentSessions.map((s) => {
        const active = s.status === "building" || s.status === "running" || s.status === "debugging";
        const meta = [s.status, s.pid ? "PID " + s.pid : ""].filter(Boolean).join(" · ");
        const endpointsHtml = (s.endpoints || []).map((ep) => \`
          <div class="endpoint">
            <span class="endpoint-url" data-open="\${esc(ep.url)}">\${esc(ep.url)}</span>
            <div class="row" style="gap:4px;">
              <button class="btn xs" data-open="\${esc(ep.url)}">Open</button>
              <button class="btn xs" data-copy="\${esc(ep.url)}">Copy</button>
            </div>
          </div>\`).join("");

        const controls = active
          ? \`
            \${s.kind === "run" ? \`<button class="btn xs" data-watch="\${esc(s.id)}">\${s.watch ? "Watch ✓" : "Watch"}</button>\` : \`<button class="btn xs" data-vars="1">Vars</button>\`}
            <button class="icon-btn" data-restart="\${esc(s.id)}" title="Restart">↻</button>
            <button class="icon-btn danger" data-stop="\${esc(s.id)}" title="Stop">■</button>\`
          : \`
            <button class="icon-btn" data-restart="\${esc(s.id)}" title="Re-run">↻</button>
            <button class="icon-btn" data-remove="\${esc(s.id)}" title="Dismiss">✕</button>\`;

        const logsHtml = (s.logs || []).length > 0
          ? \`<details><summary>Logs (\${s.logs.length})</summary><pre>\${esc(s.logs.slice(-12).join("\\n"))}</pre></details>\`
          : "";

        return \`
          <div class="card">
            <div class="card-head">
              <div class="card-title-wrap">
                <span class="dot \${esc(s.status)}"></span>
                <span class="card-title">\${esc(s.name)}</span>
                <span class="card-sub">\${esc(meta)}</span>
              </div>
              <div class="row" style="gap:2px;">\${controls}</div>
            </div>
            \${endpointsHtml}
            \${renderPausedBox(s)}
            \${logsHtml}
          </div>\`;
      }).join("");

      container.querySelectorAll("[data-open]").forEach((el) => el.addEventListener("click", () => vscode.postMessage({ type: "openUrl", url: el.getAttribute("data-open") })));
      container.querySelectorAll("[data-copy]").forEach((el) => el.addEventListener("click", () => vscode.postMessage({ type: "copyText", args: el.getAttribute("data-copy") })));
      container.querySelectorAll("[data-stop]").forEach((el) => el.addEventListener("click", () => vscode.postMessage({ type: "stopSession", id: el.getAttribute("data-stop") })));
      container.querySelectorAll("[data-restart]").forEach((el) => el.addEventListener("click", () => vscode.postMessage({ type: "restartSession", id: el.getAttribute("data-restart") })));
      container.querySelectorAll("[data-watch]").forEach((el) => el.addEventListener("click", () => vscode.postMessage({ type: "toggleWatch", id: el.getAttribute("data-watch") })));
      container.querySelectorAll("[data-remove]").forEach((el) => el.addEventListener("click", () => vscode.postMessage({ type: "removeSession", id: el.getAttribute("data-remove") })));
      container.querySelectorAll("[data-vars]").forEach((el) => el.addEventListener("click", () => vscode.postMessage({ type: "openDebugView" })));
      container.querySelectorAll("[data-var-ref]").forEach((el) => {
        el.addEventListener("click", () => vscode.postMessage({ type: "toggleVar", id: el.getAttribute("data-var-session"), variablesReference: Number(el.getAttribute("data-var-ref")) }));
      });
      container.querySelectorAll("[data-frame-session]").forEach((el) => {
        el.addEventListener("change", () => vscode.postMessage({ type: "selectFrame", id: el.getAttribute("data-frame-session"), frameId: Number(el.value) }));
      });
      container.querySelectorAll("[data-eval-btn]").forEach((el) => {
        const sid = el.getAttribute("data-eval-btn");
        const input = container.querySelector(\`[data-eval-input="\${sid}"]\`);
        const send = () => { if (input && input.value.trim()) vscode.postMessage({ type: "evalExpr", id: sid, args: input.value }); };
        el.addEventListener("click", send);
        if (input) input.addEventListener("keydown", (e) => { if (e.key === "Enter") send(); });
      });
    }

    function renderState(state) {
      currentState = state;
      const lspDot = document.getElementById("lspDot");
      lspDot.className = "dot " + (state.lspRunning ? "ok" : "warn");

      const totalCrates = state.workspaces.reduce((acc, w) => acc + w.packages.length, 0);
      document.getElementById("crateCountPill").textContent = totalCrates + " crate" + (totalCrates === 1 ? "" : "s");

      const laravelPill = document.getElementById("laravelPill");
      const laravelSection = document.getElementById("laravelSection");
      if (state.laravel && state.laravel.detected) {
        laravelPill.style.display = "inline-block";
        laravelSection.style.display = "block";
        document.getElementById("laravelStats").textContent =
          state.laravel.singletonsCount + " DI · " + state.laravel.configSectionsCount + " cfg" +
          (state.laravel.skillsCount ? " · " + state.laravel.skillsCount + " skills" : "");
        const cmdCard = document.getElementById("laravelCommandsCard");
        if (state.laravel.commands.length === 0) {
          cmdCard.innerHTML = '<div class="empty">No #[laravel::console::command] macros found yet.</div>';
        } else {
          cmdCard.innerHTML = state.laravel.commands.map((c) => \`
            <div class="list-row">
              <div class="list-left" data-open-file="\${esc(c.file)}" data-open-line="\${c.line}" title="\${esc(c.description || c.file)}">
                <span class="list-name">\${esc(c.name)}</span>
                <span class="list-meta">\${esc(c.packageName)}</span>
              </div>
              <div class="row" style="gap:2px;">
                <button class="icon-btn play" data-lr-run='\${esc(JSON.stringify(c))}' title="Run command">▶</button>
                <button class="icon-btn debug" data-lr-dbg='\${esc(JSON.stringify(c))}' title="Debug command">🐞</button>
              </div>
            </div>\`).join("");
          cmdCard.querySelectorAll("[data-open-file]").forEach((el) => {
            el.addEventListener("click", () => vscode.postMessage({ type: "openFile", file: el.getAttribute("data-open-file"), line: Number(el.getAttribute("data-open-line")) }));
          });
          cmdCard.querySelectorAll("[data-lr-run]").forEach((el) => {
            el.addEventListener("click", () => {
              const c = JSON.parse(el.getAttribute("data-lr-run"));
              vscode.postMessage({ type: "runLaravelCmd", pkgName: c.packageName, cwd: c.workspaceRoot, cmdName: c.name, forDebug: false });
            });
          });
          cmdCard.querySelectorAll("[data-lr-dbg]").forEach((el) => {
            el.addEventListener("click", () => {
              const c = JSON.parse(el.getAttribute("data-lr-dbg"));
              vscode.postMessage({ type: "runLaravelCmd", pkgName: c.packageName, cwd: c.workspaceRoot, cmdName: c.name, forDebug: true });
            });
          });
        }
      } else {
        laravelPill.style.display = "none";
        laravelSection.style.display = "none";
      }

      // Workspace tab
      document.getElementById("indexAllBtn").style.display = state.linkedProjects.length > 0 ? "inline-flex" : "none";
      const cratesContainer = document.getElementById("cratesList");
      if (state.workspaces.length === 0) {
        cratesContainer.innerHTML = '<div class="empty">No Cargo.toml found in workspace.</div>';
      } else {
        cratesContainer.innerHTML = state.workspaces.flatMap((ws) =>
          ws.packages.map((pkg) => {
            const targetsHtml = pkg.targets.map((t) => {
              const kind = t.kind[0] || "lib";
              const runnable = kind === "bin" || kind === "example" || kind === "test";
              const specJson = esc(JSON.stringify({ packageName: pkg.name, targetName: t.name, kind, workspaceRoot: ws.workspaceRoot }));
              return \`
                <div class="list-row">
                  <div class="list-left" data-open-file="\${esc(t.src_path)}" data-open-line="1">
                    <span class="list-name">\${esc(t.name)}</span>
                    <span class="list-meta">\${esc(kind)}</span>
                  </div>
                  \${runnable ? \`
                    <div class="row" style="gap:2px;">
                      <button class="icon-btn play" data-spec-run='\${specJson}' title="Run">▶</button>
                      <button class="icon-btn debug" data-spec-dbg='\${specJson}' title="Debug">🐞</button>
                    </div>\` : ""}
                </div>\`;
            }).join("");

            const depsHtml = pkg.dependencies.length > 0
              ? \`<details><summary>Dependencies (\${pkg.dependencies.length})</summary><div style="margin-top:4px;">\${pkg.dependencies.map((d) => \`
                <div class="list-row">
                  <div class="list-left" data-open-url="https://crates.io/crates/\${encodeURIComponent(d.name)}" title="Open on crates.io">
                    <span class="list-name">\${esc(d.name)}</span>
                    <span class="list-meta">\${esc(d.req)}</span>
                  </div>
                  <button class="icon-btn danger" data-rm-dep='\${esc(JSON.stringify({ manifestPath: pkg.manifest_path, pkgName: pkg.name, crateName: d.name }))}' title="Remove dependency">✕</button>
                </div>\`).join("")}</div></details>\`
              : "";

            const activeFeatures = new Set(state.cargoFeatures || []);
            const featsHtml = (pkg.features || []).length > 0
              ? \`<details><summary>Cargo Features (\${pkg.features.length})</summary><div class="row" style="flex-wrap:wrap;gap:4px;margin-top:5px;">\${pkg.features.map((f) => {
                  const on = state.allFeatures || activeFeatures.has(f);
                  return \`<button class="btn xs \${on ? "primary" : ""}" data-toggle-feat="\${esc(f)}">\${esc(f)}</button>\`;
                }).join("")}</div></details>\`
              : "";

            return \`
              <div class="card \${pkg.indexed ? "" : "dimmed"}">
                <div class="card-head" style="margin-bottom:6px;">
                  <div class="card-title-wrap">
                    <span class="card-title">\${esc(pkg.name)}</span>
                    <span class="card-sub">v\${esc(pkg.version)}</span>
                  </div>
                  <div class="row" style="gap:4px;">
                    <button class="btn xs" data-update-pkg='\${esc(JSON.stringify({ manifestPath: pkg.manifest_path, pkgName: pkg.name }))}' title="Run cargo update">Update</button>
                    <button class="btn xs" data-toggle-crate="\${esc(pkg.manifest_path)}">\${pkg.indexed ? "Indexed ✓" : "Skipped"}</button>
                  </div>
                </div>
                \${pkg.indexed ? targetsHtml + featsHtml + depsHtml : '<div class="empty">Indexing disabled for faster workspace loading.</div>'}
              </div>\`;
          })
        ).join("");

        cratesContainer.querySelectorAll("[data-open-file]").forEach((el) => {
          el.addEventListener("click", () => vscode.postMessage({ type: "openFile", file: el.getAttribute("data-open-file"), line: 1 }));
        });
        cratesContainer.querySelectorAll("[data-spec-run]").forEach((el) => {
          el.addEventListener("click", () => vscode.postMessage({ type: "runSpec", spec: JSON.parse(el.getAttribute("data-spec-run")) }));
        });
        cratesContainer.querySelectorAll("[data-spec-dbg]").forEach((el) => {
          el.addEventListener("click", () => vscode.postMessage({ type: "debugSpec", spec: JSON.parse(el.getAttribute("data-spec-dbg")) }));
        });
        cratesContainer.querySelectorAll("[data-toggle-crate]").forEach((el) => {
          el.addEventListener("click", () => vscode.postMessage({ type: "toggleCrate", manifestPath: el.getAttribute("data-toggle-crate") }));
        });
        cratesContainer.querySelectorAll("[data-open-url]").forEach((el) => {
          el.addEventListener("click", () => vscode.postMessage({ type: "openUrl", url: el.getAttribute("data-open-url") }));
        });
        cratesContainer.querySelectorAll("[data-rm-dep]").forEach((el) => {
          el.addEventListener("click", () => {
            const payload = JSON.parse(el.getAttribute("data-rm-dep"));
            vscode.postMessage({ type: "removeCrate", ...payload });
          });
        });
        cratesContainer.querySelectorAll("[data-update-pkg]").forEach((el) => {
          el.addEventListener("click", () => {
            const payload = JSON.parse(el.getAttribute("data-update-pkg"));
            vscode.postMessage({ type: "updateCrate", ...payload });
          });
        });
        cratesContainer.querySelectorAll("[data-toggle-feat]").forEach((el) => {
          el.addEventListener("click", () => {
            vscode.postMessage({ type: "toggleFeature", args: el.getAttribute("data-toggle-feat") });
          });
        });

        // Populate Target Package dropdown for crates.io Add
        const targetSelect = document.getElementById("targetPkgSelect");
        const prevSelected = targetSelect.value;
        const allPkgs = state.workspaces.flatMap((ws) => ws.packages);
        targetSelect.innerHTML = allPkgs.map((p) =>
          \`<option value="\${esc(JSON.stringify({ manifestPath: p.manifest_path, pkgName: p.name }))}">\${esc(p.name)}</option>\`
        ).join("");
        if (prevSelected && Array.from(targetSelect.options).some((o) => o.value === prevSelected)) {
          targetSelect.value = prevSelected;
        }
      }

      // Tools tab: Server Config
      document.getElementById("serverConfigCard").innerHTML = \`
        <div class="kv-row">
          <span>LSP & UDS Bridge</span>
          <span class="list-meta">\${state.lspRunning ? "Running" : "Idle"} · \${state.udsOnline ? "UDS OK" : "No UDS"}</span>
        </div>
        <div class="kv-row">
          <span>Check Target (\${esc(state.targetDirMode)})</span>
          <div class="row" style="gap:4px;">
            <span class="list-meta">\${esc(state.cacheSize)}</span>
            <button class="btn xs" data-cmd-btn="rustwhere.toggleTmpTarget">Cycle</button>
            <button class="btn xs" data-cmd-btn="rustwhere.clearCheckCache">Clear</button>
          </div>
        </div>
        <div class="kv-row">
          <span>Background Check</span>
          <button class="btn xs" data-cmd-btn="rustwhere.toggleCheckCommand">\${esc(state.checkCommand)}</button>
        </div>
        <div class="kv-row">
          <span>Inlay Hints</span>
          <button class="btn xs" data-cmd-btn="rustwhere.toggleInlayHints">\${state.inlayHints ? "Enabled" : "Disabled"}</button>
        </div>
        <div class="kv-row">
          <span>Analyzer Threads</span>
          <button class="btn xs" id="threadsBtn">\${state.maxThreads} threads</button>
        </div>\`;

      document.getElementById("serverConfigCard").querySelectorAll("[data-cmd-btn]").forEach((el) => {
        el.addEventListener("click", () => vscode.postMessage({ type: "execCommand", cmdName: el.getAttribute("data-cmd-btn") }));
      });
      document.getElementById("threadsBtn")?.addEventListener("click", () => vscode.postMessage({ type: "openSettings" }));

      // Tools tab: Doctor
      const doctorCard = document.getElementById("doctorCard");
      if (!state.doctor || state.doctor.length === 0) {
        doctorCard.innerHTML = '<div class="empty">Unable to read doctor report.</div>';
      } else {
        doctorCard.innerHTML = state.doctor.map((c) => {
          const cls = c.status === "Ok" ? "ok" : (c.status === "Warn" ? "warn" : "missing");
          return \`
            <div class="kv-row" title="\${esc(c.detail + (c.hint ? "\\n" + c.hint : ""))}">
              <div class="row" style="gap:6px;min-width:0;">
                <span class="dot \${cls}"></span>
                <span style="white-space:nowrap;">\${esc(c.name)}</span>
              </div>
              <span class="list-meta" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:140px;">\${esc(c.detail)}</span>
            </div>\`;
        }).join("");
      }
    }

    function triggerCrateSearch() {
      const q = document.getElementById("crateSearchInput").value.trim();
      const status = document.getElementById("crateSearchStatus");
      if (!q) {
        status.style.display = "none";
        document.getElementById("crateSearchResults").innerHTML = "";
        return;
      }
      status.style.display = "block";
      status.textContent = "Searching crates.io...";
      vscode.postMessage({ type: "searchCrates", query: q });
    }

    document.getElementById("crateSearchBtn").addEventListener("click", triggerCrateSearch);
    document.getElementById("crateSearchInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") triggerCrateSearch();
    });

    function renderCrateSearchResults(msg) {
      const status = document.getElementById("crateSearchStatus");
      const container = document.getElementById("crateSearchResults");
      if (msg.error) {
        status.style.display = "block";
        status.innerHTML = '<span class="err">' + esc(msg.error) + '</span>';
        container.innerHTML = "";
        return;
      }
      const items = msg.items || [];
      if (items.length === 0) {
        status.style.display = msg.query ? "block" : "none";
        status.textContent = msg.query ? "No crates found on crates.io." : "";
        container.innerHTML = "";
        return;
      }
      status.style.display = "none";
      container.innerHTML = items.map((c) => \`
        <div class="list-row" style="flex-direction:column;align-items:stretch;padding:6px 4px;border-top:1px solid var(--border);">
          <div class="row" style="align-items:flex-start;justify-content:space-between;">
            <div style="min-width:0;flex:1;">
              <div class="row" style="gap:5px;">
                <span class="endpoint-url" style="color:var(--blue);font-weight:600;" data-crate-url="\${esc(c.cratesIoUrl)}">\${esc(c.name)}</span>
                <span class="pill" data-ver-pill="\${esc(c.name)}">v\${esc(c.version)}</span>
                <span class="list-meta">\${esc(c.downloadsFormatted)}</span>
              </div>
              \${c.description ? \`<div class="list-meta" style="white-space:normal;margin-top:2px;">\${esc(c.description)}</div>\` : ""}
            </div>
            <div class="row" style="gap:4px;">
              <button class="btn xs" data-opts-crate="\${esc(c.name)}">Options</button>
              <button class="btn xs primary" data-add-crate='\${esc(JSON.stringify({ name: c.name, version: c.version }))}'>+ Add</button>
            </div>
          </div>
          <div data-details-box="\${esc(c.name)}" style="display:none;margin-top:6px;padding:6px;background:var(--surface-2);border-radius:4px;"></div>
        </div>\`).join("");

      container.querySelectorAll("[data-crate-url]").forEach((el) => {
        el.addEventListener("click", () => vscode.postMessage({ type: "openUrl", url: el.getAttribute("data-crate-url") }));
      });
      container.querySelectorAll("[data-opts-crate]").forEach((el) => {
        el.addEventListener("click", () => {
          const name = el.getAttribute("data-opts-crate");
          const box = container.querySelector(\`[data-details-box="\${name}"]\`);
          if (!box) return;
          if (box.style.display === "block") {
            box.style.display = "none";
            return;
          }
          box.style.display = "block";
          box.innerHTML = '<div class="empty">Loading versions & features...</div>';
          vscode.postMessage({ type: "fetchCrateDetails", crateName: name });
        });
      });
      container.querySelectorAll("[data-add-crate]").forEach((el) => {
        el.addEventListener("click", () => {
          const targetSel = document.getElementById("targetPkgSelect");
          if (!targetSel || !targetSel.value) return;
          const target = JSON.parse(targetSel.value);
          const item = JSON.parse(el.getAttribute("data-add-crate"));
          const verSel = container.querySelector(\`[data-ver-select="\${item.name}"]\`);
          const chosenVer = verSel ? verSel.value : item.version;
          const selectedFeats = Array.from(container.querySelectorAll(\`[data-feat-pick="\${item.name}"].primary\`)).map((b) => b.getAttribute("data-feat-name"));
          const globalFeats = document.getElementById("crateFeaturesInput").value.trim();
          const combinedFeats = selectedFeats.length > 0 ? selectedFeats.join(",") : globalFeats;
          el.textContent = "Adding...";
          el.disabled = true;
          vscode.postMessage({
            type: "addCrate",
            manifestPath: target.manifestPath,
            pkgName: target.pkgName,
            crateName: item.name,
            version: chosenVer,
            features: combinedFeats,
            dev: document.getElementById("crateDevCheck").checked
          });
        });
      });
    }

    function renderCrateDetails(msg) {
      const d = msg.details;
      const box = document.querySelector(\`[data-details-box="\${d.name}"]\`);
      if (!box) return;
      if (msg.error) {
        box.innerHTML = '<span class="err">' + esc(msg.error) + '</span>';
        return;
      }
      const verOpts = (d.versions || []).map((v) => \`<option value="\${esc(v)}">v\${esc(v)}</option>\`).join("");
      const featBtns = (d.features || []).slice(0, 20).map((f) =>
        \`<button class="btn xs" data-feat-pick="\${esc(d.name)}" data-feat-name="\${esc(f)}">\${esc(f)}</button>\`
      ).join("");
      box.innerHTML = \`
        <div class="row" style="margin-bottom:5px;">
          <span class="list-meta">Version:</span>
          <select class="frame-select" style="margin:0;flex:1;" data-ver-select="\${esc(d.name)}">\${verOpts}</select>
        </div>
        \${featBtns ? \`<div class="list-meta" style="margin-bottom:4px;">Features:</div><div class="row" style="flex-wrap:wrap;gap:4px;">\${featBtns}</div>\` : '<div class="list-meta">No optional feature flags.</div>'}\`;
      box.querySelectorAll("[data-feat-pick]").forEach((btn) => {
        btn.addEventListener("click", () => btn.classList.toggle("primary"));
      });
    }

    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (msg.type === "sessionsUpdate") renderSessions(msg.sessions);
      else if (msg.type === "stateUpdate") renderState(msg.state);
      else if (msg.type === "crateSearchResults") renderCrateSearchResults(msg);
      else if (msg.type === "crateDetails") renderCrateDetails(msg);
      else if (msg.type === "crateActionDone") {
        document.querySelectorAll("[data-add-crate]").forEach((btn) => {
          const item = JSON.parse(btn.getAttribute("data-add-crate"));
          if (item.name === msg.crateName) {
            btn.disabled = false;
            btn.textContent = msg.ok ? "Added ✓" : "+ Add";
          }
        });
      }
    });

    vscode.postMessage({ type: "ready" });
  </script>
</body>
</html>`;
  }
}
