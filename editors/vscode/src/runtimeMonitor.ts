import { ChildProcess, execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import * as vscode from "vscode";

const execFileAsync = promisify(execFile);

export type SessionStatus = "building" | "running" | "debugging" | "stopped" | "failed";

export interface DetectedEndpoint {
  url: string;
  port: number;
  source: "log" | "socket";
}

export interface DebugVariableNode {
  name: string;
  value: string;
  type?: string;
  variablesReference: number;
  expanded?: boolean;
  children?: DebugVariableNode[];
}

export interface DebugFrameSummary {
  id: number;
  name: string;
  sourcePath?: string;
  line?: number;
}

export interface PausedDebugState {
  reason: string;
  threadId: number;
  activeFrameId: number;
  frames: DebugFrameSummary[];
  locals: DebugVariableNode[];
  evalResult?: DebugVariableNode;
  evalError?: string;
}

export interface RuntimeSessionSnapshot {
  id: string;
  name: string;
  kind: "run" | "debug";
  status: SessionStatus;
  cwd: string;
  cargoArgs: string[];
  pid?: number;
  startedAt: number;
  exitCode?: number | null;
  endpoints: DetectedEndpoint[];
  logs: string[];
  watch: boolean;
  paused?: PausedDebugState;
}

interface InternalSession {
  id: string;
  name: string;
  kind: "run" | "debug";
  status: SessionStatus;
  cwd: string;
  cargoArgs: string[];
  pid?: number;
  startedAt: number;
  exitCode?: number | null;
  endpoints: Map<number, DetectedEndpoint>;
  logs: string[];
  watch: boolean;
  restarting?: boolean;
  child?: ChildProcess;
  debugSession?: vscode.DebugSession;
  restartFn?: () => Promise<void>;
  paused?: PausedDebugState;
}

const MAX_LOG_LINES = 25;

export class RuntimeMonitor implements vscode.Disposable {
  private readonly sessions = new Map<string, InternalSession>();
  private readonly emitter = new vscode.EventEmitter<RuntimeSessionSnapshot[]>();
  readonly onDidChange = this.emitter.event;

  private readonly portStatusBar: vscode.StatusBarItem;
  private readonly pollTimer: NodeJS.Timeout;
  private saveDebounceTimer?: NodeJS.Timeout;
  private readonly pendingSavedFiles = new Set<string>();
  private readonly disposables: vscode.Disposable[] = [];
  private seq = 0;

  constructor() {
    this.portStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 9);
    this.portStatusBar.hide();

    this.pollTimer = setInterval(() => {
      void this.pollActiveSessionPorts();
    }, 2000);

    this.disposables.push(
      this.portStatusBar,
      this.emitter,
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.languageId === "rust") {
          this.scheduleRustFileSaved(doc.uri.fsPath);
        }
      })
    );
  }

  dispose(): void {
    clearInterval(this.pollTimer);
    if (this.saveDebounceTimer) {
      clearTimeout(this.saveDebounceTimer);
    }
    for (const s of this.sessions.values()) {
      this.killProcessTree(s);
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }

  getSnapshots(): RuntimeSessionSnapshot[] {
    return Array.from(this.sessions.values())
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        status: s.status,
        cwd: s.cwd,
        cargoArgs: s.cargoArgs,
        pid: s.pid,
        startedAt: s.startedAt,
        exitCode: s.exitCode,
        endpoints: Array.from(s.endpoints.values()).sort((a, b) => a.port - b.port),
        logs: [...s.logs],
        watch: s.watch,
        paused: s.paused ? structuredClone(s.paused) : undefined,
      }));
  }

  async startManagedRun(
    label: string,
    cwd: string,
    cargoArgs: string[],
    watch = false
  ): Promise<void> {
    const id = `run-${++this.seq}`;
    const session: InternalSession = {
      id,
      name: label,
      kind: "run",
      status: "building",
      cwd,
      cargoArgs: [...cargoArgs],
      startedAt: Date.now(),
      endpoints: new Map(),
      logs: [`$ cargo ${cargoArgs.join(" ")}`],
      watch,
    };
    session.restartFn = async () => {
      await this.stopSession(id);
      this.sessions.delete(id);
      await this.startManagedRun(label, cwd, cargoArgs, session.watch);
    };

    this.sessions.set(id, session);
    this.notify();

    const writeEmitter = new vscode.EventEmitter<string>();
    const closeEmitter = new vscode.EventEmitter<number | void>();

    const pty: vscode.Pseudoterminal = {
      onDidWrite: writeEmitter.event,
      onDidClose: closeEmitter.event,
      open: () => {
        writeEmitter.fire(`\x1b[36m[rustwhere]\x1b[0m cargo ${cargoArgs.join(" ")}\r\n`);
        const child = spawn("cargo", cargoArgs, {
          cwd,
          env: { ...process.env, CARGO_TERM_COLOR: "always" },
        });
        session.child = child;
        session.pid = child.pid;
        this.notify();

        const handleChunk = (chunk: Buffer) => {
          const text = chunk.toString();
          writeEmitter.fire(text.replace(/\r?\n/g, "\r\n"));
          this.ingestOutput(session, text);
        };

        child.stdout?.on("data", handleChunk);
        child.stderr?.on("data", handleChunk);
        child.on("close", (code) => {
          session.exitCode = code;
          session.child = undefined;
          session.status = code === 0 ? "stopped" : "failed";
          this.notify();
          closeEmitter.fire(code ?? 0);
        });
        child.on("error", (err) => {
          this.ingestOutput(session, err.message);
          session.status = "failed";
          this.notify();
          closeEmitter.fire(1);
        });
      },
      close: () => {
        this.killProcessTree(session);
      },
    };

    const task = new vscode.Task(
      { type: "rustwhere", id },
      vscode.TaskScope.Workspace,
      `cargo ${label}`,
      "RustWhere",
      new vscode.CustomExecution(async () => pty)
    );
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      focus: false,
      panel: vscode.TaskPanelKind.Dedicated,
      clear: true,
    };
    await vscode.tasks.executeTask(task);
  }

  registerDebugSession(debugSession: vscode.DebugSession): vscode.DebugAdapterTracker {
    const id = `dbg-${debugSession.id}`;
    const cwd =
      (typeof debugSession.configuration.cwd === "string"
        ? debugSession.configuration.cwd
        : undefined) ??
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
      "";
    const cargoArgs = Array.isArray(debugSession.configuration.cargo?.args)
      ? (debugSession.configuration.cargo.args as string[])
      : [];

    const cleanName = debugSession.name.replace(/^(RustWhere:\s*)?Debug\s+/i, "");
    const session: InternalSession = {
      id,
      name: cleanName,
      kind: "debug",
      status: "building",
      cwd,
      cargoArgs,
      startedAt: Date.now(),
      endpoints: new Map(),
      logs: [],
      watch: true,
      debugSession,
      restartFn: async () => {
        if (vscode.debug.activeDebugSession?.id === debugSession.id) {
          await vscode.commands.executeCommand("workbench.action.debug.restart");
          return;
        }
        await vscode.debug.stopDebugging(debugSession);
        await vscode.debug.startDebugging(
          debugSession.workspaceFolder,
          debugSession.configuration
        );
      },
    };
    this.sessions.set(id, session);
    this.notify();

    return {
      onDidSendMessage: (msg: {
        type?: string;
        event?: string;
        body?: {
          output?: string;
          category?: string;
          systemProcessId?: number;
          reason?: string;
          threadId?: number;
        };
      }) => {
        if (msg.type === "event") {
          if (msg.event === "process" && typeof msg.body?.systemProcessId === "number") {
            session.pid = msg.body.systemProcessId;
            session.status = "debugging";
            this.notify();
            if (
              vscode.workspace
                .getConfiguration("rustwhere")
                .get<boolean>("stayInSidebarOnDebug", true)
            ) {
              setTimeout(() => {
                void vscode.commands.executeCommand("workbench.view.extension.rustwhere");
              }, 80);
            }
          } else if (msg.event === "output" && typeof msg.body?.output === "string") {
            const text = msg.body.output;
            const trimmed = text.trim();
            const isLldbNoise =
              trimmed.startsWith("(lldb)") ||
              trimmed.startsWith("Running initCommands:") ||
              trimmed.startsWith("Executing commands in ");
            if (!isLldbNoise) {
              if (session.status === "building") {
                session.status = "debugging";
              }
              this.ingestOutput(session, text);
            }
          } else if (msg.event === "stopped") {
            session.status = "debugging";
            const reason = msg.body?.reason ?? "paused";
            const threadId = msg.body?.threadId;
            void this.refreshPausedState(session, reason, threadId);
          } else if (msg.event === "continued") {
            session.paused = undefined;
            this.notify();
          } else if (msg.event === "terminated" || msg.event === "exited") {
            session.paused = undefined;
            if (session.status !== "failed") {
              session.status = "stopped";
            }
            this.notify();
          }
        }
      },
    };
  }

  markDebugSessionTerminated(debugSession: vscode.DebugSession): void {
    const id = `dbg-${debugSession.id}`;
    const session = this.sessions.get(id);
    if (session) {
      session.paused = undefined;
      session.status = "stopped";
      this.notify();
    }
  }

  async toggleVariableNode(sessionId: string, variablesReference: number): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session?.paused || !session.debugSession || variablesReference <= 0) {
      return;
    }

    const roots = [...session.paused.locals];
    if (session.paused.evalResult) {
      roots.push(session.paused.evalResult);
    }
    const node = findVariableNode(roots, variablesReference);
    if (!node) {
      return;
    }

    if (node.expanded) {
      node.expanded = false;
      this.notify();
      return;
    }

    if (!node.children) {
      try {
        const resp = (await session.debugSession.customRequest("variables", {
          variablesReference,
        })) as { variables?: Array<{ name: string; value: string; type?: string; variablesReference: number }> };
        node.children = (resp.variables ?? []).map((v) => ({
          name: v.name,
          value: v.value,
          type: v.type,
          variablesReference: v.variablesReference ?? 0,
        }));
      } catch {
        node.children = [];
      }
    }
    node.expanded = true;
    this.notify();
  }

  async selectFrame(sessionId: string, frameId: number): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session?.paused || !session.debugSession) {
      return;
    }
    session.paused.activeFrameId = frameId;
    session.paused.locals = await this.fetchFrameLocals(session.debugSession, frameId);
    this.notify();
  }

  async evaluateExpression(sessionId: string, expression: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    const trimmed = expression.trim();
    if (!session?.paused || !session.debugSession || !trimmed) {
      return;
    }
    try {
      const resp = (await session.debugSession.customRequest("evaluate", {
        expression: trimmed,
        frameId: session.paused.activeFrameId,
        context: "watch",
      })) as { result: string; type?: string; variablesReference?: number };
      session.paused.evalError = undefined;
      session.paused.evalResult = {
        name: trimmed,
        value: resp.result,
        type: resp.type,
        variablesReference: resp.variablesReference ?? 0,
      };
    } catch (err) {
      session.paused.evalResult = undefined;
      session.paused.evalError = err instanceof Error ? err.message : String(err);
    }
    this.notify();
  }

  private async refreshPausedState(
    session: InternalSession,
    reason: string,
    threadIdHint?: number
  ): Promise<void> {
    const dbg = session.debugSession;
    if (!dbg) {
      return;
    }
    try {
      let threadId = threadIdHint;
      if (typeof threadId !== "number") {
        const threadsResp = (await dbg.customRequest("threads")) as {
          threads?: Array<{ id: number }>;
        };
        threadId = threadsResp.threads?.[0]?.id;
      }
      if (typeof threadId !== "number") {
        return;
      }

      const stResp = (await dbg.customRequest("stackTrace", {
        threadId,
        startFrame: 0,
        levels: 6,
      })) as {
        stackFrames?: Array<{
          id: number;
          name: string;
          source?: { path?: string; name?: string };
          line?: number;
        }>;
      };

      const frames: DebugFrameSummary[] = (stResp.stackFrames ?? []).map((f) => ({
        id: f.id,
        name: f.name,
        sourcePath: f.source?.path ?? f.source?.name,
        line: f.line,
      }));
      const topFrame = frames[0];
      if (!topFrame) {
        return;
      }

      const locals = await this.fetchFrameLocals(dbg, topFrame.id);
      session.paused = {
        reason,
        threadId,
        activeFrameId: topFrame.id,
        frames,
        locals,
      };
      this.notify();
    } catch {
      // Session may resume before inspection completes
    }
  }

  private async fetchFrameLocals(
    dbg: vscode.DebugSession,
    frameId: number
  ): Promise<DebugVariableNode[]> {
    const scopesResp = (await dbg.customRequest("scopes", { frameId })) as {
      scopes?: Array<{ name: string; variablesReference: number; expensive?: boolean }>;
    };
    const scopes = (scopesResp.scopes ?? []).filter(
      (sc) => !sc.expensive && sc.variablesReference > 0
    );
    const out: DebugVariableNode[] = [];
    for (const sc of scopes.slice(0, 2)) {
      const varsResp = (await dbg.customRequest("variables", {
        variablesReference: sc.variablesReference,
      })) as {
        variables?: Array<{ name: string; value: string; type?: string; variablesReference: number }>;
      };
      for (const v of varsResp.variables ?? []) {
        out.push({
          name: v.name,
          value: v.value,
          type: v.type,
          variablesReference: v.variablesReference ?? 0,
        });
      }
    }
    return out;
  }

  async stopSession(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) {
      return;
    }
    if (session.debugSession) {
      await vscode.debug.stopDebugging(session.debugSession);
    }
    this.killProcessTree(session);
    session.status = "stopped";
    this.notify();
  }

  async restartSession(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session?.restartFn) {
      await session.restartFn();
    }
  }

  toggleWatch(id: string): void {
    const session = this.sessions.get(id);
    if (session) {
      session.watch = !session.watch;
      this.notify();
    }
  }

  removeSession(id: string): void {
    const session = this.sessions.get(id);
    if (session) {
      this.killProcessTree(session);
      this.sessions.delete(id);
      this.notify();
    }
  }

  private scheduleRustFileSaved(filePath: string): void {
    this.pendingSavedFiles.add(filePath);
    if (this.saveDebounceTimer) {
      clearTimeout(this.saveDebounceTimer);
    }
    this.saveDebounceTimer = setTimeout(() => {
      const files = Array.from(this.pendingSavedFiles);
      this.pendingSavedFiles.clear();
      this.saveDebounceTimer = undefined;
      void this.handleRustFilesSaved(files);
    }, 250);
  }

  private isFileRelevantToSession(session: InternalSession, filePath: string): boolean {
    if (session.cwd.length === 0 || filePath.startsWith(session.cwd)) {
      return true;
    }
    const fileWs = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath))?.uri.fsPath;
    const cwdWs = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(session.cwd))?.uri.fsPath;
    return Boolean(fileWs && cwdWs && fileWs === cwdWs);
  }

  private async handleRustFilesSaved(filePaths: string[]): Promise<void> {
    const now = Date.now();
    const watched = Array.from(this.sessions.values()).filter((s) => {
      if (!s.watch || s.restarting) {
        return false;
      }
      const isActiveRun =
        s.kind === "run" &&
        (s.status === "running" || s.status === "building" || s.status === "failed");
      const isActiveDebug =
        s.kind === "debug" &&
        (s.status === "debugging" || s.status === "building") &&
        now - s.startedAt > 500;
      if (!isActiveRun && !isActiveDebug) {
        return false;
      }
      return filePaths.some((fp) => this.isFileRelevantToSession(s, fp));
    });

    for (const s of watched) {
      if (!s.restartFn || s.restarting) {
        continue;
      }
      s.restarting = true;
      try {
        await s.restartFn();
      } finally {
        s.restarting = false;
      }
    }
  }

  private killProcessTree(session: InternalSession): void {
    const pid = session.child?.pid ?? session.pid;
    if (!pid) {
      return;
    }
    try {
      session.child?.kill("SIGTERM");
    } catch {
      // Ignore already exited
    }
    if (process.platform !== "win32") {
      try {
        void execFileAsync("pkill", ["-TERM", "-P", String(pid)]).catch(() => undefined);
      } catch {
        // Ignore
      }
    }
  }

  private ingestOutput(session: InternalSession, raw: string): void {
    const clean = stripAnsi(raw);
    let changed = false;

    for (const rawLine of clean.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      const trimmed = line.trim();
      if (
        !trimmed ||
        trimmed.startsWith("(lldb)") ||
        trimmed.startsWith("Running initCommands:") ||
        trimmed.startsWith("Executing commands in ")
      ) {
        continue;
      }

      // Detect transition from cargo compilation to running binary
      if (
        session.status === "building" &&
        (line.includes("Running `") || line.includes("listening") || line.includes("Listening"))
      ) {
        session.status = session.kind === "debug" ? "debugging" : "running";
        changed = true;
      }

      for (const ep of extractEndpointsFromLine(line)) {
        if (!session.endpoints.has(ep.port)) {
          session.endpoints.set(ep.port, ep);
          if (session.status === "building") {
            session.status = session.kind === "debug" ? "debugging" : "running";
          }
          changed = true;
        }
      }

      session.logs.push(line);
      if (session.logs.length > MAX_LOG_LINES) {
        session.logs.shift();
      }
      changed = true;
    }

    if (changed) {
      this.notify();
    }
  }

  private async pollActiveSessionPorts(): Promise<void> {
    if (process.platform === "win32") {
      return;
    }
    const active = Array.from(this.sessions.values()).filter(
      (s) => (s.status === "running" || s.status === "debugging" || s.status === "building") && s.pid
    );
    if (active.length === 0) {
      return;
    }

    let changed = false;
    for (const s of active) {
      if (!s.pid) {
        continue;
      }
      try {
        const pids = await collectPidTree(s.pid);
        if (pids.length === 0) {
          continue;
        }
        const { stdout } = await execFileAsync(
          "lsof",
          ["-nP", "-a", "-p", pids.join(","), "-iTCP", "-sTCP:LISTEN"],
          { timeout: 1500 }
        );
        for (const ep of parseLsofPorts(stdout)) {
          if (!s.endpoints.has(ep.port)) {
            s.endpoints.set(ep.port, ep);
            if (s.status === "building") {
              s.status = s.kind === "debug" ? "debugging" : "running";
            }
            changed = true;
          }
        }
      } catch {
        // lsof returns non-zero when no listening sockets exist yet
      }
    }

    if (changed) {
      this.notify();
    }
  }

  private notify(): void {
    const snapshots = this.getSnapshots();
    this.updatePortStatusBar(snapshots);
    this.emitter.fire(snapshots);
  }

  private updatePortStatusBar(snapshots: RuntimeSessionSnapshot[]): void {
    const activeEndpoints: DetectedEndpoint[] = [];
    for (const s of snapshots) {
      if (s.status === "running" || s.status === "debugging") {
        activeEndpoints.push(...s.endpoints);
      }
    }
    if (activeEndpoints.length === 0) {
      this.portStatusBar.hide();
      return;
    }
    const primary = activeEndpoints[0];
    this.portStatusBar.text = `$(globe) :${primary.port}`;
    this.portStatusBar.tooltip = `RustWhere detected local server: ${primary.url} (Click to open)`;
    this.portStatusBar.command = {
      command: "rustwhere.openUrl",
      title: "Open Local Endpoint",
      arguments: [primary.url],
    };
    this.portStatusBar.show();
  }
}

