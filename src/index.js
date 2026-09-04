import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawn } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({
  name: "quizlet-mcp",
  version: "0.1.0",
  instructions: "Manage the authenticated user's Quizlet account through direct API requests. Set, card, image, account, and class tools change Quizlet remotely; there is no separate local set library. Use auth_login or auth_reauthenticate only to establish or renew a saved session. Every destructive or remote-mutating tool requires confirm: true."
});
const highlight = z.enum(["yellow", "blue", "purple"]);
const richText = z.array(z.object({ text: z.string().min(1), bold: z.boolean().optional(), italic: z.boolean().optional(), underline: z.boolean().optional(), highlight: highlight.optional() })).min(1);
const cardFields = {
  term: z.string().min(1).optional(), definition: z.string().min(1).optional(),
  termRichText: richText.optional(), definitionRichText: richText.optional(), rank: z.number().int().nonnegative().optional()
};
const cardInput = z.object(cardFields).refine((card) => card.term !== undefined || card.termRichText !== undefined, { message: "term or termRichText is required" })
  .refine((card) => card.definition !== undefined || card.definitionRichText !== undefined, { message: "definition or definitionRichText is required" });

server.tool("sets_list", "List study sets from the authenticated Quizlet account through the direct API.", {}, async () => respond(await runCli(["sets", "remote-list"])));
server.tool("set_get", "Get a Quizlet study-set record through the direct API.", { setId: z.number().int().positive() }, async ({ setId }) => respond(await runCli(["sets", "remote-get", "--set-id", String(setId)])));
server.tool("set_create", "Create a Quizlet study set through the saved authenticated API session. Requires explicit confirmation.", {
  title: z.string().min(1), description: z.string().optional(), wordLang: z.string().min(2).max(12).default("en"), defLang: z.string().min(2).max(12).default("en"), publication: z.enum(["draft", "published"]).default("draft"), confirm: z.literal(true)
}, async ({ title, description, wordLang, defLang, publication }) => respond(await runCli(["sets", "remote-create", "--title", title, ...optional("--description", description), "--word-lang", wordLang, "--def-lang", defLang, "--publication", publication, "--confirm", "true"])));
server.tool("set_create_with_cards", "Create a Quizlet study set and all its cards in one MCP call. Card creation is batched into one direct Quizlet request. Requires explicit confirmation.", {
  title: z.string().min(1), description: z.string().optional(), wordLang: z.string().min(2).max(12).default("en"), defLang: z.string().min(2).max(12).default("en"), publication: z.enum(["draft", "published"]).default("draft"), cards: z.array(cardInput).min(1), confirm: z.literal(true)
}, async ({ title, description, wordLang, defLang, publication, cards }) => respond(await runCli(["sets", "remote-create-with-cards", "--title", title, ...optional("--description", description), "--word-lang", wordLang, "--def-lang", defLang, "--publication", publication, "--cards", JSON.stringify(cards.map(formatCard)), "--confirm", "true"])));
server.tool("set_update", "Update a Quizlet study set through the saved authenticated API session. Requires explicit confirmation.", {
  setId: z.number().int().positive(), title: z.string().min(1).optional(), description: z.string().optional(), wordLang: z.string().min(2).max(12).optional(), defLang: z.string().min(2).max(12).optional(), accessType: z.number().int().optional(), confirm: z.literal(true)
}, async ({ setId, title, description, wordLang, defLang, accessType }) => respond(await runCli(["sets", "remote-update", "--set-id", String(setId), ...optional("--title", title), ...optional("--description", description), ...optional("--word-lang", wordLang), ...optional("--def-lang", defLang), ...optional("--access-type", accessType === undefined ? undefined : String(accessType)), "--confirm", "true"])));
server.tool("set_publish", "Publish an existing Quizlet draft set. Quizlet requires at least two cards. Requires explicit confirmation.", { setId: z.number().int().positive(), confirm: z.literal(true) }, async ({ setId }) => respond(await runCli(["sets", "remote-publish", "--set-id", String(setId), "--confirm", "true"])));
server.tool("set_delete", "Permanently delete a Quizlet study set. Requires explicit confirmation.", { setId: z.number().int().positive(), confirm: z.literal(true) }, async ({ setId }) => respond(await runCli(["sets", "remote-delete", "--set-id", String(setId), "--confirm", "true"])));
server.tool("cards_list", "List the cards in a Quizlet study set through the direct API.", { setId: z.number().int().positive() }, async ({ setId }) => respond(await runCli(["cards", "remote-list", "--set-id", String(setId)])));
server.tool("card_add", "Add a card to a Quizlet study set. Use termRichText/definitionRichText for bold, italic, underline, and coloured highlights. Requires explicit confirmation.", { setId: z.number().int().positive(), ...cardFields, confirm: z.literal(true) }, async ({ setId, ...card }) => { const formatted = formatCard(card); return respond(await runCli(["cards", "remote-add", "--set-id", String(setId), "--term", formatted.term, "--definition", formatted.definition, ...optional("--word-rich-text", formatted.wordRichText === undefined ? undefined : JSON.stringify(formatted.wordRichText)), ...optional("--definition-rich-text", formatted.definitionRichText === undefined ? undefined : JSON.stringify(formatted.definitionRichText)), "--rank", String(formatted.rank || 0), "--confirm", "true"])); });
server.tool("card_update", "Update a Quizlet card. Use termRichText/definitionRichText for bold, italic, underline, and coloured highlights. Requires explicit confirmation.", { setId: z.number().int().positive(), termId: z.number().int().positive(), term: z.string().min(1).optional(), definition: z.string().min(1).optional(), termRichText: richText.optional(), definitionRichText: richText.optional(), rank: z.number().int().nonnegative().optional(), confirm: z.literal(true) }, async ({ setId, termId, term, definition, termRichText, definitionRichText, rank }) => { const word = formatContent(term, termRichText); const meaning = formatContent(definition, definitionRichText); return respond(await runCli(["cards", "remote-update", "--set-id", String(setId), "--term-id", String(termId), ...optional("--term", word?.text), ...optional("--definition", meaning?.text), ...optional("--word-rich-text", word?.richText === undefined ? undefined : JSON.stringify(word.richText)), ...optional("--definition-rich-text", meaning?.richText === undefined ? undefined : JSON.stringify(meaning.richText)), ...optional("--rank", rank === undefined ? undefined : String(rank)), "--confirm", "true"])); });
server.tool("card_delete", "Permanently delete a Quizlet card. Requires explicit confirmation.", { setId: z.number().int().positive(), termId: z.number().int().positive(), confirm: z.literal(true) }, async ({ setId, termId }) => respond(await runCli(["cards", "remote-delete", "--set-id", String(setId), "--term-id", String(termId), "--confirm", "true"])));
server.tool("image_upload", "Upload a PNG, JPEG, WebP, or GIF to Quizlet through the saved authenticated API session. Requires explicit confirmation.", {
  path: z.string().min(1), confirm: z.literal(true)
}, async ({ path: imagePath }) => respond(await runCli(["images", "remote-upload", "--path", imagePath, "--confirm", "true"])));
server.tool("image_upload_and_attach", "Upload an image to Quizlet and attach it to a card's definition side in one remote operation. Requires explicit confirmation.", {
  setId: z.number().int().positive(), termId: z.number().int().positive(), path: z.string().min(1), confirm: z.literal(true)
}, async ({ setId, termId, path: imagePath }) => respond(await runCli(["images", "remote-upload-attach", "--set-id", String(setId), "--term-id", String(termId), "--path", imagePath, "--confirm", "true"])));
server.tool("account_get", "Get the authenticated Quizlet account profile through the direct API.", {}, async () => respond(await runCli(["account", "remote-get"])));
server.tool("auth_status", "Show local authentication-session state.", {}, async () => respond(await runCli(["auth", "status"])));
server.tool("auth_login", "Open the dedicated local Chrome profile for a manual Quizlet sign-in. Chrome is used only for authentication.", {}, async () => respond(await runCli(["auth", "login"])));
server.tool("auth_logout", "Clear local authentication-session state.", {}, async () => respond(await runCli(["auth", "logout"])));
server.tool("auth_reauthenticate", "Submit only Quizlet's exact username/password login form using locally stored credentials. It refuses account-recovery, reset, and ambiguous controls. Requires explicit confirmation.", { timeoutSeconds: z.number().int().min(30).max(600).default(120), confirm: z.literal(true) }, async ({ timeoutSeconds }) => respond(await runCli(["auth", "reauthenticate", "--timeout-seconds", String(timeoutSeconds), "--confirm", "true"])));
server.tool("classes_list", "List classes from the authenticated Quizlet account.", {}, async () => respond(await runCli(["classes", "list"])));
server.tool("class_join", "Join the specified remote Quizlet class by numeric class ID using the saved session; it does not open Chrome. Requires confirm: true.", { classId: z.number().int().positive(), confirm: z.literal(true) }, async ({ classId }) => respond(await runCli(["classes", "remote-join", "--class-id", String(classId), "--confirm", "true"])));
server.tool("class_create", "Create a remote Quizlet class with a title, school, optional description, and member permissions using the saved session. Requires confirm: true.", {
  title: z.string().min(1), schoolId: z.number().int().positive(), description: z.string().optional(), membersCanInvite: z.boolean().default(true), membersCanPost: z.boolean().default(true), confirm: z.literal(true)
}, async ({ title, schoolId, description, membersCanInvite, membersCanPost }) => respond(await runCli(["classes", "remote-create", "--title", title, "--school-id", String(schoolId), ...optional("--description", description), "--members-can-invite", String(membersCanInvite), "--members-can-post", String(membersCanPost), "--confirm", "true"])));
server.tool("class_delete", "Permanently delete a remote Quizlet class owned by the authenticated account using the saved session. Requires confirm: true.", { classId: z.number().int().positive(), confirm: z.literal(true) }, async ({ classId }) => respond(await runCli(["classes", "remote-delete", "--class-id", String(classId), "--confirm", "true"])));
server.tool("study_start", "Start a local study session from cards fetched directly from a Quizlet set. It never creates a separate local set. When the current card has an image, the response includes an MCP image block.", { setId: z.number().int().positive(), mode: z.enum(["flashcards", "recall", "multiple-choice"]).default("flashcards"), shuffle: z.boolean().default(false) }, async ({ setId, mode, shuffle }) => respondStudy(await runCli(["study", "remote-start", "--set-id", String(setId), "--mode", mode, "--shuffle", String(shuffle)])));
server.tool("study_answer", "Record whether the current card was answered correctly, advance, and include the next card image when available.", { sessionId: z.string().uuid(), correct: z.boolean() }, async ({ sessionId, correct }) => respondStudy(await runCli(["study", "answer", "--session-id", sessionId, "--correct", String(correct)])));
server.tool("study_status", "Get the current study state and include the current card image when available.", { sessionId: z.string().uuid() }, async ({ sessionId }) => respondStudy(await runCli(["study", "status", "--session-id", sessionId])));
server.tool("remote_request", "Send an authorized same-origin Quizlet request through the saved authenticated API session. Non-GET requests require confirmation.", {
  path: z.string().regex(/^\//), method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"), body: z.record(z.unknown()).optional(), confirm: z.boolean().optional()
}, async ({ path, method, body, confirm }) => {
  if (method !== "GET" && confirm !== true) throw new Error("Remote mutations require confirm: true.");
  return respond(await runCli(["remote", "request", "--path", path, "--method", method, ...optional("--body", body === undefined ? undefined : JSON.stringify(body)), ...(method === "GET" ? [] : ["--confirm", "true"])]));
});

await server.connect(new StdioServerTransport());

function optional(flag, value) { return value === undefined ? [] : [flag, value]; }
function respond(value) { return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] }; }
const studyImageCache = new Map();
async function respondStudy(value) {
  const images = value.currentCard?.images || [];
  const { cards, ...summary } = value;
  const imageUrls = images.map((image) => image.url).filter(Boolean);
  const content = [{ type: "text", text: JSON.stringify({ ...summary, currentCardImageUrls: imageUrls }, null, 2) }];
  if (imageUrls.length) content.push({ type: "text", text: imageUrls.map((url, index) => `Current card image ${index + 1}: ${url}`).join("\n") });
  for (const image of images) {
    const block = await getStudyImage(image.url);
    if (block) content.push(block);
  }
  return { content };
}

