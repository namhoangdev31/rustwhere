# RustWhere VS Code Extension

RustWhere provides a supervised Rust language server, DAP debugger wrapper, runnable CodeLens actions, and MCP bridge.

## Installation

Install the VSIX matching your operating system and CPU architecture. Each release artifact contains the matching `rustwhere` native CLI binary, so RustWhere does not need a separate CLI installation.

Supported release targets:

- macOS: arm64 and x64
- Linux: arm64 and x64
- Windows: x64

The `rustwhere.binaryPath` setting can override the bundled executable for development or an externally managed installation.

## Features

- Rust LSP startup with supervised `rust-analyzer` and isolated target directory support.
- Run and Debug CodeLens actions for Cargo runnables and tests.
- Environment Doctor command.
- LLDB/GDB DAP proxy with Rust pretty-printers when available.

## Troubleshooting

1. Run **RustWhere: Run Environment Doctor** from the Command Palette.
2. Verify that the installed VSIX matches the host architecture.
3. Set `rustwhere.binaryPath` to a compatible executable when using a custom build.
4. Use **RustWhere: Restart Language Server** after changing workspace or toolchain settings.

The extension package is licensed under MIT OR Apache-2.0. Native Rust dependencies retain their upstream licenses; see the release notices shipped with the artifact.
