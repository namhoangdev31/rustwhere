use serde::{Deserialize, Serialize};
use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolLocation {
    pub path: PathBuf,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolchainInfo {
    pub rustc: Option<ToolLocation>,
    pub cargo: Option<ToolLocation>,
    pub rustup: Option<ToolLocation>,
    pub rust_analyzer: Option<ToolLocation>,
    pub sysroot: Option<PathBuf>,
    pub lldb_lookup_py: Option<PathBuf>,
    pub lldb_commands: Option<PathBuf>,
    pub lldb_dap: Option<ToolLocation>,
    pub lldb_cli: Option<ToolLocation>,
    pub gdb: Option<ToolLocation>,
    pub cargo_ndk: Option<ToolLocation>,
    pub adb: Option<ToolLocation>,
    pub android_ndk_home: Option<PathBuf>,
}

impl ToolchainInfo {
    pub fn discover() -> Self {
        let rustc = find_in_path("rustc").map(|p| ToolLocation {
            version: run_version(&p, &["--version"]),
            path: p,
        });
        let cargo = find_in_path("cargo").map(|p| ToolLocation {
            version: run_version(&p, &["--version"]),
            path: p,
        });
        let rustup = find_in_path("rustup").map(|p| ToolLocation {
            version: run_version(&p, &["--version"]),
            path: p,
        });

        let sysroot = discover_sysroot();
        let rust_analyzer = discover_rust_analyzer(sysroot.as_deref());

        let (lldb_lookup_py, lldb_commands) = sysroot
            .as_ref()
            .map(|sr| {
                let etc = sr.join("lib").join("rustlib").join("etc");
                let py = etc.join("lldb_lookup.py");
                let cmd = etc.join("lldb_commands");
                (py.exists().then_some(py), cmd.exists().then_some(cmd))
            })
            .unwrap_or((None, None));

        let lldb_dap = discover_lldb_dap();
        let lldb_cli = find_in_path("lldb").map(|p| ToolLocation {
            version: run_version(&p, &["--version"]),
            path: p,
        });
        let gdb = find_in_path("gdb").map(|p| ToolLocation {
            version: run_version(&p, &["--version"]),
            path: p,
        });
        let cargo_ndk = find_in_path("cargo-ndk").map(|p| ToolLocation {
            version: run_version(&p, &["--version"]),
            path: p,
        });
        let adb = find_in_path("adb").map(|p| ToolLocation {
            version: run_version(&p, &["--version"]),
            path: p,
        });
        let android_ndk_home = discover_android_ndk_home();

        Self {
            rustc,
            cargo,
            rustup,
            rust_analyzer,
            sysroot,
            lldb_lookup_py,
            lldb_commands,
            lldb_dap,
            lldb_cli,
            gdb,
            cargo_ndk,
            adb,
            android_ndk_home,
        }
    }
}

pub fn rustwhere_bin_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(|h| PathBuf::from(h).join(".rustwhere").join("bin"))
}

