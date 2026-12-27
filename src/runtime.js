import { createSessionStore, FileSessionStore } from "./auth/session-store.js";
import { LoginManager } from "./auth/login-manager.js";
import { LoginViewHub } from "./auth/login-view.js";
import { loadConfig } from "./config.js";
import { MockLoginManager, MockQuizletClient } from "./mock.js";
import { QuizletClient } from "./quizlet/client.js";
import { StateStore } from "./state.js";
import { StudyStore } from "./study.js";

/**
 * Wire the runtime used by both the MCP server and the CLI.
 * In mock mode (QUIZLET_MOCK=1) everything is in-memory/local and no network or browser is used.
 */
export async function createRuntime(config = loadConfig()) {
  const stateStore = new StateStore(config.stateFile);
  const studyStore = new StudyStore(config.studySessionsFile);

  if (config.mock) {
    // File-backed inside the (temporary) data dir so separate CLI processes see the same mock session.
    const sessionStore = new FileSessionStore(config.sessionFile);
    const client = new MockQuizletClient();
    const loginManager = new MockLoginManager({ stateStore, sessionStore, profileDir: config.profileDir });
    const loginViewHub = new LoginViewHub({
      stateStore,
      loginManager,
      profileDir: config.profileDir,
      viewFile: config.loginViewFile,
    });
    return {
      config,
      stateStore,
      studyStore,
      sessionStore,
      client,
      loginManager,
      loginViewHub,
      profileDir: config.profileDir,
      sessionFile: config.sessionFile,
      loginViewFile: config.loginViewFile,
      mock: true,
      docker: config.docker,
      defaultWaitSeconds: config.defaultWaitSeconds,
      maxWaitSeconds: config.maxWaitSeconds,
    };
  }

  const sessionStore = await createSessionStore({ sessionFile: config.sessionFile, storage: config.storage });
  const client = new QuizletClient({ sessionStore, timeoutMs: config.timeoutMs });
  const loginManager = new LoginManager({
    sessionStore,
    stateStore,
    client,
    profileDir: config.profileDir,
    chromePath: config.chromePath,
    timeoutSeconds: config.loginTimeoutSeconds,
    waitSeconds: config.defaultWaitSeconds,
  });
  const loginViewHub = new LoginViewHub({
    stateStore,
    loginManager,
    profileDir: config.profileDir,
    viewFile: config.loginViewFile,
  });
  return {
    config,
    stateStore,
    studyStore,
    sessionStore,
    client,
    loginManager,
    loginViewHub,
    profileDir: config.profileDir,
    sessionFile: config.sessionFile,
    loginViewFile: config.loginViewFile,
    mock: false,
    docker: config.docker,
    defaultWaitSeconds: config.defaultWaitSeconds,
    maxWaitSeconds: config.maxWaitSeconds,
  };
}
