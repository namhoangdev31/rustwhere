use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;

/// Tracks open documents and initialization parameters so the supervisor can
/// transparently replay IDE state when `rust-analyzer` restarts after a crash.
#[derive(Debug, Default)]
pub struct LspSessionState {
    pub initialize_params: Option<Value>,
    pub open_documents: HashMap<String, Value>,
    pub shutdown_requested: bool,
}

impl LspSessionState {
    /// Observes an outgoing message from the IDE client and updates cached state.
    pub fn observe_client_message(&mut self, msg: &Value) {
        let Some(method) = msg.get("method").and_then(|m| m.as_str()) else {
            return;
        };
        let params = msg.get("params");

        match method {
            "initialize" => {
                if let Some(p) = params {
                    self.initialize_params = Some(p.clone());
                }
            }
            "textDocument/didOpen" => {
                if let Some(doc) = params.and_then(|p| p.get("textDocument"))
                    && let Some(uri) = doc.get("uri").and_then(|u| u.as_str())
                {
                    self.open_documents.insert(uri.to_string(), doc.clone());
                }
            }
            "textDocument/didChange" => {
                if let Some(p) = params
                    && let Some(uri) = p.pointer("/textDocument/uri").and_then(|u| u.as_str())
                    && let Some(doc) = self.open_documents.get_mut(uri)
                {
                    if let Some(ver) = p.pointer("/textDocument/version").cloned() {
                        doc["version"] = ver;
                    }
                    if let Some(changes) = p.get("contentChanges").and_then(|c| c.as_array()) {
                        for change in changes {
                            if let Some(new_text) = change.get("text").and_then(|t| t.as_str()) {
                                if let Some(range) = change.get("range") {
                                    if let Some(existing) = doc.get("text").and_then(|t| t.as_str())
                                    {
                                        let updated =
                                            apply_incremental_edit(existing, range, new_text);
                                        doc["text"] = Value::String(updated);
                                    }
                                } else {
                                    doc["text"] = Value::String(new_text.to_string());
                                }
                            }
                        }
                    }
                }
            }
            "textDocument/didClose" => {
                if let Some(uri) = params
                    .and_then(|p| p.pointer("/textDocument/uri"))
                    .and_then(|u| u.as_str())
                {
                    self.open_documents.remove(uri);
                }
            }
            "shutdown" => {
                self.shutdown_requested = true;
            }
            _ => {}
        }
    }

    /// Injects resource-guard, isolated target-dir, linkedProjects, cargo features, check command, and inlay hints defaults.
    pub fn prepare_initialize_message(
        msg: &Value,
        target_dir: &Path,
        max_threads: Option<usize>,
        check_command: Option<&str>,
        inlay_hints: Option<bool>,
        linked_projects: &[std::path::PathBuf],
        cargo_features: &[String],
        all_features: bool,
    ) -> Value {
        let mut cloned = msg.clone();
        if cloned.get("method").and_then(|m| m.as_str()) != Some("initialize") {
            return cloned;
        }
        let Some(params) = cloned.get_mut("params").and_then(|p| p.as_object_mut()) else {
            return cloned;
        };

        let init_opts = params
            .entry("initializationOptions")
            .or_insert_with(|| json!({}));
        if let Some(opts) = init_opts.as_object_mut() {
            let check = opts.entry("check").or_insert_with(|| json!({}));
            if let Some(check_obj) = check.as_object_mut() {
                if let Some(cmd) = check_command {
                    check_obj.entry("command").or_insert_with(|| json!(cmd));
                }
                let extra_env = check_obj.entry("extraEnv").or_insert_with(|| json!({}));
                if let Some(env_obj) = extra_env.as_object_mut() {
                    env_obj
                        .entry("CARGO_TARGET_DIR")
                        .or_insert_with(|| json!(target_dir.to_string_lossy()));
                }
            }
            if let Some(threads) = max_threads {
                let proc_macro = opts.entry("procMacro").or_insert_with(|| json!({}));
                if let Some(pm_obj) = proc_macro.as_object_mut() {
                    pm_obj.entry("enable").or_insert(json!(true));
                }
                opts.entry("numThreads").or_insert(json!(threads));

                let priming = opts.entry("cachePriming").or_insert_with(|| json!({}));
                if let Some(priming_obj) = priming.as_object_mut() {
                    priming_obj.entry("enable").or_insert(json!(true));
                    priming_obj.entry("numThreads").or_insert(json!(threads));
                }
            }

            let lru = opts.entry("lru").or_insert_with(|| json!({}));
            if let Some(lru_obj) = lru.as_object_mut() {
                lru_obj.entry("capacity").or_insert(json!(256));
            }

            let files = opts.entry("files").or_insert_with(|| json!({}));
            if let Some(files_obj) = files.as_object_mut() {
                files_obj.entry("excludeDirs").or_insert_with(|| {
                    json!([
                        "target",
                        ".git",
                        "node_modules",
                        ".venv",
                        "venv",
                        "python",
                        "__pycache__",
                        "dist",
                        "build"
                    ])
                });
            }
            if !linked_projects.is_empty() {
                let paths: Vec<Value> = linked_projects
                    .iter()
                    .map(|p| json!(p.to_string_lossy()))
                    .collect();
                opts.entry("linkedProjects").or_insert_with(|| Value::Array(paths));
            }
            if all_features || !cargo_features.is_empty() {
                let cargo_opts = opts.entry("cargo").or_insert_with(|| json!({}));
                if let Some(cargo_obj) = cargo_opts.as_object_mut() {
                    if all_features {
                        cargo_obj.entry("features").or_insert(json!("all"));
                    } else {
                        cargo_obj
                            .entry("features")
                            .or_insert_with(|| json!(cargo_features));
                    }
                }
            }
            if let Some(enable_hints) = inlay_hints {
                let hints = opts.entry("inlayHints").or_insert_with(|| json!({}));
                if let Some(hints_obj) = hints.as_object_mut() {
                    for section in ["typeHints", "parameterHints", "chainingHints"] {
                        let s = hints_obj.entry(section).or_insert_with(|| json!({}));
                        if let Some(s_obj) = s.as_object_mut() {
                            s_obj.entry("enable").or_insert(json!(enable_hints));
                        }
                    }
                }
            }
        }

        cloned
    }

