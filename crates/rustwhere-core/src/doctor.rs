use crate::toolchain::{ToolchainInfo, gdb_supports_dap};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum CheckStatus {
    Ok,
    Warn,
    Missing,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DoctorCheck {
    pub name: String,
    pub status: CheckStatus,
    pub detail: String,
    pub hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DoctorReport {
    pub checks: Vec<DoctorCheck>,
}

impl DoctorReport {
    pub fn has_errors(&self) -> bool {
        self.checks.iter().any(|c| c.status == CheckStatus::Missing)
    }
}

pub fn run_doctor() -> DoctorReport {
    let tc = ToolchainInfo::discover();
    let mut checks = Vec::new();

    checks.push(match &tc.rustc {
        Some(t) => DoctorCheck {
            name: "rustc".into(),
            status: CheckStatus::Ok,
            detail: format!(
                "{} ({})",
                t.version.as_deref().unwrap_or("ok"),
                t.path.display()
            ),
            hint: None,
        },
        None => DoctorCheck {
            name: "rustc".into(),
            status: CheckStatus::Missing,
            detail: "Not found on PATH".into(),
            hint: Some("Install Rust via https://rustup.rs".into()),
        },
    });

    checks.push(match &tc.rust_analyzer {
        Some(t) => DoctorCheck {
            name: "rust-analyzer".into(),
            status: CheckStatus::Ok,
            detail: format!(
                "{} ({})",
                t.version.as_deref().unwrap_or("ok"),
                t.path.display()
            ),
            hint: None,
        },
        None => DoctorCheck {
            name: "rust-analyzer".into(),
            status: CheckStatus::Missing,
            detail: "Component not installed".into(),
            hint: Some("Run: rustup component add rust-analyzer".into()),
        },
    });

    let dap_check = if let Some(t) = &tc.lldb_dap {
        DoctorCheck {
            name: "DAP Debugger".into(),
            status: CheckStatus::Ok,
            detail: format!("lldb-dap ({})", t.path.display()),
            hint: None,
        }
    } else if let Some(gdb) = &tc.gdb
        && gdb.version.as_deref().is_some_and(gdb_supports_dap)
    {
        DoctorCheck {
            name: "DAP Debugger".into(),
            status: CheckStatus::Ok,
            detail: format!("gdb --interpreter=dap ({})", gdb.path.display()),
            hint: None,
        }
    } else {
        DoctorCheck {
            name: "DAP Debugger".into(),
            status: CheckStatus::Warn,
            detail: "Neither lldb-dap nor GDB 14+ found".into(),
            hint: Some(
                "macOS: xcode-select --install | Linux: install lldb/llvm | or run `rustwhere dap --bootstrap`".into(),
            ),
        }
    };
    checks.push(dap_check);

    checks.push(verify_lldb_pretty_printer(&tc));

    checks.push(match (&tc.cargo_ndk, &tc.android_ndk_home, &tc.adb) {
        (Some(ndk_cli), Some(ndk_home), Some(_)) => DoctorCheck {
            name: "Android Rust (cargo-ndk)".into(),
            status: CheckStatus::Ok,
            detail: format!("{} | NDK: {}", ndk_cli.path.display(), ndk_home.display()),
            hint: None,
        },
        _ => DoctorCheck {
            name: "Android Rust (cargo-ndk)".into(),
            status: CheckStatus::Warn,
            detail: format!(
                "cargo-ndk={}, ANDROID_NDK_HOME={}, adb={}",
                tc.cargo_ndk.is_some(),
                tc.android_ndk_home.is_some(),
                tc.adb.is_some()
            ),
            hint: Some(
                "Optional (Android only): `cargo install cargo-ndk` and set ANDROID_NDK_HOME"
                    .into(),
            ),
        },
    });

    DoctorReport { checks }
}

fn verify_lldb_pretty_printer(tc: &ToolchainInfo) -> DoctorCheck {
    let Some(py_path) = &tc.lldb_lookup_py else {
        return DoctorCheck {
            name: "Rust LLDB Pretty-Printers".into(),
            status: CheckStatus::Warn,
            detail: "lldb_lookup.py not found in rustc sysroot".into(),
            hint: Some("Ensure active toolchain is installed via rustup".into()),
        };
    };

    let Some(lldb_bin) = tc.lldb_cli.as_ref().map(|t| t.path.as_path()) else {
        return DoctorCheck {
            name: "Rust LLDB Pretty-Printers".into(),
            status: CheckStatus::Warn,
            detail: format!(
                "Found {} (skipped Python probe: `lldb` CLI not on PATH)",
                py_path.display()
            ),
            hint: None,
        };
    };

    match probe_lldb_python_import(lldb_bin, py_path) {
        Ok(()) => DoctorCheck {
            name: "Rust LLDB Pretty-Printers".into(),
            status: CheckStatus::Ok,
            detail: format!("Verified Python import of {}", py_path.display()),
            hint: None,
        },
        Err(err) => DoctorCheck {
            name: "Rust LLDB Pretty-Printers".into(),
            status: CheckStatus::Warn,
            detail: format!("LLDB Python script import failed: {err}"),
            hint: Some(
                "Variables like Vec/String may show raw layout unless LLDB Python matches".into(),
            ),
        },
    }
}

fn probe_lldb_python_import(lldb_bin: &Path, lldb_lookup_py: &Path) -> Result<(), String> {
    let import_cmd = format!("command script import \"{}\"", lldb_lookup_py.display());
    let out = Command::new(lldb_bin)
        .args(["--batch", "-o", &import_cmd])
        .output()
        .map_err(|e| e.to_string())?;

    let stderr = String::from_utf8_lossy(&out.stderr);
    let stdout = String::from_utf8_lossy(&out.stdout);
    let combined = format!("{stdout}\n{stderr}");
    if !out.status.success()
        || combined.contains("Traceback (most recent call last)")
        || combined.contains("ModuleNotFoundError")
    {
        return Err(stderr.trim().to_string());
    }
    Ok(())
}