pub fn discover_sysroot() -> Option<PathBuf> {
    let out = Command::new("rustc")
        .args(["--print", "sysroot"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!s.is_empty()).then(|| PathBuf::from(s))
}

fn discover_rust_analyzer(sysroot: Option<&Path>) -> Option<ToolLocation> {
    if let Some(sr) = sysroot {
        let candidate = sr.join("bin").join(exe_name("rust-analyzer"));
        if candidate.is_file() {
            return Some(ToolLocation {
                version: run_version(&candidate, &["--version"]),
                path: candidate,
            });
        }
    }
    if let Some(p) = find_in_path("rust-analyzer") {
        // Avoid picking up a rustup proxy that lacks the component by checking --version
        if let Some(version) = run_version(&p, &["--version"]) {
            return Some(ToolLocation {
                path: p,
                version: Some(version),
            });
        }
    }
    None
}

fn discover_lldb_dap() -> Option<ToolLocation> {
    if let Some(bin_dir) = rustwhere_bin_dir() {
        let local = bin_dir.join(exe_name("lldb-dap"));
        if local.is_file() {
            return Some(ToolLocation {
                version: run_version(&local, &["--version"]),
                path: local,
            });
        }
    }

    if let Some(p) = find_in_path("lldb-dap").or_else(|| find_in_path("lldb-vscode")) {
        return Some(ToolLocation {
            version: run_version(&p, &["--version"]),
            path: p,
        });
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("xcrun").args(["--find", "lldb-dap"]).output()
            && out.status.success()
        {
            let p = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
            if p.is_file() {
                return Some(ToolLocation {
                    version: run_version(&p, &["--version"]),
                    path: p,
                });
            }
        }
    }

    None
}

pub fn find_in_path(bin: &str) -> Option<PathBuf> {
    let target = exe_name(bin);
    let paths = env::var_os("PATH")?;
    for dir in env::split_paths(&paths) {
        let candidate = dir.join(&target);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn exe_name(base: &str) -> String {
    if cfg!(windows) && !base.ends_with(".exe") {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

fn run_version(path: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new(path).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    text.lines().next().map(|l| l.trim().to_string())
}

/// Discovers `ANDROID_NDK_HOME` from environment variables or standard Android SDK `ndk/` directories.
pub fn discover_android_ndk_home() -> Option<PathBuf> {
    if let Some(p) = env::var_os("ANDROID_NDK_HOME")
        .or_else(|| env::var_os("NDK_HOME"))
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
    {
        return Some(p);
    }

    let mut sdk_roots: Vec<PathBuf> = Vec::new();
    for var in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Some(val) = env::var_os(var) {
            sdk_roots.push(PathBuf::from(val));
        }
    }
    if let Some(home) = env::var_os("HOME").or_else(|| env::var_os("USERPROFILE")) {
        let h = PathBuf::from(home);
        sdk_roots.push(h.join("Library").join("Android").join("sdk"));
        sdk_roots.push(h.join("Android").join("Sdk"));
    }
    if let Some(local_app) = env::var_os("LOCALAPPDATA") {
        sdk_roots.push(PathBuf::from(local_app).join("Android").join("Sdk"));
    }

    for sdk in sdk_roots {
        if let Some(ndk) = pick_latest_ndk_in_dir(&sdk.join("ndk")) {
            return Some(ndk);
        }
        let legacy = sdk.join("ndk-bundle");
        if legacy.is_dir() {
            return Some(legacy);
        }
    }
    None
}

pub fn pick_latest_ndk_in_dir(ndk_root: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(ndk_root).ok()?;
    let mut versions: Vec<(Vec<u64>, PathBuf)> = entries
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| {
            let path = e.path();
            let name = e.file_name();
            let name_str = name.to_string_lossy();
            let parts: Vec<u64> = name_str
                .split('.')
                .filter_map(|p| p.parse::<u64>().ok())
                .collect();
            if parts.is_empty() {
                None
            } else {
                Some((parts, path))
            }
        })
        .collect();
    versions.sort_by(|a, b| a.0.cmp(&b.0));
    versions.pop().map(|(_, p)| p)
}

/// Checks whether GDB supports `--interpreter=dap` (GDB 14+).
pub fn gdb_supports_dap(gdb_version_line: &str) -> bool {
    // Typical output: "GNU gdb (Ubuntu 15.0.50...) 15.0.50" or "GNU gdb (GDB) 14.2"
    gdb_version_line
        .split_whitespace()
        .rev()
        .find_map(|tok| tok.split('.').next()?.parse::<u32>().ok())
        .is_some_and(|major| major >= 14)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_gdb_dap_versions() {
        assert!(gdb_supports_dap("GNU gdb (GDB) 14.2"));
        assert!(gdb_supports_dap(
            "GNU gdb (Ubuntu 15.0.50-0ubuntu1) 15.0.50"
        ));
        assert!(!gdb_supports_dap("GNU gdb (GDB) 13.1"));
    }

    #[test]
    fn picks_highest_numeric_ndk_version() {
        let dir = std::env::temp_dir().join(format!("rustwhere-ndk-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("28.2.13676358")).unwrap();
        std::fs::create_dir_all(dir.join("30.0.14904198")).unwrap();
        std::fs::create_dir_all(dir.join(".DS_Store")).unwrap();

        let picked = pick_latest_ndk_in_dir(&dir).expect("should pick ndk dir");
        assert!(picked.ends_with("30.0.14904198"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
