# Android Studio Integration (LSP4IJ Plugin + Native Symbol Directories)

Thư mục này chứa cả **project plugin Android Studio / IntelliJ** (đóng gói `.zip`) lẫn hướng dẫn cấu hình nhanh qua `LSP4IJ`.

## Cách 1: Build Plugin `.zip` (1-click install vào Android Studio)
Yêu cầu máy có `gradle` (hoặc mở thư mục `editors/intellij` bằng IntelliJ/Android Studio) và Java 21+:
```bash
cd editors/intellij
gradle buildPlugin
```
File `.zip` sinh ra tại `build/distributions/rustwhere-intellij-0.1.0.zip`.
Vào Android Studio **Settings > Plugins > ⚙️ > Install Plugin from Disk...** (nhớ cài thêm plugin **LSP4IJ** từ Marketplace nếu chưa có).

## Cách 2: Cấu hình nhanh không cần build plugin
1. Cài plugin **LSP4IJ** (của Red Hat) trong **Settings > Plugins > Marketplace**.
2. Vào **Settings > Languages & Frameworks > Language Servers > Add (`+`)**:
   - **Name:** `RustWhere`
   - **Command:** `rustwhere lsp --workspace $PROJECT_DIR$` (thêm `--tmp-target` nếu project nằm trên SSD gắn ngoài)
   - **File name patterns:** `*.rs`

## Build & Debug JNI `.so` trên Android Studio
1. Chạy lệnh build giữ nguyên debug symbols:
   ```bash
   rustwhere android build --abi arm64-v8a --out app/src/main/jniLibs
   ```
   (Hoặc gắn thiết bị qua `adb`: `rustwhere android attach --package com.example.app --abi arm64-v8a`)
2. Trong Android Studio: **Run > Edit Configurations... > app > Debugger**:
   - Chọn **Debug type:** `Dual (Java + Native)` hoặc `Native Only`.
   - Thêm đường dẫn `target/aarch64-linux-android/debug` vào **Symbol Directories**.
