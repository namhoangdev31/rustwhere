#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rawArgs = process.argv.slice(2);
const dryRun = rawArgs.includes("--dry-run");
const rawVersion = rawArgs.find((a) => !a.startsWith("-"));

if (!rawVersion) {
  console.error("Usage: node .github/scripts/set-version.mjs <version-or-vTag> [--dry-run]");
  process.exit(1);
}

const version = rawVersion.startsWith("v") ? rawVersion.slice(1) : rawVersion;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`Invalid semver version: "${rawVersion}"`);
  process.exit(1);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function replaceChecked(relPath, pattern, replacementFn) {
  const fullPath = path.join(root, relPath);
  const before = fs.readFileSync(fullPath, "utf8");
  let count = 0;
  const after = before.replace(pattern, (...args) => {
    count += 1;
    return replacementFn(...args);
  });
  if (count === 0) {
    throw new Error(`No version pattern matched in ${relPath}`);
  }
  if (!dryRun) {
    fs.writeFileSync(fullPath, after, "utf8");
  }
  console.log(`${dryRun ? "[dry-run] " : ""}Updated ${relPath} (${count} match${count === 1 ? "" : "es"}) -> ${version}`);
}

function updateJsonVersion(relPath, updater) {
  const fullPath = path.join(root, relPath);
  const data = JSON.parse(fs.readFileSync(fullPath, "utf8"));
  updater(data);
  if (!dryRun) {
    fs.writeFileSync(fullPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  }
  console.log(`${dryRun ? "[dry-run] " : ""}Updated ${relPath} -> ${version}`);
}

replaceChecked(
  "Cargo.toml",
  /(\[workspace\.package\][\s\S]*?^version\s*=\s*)"[^"]+"/m,
  (_match, prefix) => `${prefix}"${version}"`
);

for (const crate of ["rustwhere-lsp", "rustwhere-dap", "rustwhere-mcp", "rustwhere-cli"]) {
  replaceChecked(
    `crates/${crate}/Cargo.toml`,
    /^(rustwhere-(?:core|lsp|dap|mcp)\s*=\s*\{\s*version\s*=\s*)"[^"]+"/gm,
    (_match, prefix) => `${prefix}"${version}"`
  );
}

updateJsonVersion("editors/vscode/package.json", (pkg) => {
  pkg.version = version;
});

updateJsonVersion("editors/vscode/package-lock.json", (lock) => {
  lock.version = version;
  if (lock.packages && lock.packages[""]) {
    lock.packages[""].version = version;
  }
});

replaceChecked(
  "editors/intellij/build.gradle.kts",
  /^version\s*=\s*"[^"]+"/m,
  () => `version = "${version}"`
);
