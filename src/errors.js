/**
 * Closed error-code contract for tool results.
 * `_meta["quizlet-mcp/error"] = { v: 1, code, retry_after? }`
 */
export const ErrorCode = Object.freeze({
  AUTH_REQUIRED: "auth_required",
  LOGIN_PENDING: "login_pending",
  BROWSER_UNAVAILABLE: "browser_unavailable",
  BLOCKED_OR_CAPTCHA: "blocked_or_captcha",
  RATE_LIMITED: "rate_limited",
  NOT_FOUND: "not_found",
  INVALID_ARGUMENT: "invalid_argument",
  NETWORK: "network",
  UPSTREAM_ERROR: "upstream_error",
  INTERNAL: "internal",
});

export const ERROR_META_KEY = "quizlet-mcp/error";

export class QuizletError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, status?: number, retryAfter?: number, cause?: unknown, details?: Record<string, unknown> }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "QuizletError";
    this.code = options.code || ErrorCode.INTERNAL;
    this.status = options.status;
    this.retryAfter = options.retryAfter;
    this.details = options.details;
  }
}

/** @param {unknown} error */
export function isQuizletError(error) {
  if (error instanceof QuizletError) return true;
  const candidate = /** @type {any} */ (error);
  return Boolean(
    candidate &&
    typeof candidate === "object" &&
    candidate.name === "QuizletError" &&
    typeof candidate.code === "string",
  );
}

/**
 * Build an MCP tool error result. Never includes cookies, tokens, stack traces or raw upstream HTML.
 * @param {string} message
 * @param {string} code
 * @param {{ retryAfter?: number }} [extra]
 */
export function errorResult(message, code = ErrorCode.INTERNAL, extra = {}) {
  /** @type {{ v: number, code: string, retry_after?: number }} */
  const meta = { v: 1, code };
  if (typeof extra.retryAfter === "number" && Number.isFinite(extra.retryAfter))
    meta.retry_after = Math.max(0, Math.round(extra.retryAfter));
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    _meta: { [ERROR_META_KEY]: meta },
  };
}

/** Convert any thrown value into a safe MCP tool error result. */
export function toToolResult(error) {
  if (isQuizletError(error)) {
    return errorResult(error.message, error.code, { retryAfter: error.retryAfter });
  }
  if (process.env.QUIZLET_DEBUG === "1") {
    try {
      process.stderr.write(
        `[quizlet-mcp] unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
    } catch {
      /* ignore logging failures */
    }
  }
  // Unknown errors are masked: messages can contain upstream/stack details we must not leak to the model.
  return errorResult("Unexpected internal error. Check the server logs or retry.", ErrorCode.INTERNAL);
}
