import { z } from "zod";
import { ErrorCode, QuizletError } from "../errors.js";
import { defineTool, jsonResult, WRITE_DESTRUCTIVE } from "./util.js";

/**
 * Whether a path carries a `_method` override, including URL-encoded (`%5Fmethod`) and
 * double-encoded variants that Quizlet might decode server-side. Used to require confirmation.
 * @param {string} path
 */
export function hasMethodOverride(path) {
  let current = String(path);
  for (let depth = 0; depth < 8; depth += 1) {
    if (/(?:^|[?&;])_method\s*=/i.test(current) || /[?&;][^#]*\b_method\s*=/i.test(current)) return true;
    let decoded;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return true; // malformed escapes: treat as needing confirmation instead of guessing
    }
    if (decoded === current) break;
    current = decoded;
  }
  return false;
}

/** @param {{ method?: string, path: string }} input */
export function remoteRequestNeedsConfirm({ method = "GET", path }) {
  return String(method).toUpperCase() !== "GET" || hasMethodOverride(path);
}

export function registerRemoteTools(server, { client }) {
  defineTool(
    server,
    {
      name: "remote_request",
      title: "Advanced Quizlet API request",
      description:
        "Advanced escape hatch: send an authorized same-origin request to a Quizlet path through the saved session (e.g. '/webapi/3.2/users/123'). Only use when no dedicated tool fits. Path must start with a single '/' (no full URLs or '//'). Non-GET requests and any '_method=' override require confirm: true. GET requests cannot include a body.",
      inputSchema: z.object({
        path: z.string().regex(/^\/(?!\/)/, "Path must be a single same-origin path starting with '/'."),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
        body: z.record(z.string(), z.unknown()).optional(),
        confirm: z.boolean().optional().describe("Required true for non-GET requests or '_method=' overrides."),
      }),
      annotations: WRITE_DESTRUCTIVE,
      meta: { tags: ["advanced"], "quizlet-mcp/advanced": true },
    },
    async ({ path, method, body, confirm }) => {
      if (body !== undefined && method === "GET") {
        throw new QuizletError("GET requests cannot include a body.", { code: ErrorCode.INVALID_ARGUMENT });
      }
      if (remoteRequestNeedsConfirm({ method, path }) && confirm !== true) {
        throw new QuizletError("Remote mutations require confirm: true.", { code: ErrorCode.INVALID_ARGUMENT });
      }
      const result = await client.request(path, { method, ...(body !== undefined ? { body } : {}) });
      return jsonResult(result);
    },
  );
}
