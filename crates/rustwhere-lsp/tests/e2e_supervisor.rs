use rustwhere_lsp::supervisor::{LspSupervisorConfig, run_lsp_supervisor_with_streams};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "rustwhere-lsp-e2e-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn compile_mock_lsp_server(dir: &Path, state_file: &Path, log_file: &Path) -> PathBuf {
    let src_path = dir.join("mock_ra.rs");
    let bin_name = if cfg!(windows) {
        "mock_ra.exe"
    } else {
        "mock_ra"
    };
    let bin_path = dir.join(bin_name);

    let mock_source = format!(
        r##"use std::fs::{{self, OpenOptions}};
use std::io::{{self, BufRead, BufReader, Write}};

fn read_frame<R: BufRead>(r: &mut R) -> io::Result<Option<String>> {{
    let mut content_len: Option<usize> = None;
    loop {{
        let mut line = String::new();
        let n = r.read_line(&mut line)?;
        if n == 0 {{
            return Ok(None);
        }}
        let trimmed = line.trim();
        if trimmed.is_empty() {{
            break;
        }}
        if let Some(rest) = trimmed.strip_prefix("Content-Length:") {{
            content_len = rest.trim().parse::<usize>().ok();
        }}
    }}
    let len = content_len.ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing len"))?;
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}}

fn write_frame(w: &mut impl Write, body: &str) {{
    let header = format!("Content-Length: {{}}\r\n\r\n", body.len());
    w.write_all(header.as_bytes()).unwrap();
    w.write_all(body.as_bytes()).unwrap();
    w.flush().unwrap();
}}

fn extract_id(msg: &str) -> Option<String> {{
    let needle = "\"id\":";
    let start = msg.find(needle)? + needle.len();
    let tail = msg[start..].trim_start();
    let end = tail.find(|c: char| !c.is_ascii_digit()).unwrap_or(tail.len());
    if end == 0 {{ None }} else {{ Some(tail[..end].to_string()) }}
}}

fn main() {{
    let state_path = r#"{state_path}"#;
    let log_path = r#"{log_path}"#;
    let generation: u32 = fs::read_to_string(state_path)
        .unwrap_or_else(|_| "0".into())
        .trim()
        .parse()
        .unwrap_or(0);

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut writer = stdout.lock();

    while let Ok(Some(body)) = read_frame(&mut reader) {{
        if generation > 0 {{
            let mut f = OpenOptions::new().create(true).append(true).open(log_path).unwrap();
            writeln!(f, "{{body}}").unwrap();
        }}
        if body.contains("\"method\":\"initialize\"") {{
            if let Some(id) = extract_id(&body) {{
                let resp = "{{\"jsonrpc\":\"2.0\",\"id\":__ID__,\"result\":{{\"capabilities\":{{\"textDocumentSync\":1,\"hoverProvider\":true}}}}}}"
                    .replace("__ID__", &id);
                write_frame(&mut writer, &resp);
            }}
        }} else if body.contains("\"method\":\"textDocument/didChange\"") && generation == 0 {{
            fs::write(state_path, "1").unwrap();
            std::process::exit(1);
        }} else if body.contains("\"method\":\"textDocument/hover\"") {{
            if let Some(id) = extract_id(&body) {{
                let resp = "{{\"jsonrpc\":\"2.0\",\"id\":__ID__,\"result\":{{\"contents\":\"ok_after_restart\"}}}}"
                    .replace("__ID__", &id);
                write_frame(&mut writer, &resp);
            }}
        }} else if body.contains("\"method\":\"shutdown\"") {{
            if let Some(id) = extract_id(&body) {{
                let resp = "{{\"jsonrpc\":\"2.0\",\"id\":__ID__,\"result\":null}}"
                    .replace("__ID__", &id);
                write_frame(&mut writer, &resp);
            }}
        }} else if body.contains("\"method\":\"exit\"") {{
            break;
        }}
    }}
}}
"##,
        state_path = state_file.display(),
        log_path = log_file.display()
    );

    fs::write(&src_path, mock_source).expect("write mock_ra.rs");
    let status = Command::new("rustc")
        .args(["--edition", "2021"])
        .arg(&src_path)
        .arg("-o")
        .arg(&bin_path)
        .status()
        .expect("compile mock_ra");
    assert!(status.success(), "rustc failed compiling mock_ra");
    bin_path
}

