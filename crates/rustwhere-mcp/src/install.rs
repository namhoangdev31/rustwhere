use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

pub fn default_antigravity_mcp_config_path() -> Result<PathBuf> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .context("could not determine HOME directory")?;
    Ok(PathBuf::from(home)
        .join(".gemini")
        .join("antigravity")
        .join("mcp_config.json"))
}

/// Registers or updates the `rustwhere` entry inside Antigravity's `mcp_config.json`
/// without clobbering any other configured MCP servers.
pub fn install_mcp_config(
    config_path: &Path,
    binary_path: &Path,
    workspace_root: Option<&Path>,
) -> Result<PathBuf> {
    if let Some(parent) = config_path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("failed to create {}", parent.display()))?;
    }

    let mut root: Value = if config_path.exists() {
        let raw = fs::read_to_string(config_path)
            .with_context(|| format!("failed to read {}", config_path.display()))?;
        if raw.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&raw)
                .with_context(|| format!("invalid JSON in {}", config_path.display()))?
        }
    } else {
        json!({})
    };

    let root_obj = root
        .as_object_mut()
        .context("mcp_config.json root must be a JSON object")?;
    let servers = root_obj
        .entry("mcpServers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .context("mcpServers must be a JSON object")?;

    let mut args = vec!["mcp".to_string()];
    if let Some(ws) = workspace_root {
        args.push("--workspace".into());
        args.push(ws.to_string_lossy().to_string());
    }

    servers.insert(
        "rustwhere".into(),
        json!({
            "command": binary_path.to_string_lossy(),
            "args": args
        }),
    );

    let formatted = serde_json::to_string_pretty(&root)?;
    fs::write(config_path, format!("{formatted}\n"))
        .with_context(|| format!("failed to write {}", config_path.display()))?;
    Ok(config_path.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_existing_mcp_servers_when_installing() {
        let dir = std::env::temp_dir().join(format!("rustwhere-mcp-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let cfg = dir.join("mcp_config.json");
        fs::write(
            &cfg,
            r#"{"mcpServers":{"github":{"command":"npx","args":["-y","@modelcontextprotocol/server-github"]}}}"#,
        )
        .unwrap();

        install_mcp_config(
            &cfg,
            Path::new("/usr/local/bin/rustwhere"),
            Some(Path::new("/tmp/my-crate")),
        )
        .unwrap();

        let parsed: Value = serde_json::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(parsed["mcpServers"]["github"]["command"], "npx");
        assert_eq!(
            parsed["mcpServers"]["rustwhere"]["command"],
            "/usr/local/bin/rustwhere"
        );
        assert_eq!(
            parsed["mcpServers"]["rustwhere"]["args"],
            json!(["mcp", "--workspace", "/tmp/my-crate"])
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
