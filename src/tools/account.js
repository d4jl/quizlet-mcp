import { defineTool, jsonResult, READ } from "./util.js";

export function registerAccountTools(server, { client }) {
  defineTool(
    server,
    {
      name: "account_get",
      title: "Get Quizlet account",
      description: "Get the signed-in Quizlet account's profile (id, username, display name, Plus status).",
      inputSchema: {},
      annotations: READ,
      meta: { tags: ["account"] },
    },
    async () => jsonResult(await client.getAccount()),
  );
}
