use anyhow::{Context, Result, bail};
use rustwhere_core::cargo_json::{BuildArtifact, run_cargo_json};
use rustwhere_core::toolchain::{ToolchainInfo, gdb_supports_dap};
use rustwhere_lsp::framing::{read_framed_message, write_framed_message};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::BufReader;
use tokio::process::Command;
use tokio::sync::mpsc;

#[derive(Debug, Clone)]
pub enum DapBackend {
    LldbDap(PathBuf),
    GdbDap(PathBuf),
}

impl DapBackend {
    pub fn discover() -> Result<Self> {
        let tc = ToolchainInfo::discover();
        if let Some(lldb) = tc.lldb_dap {
            return Ok(Self::LldbDap(lldb.path));
        }
        if let Some(gdb) = tc.gdb
            && gdb.version.as_deref().is_some_and(gdb_supports_dap)
        {
            return Ok(Self::GdbDap(gdb.path));
        }
        bail!(
            "No DAP-capable debugger found (lldb-dap or GDB 14+). Run `rustwhere doctor` for setup instructions."
        );
    }
}

/// Builds the LLDB `initCommands` needed to pretty-print Rust types (`String`, `Vec`, `Option`, `HashMap`).
pub fn rust_lldb_init_commands(tc: &ToolchainInfo) -> Vec<String> {
    let mut cmds = Vec::new();
    if let Some(py) = &tc.lldb_lookup_py {
        cmds.push(format!("command script import \"{}\"", py.display()));
    }
    if let Some(cmd_file) = &tc.lldb_commands {
        cmds.push(format!("command source -e 0 -s 1 \"{}\"", cmd_file.display()));
    }
    cmds
}

