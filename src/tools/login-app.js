import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  getUiCapability,
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { ErrorCode, QuizletError, toToolResult } from "../errors.js";
import { LOGIN_VIEW_URI, VIEW_META_KEY, loadViewerHtml } from "../auth/login-view.js";
import { DOCKER_LOGIN_UNAVAILABLE_MESSAGE } from "./auth.js";

const _SHOWN =
  "The Quizlet sign-in is shown in the chat. Sign in there; once the view says Signed in, retry the original tool.";
const _NOT_HERE =
  "This client cannot show the in-chat Quizlet sign-in. Call auth_login instead — it opens a Chrome window for you to sign in, then retry.";
const MAX_INPUT_TEXT = 4096;

const modifierSchema = z.enum(["Alt", "Control", "Meta", "Shift"]);

const inputEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("click"),
    x: z.number().finite(),
    y: z.number().finite(),
    button: z.enum(["left", "middle", "right"]).optional(),
  }),
  z.object({
    type: z.literal("wheel"),
    x: z.number().finite(),
    y: z.number().finite(),
    dy: z.number().finite(),
  }),
  z.object({
    type: z.literal("key"),
    key: z.string().min(1).max(16),
    modifiers: z.array(modifierSchema).max(4).optional(),
  }),
  z.object({ type: z.literal("type"), text: z.string().min(1).max(MAX_INPUT_TEXT) }),
  z.object({ type: z.literal("paste"), text: z.string().min(1).max(MAX_INPUT_TEXT) }),
]);

/**
 * Wrap a tool handler with the project error contract (QuizletError becomes an isError result
 * carrying `_meta["quizlet-mcp/error"]`; unknown errors are masked).
 * @template {(...args: any[]) => Promise<any>} T
 * @param {T} handler
 */
function withErrorResult(handler) {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      return toToolResult(error);
    }
  };
}

/**
 * Register the `open_login` MCP App tool, its app-only view tools, and the sign-in view resource.
 * Registration is unconditional; MCP Apps support is checked per call in the `open_login` handler.
 * @param {any} server
 * @param {{ loginManager: any, loginViewHub: any, sessionStore?: any, stateStore?: any, profileDir?: string, mock?: boolean, docker?: boolean, config?: { docker?: boolean, mock?: boolean } }} runtime
 */
