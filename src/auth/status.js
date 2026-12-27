/**
 * Local-only authentication summary shared by the auth_status tool and CLI `status`.
 * Never touches the network or launches a browser.
 */
export async function getAuthStatus({ stateStore, sessionStore, loginManager }) {
  let state = { session: {}, login: {} };
  let stored = null;
  try {
    state = await stateStore.get();
  } catch {
    /* corrupt/missing state: treat as empty */
  }
  try {
    stored = await sessionStore.get();
  } catch {
    stored = null;
  }
  const liveLogin = typeof loginManager?.snapshot === "function" ? loginManager.snapshot() : null;
  const login = liveLogin || {
    attemptId: state.login?.attemptId ?? null,
    status: state.login?.status ?? "idle",
    startedAt: state.login?.startedAt ?? null,
    finishedAt: state.login?.finishedAt ?? null,
    reason: state.login?.reason ?? null,
    pending: false,
  };
  const hasSavedSession = Boolean(stored && stored.cookie);
  return {
    authenticated: hasSavedSession,
    storage: sessionStore?.backend ?? state.session?.storage ?? null,
    savedAt: stored?.savedAt ?? state.session?.savedAt ?? null,
    validatedAt: stored?.validatedAt ?? state.session?.validatedAt ?? null,
    userId: stored?.userId ?? state.session?.userId ?? null,
    username: state.session?.username ?? null,
    hasSavedSession,
    login: {
      attemptId: login.attemptId ?? null,
      status: login.status ?? "idle",
      pending: Boolean(login.pending),
      startedAt: login.startedAt ?? null,
      finishedAt: login.finishedAt ?? null,
      reason: login.reason ?? null,
    },
  };
}