async function getStudyImage(url) {
  if (!url?.startsWith("https://")) return null;
  if (!studyImageCache.has(url)) studyImageCache.set(url, downloadStudyImage(url));
  return studyImageCache.get(url);
}

async function downloadStudyImage(url) {
  try {
    const response = await fetch(url, { headers: { Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*" }, signal: AbortSignal.timeout(15_000) });
    const mimeType = response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase();
    if (!response.ok || !mimeType?.startsWith("image/")) return null;
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length === 0 || data.length > 8 * 1024 * 1024) return null;
    return { type: "image", data: data.toString("base64"), mimeType };
  } catch { return null; }
}

function formatCard(card) {
  const word = formatContent(card.term, card.termRichText);
  const meaning = formatContent(card.definition, card.definitionRichText);
  if (!word?.text || !meaning?.text) throw new Error("Each card requires term/definition text or rich-text segments for both sides.");
  return { term: word.text, definition: meaning.text, ...(word.richText === undefined ? {} : { wordRichText: word.richText }), ...(meaning.richText === undefined ? {} : { definitionRichText: meaning.richText }), rank: card.rank };
}

function formatContent(text, segments) {
  if (!segments) return text === undefined ? undefined : { text };
  return {
    text: segments.map((segment) => segment.text).join(""),
    richText: { type: "doc", content: [{ type: "paragraph", content: segments.map((segment) => ({ type: "text", text: segment.text, ...(marksFor(segment).length ? { marks: marksFor(segment) } : {}) })) }] }
  };
}

function marksFor(segment) {
  return [
    ...(segment.bold ? [{ type: "b" }] : []), ...(segment.italic ? [{ type: "i" }] : []), ...(segment.underline ? [{ type: "u" }] : []),
    ...(segment.highlight ? [{ type: "span", attrs: { class: { yellow: "bgY", blue: "bgB", purple: "bgP" }[segment.highlight] } }] : [])
  ];
}

function runCli(argumentsList) {
  const localCli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../quizlet-cli/src/index.js");
  const cliPath = process.env.QUIZLET_CLI_PATH || localCli;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...argumentsList], { env: process.env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(stderr.trim() || `Quizlet CLI exited with code ${code}`));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`Invalid CLI response: ${stdout}`)); }
    });
  });
}
