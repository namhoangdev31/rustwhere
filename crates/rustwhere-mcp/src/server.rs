use anyhow::Result;
use rustwhere_core::cargo_json::{read_workspace_graph, run_cargo_json};
use rustwhere_core::workspace::{TargetDirMode, find_workspace_root, resolve_check_target_dir};
use rustwhere_lsp::supervisor::query_lsp_uds;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use url::Url;

#[derive(Debug, Clone)]
pub struct McpConfig {
    pub workspace_root: Option<PathBuf>,
    pub tmp_target: bool,
}

pub async fn run_mcp_server(config: McpConfig) -> Result<()> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let default_ws = config
        .workspace_root
        .clone()
        .unwrap_or_else(|| find_workspace_root(&cwd));

    let mut stdin = BufReader::new(tokio::io::stdin());
    let mut stdout = tokio::io::stdout();
    let mut line = String::new();

    loop {
        line.clear();
        let n = stdin.read_line(&mut line).await?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": {"code": -32700, "message": format!("Parse error: {e}")}
                });
                write_json_line(&mut stdout, &err_resp).await?;
                continue;
            }
        };

        if let Some(resp) = handle_mcp_message(&msg, &default_ws, config.tmp_target).await {
            write_json_line(&mut stdout, &resp).await?;
        }
    }

    Ok(())
}

async fn write_json_line(stdout: &mut tokio::io::Stdout, val: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(val)?;
    bytes.push(b'\n');
    stdout.write_all(&bytes).await?;
    stdout.flush().await?;
    Ok(())
}

pub async fn handle_mcp_message(msg: &Value, default_ws: &Path, tmp_target: bool) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(|m| m.as_str())?;
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    // Notifications (no id) do not expect a response.
    let id = id?;

    let result = match method {
        "initialize" => Ok(json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {
                "tools": {}
            },
            "serverInfo": {
                "name": "rustwhere-mcp",
                "version": env!("CARGO_PKG_VERSION")
            }
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tool_definitions() })),
        "tools/call" => call_tool(&params, default_ws, tmp_target).await,
        _ => Err((-32601, format!("Method not found: {method}"))),
    };

    Some(match result {
        Ok(res) => json!({"jsonrpc": "2.0", "id": id, "result": res}),
        Err((code, message)) => {
            json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
        }
    })
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "rust_diagnostics",
            "description": "Run cargo check or clippy and return compact structured diagnostics (level, code, message, primary_span, suggested_replacement).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspace_root": { "type": "string", "description": "Optional workspace path" },
                    "clippy": { "type": "boolean", "description": "Run clippy instead of check (default false)" },
                    "package": { "type": "string", "description": "Optional cargo -p package filter" }
                }
            }
        },
        {
            "name": "rust_workspace_graph",
            "description": "Return workspace packages, targets, and dependency names from cargo metadata.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspace_root": { "type": "string", "description": "Optional workspace path" }
                }
            }
        },
        {
            "name": "rust_expand_macro",
            "description": "Expand the Rust macro at a 1-based file:line:column using the live rustwhere LSP UDS bridge (with cargo-expand fallback).",
            "inputSchema": {
                "type": "object",
                "required": ["file_path", "line", "column"],
                "properties": {
                    "workspace_root": { "type": "string" },
                    "file_path": { "type": "string" },
                    "line": { "type": "integer", "minimum": 1 },
                    "column": { "type": "integer", "minimum": 1 }
                }
            }
        },
        {
            "name": "rust_inspect_symbol",
            "description": "Inspect type/hover, definition, or references at a 1-based file:line:column via the live rustwhere LSP UDS bridge.",
            "inputSchema": {
                "type": "object",
                "required": ["file_path", "line", "column"],
                "properties": {
                    "workspace_root": { "type": "string" },
                    "file_path": { "type": "string" },
                    "line": { "type": "integer", "minimum": 1 },
                    "column": { "type": "integer", "minimum": 1 },
                    "action": { "type": "string", "enum": ["hover", "definition", "references"], "default": "hover" }
                }
            }
        }
    ])
}