#[tokio::test]
async fn test_lsp_supervisor_restarts_and_replays_open_document_state() {
    let temp = TempDirGuard::new("supervisor");
    let ws = temp.path().join("workspace");
    fs::create_dir_all(&ws).expect("create workspace");
    fs::write(
        ws.join("Cargo.toml"),
        "[package]\nname = \"lsp_e2e\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    )
    .expect("write Cargo.toml");

    let state_file = temp.path().join("generation.txt");
    let log_file = temp.path().join("restarted_log.ndjson");
    let mock_bin = compile_mock_lsp_server(temp.path(), &state_file, &log_file);

    let (client_tx, client_rx) = mpsc::channel::<Value>(32);
    let (ide_out_tx, mut ide_out_rx) = mpsc::channel::<Value>(32);

    let config = LspSupervisorConfig {
        workspace_root: Some(ws.clone()),
        tmp_target: Some(true),
        auto_ignore: false,
        max_threads: Some(2),
        check_command: None,
        inlay_hints: Some(true),
        linked_projects: Vec::new(),
        cargo_features: vec!["ssr".to_string()],
        all_features: false,
    };

    let sup_handle = tokio::spawn(async move {
        run_lsp_supervisor_with_streams(mock_bin, config, client_rx, ide_out_tx).await
    });

    // 1. Send initialize
    client_tx
        .send(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "capabilities": {} }
        }))
        .await
        .unwrap();

    let init_resp = tokio::time::timeout(Duration::from_secs(5), ide_out_rx.recv())
        .await
        .expect("timeout waiting for initialize response")
        .expect("ide_out closed");
    assert_eq!(init_resp["id"], 1);

    // 2. Send initialized + didOpen + didChange (triggers crash in generation 0)
    let file_uri = format!("file://{}/src/main.rs", ws.display());
    client_tx
        .send(json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }))
        .await
        .unwrap();
    client_tx
        .send(json!({
            "jsonrpc": "2.0",
            "method": "textDocument/didOpen",
            "params": {
                "textDocument": {
                    "uri": file_uri,
                    "languageId": "rust",
                    "version": 1,
                    "text": "fn main() { let v = 1; }"
                }
            }
        }))
        .await
        .unwrap();
    client_tx
        .send(json!({
            "jsonrpc": "2.0",
            "method": "textDocument/didChange",
            "params": {
                "textDocument": {
                    "uri": file_uri,
                    "version": 2
                },
                "contentChanges": [{ "text": "fn main() { let v = 2; }" }]
            }
        }))
        .await
        .unwrap();

    // 3. Expect supervisor restart warning window/showMessage
    let restart_notice = tokio::time::timeout(Duration::from_secs(5), ide_out_rx.recv())
        .await
        .expect("timeout waiting for restart window/showMessage")
        .expect("ide_out closed");
    assert_eq!(restart_notice["method"], "window/showMessage");

    // Allow replay cycle to send post-init notifications before issuing hover
    tokio::time::sleep(Duration::from_millis(150)).await;

    // 4. Send hover to prove generation 1 child is alive and responsive
    client_tx
        .send(json!({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "textDocument/hover",
            "params": {
                "textDocument": { "uri": file_uri },
                "position": { "line": 0, "character": 3 }
            }
        }))
        .await
        .unwrap();

    let hover_resp = tokio::time::timeout(Duration::from_secs(5), ide_out_rx.recv())
        .await
        .expect("timeout waiting for hover response")
        .expect("ide_out closed");
    assert_eq!(hover_resp["id"], 99);
    assert_eq!(hover_resp["result"]["contents"], "ok_after_restart");

    // 5. Close client channel so supervisor exits cleanly
    drop(client_tx);
    let sup_res = tokio::time::timeout(Duration::from_secs(5), sup_handle)
        .await
        .expect("timeout waiting for supervisor exit")
        .expect("supervisor join");
    assert!(sup_res.is_ok(), "supervisor error: {sup_res:?}");

    // 6. Inspect generation 1 child log for replayed initialize + initialized + latest didOpen text
    let log_text = fs::read_to_string(&log_file).expect("read restarted child log");
    let mut saw_features = false;
    let mut saw_initialized = false;
    let mut saw_replayed_did_open_v2 = false;
    for line in log_text.lines() {
        let v: Value = serde_json::from_str(line).expect("parse logged frame");
        match v.get("method").and_then(|m| m.as_str()) {
            Some("initialize") => {
                if v["params"]["initializationOptions"]["cargo"]["features"] == json!(["ssr"]) {
                    saw_features = true;
                }
            }
            Some("initialized") => {
                saw_initialized = true;
            }
            Some("textDocument/didOpen") => {
                if v["params"]["textDocument"]["text"] == "fn main() { let v = 2; }" {
                    saw_replayed_did_open_v2 = true;
                }
            }
            _ => {}
        }
    }

    assert!(saw_features, "did not see cargo.features replay in log:\n{log_text}");
    assert!(saw_initialized, "did not see initialized replay in log:\n{log_text}");
    assert!(
        saw_replayed_did_open_v2,
        "did not see latest didChange content in replayed didOpen:\n{log_text}"
    );
}
