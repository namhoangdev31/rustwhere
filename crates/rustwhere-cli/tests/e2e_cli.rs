use rustwhere_core::toolchain::ToolchainInfo;
use rustwhere_dap::dap::rewrite_launch_request;
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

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
            "rustwhere-e2e-{prefix}-{}-{nanos}",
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

fn create_sample_cargo_project(dir: &Path, broken: bool) {
    fs::write(
        dir.join("Cargo.toml"),
        r#"[package]
name = "sample_e2e_app"
version = "0.1.0"
edition = "2021"
"#,
    )
    .expect("write Cargo.toml");
    fs::create_dir_all(dir.join("src")).expect("create src");
    let main_rs = if broken {
        "fn main() {\n    let broken: i32 = \"not_an_int\";\n    println!(\"{broken}\");\n}\n"
    } else {
        "fn main() {\n    let value = 42;\n    println!(\"hello {value}\");\n}\n"
    };
    fs::write(dir.join("src/main.rs"), main_rs).expect("write src/main.rs");
}

fn send_ndjson(stdin: &mut impl Write, msg: &Value) {
    let line = serde_json::to_string(msg).expect("serialize");
    stdin.write_all(line.as_bytes()).expect("write msg");
    stdin.write_all(b"\n").expect("write newline");
    stdin.flush().expect("flush stdin");
}

fn read_ndjson(reader: &mut BufReader<impl std::io::Read>) -> Value {
    let mut line = String::new();
    let n = reader.read_line(&mut line).expect("read stdout line");
    assert!(n > 0, "unexpected EOF waiting for MCP JSON-RPC response");
    serde_json::from_str(&line).expect("parse MCP JSON-RPC response")
}

#[test]
fn test_cli_doctor_json_outputs_toolchain_info() {
    let bin = env!("CARGO_BIN_EXE_rustwhere");
    let out = Command::new(bin)
        .args(["doctor", "--json"])
        .output()
        .expect("run rustwhere doctor --json");
    assert!(
        out.status.success(),
        "doctor exited with {:?}: {}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );
    let parsed: Value = serde_json::from_slice(&out.stdout).expect("doctor JSON output");
    let checks = parsed["checks"].as_array().expect("missing checks array");
    assert!(
        checks.iter().any(|c| c["name"] == "rustc"),
        "missing rustc check in doctor output: {parsed}"
    );
}

#[test]
fn test_mcp_stdio_end_to_end() {
    let temp = TempDirGuard::new("mcp");
    create_sample_cargo_project(temp.path(), false);

    let bin = env!("CARGO_BIN_EXE_rustwhere");
    let mut child = Command::new(bin)
        .args(["mcp", "--workspace"])
        .arg(temp.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn rustwhere mcp");

    let mut stdin = child.stdin.take().expect("mcp stdin");
    let stdout = child.stdout.take().expect("mcp stdout");
    let mut reader = BufReader::new(stdout);

    // 1. Initialize
    send_ndjson(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "e2e-test", "version": "0.1.0" }
            }
        }),
    );
    let init_resp = read_ndjson(&mut reader);
    assert_eq!(init_resp["id"], 1);
    assert!(init_resp["result"]["capabilities"]["tools"].is_object());

    send_ndjson(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }),
    );

    // 2. tools/list
    send_ndjson(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        }),
    );
    let list_resp = read_ndjson(&mut reader);
    let tools = list_resp["result"]["tools"].as_array().expect("tools array");
    let tool_names: Vec<&str> = tools
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(tool_names.contains(&"rust_diagnostics"));
    assert!(tool_names.contains(&"rust_workspace_graph"));

    // 3. rust_workspace_graph
    send_ndjson(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "rust_workspace_graph",
                "arguments": {}
            }
        }),
    );
    let graph_resp = read_ndjson(&mut reader);
    let graph_text = graph_resp["result"]["content"][0]["text"]
        .as_str()
        .expect("graph content text");
    assert!(
        graph_text.contains("sample_e2e_app"),
        "expected package name in workspace graph, got: {graph_text}"
    );

    // 4. rust_diagnostics clean pass
    send_ndjson(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "rust_diagnostics",
                "arguments": {}
            }
        }),
    );
    let clean_diag_resp = read_ndjson(&mut reader);
    let clean_text = clean_diag_resp["result"]["content"][0]["text"]
        .as_str()
        .expect("clean diag text");
    let clean_json: Value = serde_json::from_str(clean_text).expect("clean diag JSON");
    assert_eq!(clean_json["success"], true);

    // 5. Introduce compile error and verify rust_diagnostics reports it
    create_sample_cargo_project(temp.path(), true);
    send_ndjson(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "rust_diagnostics",
                "arguments": {}
            }
        }),
    );
    let err_diag_resp = read_ndjson(&mut reader);
    let err_text = err_diag_resp["result"]["content"][0]["text"]
        .as_str()
        .expect("err diag text");
    let err_json: Value = serde_json::from_str(err_text).expect("err diag JSON");
    assert_eq!(err_json["success"], false);
    let diags = err_json["diagnostics"].as_array().expect("diagnostics array");
    assert!(
        diags.iter().any(|d| d["level"] == "error"),
        "expected at least 1 compile error, got: {err_json}"
    );

    drop(stdin);
    let status = child.wait().expect("wait mcp exit");
    assert!(status.success(), "mcp server exited with {status}");
}

#[test]
fn test_dap_launch_rewrite_builds_real_cargo_binary() {
    let temp = TempDirGuard::new("dap");
    create_sample_cargo_project(temp.path(), false);

    let tc = ToolchainInfo::discover();
    let launch_req = json!({
        "seq": 1,
        "type": "request",
        "command": "launch",
        "arguments": {
            "request": "launch",
            "type": "rustwhere",
            "cargo": {
                "args": ["build"],
                "cwd": temp.path().to_string_lossy()
            },
            "args": []
        }
    });

    let rewritten = rewrite_launch_request(&launch_req, &tc, temp.path())
        .expect("rewrite_launch_request should build temp cargo binary");

    assert!(rewritten["arguments"].get("cargo").is_none());
    let program = rewritten["arguments"]["program"]
        .as_str()
        .expect("program path resolved");
    let program_path = Path::new(program);
    assert!(
        program_path.is_file(),
        "compiled binary does not exist at {program}"
    );

    // Execute the compiled binary to confirm it runs
    let run_out = Command::new(program_path)
        .output()
        .expect("run compiled binary");
    assert!(run_out.status.success());
    assert!(
        String::from_utf8_lossy(&run_out.stdout).contains("hello 42"),
        "unexpected binary stdout: {}",
        String::from_utf8_lossy(&run_out.stdout)
    );
}
