import { ErrorCode, isQuizletError, QuizletError } from "../errors.js";
import { endpoints } from "./endpoints.js";
import { cookieValue, userIdFromQtj } from "./cookies.js";
import {
  cardSide,
  firstModel,
  modelList,
  normalizeCard,
  normalizeClass,
  normalizeClassMembership,
  normalizeClassSet,
  normalizeFolder,
  normalizeImage,
  normalizeSchool,
  normalizeSet,
  normalizeUser,
  textMediaForSide,
} from "./normalize.js";
import { loadImageFile, mediaFromImageModel } from "./images.js";
import { copySet } from "./copy.js";

const DEFAULT_BASE_URL = "https://quizlet.com";
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_UPSTREAM_ERROR_DETAIL = 300;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const AUTH_REQUIRED_MESSAGE = "Quizlet session is no longer authenticated. Call auth_login to sign in again.";
const CLOUDFLARE_CHALLENGE_MESSAGE =
  "Quizlet blocked the request with a Cloudflare challenge. Sign in again in a browser or complete the challenge, then retry.";

/**
 * Map a Quizlet error payload (top-level `error` or `responses[i].error`) to a QuizletError.
 * Never includes request headers or cookies.
 * @param {any} errorObj
 * @param {number | string} status
 * @param {string} method
 * @param {string} path
 * @returns {QuizletError}
 */
export function mapPayloadError(errorObj, status, method, path) {
  const numericStatus = Number(status);
  /** @type {string} */
  let code = ErrorCode.UPSTREAM_ERROR;
  if (numericStatus === 401) code = ErrorCode.AUTH_REQUIRED;
  else if (numericStatus === 404) code = ErrorCode.NOT_FOUND;
  else if (numericStatus === 429) code = ErrorCode.RATE_LIMITED;
  const rawDetail =
    errorObj && typeof errorObj === "object"
      ? (errorObj.message ?? errorObj.identifier ?? errorObj.code)
      : typeof errorObj === "string"
        ? errorObj
        : undefined;
  // Upstream error text is untrusted: strip markup and cap its length before showing it to the model.
  const sanitized =
    rawDetail === undefined || rawDetail === null
      ? ""
      : String(rawDetail)
          .replace(/<[^>]*>/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, MAX_UPSTREAM_ERROR_DETAIL);
  const detail = sanitized || "Unknown Quizlet error.";
  return new QuizletError(`Quizlet API request ${method} ${path} failed (${status}): ${detail}`, {
    code,
    status: Number.isFinite(numericStatus) ? numericStatus : undefined,
  });
}

/**
 * Read a response body as UTF-8 text with a hard byte cap (streamed when the runtime supports it).
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readResponseText(response, maxBytes) {
  const contentLength = typeof response.headers?.get === "function" ? response.headers.get("content-length") : null;
  const declared = contentLength === null || contentLength === undefined ? Number.NaN : Number(contentLength);
  if (Number.isFinite(declared) && declared > maxBytes) throw responseTooLarge(maxBytes);
  const body = response.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* ignore cancel errors */
        }
        throw responseTooLarge(maxBytes);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw responseTooLarge(maxBytes);
  return text;
}

/** @param {number} maxBytes */
function responseTooLarge(maxBytes) {
  const label = maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))} MB` : `${maxBytes} bytes`;
  return new QuizletError(`Quizlet's response was larger than the ${label} limit.`, {
    code: ErrorCode.UPSTREAM_ERROR,
  });
}

/**
 * @param {string} text
 * @returns {any}
 */
function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * @param {string | null | undefined} headerValue
 * @returns {number}
 */
function parseRetryAfter(headerValue) {
  if (headerValue !== undefined && headerValue !== null) {
    const raw = String(headerValue).trim();
    if (/^\d+(\.\d+)?$/.test(raw)) {
      const seconds = Number(raw);
      if (Number.isFinite(seconds)) return Math.max(0, Math.ceil(seconds));
    }
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return 60;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function requireNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new QuizletError(`${label} must be a non-empty string.`, { code: ErrorCode.INVALID_ARGUMENT });
  }
  return value.trim();
}

/**
 * @param {any} value
 * @param {string} label
 * @returns {number}
 */
function requirePositiveInteger(value, label) {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new QuizletError(`${label} must be a positive integer.`, { code: ErrorCode.INVALID_ARGUMENT });
  }
  return numeric;
}

/**
 * @param {string} plainText
 * @param {any} richText
 */
function textMedia(plainText, richText) {
  return { type: 1, languageCode: "en", plainText, richText: richText ?? null };
}

/**
 * Ensure a cloned studiable item has the requested card side with a media array.
 * @param {any} item
 * @param {"word" | "definition"} kind
 */
function ensureCardSide(item, kind) {
  if (!Array.isArray(item.cardSides)) item.cardSides = [];
  let side = cardSide(item, kind);
  if (!side) {
    side = { sideId: kind === "definition" ? 1 : 0, label: kind, media: [], distractors: [] };
    item.cardSides.push(side);
  }
  if (!Array.isArray(side.media)) side.media = [];
  if (!Array.isArray(side.distractors)) side.distractors = [];
  if (!side.label) side.label = kind;
  return side;
}

/**
 * @param {any} side
 * @param {string | undefined} plainText
 * @param {any} richText
 */
function updateSideText(side, plainText, richText) {
  if (plainText === undefined && richText === undefined) return;
  let media = textMediaForSide(side);
  if (!media) {
    media = textMedia("", null);
    side.media.push(media);
  }
  if (plainText !== undefined) media.plainText = plainText;
  if (richText !== undefined) media.richText = richText;
}

