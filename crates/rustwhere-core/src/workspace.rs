use anyhow::{Context, Result};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetDirMode {
    WorkspaceSubdir,
    TmpRamdisk,
}

/// Returns true if `path` resides on an external/removable volume (e.g. `/Volumes/...` on macOS).
pub fn is_external_volume(path: &Path) -> bool {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = canonical.to_string_lossy();
    #[cfg(target_os = "macos")]
    {
        return s.starts_with("/Volumes/") && !s.starts_with("/Volumes/Macintosh HD/");
    }
    #[cfg(target_os = "linux")]
    {
        return s.starts_with("/mnt/") || s.starts_with("/media/");
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = s;
        false
    }
}

/// Picks `TmpRamdisk` automatically for external volumes unless explicitly overridden.
pub fn resolve_effective_target_mode(
    workspace_root: &Path,
    explicit_tmp: Option<bool>,
) -> TargetDirMode {
    match explicit_tmp {
        Some(true) => TargetDirMode::TmpRamdisk,
        Some(false) => TargetDirMode::WorkspaceSubdir,
        None => {
            if is_external_volume(workspace_root) {
                TargetDirMode::TmpRamdisk
            } else {
                TargetDirMode::WorkspaceSubdir
            }
        }
    }
}

/// Computes a stable short hash for a workspace root path.
pub fn workspace_hash(workspace_root: &Path) -> String {
    let canonical =
        fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let mut hasher = Sha256::new();
    hasher.update(canonical.to_string_lossy().as_bytes());
    let digest = hasher.finalize();
    hex::encode(&digest[..6])
}

/// Resolves the isolated `CARGO_TARGET_DIR` for background `rust-analyzer` checks.
pub fn resolve_check_target_dir(workspace_root: &Path, mode: TargetDirMode) -> PathBuf {
    match mode {
        TargetDirMode::WorkspaceSubdir => workspace_root.join("target").join("rustwhere-check"),
        TargetDirMode::TmpRamdisk => {
            let hash = workspace_hash(workspace_root);
            std::env::temp_dir().join(format!("rustwhere-{hash}"))
        }
    }
}

/// Resolves the Unix Domain Socket path shared between `rustwhere lsp` and `rustwhere mcp`.
pub fn uds_socket_path(workspace_root: &Path) -> PathBuf {
    let hash = workspace_hash(workspace_root);
    std::env::temp_dir().join(format!("rustwhere-{hash}.sock"))
}

/// Finds the nearest Cargo workspace root starting from `start_dir`.
pub fn find_workspace_root(start_dir: &Path) -> PathBuf {
    let mut cur = Some(start_dir);
    let mut best_manifest_dir: Option<PathBuf> = None;

    while let Some(dir) = cur {
        let cargo_toml = dir.join("Cargo.toml");
        if cargo_toml.is_file() {
            if let Ok(content) = fs::read_to_string(&cargo_toml)
                && content.contains("[workspace]")
            {
                return dir.to_path_buf();
            }
            if best_manifest_dir.is_none() {
                best_manifest_dir = Some(dir.to_path_buf());
            }
        }
        cur = dir.parent();
    }

    best_manifest_dir.unwrap_or_else(|| start_dir.to_path_buf())
}

/// Discovers all Cargo.toml manifests that should be linked in `root`.
///
/// - If `root/Cargo.toml` defines `[workspace]`, returns empty (Cargo workspace handles members).
/// - If `root` has nested standalone `Cargo.toml` manifests (e.g. `backend/Cargo.toml` plus
///   `backend/rust/*-rs/Cargo.toml`, or a multi-crate folder with no root manifest), returns all
///   discovered manifests sorted by path.
/// - For a standard single-crate root with no nested standalone crates, returns empty.
pub fn discover_cargo_manifests(root: &Path) -> Vec<PathBuf> {
    let root_manifest = root.join("Cargo.toml");
    let has_root = root_manifest.is_file();
    if has_root
        && let Ok(content) = fs::read_to_string(&root_manifest)
        && content.contains("[workspace]")
    {
        return Vec::new();
    }

    let mut found = Vec::new();
    collect_manifests_depth(root, 0, 2, &mut found);
    if has_root {
        if found.is_empty() {
            return Vec::new();
        }
        found.push(root_manifest);
    }
    found.sort();
    found.dedup();
    found
}

