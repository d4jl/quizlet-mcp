#!/usr/bin/env node
// With arguments (login, status, logout, raw, --help, --version) act as the CLI;
// with no arguments start the MCP stdio server.
const args = process.argv.slice(2);
if (args.length > 0) {
  const { main } = await import("../src/cli.js");
  process.exitCode = (await main(args)) ?? 0;
} else {
  await import("../src/mcp-main.js");
}
