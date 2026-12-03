# RustWhere

Rust language support, debugging, Cargo package management, Android JNI tools, and AI assistant integration for **Antigravity IDE, VS Code, Cursor, and Android Studio**.

<https://github.com/namhoangdev31/rustwhere>

---

## Requirements

- Rust toolchain (`rustc`, `cargo`, `rustup`)
- `rust-analyzer`:
  ```sh
  rustup component add rust-analyzer
  ```
- Debugger: `lldb-dap` (included with Xcode on macOS) or `gdb` 14+ on Linux/Windows
- Optional, only for Android JNI `.so` builds: `cargo install cargo-ndk`, `adb`, and Android NDK

Check whether your machine has everything ready:

```sh
rustwhere doctor
```

---

## Installation

### Antigravity IDE / VS Code / Cursor

Install the `.vsix` package from [Releases](https://github.com/namhoangdev31/rustwhere/releases) (or build from `editors/vscode`):

```sh
antigravity-ide --install-extension rustwhere-0.1.0.vsix --force
# or for VS Code:
code --install-extension rustwhere-0.1.0.vsix --force
```

### Android Studio / IntelliJ IDEA

1. Install **LSP4IJ** (`0.30.2` or newer) from **Settings → Plugins → Marketplace** (or from zip).
2. Download `rustwhere-intellij-0.1.0.zip` from [Releases](https://github.com/namhoangdev31/rustwhere/releases) and install via **Settings → Plugins → ⚙️ → Install Plugin from Disk...**.
3. Restart the IDE. The `rustwhere` binary is bundled inside the plugin and sets itself up automatically on first launch.

### Standalone CLI (optional)

```sh
cargo install rustwhere-cli
```

---

## Using the IDE Sidebar

Open the **RustWhere** panel from the left Activity Bar (VS Code / Antigravity) or the right Tool Window bar (Android Studio). It is organized into three tabs:

### 1. Run
- **Target list**: Shows every binary, example, and test crate in your workspace with one-click **Run**, **Debug**, and **Test** buttons.
- **Quick actions**: Run `cargo check` / `cargo test` across the workspace, restart `rust-analyzer` (`Restart LSP`), or expand the macro under your cursor (`Expand Macro`).
- **Debug controls & variable inspection** *(VS Code / Antigravity)*: Displays live Threads/Call Stack and inline variable values next to your code when paused at a breakpoint, plus an option to keep the RustWhere panel open while debugging (`rustwhere.stayInSidebarOnDebug`).

### 2. Workspace
- **Cargo Features**: Select a crate, toggle individual feature flags or `--all-features`, and apply them directly to `rust-analyzer`.
- **Dependencies**: View installed dependencies for each crate and run **Update** (`cargo update`) or **Remove** (`cargo remove`).
- **`crates.io` Search & Install**: Search packages from `crates.io`, open **Options** to pick a specific version and select feature flags, then click **Add** (`cargo add`) straight to the selected crate.

### 3. Tools
- **Toolchain Doctor**: Shows pass/warn status for `rustc`, `rust-analyzer`, `lldb-dap`/`gdb`, Rust LLDB pretty-printers, Android NDK, `cargo-ndk`, and `adb`, with one-click installers if `rust-analyzer` or `cargo-ndk` is missing.
- **Android NDK & JNI**: Select an ABI (`arm64-v8a`, `armeabi-v7a`, `x86_64`, `x86`), build unstripped `.so` libraries, copy the **Symbol Directory** path, and view connected `adb` devices.
- **AI MCP Setup**: Check or install the `rustwhere` MCP server configuration for supported AI assistants.

---

## Editor Features

### Running and Debugging `.rs` Files
- **VS Code / Antigravity**: Click **`▶ Run`**, **`Debug`**, or **`▶ Test`** CodeLens links directly above `fn main()` and `#[test]` functions, or use the built-in Test Explorer. When launching a web backend (Axum, Actix, Rocket, `laravel-rust`), RustWhere detects the local listening port and lets you open it from the panel.
- **Android Studio**:
  - `.rs` files get native Rust syntax highlighting, brace matching, `Cmd+/` comments, semantic token colors (customizable under **Settings → Editor → Color Scheme → Rust (RustWhere)**), inlay type/parameter hints, and Go to Declaration (`Cmd+Click`).
  - Workspace `[bin]` targets are added automatically to **Run/Debug Configurations** (`Rust (RustWhere)`).
  - Click the green **▶** icon in the editor gutter next to `fn main()` or `#[test]` to run or debug with `lldb-dap`.

---

## Debugging Rust in Android Apps (JNI)

If you embed Rust `.so` libraries inside an Android project:

1. In the **Tools** tab, pick your target ABI (for example `arm64-v8a`) and click **Build JNI**.
   - Or run from terminal:
     ```sh
     rustwhere android build --abi arm64-v8a
     ```
2. Click **Copy Symbol Dir** to copy the unstripped library path (`target/aarch64-linux-android/debug`).
3. In Android Studio: **Run → Edit Configurations → Debugger**:
   - Set **Debug type** to `Dual (Java + Native)` or `Native Only`.
   - Paste the copied path into **Symbol Directories**.
4. Set breakpoints in your `.rs` file and attach via **Run → Attach Debugger to Android Process**.

To attach manually over `adb`:

```sh
rustwhere android attach --package com.example.app --abi arm64-v8a --port 5039
```

---

## Using RustWhere with AI Assistants (MCP)

Let your AI coding tool (Claude Code, Antigravity, Cursor, Gemini CLI) check compiler errors, inspect types, read Cargo targets, and expand macros directly:

Preview what will be added:
```sh
rustwhere install --dry-run
```

Write the MCP entry to your tool configs:
```sh
rustwhere install --workspace /path/to/your/rust-project
```

Once connected, the assistant gets four tools:
- `rust_diagnostics` — runs `cargo check` or `cargo clippy` and returns errors/warnings.
- `rust_workspace_graph` — lists crates, targets, and dependencies.
- `rust_expand_macro` — expands the macro at a `file:line:column`.
- `rust_inspect_symbol` — looks up hover types, definitions, and references from the open IDE session.

---

## Useful CLI Commands & Settings

| Command | What it does |
| :--- | :--- |
| `rustwhere doctor` | Check Rust compiler, `rust-analyzer`, debugger, pretty-printers, and Android tools |
| `rustwhere lsp --tmp-target` | Store IDE check artifacts in `/tmp` (useful for projects on external USB/Thunderbolt drives) |
| `rustwhere lsp --cargo-feature <name>` | Enable a specific Cargo feature for `rust-analyzer` |
| `rustwhere lsp --all-features` | Enable all Cargo features for `rust-analyzer` |
| `rustwhere install` | Register `rustwhere mcp` in Antigravity, Claude, Cursor, and Gemini CLI |

### VS Code / Antigravity Settings
- `rustwhere.checkCommand`: `"check"` (default) or `"clippy"`
- `rustwhere.tmpTarget`: `auto` (uses `/tmp` on external drives automatically), `always`, or `workspace`
- `rustwhere.cargoFeatures`: array of enabled Cargo features
- `rustwhere.allFeatures`: boolean to pass `--all-features`
- `rustwhere.inlayHints`: toggle type and parameter hints
- `rustwhere.stayInSidebarOnDebug`: keep the RustWhere sidebar open during debug sessions

---

## License

MIT / Apache-2.0. See [LICENSE](LICENSE).
