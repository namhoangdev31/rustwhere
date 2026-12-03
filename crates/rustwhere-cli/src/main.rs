use anyhow::Result;
use clap::{Parser, Subcommand};
use rustwhere_core::cargo_json::run_cargo_json;
use rustwhere_core::doctor::{CheckStatus, run_doctor};
use rustwhere_core::workspace::{TargetDirMode, find_workspace_root, resolve_check_target_dir};
use rustwhere_dap::android::{build_android_ndk, prepare_android_attach};
use rustwhere_dap::bootstrap::ensure_lldb_dap;
use rustwhere_dap::dap::run_dap_proxy;
use rustwhere_lsp::supervisor::{LspSupervisorConfig, run_lsp_supervisor};
use rustwhere_mcp::install::{default_antigravity_mcp_config_path, install_mcp_config};
use rustwhere_mcp::server::{McpConfig, run_mcp_server};
use std::path::PathBuf;

#[derive(Parser)]
#[command(
    name = "rustwhere",
    version,
    about = "Unified Rust LSP supervisor, DAP debugger wrapper, and MCP server for Antigravity, VS Code, and Android Studio"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Check Rust toolchain, rust-analyzer, LLDB/GDB DAP, Python pretty-printers, and Android NDK
    Doctor {
        #[arg(long)]
        json: bool,
    },
    /// Run supervised rust-analyzer LSP server with crash replay, linkedProjects, and isolated target dir
    Lsp {
        #[arg(long)]
        workspace: Option<PathBuf>,
        #[arg(long, conflicts_with = "no_tmp_target", help = "Force CARGO_TARGET_DIR under /tmp/rustwhere-<hash>")]
        tmp_target: bool,
        #[arg(long, help = "Force CARGO_TARGET_DIR under <workspace>/target/rustwhere-check")]
        no_tmp_target: bool,
        #[arg(long, default_value_t = 8)]
        max_threads: usize,
        #[arg(long)]
        no_auto_ignore: bool,
        #[arg(long, help = "Override rust-analyzer check command (e.g. check or clippy)")]
        check_command: Option<String>,
        #[arg(long, help = "Disable rust-analyzer inlay hints defaults")]
        no_inlay_hints: bool,
        #[arg(long = "linked-project", help = "Explicit Cargo.toml path(s) for multi-crate workspaces")]
        linked_projects: Vec<PathBuf>,
        #[arg(long = "cargo-feature", help = "Cargo feature(s) passed to rust-analyzer")]
        cargo_features: Vec<String>,
        #[arg(long, help = "Enable all Cargo features in rust-analyzer")]
        all_features: bool,
    },
    /// Run DAP debug wrapper (lldb-dap / gdb --interpreter=dap) with Cargo JSON build and Rust pretty-printers
    Dap {
        #[arg(long)]
        workspace: Option<PathBuf>,
        #[arg(long, help = "Ensure lldb-dap is available or bootstrap into ~/.rustwhere/bin")]
        bootstrap: bool,
    },
    /// Run AI-native MCP server over stdio, or register it in Antigravity mcp_config.json
    Mcp {
        #[arg(long)]
        workspace: Option<PathBuf>,
        #[arg(long)]
        tmp_target: bool,
        #[arg(long, help = "Register rustwhere in ~/.gemini/antigravity/mcp_config.json and exit")]
        install: bool,
    },
    /// Run cargo build/check/test with structured JSON output
    Build {
        #[arg(long)]
        workspace: Option<PathBuf>,
        #[arg(long)]
        tmp_target: bool,
        #[arg(last = true, required = true)]
        cargo_args: Vec<String>,
    },
    /// Android NDK build & remote LLDB attach helpers
    Android {
        #[command(subcommand)]
        action: AndroidCommands,
    },
}

