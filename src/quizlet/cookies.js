/**
 * Cookie helpers for the Quizlet session cookie jar ("a=1; b=2").
 */

/**
 * @param {string} cookieHeader
 * @returns {Map<string, string>}
 */
export function parseCookieHeader(cookieHeader) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const part of String(cookieHeader || "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    map.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
  }
  return map;
}

/**
 * @param {string} cookieHeader
 * @param {string} name
 * @returns {string | undefined}
 */
export function cookieValue(cookieHeader, name) {
  return parseCookieHeader(cookieHeader).get(name);
}

/**
 * Decode the `sub` (numeric user id) from the `qltj` JWT cookie, or null.
 * @param {string} cookieHeader
 * @returns {number | null}
 */
export function userIdFromQtj(cookieHeader) {
  const token = cookieValue(cookieHeader, "qltj");
  if (!token) return null;
  try {
    const payloadPart = token.split(".")[1];
    if (!payloadPart) return null;
    const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    return /^\d+$/.test(String(payload?.sub)) ? Number(payload.sub) : null;
  } catch {
    return null;
  }
}

/**
 * Build a Cookie header value from CDP cookie objects (name/value pairs).
 * @param {Array<{ name: string, value: string }>} cookies
 * @returns {string}
 */
export function buildCookieHeader(cookies) {
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}
