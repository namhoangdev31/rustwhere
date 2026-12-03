# RustWhere

Unified Rust LSP supervisor, DAP debugger wrapper, AI-native MCP bridge, and IDE tooling for **Antigravity IDE, VS Code, Cursor, and Android Studio**.

## Architecture

- **`rustwhere` Core Binary (Rust):**
  - `rustwhere doctor` — Checks `rustc`, `rust-analyzer`, `lldb-dap`/`gdb 14+`, Python LLDB pretty-printers, and Android NDK (`cargo-ndk`, `adb`).
  - `rustwhere lsp` — Supervises `rust-analyzer` with automatic crash recovery (`initialize` + `didOpen` replay), Unix process-group cleanup (`setpgid`/`killpg`), isolated `CARGO_TARGET_DIR` (automatic `/tmp` for external `/Volumes/...` drives), `linkedProjects` multi-crate discovery, Cargo feature flags, and a shared UDS bridge.
  - `rustwhere dap` — DAP state machine wrapping `lldb-dap`/`gdb --interpreter=dap`, building `cargo --message-format=json` targets on launch, injecting `rustup` LLDB pretty-printers silently, and sanitizing `sourceReference: 0` lookups.
  - `rustwhere mcp` — AI-native MCP server (`rust_diagnostics`, `rust_workspace_graph`, `rust_expand_macro`, `rust_inspect_symbol`) multiplexed over the live LSP UDS socket with CLI fallbacks.
  - `rustwhere android` — `cargo-ndk` unstripped `.so` builder and `adb` `lldb-server` remote attach helper.
- **Thin IDE Clients:**
  - `editors/vscode/` — Unified JetBrains/Claude-style Tool Window (`Run`, `Workspace`, `Tools`), live port/URL detection, inline Breakpoint Variable tree & Evaluate, native IDE `TestController`, `crates.io` search/add/remove, and `laravel-rust` console command integration.
  - `editors/intellij/` — Kotlin + `LSP4IJ` plugin + Tool Window for Android Studio & IntelliJ IDEA.

## Quick Start

```bash
# 1. Install toolchain components & rustwhere CLI
rustup component add rust-analyzer
cargo install --path crates/rustwhere-cli
rustwhere doctor

# 2. Build & package VS Code / Antigravity VSIX
cd editors/vscode
npm install
npm run build:binary
npm run package:vsix

# 3. Install into Antigravity IDE or VS Code
antigravity-ide --install-extension rustwhere-0.1.0.vsix --force
# or: code --install-extension rustwhere-0.1.0.vsix --force
```

## MCP Setup for AI Agents

One-click install into Antigravity (`~/.gemini/antigravity/mcp_config.json`):

```bash
rustwhere mcp --install --workspace /path/to/your/rust-project
```

## Development & Tests

```bash
cargo test --workspace
```
