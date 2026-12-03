use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiagnosticSpan {
    pub file_name: String,
    pub line_start: u64,
    pub line_end: u64,
    pub column_start: u64,
    pub column_end: u64,
    pub suggested_replacement: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompactDiagnostic {
    pub level: String,
    pub code: Option<String>,
    pub message: String,
    pub primary_span: Option<DiagnosticSpan>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BuildArtifact {
    pub package_id: String,
    pub target_name: String,
    pub target_kind: Vec<String>,
    pub executable: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CargoBuildResult {
    pub success: bool,
    pub executables: Vec<BuildArtifact>,
    pub diagnostics: Vec<CompactDiagnostic>,
}

/// Parses `--message-format=json` lines from `cargo build` or `cargo test --no-run`.
pub fn parse_cargo_messages(stdout: &str) -> (Vec<BuildArtifact>, Vec<CompactDiagnostic>) {
    let mut executables = Vec::new();
    let mut diagnostics = Vec::new();

    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        match val.get("reason").and_then(|r| r.as_str()) {
            Some("compiler-artifact") => {
                if let Some(exec) = val.get("executable").and_then(|e| e.as_str()) {
                    let package_id = val
                        .get("package_id")
                        .and_then(|p| p.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let target_name = val
                        .pointer("/target/name")
                        .and_then(|n| n.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let target_kind = val
                        .pointer("/target/kind")
                        .and_then(|k| k.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(ToString::to_string))
                                .collect()
                        })
                        .unwrap_or_default();
                    executables.push(BuildArtifact {
                        package_id,
                        target_name,
                        target_kind,
                        executable: PathBuf::from(exec),
                    });
                }
            }
            Some("compiler-message") => {
                if let Some(diag) = extract_compact_diagnostic(&val) {
                    diagnostics.push(diag);
                }
            }
            _ => {}
        }
    }

    (executables, diagnostics)
}

fn extract_compact_diagnostic(val: &serde_json::Value) -> Option<CompactDiagnostic> {
    let msg = val.get("message")?;
    let level = msg.get("level")?.as_str()?.to_string();
    // Skip summary noise like "aborting due to N previous errors" or "N warnings emitted"
    let message = msg.get("message")?.as_str()?.to_string();
    if msg
        .get("spans")
        .and_then(|s| s.as_array())
        .is_some_and(|s| s.is_empty())
        && (message.starts_with("aborting due to")
            || message.contains("warning emitted")
            || message.contains("warnings emitted"))
    {
        return None;
    }

    let code = msg
        .pointer("/code/code")
        .and_then(|c| c.as_str())
        .map(ToString::to_string);

    let spans = msg.get("spans").and_then(|s| s.as_array());
    let primary = spans.and_then(|arr| {
        arr.iter()
            .find(|s| s.get("is_primary").and_then(|p| p.as_bool()) == Some(true))
            .or_else(|| arr.first())
    });

    let suggestion_from_children =
        msg.get("children")
            .and_then(|c| c.as_array())
            .and_then(|children| {
                children.iter().find_map(|child| {
                    child
                        .get("spans")
                        .and_then(|s| s.as_array())
                        .and_then(|arr| {
                            arr.iter().find_map(|s| {
                                s.get("suggested_replacement").and_then(|r| r.as_str())
                            })
                        })
                        .map(ToString::to_string)
                })
            });

    let primary_span = primary.and_then(|s| {
        let suggested_replacement = s
            .get("suggested_replacement")
            .and_then(|r| r.as_str())
            .map(ToString::to_string)
            .or(suggestion_from_children);
        Some(DiagnosticSpan {
            file_name: s.get("file_name")?.as_str()?.to_string(),
            line_start: s.get("line_start")?.as_u64()?,
            line_end: s.get("line_end")?.as_u64()?,
            column_start: s.get("column_start")?.as_u64()?,
            column_end: s.get("column_end")?.as_u64()?,
            suggested_replacement,
        })
    });

    Some(CompactDiagnostic {
        level,
        code,
        message,
        primary_span,
    })
}

/// Runs a `cargo` command with `--message-format=json` and returns structured artifacts and diagnostics.
pub fn run_cargo_json(
    workspace_root: &Path,
    cargo_args: &[String],
    target_dir_override: Option<&Path>,
) -> Result<CargoBuildResult> {
    let mut cmd = Command::new("cargo");
    cmd.current_dir(workspace_root);
    if let Some(dir) = target_dir_override {
        cmd.env("CARGO_TARGET_DIR", dir);
    }

    let mut has_message_format = false;
    for arg in cargo_args {
        if arg.starts_with("--message-format") {
            has_message_format = true;
        }
        cmd.arg(arg);
    }
    if !has_message_format {
        cmd.arg("--message-format=json");
    }

    let output = cmd
        .output()
        .with_context(|| format!("failed to execute cargo in {}", workspace_root.display()))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let (executables, diagnostics) = parse_cargo_messages(&stdout);

    Ok(CargoBuildResult {
        success: output.status.success(),
        executables,
        diagnostics,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspacePackageSummary {
    pub name: String,
    pub version: String,
    pub manifest_path: String,
    pub dependencies: Vec<String>,
    pub targets: Vec<WorkspaceTargetSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceTargetSummary {
    pub name: String,
    pub kind: Vec<String>,
    pub src_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceGraph {
    pub workspace_root: String,
    pub packages: Vec<WorkspacePackageSummary>,
}

/// Runs `cargo metadata` and produces a compact workspace dependency graph.
pub fn read_workspace_graph(workspace_root: &Path) -> Result<WorkspaceGraph> {
    let output = Command::new("cargo")
        .current_dir(workspace_root)
        .args(["metadata", "--format-version", "1", "--no-deps"])
        .output()
        .with_context(|| {
            format!(
                "failed to run cargo metadata in {}",
                workspace_root.display()
            )
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!("cargo metadata failed: {stderr}");
    }

    parse_workspace_graph_json(&String::from_utf8_lossy(&output.stdout))
}

pub fn parse_workspace_graph_json(raw: &str) -> Result<WorkspaceGraph> {
    let val: serde_json::Value =
        serde_json::from_str(raw).context("invalid cargo metadata JSON")?;
    let workspace_root = val
        .get("workspace_root")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    let packages = val
        .get("packages")
        .and_then(|p| p.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|pkg| {
                    let name = pkg.get("name")?.as_str()?.to_string();
                    let version = pkg.get("version")?.as_str()?.to_string();
                    let manifest_path = pkg.get("manifest_path")?.as_str()?.to_string();
                    let dependencies = pkg
                        .get("dependencies")
                        .and_then(|d| d.as_array())
                        .map(|deps| {
                            deps.iter()
                                .filter_map(|dep| {
                                    dep.get("name")
                                        .and_then(|n| n.as_str())
                                        .map(ToString::to_string)
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let targets = pkg
                        .get("targets")
                        .and_then(|t| t.as_array())
                        .map(|ts| {
                            ts.iter()
                                .filter_map(|t| {
                                    Some(WorkspaceTargetSummary {
                                        name: t.get("name")?.as_str()?.to_string(),
                                        kind: t
                                            .get("kind")?
                                            .as_array()?
                                            .iter()
                                            .filter_map(|k| k.as_str().map(ToString::to_string))
                                            .collect(),
                                        src_path: t.get("src_path")?.as_str()?.to_string(),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();

                    Some(WorkspacePackageSummary {
                        name,
                        version,
                        manifest_path,
                        dependencies,
                        targets,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(WorkspaceGraph {
        workspace_root,
        packages,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_executable_and_compact_diagnostic() {
        let sample = r#"
{"reason":"compiler-artifact","package_id":"demo 0.1.0","target":{"kind":["bin"],"name":"demo"},"executable":"/tmp/target/debug/demo"}
{"reason":"compiler-message","message":{"code":{"code":"E0382"},"level":"error","message":"borrow of moved value: `x`","spans":[{"file_name":"src/main.rs","line_start":4,"line_end":4,"column_start":20,"column_end":21,"is_primary":true}],"children":[{"message":"consider cloning","spans":[{"suggested_replacement":".clone()"}]}]}}
{"reason":"compiler-message","message":{"code":null,"level":"error","message":"aborting due to 1 previous error","spans":[],"children":[]}}
"#;
        let (execs, diags) = parse_cargo_messages(sample);
        assert_eq!(execs.len(), 1);
        assert_eq!(execs[0].target_name, "demo");
        assert_eq!(execs[0].executable, PathBuf::from("/tmp/target/debug/demo"));

        assert_eq!(diags.len(), 1);
        assert_eq!(diags[0].level, "error");
        assert_eq!(diags[0].code.as_deref(), Some("E0382"));
        let span = diags[0].primary_span.as_ref().unwrap();
        assert_eq!(span.file_name, "src/main.rs");
        assert_eq!(span.line_start, 4);
        assert_eq!(span.suggested_replacement.as_deref(), Some(".clone()"));
    }

    #[test]
    fn parses_workspace_graph() {
        let raw = r#"{
            "workspace_root": "/tmp/ws",
            "packages": [{
                "name": "app",
                "version": "0.1.0",
                "manifest_path": "/tmp/ws/Cargo.toml",
                "dependencies": [{"name": "serde"}],
                "targets": [{"name": "app", "kind": ["bin"], "src_path": "/tmp/ws/src/main.rs"}]
            }]
        }"#;
        let graph = parse_workspace_graph_json(raw).unwrap();
        assert_eq!(graph.workspace_root, "/tmp/ws");
        assert_eq!(graph.packages.len(), 1);
        assert_eq!(graph.packages[0].dependencies, vec!["serde"]);
    }
}