export class QuizletClient {
  /**
   * @param {{
   *   sessionStore?: { get: () => any | Promise<any>, set?: Function, clear?: Function },
   *   fetchImpl?: typeof fetch,
   *   baseUrl?: string,
   *   timeoutMs?: number,
   *   maxResponseBytes?: number,
   *   userAgent?: string,
   *   onValidated?: (session?: any) => any,
   * }} [options]
   */
  constructor({
    sessionStore,
    fetchImpl = globalThis.fetch,
    baseUrl = DEFAULT_BASE_URL,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    userAgent,
    onValidated,
  } = {}) {
    this.sessionStore = sessionStore;
    this.fetchImpl = fetchImpl;
    const parsedBase = new URL(baseUrl);
    this.origin = parsedBase.origin;
    this.baseUrl = parsedBase.origin;
    this.timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = Number(maxResponseBytes) > 0 ? Number(maxResponseBytes) : DEFAULT_MAX_RESPONSE_BYTES;
    this.userAgent = userAgent;
    this.onValidated = onValidated;
  }

  /**
   * Load the saved Quizlet session or fail with AUTH_REQUIRED.
   */
  async #loadSession() {
    if (!this.sessionStore) {
      throw new QuizletError("No Quizlet session store is configured.", { code: ErrorCode.AUTH_REQUIRED });
    }
    const saved = await this.sessionStore.get();
    if (!saved?.cookie || !saved?.userAgent) {
      throw new QuizletError("No saved Quizlet session. Sign in by calling auth_login (or run `quizlet login`).", {
        code: ErrorCode.AUTH_REQUIRED,
      });
    }
    return saved;
  }

  /**
   * Perform a same-origin Quizlet request and return the parsed JSON payload (or `{ textPreview }` for non-JSON 2xx).
   * @param {string} path
   * @param {{ method?: string, body?: any, form?: FormData, query?: Record<string, any>, session?: any }} [options]
   * @returns {Promise<any>}
   */
  async request(path, { method: rawMethod = "GET", body, form, query, session } = {}) {
    const method = String(rawMethod).toUpperCase();
    if (typeof path !== "string" || !/^\/(?!\/)/.test(path)) {
      throw new QuizletError('Quizlet request path must be a relative path starting with a single "/".', {
        code: ErrorCode.INVALID_ARGUMENT,
      });
    }
    if (body !== undefined && method === "GET") {
      throw new QuizletError("GET requests cannot include a body.", { code: ErrorCode.INVALID_ARGUMENT });
    }

    /** @type {URL} */
    let url;
    try {
      url = new URL(`${this.origin}${path}`);
    } catch (error) {
      throw new QuizletError(`Invalid Quizlet request path: ${path}`, {
        code: ErrorCode.INVALID_ARGUMENT,
        cause: error,
      });
    }
    if (url.origin !== this.origin) {
      throw new QuizletError("Quizlet request path must stay on the Quizlet origin.", {
        code: ErrorCode.INVALID_ARGUMENT,
      });
    }
    if (query && typeof query === "object") {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        if (value !== null && typeof value === "object") {
          url.searchParams.append(key, JSON.stringify(value));
        } else {
          url.searchParams.append(key, String(value));
        }
      }
    }

    const activeSession = session || (await this.#loadSession());
    const securityToken = activeSession.securityToken || cookieValue(activeSession.cookie, "qtkn");
    /** @type {Record<string, string>} */
    const headers = {
      Accept: "application/json, text/plain, */*",
      "User-Agent": activeSession.userAgent || this.userAgent || "quizlet-mcp",
      Origin: this.origin,
      Referer: `${this.origin}/latest`,
      "X-Requested-With": "XMLHttpRequest",
    };
    if (activeSession.cookie) headers.Cookie = activeSession.cookie;
    if (securityToken) {
      headers["CS-Token"] = securityToken;
      headers["X-Quizlet-API-Security-ID"] = securityToken;
    }
    if (body !== undefined && !form) headers["Content-Type"] = "application/json";

    let currentUrl = url;
    let currentMethod = method;
    let currentBody = form || (body === undefined ? undefined : JSON.stringify(body));
    let redirects = 0;
    /** @type {Response} */
    let response;
    for (;;) {
      try {
        response = await this.fetchImpl(currentUrl.toString(), {
          method: currentMethod,
          headers,
          body: currentBody,
          redirect: "manual",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        if (error?.name === "TimeoutError" || error?.name === "AbortError") {
          throw new QuizletError(`Request to quizlet.com timed out after ${this.timeoutMs} ms.`, {
            code: ErrorCode.NETWORK,
            cause: error,
          });
        }
        throw new QuizletError(
          `Could not reach quizlet.com (${error?.message || String(error)}). Check your connection and retry.`,
          {
            code: ErrorCode.NETWORK,
            cause: error,
          },
        );
      }

      const redirectStatus = Number(response.status);
      const location = typeof response.headers?.get === "function" ? response.headers.get("location") : null;
      if (REDIRECT_STATUSES.has(redirectStatus) && location) {
        if (redirects >= MAX_REDIRECTS) {
          throw new QuizletError("Quizlet returned too many redirects.", {
            code: ErrorCode.UPSTREAM_ERROR,
            status: redirectStatus,
          });
        }
        /** @type {URL} */
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch (error) {
          throw new QuizletError("Quizlet returned an invalid redirect.", {
            code: ErrorCode.UPSTREAM_ERROR,
            status: redirectStatus,
            cause: error,
          });
        }
        if (nextUrl.origin !== this.origin) {
          throw new QuizletError("Quizlet redirected to an unexpected origin.", {
            code: ErrorCode.NETWORK,
            status: redirectStatus,
          });
        }
        if (nextUrl.pathname.includes("/login")) {
          throw new QuizletError(AUTH_REQUIRED_MESSAGE, { code: ErrorCode.AUTH_REQUIRED, status: redirectStatus });
        }
        if (redirectStatus === 303) {
          currentMethod = "GET";
          currentBody = undefined;
          delete headers["Content-Type"];
        }
        currentUrl = nextUrl;
        redirects += 1;
        continue;
      }
      break;
    }

    const responseUrl = typeof response.url === "string" ? response.url : "";
    const status = Number(response.status ?? 0);
    const ok = typeof response.ok === "boolean" ? response.ok : status >= 200 && status < 300;
    const getHeader = (name) => (typeof response.headers?.get === "function" ? response.headers.get(name) : null);
    let text = "";
    try {
      text = await readResponseText(response, this.maxResponseBytes);
    } catch (error) {
      if (isQuizletError(error)) throw error;
      throw new QuizletError("Could not read the response from quizlet.com.", {
        code: ErrorCode.NETWORK,
        cause: error,
      });
    }
    const trimmed = text.trim();

    if (responseUrl.includes("/login")) {
      throw new QuizletError(AUTH_REQUIRED_MESSAGE, { code: ErrorCode.AUTH_REQUIRED, status });
    }
    if (status === 401) {
      throw new QuizletError(AUTH_REQUIRED_MESSAGE, { code: ErrorCode.AUTH_REQUIRED, status });
    }
    if (status === 403) {
      if (getHeader("cf-mitigated") === "challenge" || trimmed.startsWith("<")) {
        throw new QuizletError(CLOUDFLARE_CHALLENGE_MESSAGE, { code: ErrorCode.BLOCKED_OR_CAPTCHA, status });
      }
      const parsed = tryParseJson(text);
      if (parsed && typeof parsed === "object" && parsed.error) {
        throw mapPayloadError(parsed.error, status, method, path);
      }
      throw new QuizletError(
        "Quizlet blocked the request (HTTP 403). Sign in again in a browser or complete any challenge, then retry.",
        {
          code: ErrorCode.BLOCKED_OR_CAPTCHA,
          status,
        },
      );
    }
    if (status === 429) {
      const retryAfter = parseRetryAfter(getHeader("retry-after"));
      throw new QuizletError(`Quizlet rate-limited the request. Wait ${retryAfter} seconds before retrying.`, {
        code: ErrorCode.RATE_LIMITED,
        status,
        retryAfter,
      });
    }
    if (status === 404) {
      throw new QuizletError(`Quizlet resource not found (${method} ${path}).`, { code: ErrorCode.NOT_FOUND, status });
    }
    if (!ok) {
      const parsed = tryParseJson(text);
      if (parsed && typeof parsed === "object" && parsed.error) {
        throw mapPayloadError(parsed.error, status, method, path);
      }
      throw new QuizletError(`Quizlet API request ${method} ${path} failed with HTTP ${status}.`, {
        code: ErrorCode.UPSTREAM_ERROR,
        status,
      });
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { textPreview: text.slice(0, 1000) };
    }
    if (data && typeof data === "object") {
      if (data.error) throw mapPayloadError(data.error, status, method, path);
      if (Array.isArray(data.responses)) {
        for (const entry of data.responses) {
          if (entry && typeof entry === "object" && entry.error) {
            throw mapPayloadError(entry.error, status, method, path);
          }
        }
      }
    }

    if (typeof this.onValidated === "function") {
      await Promise.resolve()
        .then(() => this.onValidated(activeSession))
        .catch(() => {});
    }
    return data;
  }

  /**
   * Check whether a stored session is still authenticated. Returns false only for AUTH_REQUIRED failures.
   * @param {any} session
   * @returns {Promise<boolean>}
   */
  async validateSession(session) {
    try {
      await this.request(endpoints.latest, { session });
      return true;
    } catch (error) {
      if (error instanceof QuizletError && error.code === ErrorCode.AUTH_REQUIRED) return false;
      throw error;
    }
  }

  /**
   * Numeric Quizlet user id decoded from the saved session's `qltj` cookie.
   * @returns {Promise<number>}
   */
  async currentUserId() {
    const session = await this.#loadSession();
    const userId = userIdFromQtj(session.cookie);
    if (userId === null || userId === undefined) {
      throw new QuizletError(
        "The saved Quizlet session does not include the account identifier. Call auth_login to sign in again.",
        {
          code: ErrorCode.AUTH_REQUIRED,
        },
      );
    }
    return userId;
  }

  async getAccount() {
    const userId = await this.currentUserId();
    const res = await this.request(endpoints.user(userId));
    const user = firstModel(res, "user");
    if (!user) {
      throw new QuizletError(`Quizlet user ${userId} was not found.`, { code: ErrorCode.NOT_FOUND });
    }
    return normalizeUser(user);
  }

  // ---------------------------------------------------------------- Sets

  async listSets() {
    const res = await this.request(endpoints.setsData);
    const sets = res?.setChooserModalData?.sets ?? modelList(res, "set");
    return (Array.isArray(sets) ? sets : []).map(normalizeSet);
  }

  /**
   * @param {{ query?: string, page?: number, perPage?: number }} [options]
   */
  async searchSets({ query, page = 1, perPage = 20 } = {}) {
    const cleanQuery = requireNonEmptyString(query, "Search query");
    const res = await this.request(endpoints.setsSearch, {
      query: { query: cleanQuery, page, perPage, numTerms: 10 },
    });
    return modelList(res, "set").map(normalizeSet);
  }

  /**
   * @param {string | number} setId
   */
  async getSet(setId) {
    const res = await this.request(endpoints.set(setId));
    const set = firstModel(res, "set");
    if (!set) {
      throw new QuizletError(`Quizlet set ${setId} was not found.`, { code: ErrorCode.NOT_FOUND });
    }
    return normalizeSet(set);
  }

  /**
   * @param {{ title?: string, description?: string, wordLang?: string, defLang?: string, accessType?: number }} [options]
   */
  async createSet({ title, description = "", wordLang = "en", defLang = "en", accessType = 2 } = {}) {
    const cleanTitle = requireNonEmptyString(title, "Set title");
    const res = await this.request(endpoints.setsSave, {
      method: "POST",
      body: { data: [{ title: cleanTitle, description, wordLang, defLang, accessType }] },
    });
    const set = firstModel(res, "set");
    if (!set?.id) {
      throw new QuizletError("Quizlet did not return an ID for the newly created set.", {
        code: ErrorCode.UPSTREAM_ERROR,
      });
    }
    return normalizeSet(set);
  }

  /**
   * @param {string | number} setId
   * @param {{ title?: string, description?: string, wordLang?: string, defLang?: string, accessType?: number, publishedTimestamp?: number }} [fields]
   */
  async updateSet(setId, fields = {}) {
    const allowedKeys = ["title", "description", "wordLang", "defLang", "accessType", "publishedTimestamp"];
    /** @type {Record<string, any>} */
    const data = { id: Number(setId) };
    /** @type {Record<string, any>} */
    const provided = {};
    if (fields && typeof fields === "object") {
      for (const key of allowedKeys) {
        if (fields[key] !== undefined) {
          provided[key] = fields[key];
        }
      }
    }
    if (provided.title !== undefined) {
      provided.title = requireNonEmptyString(provided.title, "Set title");
    }
    if (Object.keys(provided).length === 0) {
      throw new QuizletError("Provide at least one field to update.", { code: ErrorCode.INVALID_ARGUMENT });
    }
    Object.assign(data, provided);
    const res = await this.request(endpoints.setsSave, { method: "POST", body: { data: [data] } });
    const set = firstModel(res, "set");
    return set ? normalizeSet(set) : { id: Number(setId), ...provided };
  }

  /** @param {string | number} setId */
  async publishSet(setId) {
    return this.updateSet(setId, { publishedTimestamp: Math.floor(Date.now() / 1000) });
  }

  /**
   * Make a published set private ("Just me", accessType 0). Live verification (2026-12-27) showed
   * Quizlet's web API ignores publishedTimestamp 0/null/-1, so a true draft revert is not possible;
   * setting accessType 0 hides the set from everyone else instead.
   * @param {string | number} setId
   */
  async unpublishSet(setId) {
    return this.updateSet(setId, { accessType: 0 });
  }

  /** @param {string | number} setId */
  async deleteSet(setId) {
    await this.request(endpoints.setDeleteWebRoute(setId), { method: "POST" });
    return { deleted: true, setId: Number(setId) };
  }

  // ---------------------------------------------------------------- Cards

  /**
   * Fetch all non-deleted studiable items (cards) for a set, following paging tokens up to 20 pages.
   * @param {string | number} setId
   * @returns {Promise<any[]>}
   */
  async getStudiableItems(setId) {
    /** @type {any[]} */
    const all = [];
    let pagingToken = null;
    for (let page = 1; page <= 20; page += 1) {
      const res = await this.request(endpoints.studiableItems, {
        query: {
          "filters[studiableContainerId]": setId,
          "filters[studiableContainerType]": 1,
          perPage: 500,
          page,
          ...(pagingToken ? { pagingToken } : {}),
        },
      });
      const items = modelList(res, "studiableItem");
      const paging = res?.responses?.[0]?.paging;
      all.push(...items);
      if (items.length === 0 || items.length < 500) break;
      const total = paging?.total === undefined || paging?.total === null ? NaN : Number(paging.total);
      if (Number.isFinite(total) && total > 0 && all.length >= total) break;
      pagingToken = paging?.token || null;
    }
    return all.filter((item) => item && !item.isDeleted);
  }

  /** @param {string | number} setId */
  async listCards(setId) {
    const items = await this.getStudiableItems(setId);
    return items.map(normalizeCard).sort((a, b) => a.rank - b.rank);
  }

  /**
   * @param {string | number} setId
   * @param {Array<{ term: string, definition: string, termRichText?: any, definitionRichText?: any, rank?: number }>} cards
   */
  async addCards(setId, cards) {
    if (!Array.isArray(cards) || cards.length === 0) {
      throw new QuizletError("At least one card is required.", { code: ErrorCode.INVALID_ARGUMENT });
    }
    cards.forEach((card, index) => {
      if (
        typeof card?.term !== "string" ||
        card.term.trim() === "" ||
        typeof card?.definition !== "string" ||
        card.definition.trim() === ""
      ) {
        throw new QuizletError(`Card ${index + 1} requires non-empty term and definition text.`, {
          code: ErrorCode.INVALID_ARGUMENT,
        });
      }
    });
    const existing = await this.getStudiableItems(setId);
    const nextRank = existing.reduce((max, item) => Math.max(max, Number(item.rank ?? 0)), -1) + 1;
    const payload = cards.map((card, index) => ({
      studiableContainerId: Number(setId),
      studiableContainerType: 1,
      type: 2,
      rank: card.rank !== undefined && card.rank !== null ? Number(card.rank) : nextRank + index,
      cardSides: [
        {
          sideId: 0,
          label: "word",
          media: [textMedia(card.term, card.termRichText)],
          distractors: [],
        },
        {
          sideId: 1,
          label: "definition",
          media: [textMedia(card.definition, card.definitionRichText)],
          distractors: [],
        },
      ],
    }));
    const res = await this.request(endpoints.studiableItemsSave, { method: "POST", body: { data: payload } });
    const saved = modelList(res, "studiableItem");
    if (saved.length === payload.length) return saved.map(normalizeCard);
    // Quizlet sometimes returns only part of the batch; re-read the set and return the new cards.
    const all = await this.listCards(setId);
    const ranks = new Set(payload.map((item) => Number(item.rank)));
    const matching = all.filter((card) => ranks.has(Number(card.rank)));
    if (matching.length >= payload.length) return matching.slice(-payload.length);
    if (all.length >= payload.length) return all.slice(-payload.length);
    throw new QuizletError("Quizlet did not return the saved cards.", { code: ErrorCode.UPSTREAM_ERROR });
  }

  /**
   * Create a set and add its cards in one call; rolls back (deletes) the new set if a later step fails.
   * @param {{
   *   title?: string, description?: string, wordLang?: string, defLang?: string,
   *   publication?: "draft" | "published", accessType?: number,
   *   cards?: Array<{ term: string, definition: string, termRichText?: any, definitionRichText?: any, rank?: number }>,
   * }} [options]
   */
  async createSetWithCards({
    title,
    description = "",
    wordLang = "en",
    defLang = "en",
    publication = "draft",
    accessType = 2,
    cards,
  } = {}) {
    if (publication !== "draft" && publication !== "published") {
      throw new QuizletError('publication must be "draft" or "published".', { code: ErrorCode.INVALID_ARGUMENT });
    }
    if (!Array.isArray(cards) || cards.length === 0) {
      throw new QuizletError("At least one card is required.", { code: ErrorCode.INVALID_ARGUMENT });
    }
    if (publication === "published" && cards.length < 2) {
      throw new QuizletError("Quizlet requires at least two cards before a set can be published.", {
        code: ErrorCode.INVALID_ARGUMENT,
      });
    }
    const set = await this.createSet({ title, description, wordLang, defLang, accessType });
    try {
      const savedCards = await this.addCards(set.id, cards);
      const finalSet = publication === "published" ? await this.publishSet(set.id) : set;
      return { set: finalSet, cards: savedCards };
    } catch (error) {
      try {
        await this.deleteSet(set.id);
      } catch {
        // Best-effort rollback; surface the original failure.
      }
      throw error;
    }
  }

  /**
   * Patch a card's text, rich text, or rank while preserving its images and other side.
   * @param {string | number} setId
   * @param {string | number} cardId
   * @param {{ term?: string, termRichText?: any, definition?: string, definitionRichText?: any, rank?: number }} [patch]
   */
  async updateCard(setId, cardId, patch = {}) {
    const { term, termRichText, definition, definitionRichText, rank } = patch || {};
    if (
      term === undefined &&
      termRichText === undefined &&
      definition === undefined &&
      definitionRichText === undefined &&
      rank === undefined
    ) {
      throw new QuizletError("Provide at least one field to update.", { code: ErrorCode.INVALID_ARGUMENT });
    }
    if (term !== undefined && typeof term !== "string") {
      throw new QuizletError("term must be a string.", { code: ErrorCode.INVALID_ARGUMENT });
    }
    if (definition !== undefined && typeof definition !== "string") {
      throw new QuizletError("definition must be a string.", { code: ErrorCode.INVALID_ARGUMENT });
    }
    if (rank !== undefined && !Number.isFinite(Number(rank))) {
      throw new QuizletError("rank must be a finite number.", { code: ErrorCode.INVALID_ARGUMENT });
    }
    const items = await this.getStudiableItems(setId);
    const item = items.find((entry) => String(entry.id) === String(cardId));
    if (!item) {
      throw new QuizletError(`Card ${cardId} was not found in set ${setId}.`, { code: ErrorCode.NOT_FOUND });
    }
    const clone = structuredClone(item);
    const wordSide = ensureCardSide(clone, "word");
    const definitionSide = ensureCardSide(clone, "definition");
    updateSideText(wordSide, term, termRichText);
    updateSideText(definitionSide, definition, definitionRichText);
    if (rank !== undefined) clone.rank = Number(rank);
    const res = await this.request(endpoints.studiableItemsSave, { method: "POST", body: { data: [clone] } });
    const saved = firstModel(res, "studiableItem") || clone;
    return normalizeCard(saved);
  }

  /**
   * @param {string | number} setId
   * @param {string | number} cardId
   */
  async deleteCard(setId, cardId) {
    const items = await this.getStudiableItems(setId);
    const item = items.find((entry) => String(entry.id) === String(cardId));
    if (!item) {
      throw new QuizletError(`Card ${cardId} was not found in set ${setId}.`, { code: ErrorCode.NOT_FOUND });
    }
    const clone = structuredClone(item);
    clone.isDeleted = true;
    await this.request(endpoints.studiableItemsSave, { method: "POST", body: { data: [clone] } });
    return { deleted: true, cardId: Number(cardId) };
  }

  /**
   * Set (replace) the image on one side of a card, preserving its text and the other side.
   * @param {string | number} setId
   * @param {string | number} cardId
   * @param {"term" | "definition"} side
   * @param {{ code?: string | number, url?: string, width?: number, height?: number, attribution?: any }} media
   */
  async attachImage(setId, cardId, side, media) {
    if (side !== "term" && side !== "definition") {
      throw new QuizletError('side must be "term" or "definition".', { code: ErrorCode.INVALID_ARGUMENT });
    }
    if (
      !media ||
      typeof media !== "object" ||
      media.code === undefined ||
      media.code === null ||
      String(media.code).trim() === ""
    ) {
      throw new QuizletError("Image media requires a code.", { code: ErrorCode.INVALID_ARGUMENT });
    }
    const imageMedia = mediaFromImageModel(media);
    const items = await this.getStudiableItems(setId);
    const item = items.find((entry) => String(entry.id) === String(cardId));
    if (!item) {
      throw new QuizletError(`Card ${cardId} was not found in set ${setId}.`, { code: ErrorCode.NOT_FOUND });
    }
    const clone = structuredClone(item);
    const targetSide = ensureCardSide(clone, side === "term" ? "word" : "definition");
    const existingMedia = Array.isArray(targetSide.media) ? targetSide.media : [];
    targetSide.media = [imageMedia, ...existingMedia.filter((entry) => Number(entry?.type) !== 2)];
    targetSide.label = targetSide.label || (side === "term" ? "word" : "definition");
    const res = await this.request(endpoints.studiableItemsSave, { method: "POST", body: { data: [clone] } });
    const saved = firstModel(res, "studiableItem") || clone;
    return normalizeCard(saved);
  }

  /**
   * Remove the image from one side of a card, preserving its text and the other side.
   * @param {string | number} setId
   * @param {string | number} cardId
   * @param {"term" | "definition"} side
   */
  async removeImage(setId, cardId, side) {
    if (side !== "term" && side !== "definition") {
      throw new QuizletError('side must be "term" or "definition".', { code: ErrorCode.INVALID_ARGUMENT });
    }
    const items = await this.getStudiableItems(setId);
    const item = items.find((entry) => String(entry.id) === String(cardId));
    if (!item) {
      throw new QuizletError(`Card ${cardId} was not found in set ${setId}.`, { code: ErrorCode.NOT_FOUND });
    }
    const clone = structuredClone(item);
    const targetSide = cardSide(clone, side === "term" ? "word" : "definition");
    if (targetSide && Array.isArray(targetSide.media)) {
      targetSide.media = targetSide.media.filter((entry) => Number(entry?.type) !== 2);
    }
    const res = await this.request(endpoints.studiableItemsSave, { method: "POST", body: { data: [clone] } });
    const saved = firstModel(res, "studiableItem") || clone;
    return normalizeCard(saved);
  }

  // ---------------------------------------------------------------- Images

  /**
   * Upload a local PNG/JPEG/WebP/GIF to Quizlet's image library.
   * @param {string} imagePath
   */
  async uploadImageFromFile(imagePath) {
    const { bytes, mimeType, fileName } = await loadImageFile(imagePath);
    const form = new FormData();
    form.append("data", JSON.stringify([{}]));
    form.append("image[]", new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
    const res = await this.request(endpoints.images, { method: "POST", form });
    const image = firstModel(res, "image");
    if (!image) {
      throw new QuizletError("Quizlet did not return the uploaded image record.", { code: ErrorCode.UPSTREAM_ERROR });
    }
    return normalizeImage(image);
  }

  /**
   * Upload a local image and attach it to a card side (definition by default).
   * @param {{ setId: string | number, cardId: string | number, side?: "term" | "definition", imagePath: string }} options
   */
  async uploadAndAttachImage({ setId, cardId, side = "definition", imagePath }) {
    const image = await this.uploadImageFromFile(imagePath);
    const media = mediaFromImageModel(image);
    const card = await this.attachImage(setId, cardId, side, media);
    return { image, card };
  }

  /**
   * @param {string} query
   * @param {{ perPage?: number, language?: string }} [options]
   */
  async searchImages(query, { perPage = 24, language = "en" } = {}) {
    const cleanQuery = requireNonEmptyString(query, "Search query");
    const res = await this.request(endpoints.imagesSearch, {
      query: { query: cleanQuery, perPage, "languages[0]": language },
    });
    return modelList(res, "image").map(normalizeImage);
  }

  // ---------------------------------------------------------------- Folders

  async listFolders() {
    const userId = await this.currentUserId();
    const res = await this.request(endpoints.folders, {
      query: {
        "filters[isDeleted]": "false",
        "filters[isHidden]": "false",
        "filters[personId]": userId,
        "include[folder][]": "user",
        page: 1,
      },
    });
    return modelList(res, "folder")
      .filter((folder) => folder && !folder.isDeleted)
      .map(normalizeFolder);
  }

  /**
   * @param {{ name?: string, description?: string }} [options]
   */
  async createFolder({ name, description } = {}) {
    const cleanName = requireNonEmptyString(name, "Folder name");
    const res = await this.request(endpoints.foldersSave, {
      method: "POST",
      body: { data: [{ name: cleanName, ...(description ? { description } : {}) }] },
    });
    const folder = firstModel(res, "folder");
    if (!folder?.id) {
      throw new QuizletError("Quizlet did not return an ID for the newly created folder.", {
        code: ErrorCode.UPSTREAM_ERROR,
      });
    }
    return normalizeFolder(folder);
  }

  /**
   * @param {string | number} folderId
   * @param {{ name?: string, description?: string }} [fields]
   */
  async updateFolder(folderId, { name, description } = {}) {
    if (name === undefined && description === undefined) {
      throw new QuizletError("Provide at least one field to update.", { code: ErrorCode.INVALID_ARGUMENT });
    }
    const cleanName = name !== undefined ? requireNonEmptyString(name, "Folder name") : undefined;
    let existing = null;
    try {
      const existingRes = await this.request(endpoints.folder(folderId), { query: { "include[folder][]": "user" } });
      existing = firstModel(existingRes, "folder") || null;
    } catch {
      existing = null;
    }
    const data = {
      id: Number(folderId),
      ...(cleanName !== undefined ? { name: cleanName } : {}),
      ...(description !== undefined ? { description } : {}),
    };
    const res = await this.request(endpoints.foldersSave, { method: "POST", body: { data: [data] } });
    const folder = firstModel(res, "folder");
    if (folder) return normalizeFolder(folder);
    return normalizeFolder({
      id: Number(folderId),
      name: cleanName ?? existing?.name ?? "",
      description: description ?? existing?.description ?? "",
      isHidden: existing?.isHidden ?? false,
      numSets: existing?.numSets ?? null,
      _webUrl: existing?._webUrl ?? null,
      lastModified: existing?.lastModified ?? null,
    });
  }

  /** @param {string | number} folderId */
  async deleteFolder(folderId) {
    await this.request(endpoints.folder(folderId), { method: "DELETE" });
    return { deleted: true, folderId: Number(folderId) };
  }

  /** @param {string | number} folderId */
  async getFolder(folderId) {
    const res = await this.request(endpoints.folder(folderId), { query: { "include[folder][]": "user" } });
    const folder = firstModel(res, "folder");
    if (!folder) {
      throw new QuizletError(`Quizlet folder ${folderId} was not found.`, { code: ErrorCode.NOT_FOUND });
    }
    return normalizeFolder(folder);
  }

  /** @param {string | number} folderId */
  async listFolderItems(folderId) {
    const res = await this.request(endpoints.folderStudyMaterials, {
      query: { "filters[folderId]": folderId, page: 1 },
    });
    return modelList(res, "folderStudyMaterial")
      .filter((item) => item && !item.isDeleted)
      .map((item) => ({
        id: Number(item.id),
        folderId: Number(item.folderId),
        setId: Number(item.setId ?? item.studyMaterialId),
        studyMaterialType: item.studyMaterialType ?? null,
      }));
  }

  /**
   * @param {string | number} folderId
   * @param {string | number} setId
   */
  async addSetToFolder(folderId, setId) {
    const res = await this.request(endpoints.folderStudyMaterialsSave, {
      method: "POST",
      query: {
        "data[0][studyMaterialId]": setId,
        "data[0][studyMaterialType]": 1,
        "data[0][folderId]": folderId,
      },
    });
    return {
      added: true,
      folderId: Number(folderId),
      setId: Number(setId),
      item: firstModel(res, "folderStudyMaterial") ?? null,
    };
  }

  /**
   * @param {string | number} folderId
   * @param {string | number} setId
   */
  async removeSetFromFolder(folderId, setId) {
    // Live-verified flow: find the active folderStudyMaterial row, then DELETE it by id
    // (the API marks it isDeleted: true). DELETE /folder-sets returns 403 and must not be used.
    const res = await this.request(endpoints.folderStudyMaterials, {
      query: { "filters[folderId]": folderId, page: 1 },
    });
    const item = modelList(res, "folderStudyMaterial").find(
      (candidate) =>
        candidate &&
        !candidate.isDeleted &&
        String(candidate.setId ?? candidate.studyMaterialId) === String(setId) &&
        candidate.id !== undefined,
    );
    if (!item) {
      return { removed: false, folderId: Number(folderId), setId: Number(setId) };
    }
    await this.request(`${endpoints.folderStudyMaterials}/${encodeURIComponent(String(item.id))}`, {
      method: "DELETE",
    });
    return { removed: true, folderId: Number(folderId), setId: Number(setId) };
  }

  // ---------------------------------------------------------------- Classes & schools

  async listClasses() {
    const userId = await this.currentUserId();
    const res = await this.request(endpoints.classMemberships, {
      query: {
        "filters[userId]": userId,
        "filters[isDeleted]": "false",
        "include[classMembership][class]": "school",
        page: 1,
      },
    });
    // The live API returns the singular model name `classMembership`; accept the plural too.
    const memberships = [...modelList(res, "classMembership"), ...modelList(res, "classMemberships")];
    const classes = modelList(res, "class");
    const schools = modelList(res, "school");
    return memberships
      .filter((membership) => membership && !membership.isDeleted)
      .map((membership) => {
        const cls = classes.find((candidate) => String(candidate.id) === String(membership.classId));
        if (!cls) {
          return { id: Number(membership.classId), title: "", membership: normalizeClassMembership(membership) };
        }
        const school = cls.school ?? schools.find((candidate) => String(candidate.id) === String(cls.schoolId));
        const normalized = normalizeClass(school ? { ...cls, school } : cls);
        return { ...normalized, membership: normalizeClassMembership(membership) };
      });
  }

  /** @param {string | number} classId */
  async getClass(classId) {
    const res = await this.request(endpoints.class(classId), { query: { "include[class][]": "school" } });
    const cls = firstModel(res, "class");
    if (!cls) {
      throw new QuizletError(`Quizlet class ${classId} was not found.`, { code: ErrorCode.NOT_FOUND });
    }
    const [sets, members] = await Promise.all([this.listClassSets(classId), this.listClassMembers(classId)]);
    return { class: normalizeClass(cls), sets, members };
  }

  /** @param {string | number} classId */
  async listClassSets(classId) {
    const res = await this.request(endpoints.classSets, {
      query: { "filters[classId]": classId, "filters[isDeleted]": "false", page: 1 },
    });
    return modelList(res, "classSet")
      .filter((classSet) => classSet && !classSet.isDeleted)
      .map(normalizeClassSet);
  }

  /** @param {string | number} classId */
  async listClassMembers(classId) {
    const res = await this.request(endpoints.classMemberships, {
      query: { "filters[classId]": classId, "filters[isDeleted]": "false", page: 1 },
    });
    return [...modelList(res, "classMembership"), ...modelList(res, "classMemberships")]
      .filter((membership) => membership && !membership.isDeleted)
      .map(normalizeClassMembership);
  }

  /**
   * @param {string} query
   * @param {{ perPage?: number }} [options]
   */
  async searchSchools(query, { perPage = 5 } = {}) {
    const cleanQuery = requireNonEmptyString(query, "Search query");
    const res = await this.request(endpoints.schoolsSearch, {
      query: { query: cleanQuery, perPage, isFilterSearch: "false" },
    });
    return modelList(res, "school").map(normalizeSchool);
  }

  /**
   * @param {{ title?: string, schoolId?: number | string, description?: string, membersCanInvite?: boolean, membersCanPost?: boolean }} [options]
   */
  async createClass({ title, schoolId, description = "", membersCanInvite = true, membersCanPost = true } = {}) {
    const cleanTitle = requireNonEmptyString(title, "Class title");
    const numericSchoolId = requirePositiveInteger(schoolId, "schoolId");
    const res = await this.request(endpoints.classesSave, {
      method: "POST",
      body: {
        data: [
          {
            title: cleanTitle,
            description,
            members_can_invite: Boolean(membersCanInvite),
            members_can_post: Boolean(membersCanPost),
            schoolId: numericSchoolId,
          },
        ],
      },
    });
    const cls = firstModel(res, "class");
    if (!cls?.id) {
      throw new QuizletError("Quizlet did not return an ID for the newly created class.", {
        code: ErrorCode.UPSTREAM_ERROR,
      });
    }
    return normalizeClass(cls);
  }

  /**
   * @param {string | number} classId
   * @param {{ title?: string, description?: string, schoolId?: number | string, membersCanInvite?: boolean, membersCanPost?: boolean }} [fields]
   */
  async updateClass(classId, { title, description, schoolId, membersCanInvite, membersCanPost } = {}) {
    if (
      title === undefined &&
      description === undefined &&
      schoolId === undefined &&
      membersCanInvite === undefined &&
      membersCanPost === undefined
    ) {
      throw new QuizletError("Provide at least one field to update.", { code: ErrorCode.INVALID_ARGUMENT });
    }
    const cleanTitle = title !== undefined ? requireNonEmptyString(title, "Class title") : undefined;
    const numericSchoolId = schoolId !== undefined ? requirePositiveInteger(schoolId, "schoolId") : undefined;
    let existing;
    try {
      const existingRes = await this.request(endpoints.class(classId));
      existing = firstModel(existingRes, "class") || null;
    } catch (error) {
      // Never synthesise blank fields from a failed read: that could wipe the class's metadata.
      throw new QuizletError(`Could not load Quizlet class ${classId} before updating; nothing was changed. Retry.`, {
        code: isQuizletError(error) ? error.code : ErrorCode.UPSTREAM_ERROR,
        cause: error,
      });
    }
    if (!existing) {
      throw new QuizletError(`Quizlet class ${classId} was not found.`, { code: ErrorCode.NOT_FOUND });
    }
    const resolvedSchoolId = Number(numericSchoolId ?? existing?.schoolId);
    const data = {
      id: Number(classId),
      title: cleanTitle ?? existing?.title ?? "",
      description: description ?? existing?.description ?? "",
      ...(Number.isFinite(resolvedSchoolId) ? { schoolId: resolvedSchoolId } : {}),
      members_can_invite: Boolean(
        membersCanInvite ?? existing?.membersCanInvite ?? existing?.members_can_invite ?? true,
      ),
      members_can_post: Boolean(membersCanPost ?? existing?.membersCanPost ?? existing?.members_can_post ?? true),
    };
    const res = await this.request(endpoints.classesSave, { method: "POST", body: { data: [data] } });
    const cls = firstModel(res, "class");
    if (cls) return normalizeClass(cls);
    return normalizeClass({
      id: data.id,
      title: data.title,
      description: data.description,
      schoolId: data.schoolId,
      membersCanInvite: data.members_can_invite,
      membersCanPost: data.members_can_post,
      creatorId: existing?.creatorId,
      _numMembers: existing?._numMembers ?? existing?.numMembers,
      numSets: existing?.numSets,
    });
  }

  /** @param {string | number} classId */
  async deleteClass(classId) {
    await this.request(`${endpoints.class(classId)}?_method=DELETE`, { method: "POST" });
    return { deleted: true, classId: Number(classId) };
  }

  /** @param {string | number} classId */
  async joinClass(classId) {
    const userId = await this.currentUserId();
    await this.request(endpoints.classMembershipsSave, {
      method: "POST",
      body: { data: [{ classId: Number(classId), userId }] },
    });
    return { joined: true, classId: Number(classId) };
  }

  /** @param {string | number} classId */
  async leaveClass(classId) {
    const userId = await this.currentUserId();
    // Live-verified: native DELETE on class-memberships with {data:[{classId,userId}]} returns 200
    // (class-memberships/save?_method=DELETE is a 404 on Quizlet's API).
    await this.request(endpoints.classMemberships, {
      method: "DELETE",
      body: { data: [{ classId: Number(classId), userId }] },
    });
    return { left: true, classId: Number(classId) };
  }

  /**
   * @param {string | number} classId
   * @param {string | number} setId
   */
  async addSetToClass(classId, setId) {
    const res = await this.request(
      `${endpoints.classSetsSave}?data[0][classId]=${encodeURIComponent(classId)}&data[0][setId]=${encodeURIComponent(setId)}`,
      { method: "POST" },
    );
    return {
      added: true,
      classId: Number(classId),
      setId: Number(setId),
      item: firstModel(res, "classSet") ?? null,
    };
  }

  /**
   * @param {string | number} classId
   * @param {string | number} setId
   */
  async removeSetFromClass(classId, setId) {
    await this.request(endpoints.classSets, {
      method: "DELETE",
      body: { data: [{ classId: Number(classId), setId: Number(setId) }] },
    });
    return { removed: true, classId: Number(classId), setId: Number(setId) };
  }

  // ---------------------------------------------------------------- Copy

  /**
   * Client-side set copy: read set + cards, create a new set, batch-save cloned cards, optionally publish.
   * @param {string | number} setId
   * @param {{ title?: string, publication?: "draft" | "published", accessType?: number }} [options]
   */
  async copySet(setId, options = {}) {
    return copySet(this, setId, options);
  }
}