export function registerLoginAppTools(server, runtime) {
  registerAppTool(
    server,
    "open_login",
    {
      title: "Sign in to Quizlet",
      description:
        "Show the Quizlet sign-in inside this chat (MCP Apps clients) so the user can sign in there. Use after an auth_required error or to renew the session. If the client cannot render the view, falls back to opening a normal Chrome sign-in window via auth_login. After signing in, retry the original tool.",
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: { ui: { resourceUri: LOGIN_VIEW_URI }, tags: ["auth"] },
    },
    withErrorResult(async () => {
      const caps =
        typeof server.server?.getClientCapabilities === "function" ? server.server.getClientCapabilities() : undefined;
      const ui = getUiCapability(caps);
      const supported = Boolean(ui && Array.isArray(ui.mimeTypes) && ui.mimeTypes.includes(RESOURCE_MIME_TYPE));

      if (!supported) {
        const docker = runtime.docker === true || runtime.config?.docker === true;
        if (docker && runtime.mock !== true) {
          throw new QuizletError(
            `This client cannot show the in-chat sign-in view. ${DOCKER_LOGIN_UNAVAILABLE_MESSAGE}`,
            {
              code: ErrorCode.BROWSER_UNAVAILABLE,
            },
          );
        }
        const snap = await runtime.loginManager.login({ waitSeconds: 0 });
        const status = typeof snap?.status === "string" ? snap.status : "unknown";
        return {
          content: [{ type: "text", text: `${_NOT_HERE} Status: ${status}.` }],
          structuredContent: { view: "not_supported", status, attemptId: snap?.attemptId ?? null },
        };
      }

      const snap =
        typeof runtime.loginManager.start === "function"
          ? await runtime.loginManager.start({})
          : await runtime.loginManager.login({ waitSeconds: 0 });
      const attemptId = snap?.attemptId || randomUUID();
      const opened = await runtime.loginViewHub.open(attemptId);
      return {
        content: [{ type: "text", text: _SHOWN }],
        structuredContent: { view: "shown", attemptId, openId: opened.openId },
      };
    }),
  );

  registerAppTool(
    server,
    "login_view_attach",
    {
      title: "Attach to Quizlet sign-in view",
      description:
        "App-only: exchange the sign-in view's short-lived open id for a polling grant. Returns the grant only in _meta, never in the text content.",
      inputSchema: z.object({
        attemptId: z.string().min(1).max(64),
        openId: z.string().min(1).max(64),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { visibility: ["app"] }, tags: ["auth"] },
    },
    withErrorResult(async (args) => {
      const res = await runtime.loginViewHub.attach({ attemptId: args.attemptId, openId: args.openId });
      const text = JSON.stringify({ access: res.access });
      if (res.access === "granted") {
        return {
          content: [{ type: "text", text }],
          _meta: {
            [VIEW_META_KEY]: { grant: res.grant, attemptId: args.attemptId, openId: args.openId },
          },
        };
      }
      return { content: [{ type: "text", text }] };
    }),
  );

  registerAppTool(
    server,
    "login_view_frame",
    {
      title: "Get Quizlet sign-in frame",
      description:
        "App-only: fetch the current screenshot, geometry, and sign-in state of the in-chat Quizlet sign-in page. Pass the last frame hash as 'after' to skip unchanged screenshots.",
      inputSchema: z.object({
        grant: z.string().min(1).max(128),
        attemptId: z.string().min(1).max(64),
        after: z.string().max(64).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { visibility: ["app"] }, tags: ["auth"] },
    },
    withErrorResult(async (args) => {
      const info = await runtime.loginViewHub.frame({
        grant: args.grant,
        attemptId: args.attemptId,
        after: args.after ?? "",
      });
      /** @type {Record<string, unknown>} */
      const payload = { access: info.access, state: info.state };
      if (info.hash) payload.hash = info.hash;
      if (info.pageId) payload.pageId = info.pageId;
      if (info.geometry) payload.geometry = info.geometry;
      if (info.unchanged) payload.unchanged = true;
      if (info.unavailable) payload.unavailable = true;
      if (info.reason) payload.reason = info.reason;
      /** @type {Array<Record<string, unknown>>} */
      const content = [{ type: "text", text: JSON.stringify(payload) }];
      if (info.frame?.base64) {
        content.push({ type: "image", data: info.frame.base64, mimeType: "image/jpeg" });
      }
      return { content };
    }),
  );

  registerAppTool(
    server,
    "login_view_input",
    {
      title: "Send input to Quizlet sign-in view",
      description:
        "App-only: replay batched click, wheel, key, type, or paste input events onto the current sign-in page using its latest page id and geometry. At most 64 events and 4096 characters of text per call.",
      inputSchema: z.object({
        grant: z.string().min(1).max(128),
        attemptId: z.string().min(1).max(64),
        pageId: z.string().min(1).max(64),
        geometry: z.string().regex(/^\d{1,5}x\d{1,5}$/),
        events: z.array(inputEventSchema).min(1).max(64),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      _meta: { ui: { visibility: ["app"] }, tags: ["auth"] },
    },
    withErrorResult(async (args) => {
      let textTotal = 0;
      for (const event of args.events) {
        if (event.type === "type" || event.type === "paste") textTotal += event.text.length;
      }
      if (textTotal > MAX_INPUT_TEXT) {
        throw new QuizletError(
          `Total text in one login_view_input call must be at most ${MAX_INPUT_TEXT} characters.`,
          {
            code: ErrorCode.INVALID_ARGUMENT,
          },
        );
      }
      const res = await runtime.loginViewHub.input({
        grant: args.grant,
        attemptId: args.attemptId,
        pageId: args.pageId,
        geometry: args.geometry,
        events: args.events,
      });
      return {
        content: [
          { type: "text", text: JSON.stringify({ access: res.access, input: res.input, applied: res.applied }) },
        ],
      };
    }),
  );

  registerAppResource(
    server,
    "Quizlet sign-in view",
    LOGIN_VIEW_URI,
    {
      description: "In-chat Quizlet sign-in page for open_login",
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: LOGIN_VIEW_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadViewerHtml(),
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }),
  );
}
