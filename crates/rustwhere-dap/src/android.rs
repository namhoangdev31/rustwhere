use anyhow::{Context, Result, bail};
use rustwhere_core::toolchain::ToolchainInfo;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AndroidBuildSummary {
    pub abis: Vec<String>,
    pub jni_libs_dir: PathBuf,
    pub symbol_dirs: Vec<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AndroidAttachPlan {
    pub package: String,
    pub abi: String,
    pub pid: String,
    pub port: u16,
    pub lldb_server_local: PathBuf,
    pub symbol_dir: PathBuf,
    pub lldb_commands: Vec<String>,
}

pub fn abi_to_rust_triple(abi: &str) -> Option<&'static str> {
    match abi {
        "arm64-v8a" => Some("aarch64-linux-android"),
        "armeabi-v7a" => Some("armv7-linux-androideabi"),
        "x86_64" => Some("x86_64-linux-android"),
        "x86" => Some("i686-linux-android"),
        _ => None,
    }
}

pub fn abi_to_lldb_arch(abi: &str) -> Option<&'static str> {
    match abi {
        "arm64-v8a" => Some("aarch64"),
        "armeabi-v7a" => Some("arm"),
        "x86_64" => Some("x86_64"),
        "x86" => Some("i386"),
        _ => None,
    }
}

/// Builds Rust JNI `.so` libraries via `cargo-ndk` and returns the unstripped symbol directories
/// for Android Studio's Native Debugger (`Symbol Directories`).
pub fn build_android_ndk(
    workspace_root: &Path,
    abis: &[String],
    jni_libs_dir: &Path,
    release: bool,
) -> Result<AndroidBuildSummary> {
    if abis.is_empty() {
        bail!("at least one Android ABI (e.g. arm64-v8a) is required");
    }

    let mut cmd = Command::new("cargo");
    cmd.current_dir(workspace_root).arg("ndk");
    if let Some(ndk_home) = ToolchainInfo::discover().android_ndk_home {
        cmd.env("ANDROID_NDK_HOME", ndk_home);
    }
    for abi in abis {
        cmd.args(["-t", abi]);
    }
    cmd.arg("-o").arg(jni_libs_dir).arg("build");
    if release {
        cmd.arg("--release");
    }

    let status = cmd
        .status()
        .context("failed to run `cargo ndk` (install via `cargo install cargo-ndk`)")?;
    if !status.success() {
        bail!("cargo ndk build failed with status {status}");
    }

    let profile = if release { "release" } else { "debug" };
    let symbol_dirs = abis
        .iter()
        .filter_map(|abi| abi_to_rust_triple(abi))
        .map(|triple| workspace_root.join("target").join(triple).join(profile))
        .collect();

    Ok(AndroidBuildSummary {
        abis: abis.to_vec(),
        jni_libs_dir: jni_libs_dir.to_path_buf(),
        symbol_dirs,
    })
}

/// Searches `$ANDROID_NDK_HOME` for the `lldb-server` binary matching `abi`.
pub fn find_ndk_lldb_server(ndk_home: &Path, abi: &str) -> Option<PathBuf> {
    let arch = abi_to_lldb_arch(abi)?;
    let prebuilt_root = ndk_home.join("toolchains").join("llvm").join("prebuilt");
    let hosts = fs::read_dir(prebuilt_root).ok()?;
    for host in hosts.flatten() {
        let clang_root = host.path().join("lib").join("clang");
        let Ok(versions) = fs::read_dir(clang_root) else {
            continue;
        };
        for ver in versions.flatten() {
            let candidate = ver.path().join("lib").join("linux").join(arch).join("lldb-server");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Pushes `lldb-server` to `/data/local/tmp/lldb-server`, forwards `tcp:<port>`, resolves app PID,
/// and returns the LLDB remote-attach command sequence.
pub fn prepare_android_attach(
    workspace_root: &Path,
    package: &str,
    abi: &str,
    port: u16,
    release: bool,
) -> Result<AndroidAttachPlan> {
    let tc = ToolchainInfo::discover();
    let ndk_home = tc
        .android_ndk_home
        .context("ANDROID_NDK_HOME (or NDK_HOME) is not set")?;
    let adb = tc
        .adb
        .map(|t| t.path)
        .context("`adb` not found on PATH")?;
    let triple = abi_to_rust_triple(abi)
        .with_context(|| format!("unsupported Android ABI: {abi}"))?;
    let lldb_server_local = find_ndk_lldb_server(&ndk_home, abi).with_context(|| {
        format!(
            "lldb-server for {abi} not found under {}",
            ndk_home.display()
        )
    })?;

    let remote_bin = "/data/local/tmp/lldb-server";
    let push = Command::new(&adb)
        .args(["push"])
        .arg(&lldb_server_local)
        .arg(remote_bin)
        .status()
        .context("failed to run adb push")?;
    if !push.success() {
        bail!("adb push lldb-server failed");
    }

    let chmod = Command::new(&adb)
        .args(["shell", "chmod", "+x", remote_bin])
        .status()?;
    if !chmod.success() {
        bail!("adb shell chmod +x failed");
    }

    let fwd = Command::new(&adb)
        .args(["forward", &format!("tcp:{port}"), &format!("tcp:{port}")])
        .status()?;
    if !fwd.success() {
        bail!("adb forward tcp:{port} failed");
    }

    let pid_out = Command::new(&adb)
        .args(["shell", "pidof", "-s", package])
        .output()?;
    let pid = String::from_utf8_lossy(&pid_out.stdout).trim().to_string();
    if pid.is_empty() {
        bail!("process `{package}` is not running on connected Android device");
    }

    let profile = if release { "release" } else { "debug" };
    let symbol_dir = workspace_root.join("target").join(triple).join(profile);
    let lldb_commands = vec![
        "platform select remote-android".to_string(),
        format!("platform connect connect://127.0.0.1:{port}"),
        format!(
            "settings set target.exec-search-paths \"{}\"",
            symbol_dir.display()
        ),
        format!("process attach -p {pid}"),
    ];

    Ok(AndroidAttachPlan {
        package: package.to_string(),
        abi: abi.to_string(),
        pid,
        port,
        lldb_server_local,
        symbol_dir,
        lldb_commands,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_android_abis_to_rust_triples_and_lldb_arches() {
        assert_eq!(abi_to_rust_triple("arm64-v8a"), Some("aarch64-linux-android"));
        assert_eq!(abi_to_rust_triple("x86_64"), Some("x86_64-linux-android"));
        assert_eq!(abi_to_rust_triple("unknown"), None);
        assert_eq!(abi_to_lldb_arch("arm64-v8a"), Some("aarch64"));
        assert_eq!(abi_to_lldb_arch("armeabi-v7a"), Some("arm"));
    }
}
