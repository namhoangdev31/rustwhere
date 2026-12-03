use crate::framing::{read_framed_message, write_framed_message};
use crate::state::LspSessionState;
use anyhow::{Context, Result, bail};
use rustwhere_core::toolchain::ToolchainInfo;
use rustwhere_core::workspace::{
    discover_cargo_manifests, ensure_antigravity_ignore, find_workspace_root,
    resolve_check_target_dir, resolve_effective_target_mode, uds_socket_path,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, mpsc, oneshot};

#[cfg(unix)]
use tokio::net::UnixListener;

const INTERNAL_ID_BASE: u64 = 900_000_000;

#[derive(Debug, Clone)]
pub struct LspSupervisorConfig {
    pub workspace_root: Option<PathBuf>,
    /// `None` = auto-detect external volume (uses /tmp for `/Volumes/...`), `Some(true)` = force /tmp, `Some(false)` = force workspace target.
    pub tmp_target: Option<bool>,
    pub max_threads: Option<usize>,
    pub auto_ignore: bool,
    pub check_command: Option<String>,
    pub inlay_hints: Option<bool>,
    pub linked_projects: Vec<PathBuf>,
    pub cargo_features: Vec<String>,
    pub all_features: bool,
}

impl Default for LspSupervisorConfig {
    fn default() -> Self {
        Self {
            workspace_root: None,
            tmp_target: None,
            max_threads: Some(8),
            auto_ignore: true,
            check_command: None,
            inlay_hints: Some(true),
            linked_projects: Vec::new(),
            cargo_features: Vec::new(),
            all_features: false,
        }
    }
}

struct ChildGuard {
    child: Child,
}

impl ChildGuard {
    fn new(child: Child) -> Self {
        Self { child }
    }

    async fn terminate(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.child.id() {
            unsafe {
                // Terminate the whole process group to avoid orphaned cargo/proc-macro children.
                libc::killpg(pid as libc::pid_t, libc::SIGTERM);
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
            unsafe {
                libc::killpg(pid as libc::pid_t, libc::SIGKILL);
            }
        }
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.child.id() {
            unsafe {
                libc::killpg(pid as libc::pid_t, libc::SIGKILL);
            }
        }
        let _ = self.child.start_kill();
    }
}

pub async fn run_lsp_supervisor(config: LspSupervisorConfig) -> Result<()> {
    let tc = ToolchainInfo::discover();
    let ra_path = tc
        .rust_analyzer
        .map(|t| t.path)
        .context("rust-analyzer not found; run `rustup component add rust-analyzer`")?;

    let (client_tx, client_rx) = mpsc::channel::<Value>(256);
    let (ide_out_tx, ide_out_rx) = mpsc::channel::<Value>(256);

    let stdout_writer_task = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        let mut ide_out_rx = ide_out_rx;
        while let Some(msg) = ide_out_rx.recv().await {
            if write_framed_message(&mut stdout, &msg).await.is_err() {
                break;
            }
        }
    });

    let stdin_reader_task = tokio::spawn(async move {
        let mut stdin = BufReader::new(tokio::io::stdin());
        while let Ok(Some(msg)) = read_framed_message(&mut stdin).await {
            if client_tx.send(msg).await.is_err() {
                break;
            }
        }
    });

    let res = run_lsp_supervisor_with_streams(ra_path, config, client_rx, ide_out_tx).await;
    stdin_reader_task.abort();
    let _ = stdout_writer_task.await;
    res
}

