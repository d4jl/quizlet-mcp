import fs from "node:fs/promises";
import { z } from "zod";
import { getAuthStatus } from "../auth/status.js";
import { defineTool, jsonResult, LOCAL_READ } from "./util.js";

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

/** Clear the saved session, cancel a pending login, invalidate any open sign-in view, and delete the dedicated Chrome profile. */
export async function logoutLocal({ loginManager, sessionStore, stateStore, profileDir, loginViewHub }) {
  try {
    await loginManager?.cancel?.();
  } catch {
    /* best effort */
  }
  try {
    await loginViewHub?.clear?.();
  } catch {
    /* best effort */
  }
  try {
    await sessionStore.clear();
  } catch {
    /* best effort */
  }
  if (profileDir) {
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
  await stateStore
    .update({
      session: { authenticated: false, storage: null, savedAt: null, validatedAt: null, userId: null, username: null },
      login: { attemptId: null, status: "idle", startedAt: null, finishedAt: null, reason: null },
    })
    .catch(() => {});
  return { authenticated: false, loggedOut: true };
}

export function registerAuthTools(
  server,
  { loginManager, loginViewHub, sessionStore, stateStore, profileDir, defaultWaitSeconds = 20, maxWaitSeconds = 60 },
) {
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
        "Clear the locally saved Quizlet session, cancel any pending sign-in, and delete the dedicated Chrome profile and login attempts. Does not sign the user out of Quizlet's website itself, and requires no browser.",
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      meta: { tags: ["auth"] },
    },
    async () => jsonResult(await logoutLocal({ loginManager, loginViewHub, sessionStore, stateStore, profileDir })),
  );
}