/// Rewrites a DAP `launch` request:
/// - If `arguments.cargo` is present, builds via `cargo --message-format=json` and sets `program`.
/// - Injects Rust pretty-printer `initCommands` for `lldb-dap`.
pub fn rewrite_launch_request(
    msg: &Value,
    tc: &ToolchainInfo,
    default_workspace: &Path,
) -> Result<Value, String> {
    let mut cloned = msg.clone();
    let Some(args_obj) = cloned.get_mut("arguments").and_then(|a| a.as_object_mut()) else {
        return Ok(cloned);
    };

    if let Some(cargo_val) = args_obj.remove("cargo") {
        let cargo_args: Vec<String> = cargo_val
            .get("args")
            .and_then(|a| a.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(ToString::to_string))
                    .collect()
            })
            .unwrap_or_else(|| vec!["build".into()]);

        let cwd = cargo_val
            .get("cwd")
            .and_then(|c| c.as_str())
            .map(PathBuf::from)
            .unwrap_or_else(|| default_workspace.to_path_buf());

        if !args_obj.contains_key("cwd") {
            args_obj.insert("cwd".into(), json!(cwd.to_string_lossy()));
        }

        let filter_target = cargo_val
            .get("filter")
            .and_then(|f| f.get("name"))
            .and_then(|n| n.as_str())
            .map(ToString::to_string);

        let build_res = run_cargo_json(&cwd, &cargo_args, None).map_err(|e| e.to_string())?;
        if !build_res.success {
            let summary = build_res
                .diagnostics
                .iter()
                .filter(|d| d.level == "error")
                .map(|d| {
                    if let Some(span) = &d.primary_span {
                        format!("{}:{}: {}", span.file_name, span.line_start, d.message)
                    } else {
                        d.message.clone()
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
            return Err(if summary.is_empty() {
                "cargo build failed".to_string()
            } else {
                summary
            });
        }

        let exec = select_executable(&build_res.executables, filter_target.as_deref())
            .ok_or_else(|| "cargo succeeded but produced no executable artifact".to_string())?;
        args_obj.insert("program".into(), json!(exec.to_string_lossy()));
    }

    let enable_pretty = args_obj
        .remove("rustPrettyPrinters")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    if enable_pretty {
        let mut init_cmds = rust_lldb_init_commands(tc);
        if !init_cmds.is_empty() {
            let existing = args_obj.entry("initCommands").or_insert_with(|| json!([]));
            if let Some(arr) = existing.as_array_mut() {
                let existing_strs: Vec<Value> = arr.clone();
                arr.clear();
                for cmd in init_cmds.drain(..) {
                    arr.push(json!(cmd));
                }
                arr.extend(existing_strs);
            }
        }
    }

    Ok(cloned)
}

fn select_executable(artifacts: &[BuildArtifact], preferred_name: Option<&str>) -> Option<PathBuf> {
    if let Some(name) = preferred_name
        && let Some(found) = artifacts.iter().find(|a| a.target_name == name)
    {
        return Some(found.executable.clone());
    }
    artifacts.last().map(|a| a.executable.clone())
}

pub async fn run_dap_proxy(workspace_root: Option<PathBuf>) -> Result<()> {
    let backend = DapBackend::discover()?;
    let tc = ToolchainInfo::discover();
    let default_ws = workspace_root
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    let mut cmd = match &backend {
        DapBackend::LldbDap(path) => Command::new(path),
        DapBackend::GdbDap(path) => {
            let mut c = Command::new(path);
            c.args(["--interpreter=dap"]);
            c
        }
    };

    let mut child = cmd
        .current_dir(&default_ws)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .context("failed to spawn DAP backend")?;

    let mut child_stdin = child.stdin.take().context("missing child stdin")?;
    let child_stdout = child.stdout.take().context("missing child stdout")?;

    let (ide_out_tx, mut ide_out_rx) = mpsc::channel::<Value>(128);
    let stdout_task = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(msg) = ide_out_rx.recv().await {
            if write_framed_message(&mut stdout, &msg).await.is_err() {
                break;
            }
        }
    });

    let ide_tx_from_child = ide_out_tx.clone();
    let child_reader_task = tokio::spawn(async move {
        let mut reader = BufReader::new(child_stdout);
        while let Ok(Some(mut msg)) = read_framed_message(&mut reader).await {
            sanitize_dap_source_references(&mut msg);
            if ide_tx_from_child.send(msg).await.is_err() {
                break;
            }
        }
    });

    let mut ide_stdin = BufReader::new(tokio::io::stdin());
    let mut seq_counter = 10_000u64;

    while let Ok(Some(msg)) = read_framed_message(&mut ide_stdin).await {
        let is_request = msg.get("type").and_then(|t| t.as_str()) == Some("request");
        let cmd_name = msg.get("command").and_then(|c| c.as_str());

        if is_request
            && cmd_name == Some("source")
            && let Some(resp) = try_handle_zero_source_ref(&msg, &mut seq_counter)
        {
            let _ = ide_out_tx.send(resp).await;
            continue;
        }

        let is_launch = is_request && cmd_name == Some("launch");

        let outbound = if is_launch {
            if msg.pointer("/arguments/cargo").is_some() {
                seq_counter += 1;
                let _ = ide_out_tx
                    .send(json!({
                        "seq": seq_counter,
                        "type": "event",
                        "event": "output",
                        "body": {
                            "category": "console",
                            "output": "Building Cargo target before attaching lldb-dap...\n"
                        }
                    }))
                    .await;
            }
            let tc_clone = tc.clone();
            let ws_clone = default_ws.clone();
            let msg_clone = msg.clone();
            let rewrite_res = tokio::task::spawn_blocking(move || {
                rewrite_launch_request(&msg_clone, &tc_clone, &ws_clone)
            })
            .await
            .map_err(|e| format!("cargo build task panicked: {e}"))
            .and_then(|r| r);
            match rewrite_res {
                Ok(rewritten) => rewritten,
                Err(err_msg) => {
                    seq_counter += 1;
                    let _ = ide_out_tx
                        .send(json!({
                            "seq": seq_counter,
                            "type": "event",
                            "event": "output",
                            "body": {
                                "category": "stderr",
                                "output": format!("rustwhere build failed:\n{err_msg}\n")
                            }
                        }))
                        .await;
                    seq_counter += 1;
                    let req_seq = msg.get("seq").and_then(|s| s.as_u64()).unwrap_or(0);
                    let _ = ide_out_tx
                        .send(json!({
                            "seq": seq_counter,
                            "type": "response",
                            "request_seq": req_seq,
                            "success": false,
                            "command": "launch",
                            "message": err_msg
                        }))
                        .await;
                    continue;
                }
            }
        } else {
            msg
        };

        if write_framed_message(&mut child_stdin, &outbound)
            .await
            .is_err()
        {
            break;
        }
    }

    drop(child_stdin);
    let _ = child.kill().await;
    let _ = child.wait().await;
    child_reader_task.abort();
    drop(ide_out_tx);
    let _ = stdout_task.await;
    Ok(())
}