/// Runs the LSP supervisor against an explicit language-server binary and in-memory channels.
pub async fn run_lsp_supervisor_with_streams(
    ra_path: PathBuf,
    config: LspSupervisorConfig,
    mut client_rx: mpsc::Receiver<Value>,
    ide_out_tx: mpsc::Sender<Value>,
) -> Result<()> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let workspace_root = config
        .workspace_root
        .clone()
        .unwrap_or_else(|| find_workspace_root(&cwd));

    let linked_projects = if !config.linked_projects.is_empty() {
        config.linked_projects.clone()
    } else {
        discover_cargo_manifests(&workspace_root)
    };

    if config.auto_ignore {
        let _ = ensure_antigravity_ignore(&workspace_root);
        for manifest in &linked_projects {
            if let Some(crate_dir) = manifest.parent() {
                let _ = ensure_antigravity_ignore(crate_dir);
            }
        }
    }

    let target_mode = resolve_effective_target_mode(&workspace_root, config.tmp_target);
    let check_target_dir = resolve_check_target_dir(&workspace_root, target_mode);

    let pending_internal: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let next_internal_id = Arc::new(AtomicU64::new(INTERNAL_ID_BASE));

    let (uds_req_tx, mut uds_req_rx) = mpsc::channel::<(Value, oneshot::Sender<Value>)>(64);

    #[cfg(unix)]
    let socket_path = uds_socket_path(&workspace_root);
    #[cfg(unix)]
    let _uds_task = spawn_uds_listener(socket_path.clone(), uds_req_tx.clone());

    let mut state = LspSessionState::default();
    let mut backoff_ms = 200u64;
    let mut is_restart = false;

    'supervisor: loop {
        let mut child_guard = ChildGuard::new(spawn_rust_analyzer(
            &ra_path,
            &workspace_root,
            &check_target_dir,
        )?);

        let child_stdin = child_guard
            .child
            .stdin
            .take()
            .context("failed to take child stdin")?;
        let child_stdout = child_guard
            .child
            .stdout
            .take()
            .context("failed to take child stdout")?;

        let (to_child_tx, mut to_child_rx) = mpsc::channel::<Value>(256);
        let child_writer_task = tokio::spawn(async move {
            let mut writer = child_stdin;
            while let Some(msg) = to_child_rx.recv().await {
                if write_framed_message(&mut writer, &msg).await.is_err() {
                    break;
                }
            }
        });

        let (from_child_tx, mut from_child_rx) = mpsc::channel::<Value>(256);
        let child_reader_task = tokio::spawn(async move {
            let mut reader = BufReader::new(child_stdout);
            while let Ok(Some(msg)) = read_framed_message(&mut reader).await {
                if from_child_tx.send(msg).await.is_err() {
                    break;
                }
            }
        });

        if is_restart {
            let _ = ide_out_tx
                .send(json!({
                    "jsonrpc": "2.0",
                    "method": "window/showMessage",
                    "params": {
                        "type": 2,
                        "message": "rustwhere: rust-analyzer exited unexpectedly; restarted and resynced open files."
                    }
                }))
                .await;

            if let Some(init_params) = state.initialize_params.clone() {
                let replay_id = next_internal_id.fetch_add(1, Ordering::Relaxed);
                let init_msg = LspSessionState::prepare_initialize_message(
                    &json!({
                        "jsonrpc": "2.0",
                        "id": replay_id,
                        "method": "initialize",
                        "params": init_params
                    }),
                    &check_target_dir,
                    config.max_threads,
                    config.check_command.as_deref(),
                    config.inlay_hints,
                    &linked_projects,
                    &config.cargo_features,
                    config.all_features,
                );
                let (tx, rx) = oneshot::channel();
                pending_internal.lock().await.insert(replay_id, tx);
                let _ = to_child_tx.send(init_msg).await;
                let _ = tokio::time::timeout(Duration::from_secs(5), rx).await;

                for notif in state.build_post_init_notifications() {
                    let _ = to_child_tx.send(notif).await;
                }
            }
        }

        loop {
            tokio::select! {
                maybe_client = client_rx.recv() => {
                    match maybe_client {
                        Some(msg) => {
                            state.observe_client_message(&msg);
                            let outbound = LspSessionState::prepare_initialize_message(
                                &msg,
                                &check_target_dir,
                                config.max_threads,
                                config.check_command.as_deref(),
                                config.inlay_hints,
                                &linked_projects,
                                &config.cargo_features,
                                config.all_features,
                            );
                            if to_child_tx.send(outbound).await.is_err() {
                                break;
                            }
                        }
                        None => {
                            // IDE closed stdin -> terminate child process group cleanly
                            break 'supervisor;
                        }
                    }
                }
                maybe_child = from_child_rx.recv() => {
                    match maybe_child {
                        Some(msg) => {
                            if let Some(id_val) = msg.get("id").and_then(|v| v.as_u64())
                                && id_val >= INTERNAL_ID_BASE
                                && msg.get("method").is_none()
                            {
                                if let Some(tx) = pending_internal.lock().await.remove(&id_val) {
                                    let _ = tx.send(msg);
                                }
                                continue;
                            }
                            if ide_out_tx.send(msg).await.is_err() {
                                break 'supervisor;
                            }
                        }
                        None => {
                            break;
                        }
                    }
                }
                maybe_uds = uds_req_rx.recv() => {
                    if let Some((mut req, reply_tx)) = maybe_uds {
                        let synth_id = next_internal_id.fetch_add(1, Ordering::Relaxed);
                        req["id"] = json!(synth_id);
                        req["jsonrpc"] = json!("2.0");
                        pending_internal.lock().await.insert(synth_id, reply_tx);
                        if to_child_tx.send(req).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }

        drop(to_child_tx);
        child_writer_task.abort();
        child_reader_task.abort();
        child_guard.terminate().await;

        if state.shutdown_requested {
            break 'supervisor;
        }

        is_restart = true;
        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
        backoff_ms = (backoff_ms * 2).min(5_000);
    }

    #[cfg(unix)]
    let _ = std::fs::remove_file(&socket_path);

    drop(ide_out_tx);
    Ok(())
}

fn spawn_rust_analyzer(
    ra_path: &PathBuf,
    workspace_root: &PathBuf,
    check_target_dir: &PathBuf,
) -> Result<Child> {
    let mut cmd = Command::new(ra_path);
    cmd.current_dir(workspace_root)
        .env("CARGO_TARGET_DIR", check_target_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());

    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(|| {
            if libc::setpgid(0, 0) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    cmd.spawn()
        .with_context(|| format!("failed to spawn {}", ra_path.display()))
}

#[cfg(unix)]
fn spawn_uds_listener(
    socket_path: PathBuf,
    uds_req_tx: mpsc::Sender<(Value, oneshot::Sender<Value>)>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let _ = std::fs::remove_file(&socket_path);
        let Ok(listener) = UnixListener::bind(&socket_path) else {
            return;
        };

        while let Ok((stream, _)) = listener.accept().await {
            let req_tx = uds_req_tx.clone();
            tokio::spawn(async move {
                let (read_half, mut write_half) = stream.into_split();
                let mut reader = BufReader::new(read_half);
                let mut line = String::new();
                while let Ok(n) = reader.read_line(&mut line).await {
                    if n == 0 {
                        break;
                    }
                    let req_res: Result<Value, _> = serde_json::from_str(line.trim());
                    line.clear();
                    let resp = match req_res {
                        Ok(req) => {
                            let (tx, rx) = oneshot::channel();
                            if req_tx.send((req, tx)).await.is_err() {
                                json!({"error": "lsp supervisor unavailable"})
                            } else {
                                match tokio::time::timeout(Duration::from_secs(3), rx).await {
                                    Ok(Ok(val)) => val,
                                    _ => json!({"error": "lsp request timed out"}),
                                }
                            }
                        }
                        Err(e) => json!({"error": format!("invalid json: {e}")}),
                    };
                    let mut out = serde_json::to_vec(&resp).unwrap_or_default();
                    out.push(b'\n');
                    if write_half.write_all(&out).await.is_err() {
                        break;
                    }
                }
            });
        }
    })
}

/// Sends a single JSON-RPC request to the running `rustwhere lsp` UDS socket.
pub async fn query_lsp_uds(workspace_root: &Path, request: Value) -> Result<Value> {
    #[cfg(not(unix))]
    {
        let _ = (workspace_root, request);
        bail!("UDS query is only supported on Unix");
    }

    #[cfg(unix)]
    {
        let socket_path = uds_socket_path(workspace_root);
        let stream = tokio::net::UnixStream::connect(&socket_path)
            .await
            .with_context(|| format!("failed to connect to {}", socket_path.display()))?;
        let (read_half, mut write_half) = stream.into_split();
        let mut payload = serde_json::to_vec(&request)?;
        payload.push(b'\n');
        write_half.write_all(&payload).await?;
        write_half.flush().await?;

        let mut reader = BufReader::new(read_half);
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
            .await
            .context("timed out waiting for UDS response")??;
        if n == 0 {
            bail!("unexpected EOF from rustwhere lsp UDS");
        }
        let val: Value = serde_json::from_str(line.trim())?;
        Ok(val)
    }
}
