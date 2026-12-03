use anyhow::{Context, Result, bail};
use rustwhere_core::toolchain::{ToolchainInfo, rustwhere_bin_dir};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Returns the platform key used for DAP binary bootstrap packages.
pub fn current_platform_key() -> Result<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Ok("darwin-arm64"),
        ("macos", "x86_64") => Ok("darwin-x64"),
        ("linux", "x86_64") => Ok("linux-x64"),
        ("linux", "aarch64") => Ok("linux-arm64"),
        ("windows", "x86_64") => Ok("win32-x64"),
        (os, arch) => bail!("Unsupported platform for automatic lldb-dap bootstrap: {os}/{arch}"),
    }
}

/// Computes the lowercase hex SHA-256 digest of a file.
pub fn sha256_file(path: &Path) -> Result<String> {
    let bytes = fs::read(path).with_context(|| format!("failed to read {}", path.display()))?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    Ok(hex::encode(hasher.finalize()))
}

/// Verifies a file's SHA-256 against an expected hex string (case-insensitive).
pub fn verify_sha256(path: &Path, expected_hex: &str) -> Result<()> {
    let actual = sha256_file(path)?;
    if !actual.eq_ignore_ascii_case(expected_hex.trim()) {
        bail!(
            "SHA-256 mismatch for {}: expected {}, got {}",
            path.display(),
            expected_hex.trim(),
            actual
        );
    }
    Ok(())
}

/// Ensures an `lldb-dap` binary is available, either from the host toolchain or
/// bootstrapped into `~/.rustwhere/bin/lldb-dap` from `RUSTWHERE_DAP_URL` (optional `RUSTWHERE_DAP_SHA256`).
pub fn ensure_lldb_dap(url_override: Option<&str>, expected_sha256: Option<&str>) -> Result<PathBuf> {
    let tc = ToolchainInfo::discover();
    if let Some(existing) = tc.lldb_dap {
        return Ok(existing.path);
    }

    let bin_dir = rustwhere_bin_dir().context("could not resolve ~/.rustwhere/bin")?;
    fs::create_dir_all(&bin_dir)?;

    let platform = current_platform_key()?;
    let download_url = url_override
        .map(ToString::to_string)
        .or_else(|| std::env::var("RUSTWHERE_DAP_URL").ok())
        .with_context(|| {
            format!(
                "lldb-dap not found on host ({platform}). Install LLVM (`lldb-dap`) via system package manager or set RUSTWHERE_DAP_URL (and optional RUSTWHERE_DAP_SHA256) to bootstrap into {}.",
                bin_dir.display()
            )
        })?;

    let sha_expected = expected_sha256
        .map(ToString::to_string)
        .or_else(|| std::env::var("RUSTWHERE_DAP_SHA256").ok());

    let archive_path = bin_dir.join("lldb-dap-download.tar.gz");
    let status = Command::new("curl")
        .args(["-fsSL", &download_url, "-o"])
        .arg(&archive_path)
        .status()
        .context("failed to run curl for lldb-dap bootstrap")?;
    if !status.success() {
        bail!("failed to download lldb-dap from {download_url}");
    }

    if let Some(expected) = sha_expected.as_deref() {
        verify_sha256(&archive_path, expected)?;
    }

    let extract_status = Command::new("tar")
        .args(["-xzf"])
        .arg(&archive_path)
        .arg("-C")
        .arg(&bin_dir)
        .status()
        .context("failed to extract lldb-dap archive")?;
    let _ = fs::remove_file(&archive_path);
    if !extract_status.success() {
        bail!("failed to extract lldb-dap archive");
    }

    let exe_name = if cfg!(windows) { "lldb-dap.exe" } else { "lldb-dap" };
    let target_bin = bin_dir.join(exe_name);
    if !target_bin.is_file() {
        bail!("archive extracted, but {} was not found", target_bin.display());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(&target_bin)?.permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&target_bin, perms)?;
    }

    Ok(target_bin)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verifies_sha256_digest() {
        let file = std::env::temp_dir().join(format!("rustwhere-sha-test-{}.bin", std::process::id()));
        fs::write(&file, b"rustwhere").unwrap();
        let digest = sha256_file(&file).unwrap();
        verify_sha256(&file, &digest).unwrap();
        assert!(verify_sha256(&file, "0000").is_err());
        let _ = fs::remove_file(&file);
    }
}