/// Intercepts DAP `source` requests with `sourceReference: 0` so `lldb-dap` never throws
/// `"Unknown source reference 0"` when inspecting external dylib or symbolless frames.
pub fn try_handle_zero_source_ref(msg: &Value, seq_counter: &mut u64) -> Option<Value> {
    let args = msg.get("arguments")?;
    let source_ref = args
        .get("sourceReference")
        .and_then(|r| r.as_i64())
        .or_else(|| args.pointer("/source/sourceReference").and_then(|r| r.as_i64()))?;
    if source_ref != 0 {
        return None;
    }

    let content = args
        .pointer("/source/path")
        .and_then(|p| p.as_str())
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_else(|| {
            "// Source not available (external binary or stripped debug symbols).\n".to_string()
        });

    *seq_counter += 1;
    let req_seq = msg.get("seq").and_then(|s| s.as_u64()).unwrap_or(0);
    Some(json!({
        "seq": *seq_counter,
        "type": "response",
        "request_seq": req_seq,
        "success": true,
        "command": "source",
        "body": {
            "content": content
        }
    }))
}

/// Removes redundant `sourceReference: 0` fields from DAP responses/events emitted by `lldb-dap`.
pub fn sanitize_dap_source_references(val: &mut Value) {
    match val {
        Value::Object(map) => {
            if let Some(source) = map.get_mut("source").and_then(|s| s.as_object_mut())
                && source.get("sourceReference").and_then(|r| r.as_i64()) == Some(0)
            {
                source.remove("sourceReference");
            }
            for child in map.values_mut() {
                sanitize_dap_source_references(child);
            }
        }
        Value::Array(arr) => {
            for item in arr {
                sanitize_dap_source_references(item);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn injects_pretty_printers_into_launch_request() {
        let tc = ToolchainInfo {
            rustc: None,
            cargo: None,
            rustup: None,
            rust_analyzer: None,
            sysroot: Some(PathBuf::from("/opt/rust")),
            lldb_lookup_py: Some(PathBuf::from("/opt/rust/lib/rustlib/etc/lldb_lookup.py")),
            lldb_commands: Some(PathBuf::from("/opt/rust/lib/rustlib/etc/lldb_commands")),
            lldb_dap: None,
            lldb_cli: None,
            gdb: None,
            cargo_ndk: None,
            adb: None,
            android_ndk_home: None,
        };
        let req = json!({
            "seq": 2,
            "type": "request",
            "command": "launch",
            "arguments": {
                "program": "/tmp/my_bin",
                "initCommands": ["settings set target.process.stop-on-entry false"]
            }
        });

        let rewritten = rewrite_launch_request(&req, &tc, Path::new("/tmp")).unwrap();
        let init = rewritten["arguments"]["initCommands"].as_array().unwrap();
        assert_eq!(init.len(), 3);
        assert!(init[0].as_str().unwrap().contains("lldb_lookup.py"));
        assert!(init[1].as_str().unwrap().contains("lldb_commands"));
    }

    #[test]
    fn handles_zero_source_reference_and_sanitizes_events() {
        let req = json!({
            "seq": 5,
            "type": "request",
            "command": "source",
            "arguments": {
                "sourceReference": 0,
                "source": { "name": "libssl.48.dylib", "sourceReference": 0 }
            }
        });
        let mut seq = 100;
        let resp = try_handle_zero_source_ref(&req, &mut seq).unwrap();
        assert_eq!(resp["success"], true);
        assert!(resp["body"]["content"].as_str().unwrap().contains("Source not available"));

        let mut stack_resp = json!({
            "type": "response",
            "command": "stackTrace",
            "body": {
                "stackFrames": [
                    {"id": 1, "source": {"name": "main.rs", "path": "/tmp/main.rs", "sourceReference": 0}}
                ]
            }
        });
        sanitize_dap_source_references(&mut stack_resp);
        assert!(
            stack_resp["body"]["stackFrames"][0]["source"]
                .get("sourceReference")
                .is_none()
        );
    }
}