async function collectPidTree(rootPid: number): Promise<number[]> {
  const result = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    try {
      const { stdout } = await execFileAsync("pgrep", ["-P", String(cur)], { timeout: 1000 });
      for (const line of stdout.split(/\r?\n/)) {
        const childPid = Number.parseInt(line.trim(), 10);
        if (Number.isFinite(childPid) && !result.has(childPid)) {
          result.add(childPid);
          queue.push(childPid);
        }
      }
    } catch {
      // No children for this pid
    }
  }
  return Array.from(result);
}

export function extractEndpointsFromLine(line: string): DetectedEndpoint[] {
  const found: DetectedEndpoint[] = [];
  const seenPorts = new Set<number>();

  const fullUrlRe = /(https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::\]):(\d{2,5})([^\s"'<>]*))/gi;
  for (const m of line.matchAll(fullUrlRe)) {
    const port = Number.parseInt(m[2], 10);
    if (port > 0 && port <= 65535 && !seenPorts.has(port)) {
      seenPorts.add(port);
      const normalized = m[1]
        .replace("://0.0.0.0:", "://127.0.0.1:")
        .replace("://[::]:", "://127.0.0.1:");
      found.push({ url: normalized, port, source: "log" });
    }
  }

  const hostPortRe = /(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::\]):(\d{2,5})\b/gi;
  for (const m of line.matchAll(hostPortRe)) {
    const port = Number.parseInt(m[1], 10);
    if (port > 0 && port <= 65535 && !seenPorts.has(port)) {
      seenPorts.add(port);
      found.push({ url: `http://127.0.0.1:${port}`, port, source: "log" });
    }
  }

  return found;
}

export function parseLsofPorts(lsofOutput: string): DetectedEndpoint[] {
  const found: DetectedEndpoint[] = [];
  const seen = new Set<number>();
  for (const line of lsofOutput.split(/\r?\n/)) {
    const m = /(?:TCP\s+(?:\*|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})\s+\(LISTEN\))/i.exec(line);
    if (m) {
      const port = Number.parseInt(m[1], 10);
      if (port > 0 && port <= 65535 && !seen.has(port)) {
        seen.add(port);
        found.push({ url: `http://127.0.0.1:${port}`, port, source: "socket" });
      }
    }
  }
  return found;
}

function findVariableNode(
  nodes: DebugVariableNode[],
  variablesReference: number
): DebugVariableNode | undefined {
  for (const node of nodes) {
    if (node.variablesReference === variablesReference) {
      return node;
    }
    if (node.children) {
      const nested = findVariableNode(node.children, variablesReference);
      if (nested) {
        return nested;
      }
    }
  }
  return undefined;
}

function stripAnsi(input: string): string {
  return input.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "");
}
