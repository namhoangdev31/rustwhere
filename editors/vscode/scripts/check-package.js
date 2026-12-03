#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const extension = path.resolve(__dirname, "..");
const targets = process.argv.slice(2);
if (targets.length === 0) targets.push(`${process.platform}-${process.arch}`);
const manifest = JSON.parse(fs.readFileSync(path.join(extension, "package.json"), "utf8"));
if (!manifest.main || !fs.existsSync(path.join(extension, manifest.main))) {
  throw new Error(`Missing extension main: ${manifest.main}`);
}
for (const target of targets) {
  const executable = target.startsWith("win32-") ? "rustwhere.exe" : "rustwhere";
  const file = path.join(extension, "bin", target, executable);
  if (!fs.existsSync(file)) throw new Error(`Missing native binary for ${target}: ${file}`);
  if (!target.startsWith("win32-") && (fs.statSync(file).mode & 0o111) === 0) {
    throw new Error(`Native binary is not executable: ${file}`);
  }
}
console.log(`Package checks passed for: ${targets.join(", ")}`);
