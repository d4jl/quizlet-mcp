import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createRuntime } from "./runtime.js";
import { createServer } from "./server.js";

const config = loadConfig();
const runtime = await createRuntime(config);
const server = createServer(runtime);
await server.connect(new StdioServerTransport());

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await runtime.loginManager?.cancel?.();
  } catch {
    /* best effort */
  }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