async fn call_tool(
    params: &Value,
    default_ws: &Path,
    tmp_target: bool,
) -> Result<Value, (i32, String)> {
    let name = params
        .get("name")
        .and_then(|n| n.as_str())
        .ok_or((-32602, "missing tool name".to_string()))?;
    let args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));

    let ws = args
        .get("workspace_root")
        .and_then(|w| w.as_str())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_ws.to_path_buf());

    let mode = if tmp_target {
        TargetDirMode::TmpRamdisk
    } else {
        TargetDirMode::WorkspaceSubdir
    };
    let target_dir = resolve_check_target_dir(&ws, mode);

    match name {
        "rust_diagnostics" => {
            let use_clippy = args
                .get("clippy")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut cargo_args = vec![if use_clippy { "clippy" } else { "check" }.to_string()];
            if let Some(pkg) = args.get("package").and_then(|v| v.as_str()) {
                cargo_args.push("-p".into());
                cargo_args.push(pkg.into());
            }
            let res = run_cargo_json(&ws, &cargo_args, Some(&target_dir))
                .map_err(|e| (-32000, e.to_string()))?;
            let text = serde_json::to_string_pretty(&json!({
                "success": res.success,
                "diagnostics": res.diagnostics
            }))
            .unwrap_or_default();
            Ok(json!({ "content": [{ "type": "text", "text": text }] }))
        }
        "rust_workspace_graph" => {
            let graph = read_workspace_graph(&ws).map_err(|e| (-32000, e.to_string()))?;
            let text = serde_json::to_string_pretty(&graph).unwrap_or_default();
            Ok(json!({ "content": [{ "type": "text", "text": text }] }))
        }
        "rust_expand_macro" => {
            let (uri, pos) = parse_file_position(&args)?;
            let req = json!({
                "method": "rust-analyzer/expandMacro",
                "params": {
                    "textDocument": { "uri": uri },
                    "position": pos
                }
            });
            match query_lsp_uds(&ws, req).await {
                Ok(resp) => {
                    let text = serde_json::to_string_pretty(&resp).unwrap_or_default();
                    Ok(json!({ "content": [{ "type": "text", "text": text }] }))
                }
                Err(uds_err) => {
                    // Fallback to `cargo expand` if installed
                    let fallback = Command::new("cargo")
                        .current_dir(&ws)
                        .arg("expand")
                        .output();
                    match fallback {
                        Ok(out) if out.status.success() => {
                            let expanded = String::from_utf8_lossy(&out.stdout).to_string();
                            Ok(json!({
                                "content": [{
                                    "type": "text",
                                    "text": format!("(fallback via `cargo expand`, UDS unavailable: {uds_err})\n\n{expanded}")
                                }]
                            }))
                        }
                        _ => Err((
                            -32000,
                            format!(
                                "LSP UDS unavailable ({uds_err}) and `cargo expand` fallback not available"
                            ),
                        )),
                    }
                }
            }
        }
        "rust_inspect_symbol" => {
            let (uri, pos) = parse_file_position(&args)?;
            let action = args
                .get("action")
                .and_then(|a| a.as_str())
                .unwrap_or("hover");
            let req = match action {
                "definition" => json!({
                    "method": "textDocument/definition",
                    "params": { "textDocument": { "uri": uri }, "position": pos }
                }),
                "references" => json!({
                    "method": "textDocument/references",
                    "params": {
                        "textDocument": { "uri": uri },
                        "position": pos,
                        "context": { "includeDeclaration": true }
                    }
                }),
                _ => json!({
                    "method": "textDocument/hover",
                    "params": { "textDocument": { "uri": uri }, "position": pos }
                }),
            };
            let resp = query_lsp_uds(&ws, req).await.map_err(|e| {
                (
                    -32000,
                    format!("LSP UDS query failed (is `rustwhere lsp` running?): {e}"),
                )
            })?;
            let text = serde_json::to_string_pretty(&resp).unwrap_or_default();
            Ok(json!({ "content": [{ "type": "text", "text": text }] }))
        }
        _ => Err((-32602, format!("Unknown tool: {name}"))),
    }
}

fn parse_file_position(args: &Value) -> Result<(String, Value), (i32, String)> {
    let file_path = args
        .get("file_path")
        .and_then(|f| f.as_str())
        .ok_or((-32602, "missing file_path".to_string()))?;
    let line = args
        .get("line")
        .and_then(|l| l.as_u64())
        .ok_or((-32602, "missing 1-based line".to_string()))?;
    let col = args
        .get("column")
        .and_then(|c| c.as_u64())
        .ok_or((-32602, "missing 1-based column".to_string()))?;

    let abs = std::fs::canonicalize(file_path).unwrap_or_else(|_| PathBuf::from(file_path));
    let uri = Url::from_file_path(&abs)
        .map_err(|_| (-32602, format!("invalid file path: {file_path}")))?
        .to_string();

    Ok((
        uri,
        json!({
            "line": line.saturating_sub(1),
            "character": col.saturating_sub(1)
        }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn lists_all_mcp_tools() {
        let req = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"});
        let resp = handle_mcp_message(&req, Path::new("."), false)
            .await
            .unwrap();
        let tools = resp["result"]["tools"].as_array().unwrap();
        let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
        assert!(names.contains(&"rust_diagnostics"));
        assert!(names.contains(&"rust_workspace_graph"));
        assert!(names.contains(&"rust_expand_macro"));
        assert!(names.contains(&"rust_inspect_symbol"));
    }
}
