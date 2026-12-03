#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..", "..", "..");
const extension = path.resolve(__dirname, "..");
const target = process.argv[2] || `${process.platform}-${process.arch}`;
const binary = target.startsWith("win32-") ? "rustwhere.exe" : "rustwhere";
const output = path.join(extension, "bin", target, binary);

if (!/^(darwin|linux|win32)-(arm64|x64)$/.test(target)) {
  throw new Error(`Unsupported target: ${target}`);
}

const rustTarget = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "win32-x64": "x86_64-pc-windows-msvc",
}[target];

const args = ["build", "-p", "rustwhere-cli", "--release", "--target", rustTarget];
execFileSync("cargo", args, { cwd: root, stdio: "inherit" });
const built = path.join(root, "target", rustTarget, "release", binary);
if (!fs.existsSync(built)) throw new Error(`Missing build output: ${built}`);
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.copyFileSync(built, output);
if (process.platform !== "win32") fs.chmodSync(output, 0o755);
console.log(`Installed ${output}`);
