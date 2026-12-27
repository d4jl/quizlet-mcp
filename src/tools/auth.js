import fs from "node:fs/promises";
import { z } from "zod";
import { ErrorCode, QuizletError } from "../errors.js";
import { FileSessionStore, isKeyringAvailable, KeyringSessionStore } from "../auth/session-store.js";
import { getAuthStatus } from "../auth/status.js";
import { confirmSchema, defineTool, jsonResult, LOCAL_READ } from "./util.js";

export const DOCKER_LOGIN_UNAVAILABLE_MESSAGE =
  "Chrome sign-in is not visible inside the Docker container. Use open_login in an MCP Apps client (Claude Desktop, ChatGPT, Antigravity App, and others), or run `QUIZLET_SESSION_STORAGE=file npx -y @d4jl/quizlet-mcp login` on the host and mount ~/.quizlet-mcp into the container.";

export const LOGIN_MESSAGES = Object.freeze({
  authenticated: "Signed in. The Quizlet session was saved; retry the original tool.",
  pending:
    "Complete the Quizlet sign-in in the Chrome window that opened, then call auth_status or retry the original tool.",
  starting: "Opening Chrome for Quizlet sign-in...",
  waiting: "Waiting for you to finish signing in in the Chrome window...",
  validating: "Validating the Quizlet session...",
  failed: "Quizlet sign-in failed. See reason; call auth_login to try again.",
  timeout: "Timed out waiting for Quizlet sign-in. Call auth_login to try again.",
  cancelled: "Quizlet sign-in was cancelled.",
  idle: "No sign-in is in progress.",
});

/**
 * Clear the saved session from every backend (current store, session.json and, outside mock mode, the OS
 * keyring), cancel a pending login, invalidate any open sign-in view, and delete the dedicated Chrome profile.
 * Reports partial failures instead of claiming success.
 */
export async function logoutLocal({
  loginManager,
  sessionStore,
  stateStore,
  profileDir,
  loginViewHub,
  sessionFile,
  loginViewFile,
  mock = false,
}) {
  /** @type {string[]} */
  const warnings = [];
  const note = (step, error) => warnings.push(`${step}: ${error instanceof Error ? error.message : String(error)}`);

  try {
    await loginManager?.cancel?.();
  } catch (error) {
    note("cancel sign-in", error);
  }
  try {
    await sessionStore?.clear?.();
  } catch (error) {
    note("clear session store", error);
  }
  if (sessionFile && sessionStore?.backend !== "file") {
    try {
      await new FileSessionStore(sessionFile).clear();
    } catch (error) {
      note("clear session.json", error);
    }
  }
  if (!mock && sessionStore?.backend !== "keyring") {
    try {
      if (await isKeyringAvailable()) await new KeyringSessionStore().clear();
    } catch (error) {
      note("clear OS keyring", error);
    }
  }
  try {
    await loginViewHub?.clear?.();
  } catch (error) {
    note("clear sign-in view", error);
  }
  if (loginViewFile) {
    try {
      await fs.rm(loginViewFile, { force: true });
    } catch (error) {
      note("remove login-view.json", error);
    }
  }
  if (profileDir) {
    try {
      await fs.rm(profileDir, { recursive: true, force: true });
    } catch (error) {
      note("remove Chrome profile", error);
    }
  }
  try {
    await stateStore.update({
      session: { authenticated: false, storage: null, savedAt: null, validatedAt: null, userId: null, username: null },
      login: { attemptId: null, status: "idle", startedAt: null, finishedAt: null, reason: null },
    });
  } catch (error) {
    note("update local state", error);
  }
  return { authenticated: false, loggedOut: warnings.length === 0, ...(warnings.length ? { warnings } : {}) };
}

export function registerAuthTools(server, runtime) {
  const {
    loginManager,
    loginViewHub,
    sessionStore,
    stateStore,
    profileDir,
    sessionFile,
    loginViewFile,
    mock = false,
    defaultWaitSeconds = 20,
    maxWaitSeconds = 60,
  } = runtime;
  defineTool(
    server,
    {
      name: "auth_login",
      title: "Sign in to Quizlet",
      description:
        "Open a dedicated Chrome window so the user can sign in to Quizlet manually (2FA/captcha stay in the browser; no password is ever stored or sent to this server). The session is captured, validated and saved automatically in the background. Waits briefly, then returns status: 'authenticated', or 'pending' with instructions to finish in the browser and retry. Use after an auth_required error or to renew an expired session.",
      inputSchema: {
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(maxWaitSeconds)
          .optional()
          .describe(
            `How long to wait for sign-in before returning 'pending' (default ${defaultWaitSeconds}, max ${maxWaitSeconds}).`,
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      meta: { tags: ["auth"] },
    },
    async ({ waitSeconds }) => {
      const docker = runtime.docker === true || runtime.config?.docker === true;
      if (docker && runtime.mock !== true) {
        throw new QuizletError(DOCKER_LOGIN_UNAVAILABLE_MESSAGE, { code: ErrorCode.BROWSER_UNAVAILABLE });
      }
      const snapshot = await loginManager.login({ waitSeconds: waitSeconds ?? defaultWaitSeconds });
      return jsonResult({ ...snapshot, message: LOGIN_MESSAGES[snapshot.status] || snapshot.reason || "" });
    },
  );

  defineTool(
    server,
    {
      name: "auth_status",
      title: "Get Quizlet auth status",
      description:
        "Report local Quizlet session state without opening a browser or contacting Quizlet: whether a saved session exists, which storage backend holds it, when it was saved/validated, and whether a sign-in attempt is pending.",
      inputSchema: {},
      annotations: LOCAL_READ,
      meta: { tags: ["auth"] },
    },
    async () => jsonResult(await getAuthStatus({ stateStore, sessionStore, loginManager })),
  );

  defineTool(
    server,
    {
      name: "auth_logout",
      title: "Sign out of Quizlet",
      description:
        "Clear the locally saved Quizlet session (OS keyring and file fallback), cancel any pending sign-in, delete the dedicated Chrome profile, and invalidate any open sign-in view. Does not sign the user out of Quizlet's website itself, and requires no browser. Requires confirm: true.",
      inputSchema: { confirm: confirmSchema },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      meta: { tags: ["auth"] },
    },
    async () =>
      jsonResult(
        await logoutLocal({
          loginManager,
          loginViewHub,
          sessionStore,
          stateStore,
          profileDir,
          sessionFile,
          loginViewFile,
          mock,
        }),
      ),
  );
}
