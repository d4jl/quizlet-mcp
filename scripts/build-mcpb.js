#!/usr/bin/env node
// Build the Claude Desktop MCP Bundle at dist/quizlet-mcp.mcpb.
//
// The bundle contains mcpb/manifest.json (with the version taken from package.json),
// package.json, bin/, src/, LICENSE, NOTICE, README.md and production node_modules.
// Optional native dependencies (the @napi-rs/keyring OS credential store) are omitted so
// the same bundle works on every platform; the server falls back to session.json.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MCPB_CLI = "@anthropic-ai/mcpb@2.1.2";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");
const stageDir = join(distDir, "mcpb", "quizlet-mcp");
const outFile = join(distDir, "quizlet-mcp.mcpb");

/**
 * Run a command and fail loudly if it exits non-zero.
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 */
function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
}

function main() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(root, "mcpb", "manifest.json"), "utf8"));
  manifest.version = pkg.version;

  rmSync(stageDir, { recursive: true, force: true });
  rmSync(outFile, { force: true });
  mkdirSync(stageDir, { recursive: true });

  writeFileSync(join(stageDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const file of ["package.json", "package-lock.json", "LICENSE", "NOTICE", "README.md"]) {
    cpSync(join(root, file), join(stageDir, file));
  }
  for (const dir of ["bin", "src"]) {
    cpSync(join(root, dir), join(stageDir, dir), { recursive: true });
  }

  run("npm", ["ci", "--omit=dev", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund"], stageDir);
  rmSync(join(stageDir, "package-lock.json"), { force: true });
  rmSync(join(stageDir, "node_modules", ".package-lock.json"), { force: true });

  run("npx", ["--yes", MCPB_CLI, "validate", stageDir], root);
  run("npx", ["--yes", MCPB_CLI, "pack", stageDir, outFile], root);

  if (!existsSync(outFile)) {
    throw new Error(`Expected bundle was not created: ${outFile}`);
  }
  const sizeMb = statSync(outFile).size / 1024 / 1024;
  process.stdout.write(`Built ${outFile} (${sizeMb.toFixed(1)} MB)\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