    /// Builds `initialized` + `textDocument/didOpen` notifications to replay after re-init.
    pub fn build_post_init_notifications(&self) -> Vec<Value> {
        let mut out = vec![json!({
            "jsonrpc": "2.0",
            "method": "initialized",
            "params": {}
        })];
        for doc in self.open_documents.values() {
            out.push(json!({
                "jsonrpc": "2.0",
                "method": "textDocument/didOpen",
                "params": {
                    "textDocument": doc
                }
            }));
        }
        out
    }
}

fn apply_incremental_edit(source: &str, range: &Value, replacement: &str) -> String {
    let Some(start_line) = range.pointer("/start/line").and_then(|v| v.as_u64()) else {
        return source.to_string();
    };
    let Some(start_char) = range.pointer("/start/character").and_then(|v| v.as_u64()) else {
        return source.to_string();
    };
    let Some(end_line) = range.pointer("/end/line").and_then(|v| v.as_u64()) else {
        return source.to_string();
    };
    let Some(end_char) = range.pointer("/end/character").and_then(|v| v.as_u64()) else {
        return source.to_string();
    };

    let start_idx = lsp_pos_to_byte_offset(source, start_line as usize, start_char as usize);
    let end_idx = lsp_pos_to_byte_offset(source, end_line as usize, end_char as usize);
    if start_idx > end_idx || end_idx > source.len() {
        return source.to_string();
    }

    let mut out = String::with_capacity(source.len() + replacement.len());
    out.push_str(&source[..start_idx]);
    out.push_str(replacement);
    out.push_str(&source[end_idx..]);
    out
}

fn lsp_pos_to_byte_offset(source: &str, target_line: usize, target_utf16_col: usize) -> usize {
    let mut offset = 0usize;
    for (line, segment) in source.split_inclusive('\n').enumerate() {
        if line == target_line {
            let mut utf16_count = 0usize;
            for (rel_idx, ch) in segment.char_indices() {
                if ch == '\n' || ch == '\r' {
                    return offset + rel_idx;
                }
                if utf16_count >= target_utf16_col {
                    return offset + rel_idx;
                }
                utf16_count += ch.len_utf16();
            }
            return offset + segment.len();
        }
        offset += segment.len();
    }

    source.len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn tracks_open_incremental_change_and_replay() {
        let mut state = LspSessionState::default();
        state.observe_client_message(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"processId": 123}
        }));
        state.observe_client_message(&json!({
            "jsonrpc": "2.0",
            "method": "textDocument/didOpen",
            "params": {
                "textDocument": {
                    "uri": "file:///tmp/main.rs",
                    "languageId": "rust",
                    "version": 1,
                    "text": "fn main() {\n    let x = 1;\n}\n"
                }
            }
        }));
        state.observe_client_message(&json!({
            "jsonrpc": "2.0",
            "method": "textDocument/didChange",
            "params": {
                "textDocument": {"uri": "file:///tmp/main.rs", "version": 2},
                "contentChanges": [{
                    "range": {
                        "start": {"line": 1, "character": 12},
                        "end": {"line": 1, "character": 13}
                    },
                    "text": "42"
                }]
            }
        }));

        let replay = state.build_post_init_notifications();
        assert_eq!(replay.len(), 2);
        assert_eq!(replay[0]["method"], "initialized");
        assert_eq!(
            replay[1]["params"]["textDocument"]["text"],
            "fn main() {\n    let x = 42;\n}\n"
        );
        assert_eq!(replay[1]["params"]["textDocument"]["version"], 2);
    }

    #[test]
    fn injects_isolated_target_dir_threads_clippy_and_linked_projects() {
        let init = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}});
        let linked = vec![PathBuf::from("/tmp/ws/app/Cargo.toml"), PathBuf::from("/tmp/ws/domain/Cargo.toml")];
        let prepared = LspSessionState::prepare_initialize_message(
            &init,
            Path::new("/tmp/rw-target"),
            Some(4),
            Some("clippy"),
            Some(true),
            &linked,
            &["postgres".to_string(), "ws".to_string()],
            false,
        );
        assert_eq!(
            prepared["params"]["initializationOptions"]["check"]["extraEnv"]["CARGO_TARGET_DIR"],
            "/tmp/rw-target"
        );
        assert_eq!(
            prepared["params"]["initializationOptions"]["check"]["command"],
            "clippy"
        );
        assert_eq!(prepared["params"]["initializationOptions"]["numThreads"], 4);
        assert_eq!(
            prepared["params"]["initializationOptions"]["lru"]["capacity"],
            256
        );
        assert!(
            prepared["params"]["initializationOptions"]["files"]["excludeDirs"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v == "python")
        );
        assert_eq!(
            prepared["params"]["initializationOptions"]["inlayHints"]["typeHints"]["enable"],
            true
        );
        assert_eq!(
            prepared["params"]["initializationOptions"]["linkedProjects"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            prepared["params"]["initializationOptions"]["cargo"]["features"],
            json!(["postgres", "ws"])
        );
    }
}
