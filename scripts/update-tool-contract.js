// Regenerates test/fixtures/tool-contract/tools.json from the server's served tool list.
// Run from the repo root: node scripts/update-tool-contract.js
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { normalizeToolList } from "../src/tool-contract.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturePath = path.join(root, "test", "fixtures", "tool-contract", "tools.json");

export async function collectServedTools() {
  const server = createServer(/** @type {any} */ ({}));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "quizlet-mcp-contract", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    return normalizeToolList(tools);
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tools = await collectServedTools();
  await fs.mkdir(path.dirname(fixturePath), { recursive: true });
  await fs.writeFile(fixturePath, `${JSON.stringify(tools, null, 2)}\n`, "utf8");
  console.log(`Wrote ${path.relative(root, fixturePath)} (${tools.length} tools)`);
}