fn collect_manifests_depth(dir: &Path, depth: usize, max_depth: usize, out: &mut Vec<PathBuf>) {
    if depth > max_depth {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == "target" || name_str == "node_modules" || name_str.starts_with('.') {
            continue;
        }
        let manifest = path.join("Cargo.toml");
        if manifest.is_file() {
            out.push(manifest);
        } else {
            collect_manifests_depth(&path, depth + 1, max_depth, out);
        }
    }
}

/// Ensures `.antigravityignore` excludes `target/` so IDE/agent watchers skip heavy build outputs.
pub fn ensure_antigravity_ignore(workspace_root: &Path) -> Result<bool> {
    let ignore_path = workspace_root.join(".antigravityignore");
    let existing = if ignore_path.exists() {
        fs::read_to_string(&ignore_path)
            .with_context(|| format!("failed to read {}", ignore_path.display()))?
    } else {
        String::new()
    };

    let has_target = existing.lines().map(str::trim).any(|line| {
        line == "target/" || line == "target" || line == "/target/" || line == "/target"
    });

    if has_target {
        return Ok(false);
    }

    let mut updated = existing;
    if !updated.is_empty() && !updated.ends_with('\n') {
        updated.push('\n');
    }
    updated.push_str("target/\n");
    fs::write(&ignore_path, updated)
        .with_context(|| format!("failed to write {}", ignore_path.display()))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_dir_modes_are_distinct_and_isolated() {
        let ws = PathBuf::from("/tmp/fake-rust-ws");
        let sub = resolve_check_target_dir(&ws, TargetDirMode::WorkspaceSubdir);
        let tmp = resolve_check_target_dir(&ws, TargetDirMode::TmpRamdisk);
        assert!(sub.ends_with("target/rustwhere-check"));
        assert!(tmp.to_string_lossy().contains("rustwhere-"));
        assert_ne!(sub, tmp);
    }

    #[test]
    fn antigravity_ignore_is_idempotent() {
        let dir =
            std::env::temp_dir().join(format!("rustwhere-ignore-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        assert!(ensure_antigravity_ignore(&dir).unwrap());
        assert!(!ensure_antigravity_ignore(&dir).unwrap());
        let content = fs::read_to_string(dir.join(".antigravityignore")).unwrap();
        assert_eq!(content.matches("target/").count(), 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn discovers_sibling_crates_when_root_has_no_manifest() {
        let dir = std::env::temp_dir().join(format!("rustwhere-multi-crate-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("app")).unwrap();
        fs::create_dir_all(dir.join("domain-rs")).unwrap();
        fs::create_dir_all(dir.join("target/nested")).unwrap();
        fs::write(dir.join("app/Cargo.toml"), "[package]\nname=\"app\"").unwrap();
        fs::write(dir.join("domain-rs/Cargo.toml"), "[package]\nname=\"domain\"").unwrap();
        fs::write(dir.join("target/nested/Cargo.toml"), "[package]\nname=\"ignored\"").unwrap();

        let manifests = discover_cargo_manifests(&dir);
        assert_eq!(manifests.len(), 2);
        assert!(manifests.iter().any(|p| p.ends_with("app/Cargo.toml")));
        assert!(manifests.iter().any(|p| p.ends_with("domain-rs/Cargo.toml")));

        // Even when root has a standalone [package] Cargo.toml, nested standalone crates are included.
        fs::write(dir.join("Cargo.toml"), "[package]\nname=\"root_pkg\"").unwrap();
        let with_root = discover_cargo_manifests(&dir);
        assert_eq!(with_root.len(), 3);
        assert!(with_root.iter().any(|p| p == &dir.join("Cargo.toml")));
        assert!(with_root.iter().any(|p| p.ends_with("domain-rs/Cargo.toml")));

        // When root is a [workspace], return empty so Cargo workspace manages members itself.
        fs::write(dir.join("Cargo.toml"), "[workspace]\nmembers=[\"app\"]").unwrap();
        assert!(discover_cargo_manifests(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_auto_target_mode_for_external_volumes() {
        assert_eq!(
            resolve_effective_target_mode(Path::new("/tmp/local"), Some(true)),
            TargetDirMode::TmpRamdisk
        );
        assert_eq!(
            resolve_effective_target_mode(Path::new("/Volumes/developer101/code/app"), Some(false)),
            TargetDirMode::WorkspaceSubdir
        );
        #[cfg(target_os = "macos")]
        assert_eq!(
            resolve_effective_target_mode(Path::new("/Volumes/developer101/code/app"), None),
            TargetDirMode::TmpRamdisk
        );
    }
}