#[derive(Subcommand)]
enum AndroidCommands {
    /// Build unstripped JNI .so files via cargo-ndk and print Symbol Directories for Android Studio
    Build {
        #[arg(long)]
        workspace: Option<PathBuf>,
        #[arg(long = "abi", default_value = "arm64-v8a")]
        abis: Vec<String>,
        #[arg(long, default_value = "app/src/main/jniLibs")]
        out: PathBuf,
        #[arg(long)]
        release: bool,
    },
    /// Push NDK lldb-server via adb, forward port, and print remote-android LLDB attach commands
    Attach {
        #[arg(long)]
        package: String,
        #[arg(long, default_value = "arm64-v8a")]
        abi: String,
        #[arg(long, default_value_t = 5039)]
        port: u16,
        #[arg(long)]
        workspace: Option<PathBuf>,
        #[arg(long)]
        release: bool,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();

    let cli = Cli::parse();

    match cli.command {
        Commands::Doctor { json } => {
            let report = run_doctor();
            if json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                println!("rustwhere doctor\n----------------");
                for check in &report.checks {
                    let badge = match check.status {
                        CheckStatus::Ok => "[OK]",
                        CheckStatus::Warn => "[WARN]",
                        CheckStatus::Missing => "[MISSING]",
                    };
                    println!("{badge:<9} {}: {}", check.name, check.detail);
                    if let Some(hint) = &check.hint {
                        println!("          -> {hint}");
                    }
                }
            }
            if report.has_errors() {
                std::process::exit(1);
            }
        }
        Commands::Lsp {
            workspace,
            tmp_target,
            no_tmp_target,
            max_threads,
            no_auto_ignore,
            check_command,
            no_inlay_hints,
            linked_projects,
            cargo_features,
            all_features,
        } => {
            let explicit_tmp = if tmp_target {
                Some(true)
            } else if no_tmp_target {
                Some(false)
            } else {
                None
            };
            run_lsp_supervisor(LspSupervisorConfig {
                workspace_root: workspace,
                tmp_target: explicit_tmp,
                max_threads: Some(max_threads),
                auto_ignore: !no_auto_ignore,
                check_command,
                inlay_hints: Some(!no_inlay_hints),
                linked_projects,
                cargo_features,
                all_features,
            })
            .await?;
        }
        Commands::Dap {
            workspace,
            bootstrap,
        } => {
            if bootstrap {
                let path = ensure_lldb_dap(None, None)?;
                println!("{}", path.display());
            } else {
                run_dap_proxy(workspace).await?;
            }
        }
        Commands::Mcp {
            workspace,
            tmp_target,
            install,
        } => {
            if install {
                let cfg_path = default_antigravity_mcp_config_path()?;
                let exe = std::env::current_exe()?;
                let written = install_mcp_config(&cfg_path, &exe, workspace.as_deref())?;
                println!("Registered rustwhere MCP in {}", written.display());
            } else {
                run_mcp_server(McpConfig {
                    workspace_root: workspace,
                    tmp_target,
                })
                .await?;
            }
        }
        Commands::Build {
            workspace,
            tmp_target,
            cargo_args,
        } => {
            let cwd = std::env::current_dir()?;
            let ws = workspace.unwrap_or_else(|| find_workspace_root(&cwd));
            let target_dir = if tmp_target {
                Some(resolve_check_target_dir(&ws, TargetDirMode::TmpRamdisk))
            } else {
                None
            };
            let res = run_cargo_json(&ws, &cargo_args, target_dir.as_deref())?;
            println!("{}", serde_json::to_string_pretty(&res)?);
            if !res.success {
                std::process::exit(1);
            }
        }
        Commands::Android { action } => match action {
            AndroidCommands::Build {
                workspace,
                abis,
                out,
                release,
            } => {
                let cwd = std::env::current_dir()?;
                let ws = workspace.unwrap_or_else(|| find_workspace_root(&cwd));
                let summary = build_android_ndk(&ws, &abis, &out, release)?;
                println!("{}", serde_json::to_string_pretty(&summary)?);
            }
            AndroidCommands::Attach {
                package,
                abi,
                port,
                workspace,
                release,
            } => {
                let cwd = std::env::current_dir()?;
                let ws = workspace.unwrap_or_else(|| find_workspace_root(&cwd));
                let plan = prepare_android_attach(&ws, &package, &abi, port, release)?;
                println!("{}", serde_json::to_string_pretty(&plan)?);
            }
        },
    }

    Ok(())
}
