import { ErrorCode, QuizletError } from "../errors.js";

/** @type {Record<string, string>} */
const HIGHLIGHT_CLASSES = Object.freeze({ yellow: "bgY", blue: "bgB", purple: "bgP" });

/** @type {Record<string, string>} */
const CLASS_HIGHLIGHTS = Object.freeze({ bgY: "yellow", bgB: "blue", bgP: "purple" });

/**
 * Convert a model-facing rich-text segment into Quizlet rich-text marks.
 * @param {{ text?: string, bold?: boolean, italic?: boolean, underline?: boolean, highlight?: string } | null | undefined} segment
 * @returns {Array<Record<string, unknown>>}
 */
export function marksFor(segment) {
  /** @type {Array<Record<string, unknown>>} */
  const marks = [];
  if (!segment || typeof segment !== "object") return marks;
  if (segment.bold) marks.push({ type: "b" });
  if (segment.italic) marks.push({ type: "i" });
  if (segment.underline) marks.push({ type: "u" });
  if (typeof segment.highlight === "string" && Object.hasOwn(HIGHLIGHT_CLASSES, segment.highlight)) {
    marks.push({ type: "span", attrs: { class: HIGHLIGHT_CLASSES[segment.highlight] } });
  }
  return marks;
}

/**
 * Convert model-facing rich-text segments into a Quizlet rich-text document.
 * @param {Array<{ text: string, bold?: boolean, italic?: boolean, underline?: boolean, highlight?: string }>} segments
 * @returns {{ type: "doc", content: Array<{ type: "paragraph", content: Array<Record<string, unknown>> }> }}
 */
export function segmentsToDoc(segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new QuizletError("Rich text must be a non-empty array of text segments.", {
      code: ErrorCode.INVALID_ARGUMENT,
    });
  }
  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: segments.map((segment) => {
          const marks = marksFor(segment);
          return {
            type: "text",
            text: segment?.text ?? "",
            ...(marks.length ? { marks } : {}),
          };
        }),
      },
    ],
  };
}

/**
 * Convert a single Quizlet text node into a model-facing segment, or null when it has no text.
 * @param {any} node
 * @returns {{ text: string, bold?: boolean, italic?: boolean, underline?: boolean, highlight?: string } | null}
 */
function segmentFromTextNode(node) {
  if (!node || typeof node !== "object" || typeof node.text !== "string" || node.text.length === 0) return null;
  /** @type {{ text: string, bold?: boolean, italic?: boolean, underline?: boolean, highlight?: string }} */
  const segment = { text: node.text };
  if (Array.isArray(node.marks)) {
    for (const mark of node.marks) {
      const type = mark?.type;
      if (type === "b") segment.bold = true;
      else if (type === "i") segment.italic = true;
      else if (type === "u") segment.underline = true;
      else if (type === "span") {
        const highlightClass = mark?.attrs?.class;
        if (typeof highlightClass === "string" && Object.hasOwn(CLASS_HIGHLIGHTS, highlightClass)) {
          segment.highlight = CLASS_HIGHLIGHTS[highlightClass];
        }
      }
    }
  }
  return segment;
}

/**
 * Convert a Quizlet rich-text document into model-facing segments.
 * Paragraphs are joined with newline segments; non-text nodes are skipped.
 * @param {any} doc
 * @returns {Array<{ text: string, bold?: boolean, italic?: boolean, underline?: boolean, highlight?: string }> | null}
 */
export function docToSegments(doc) {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.content)) return null;
  /** @type {Array<Array<{ text: string, bold?: boolean, italic?: boolean, underline?: boolean, highlight?: string }>>} */
  const paragraphSegments = [];
  for (const node of doc.content) {
    if (!node || typeof node !== "object") continue;
    /** @type {any[]} */
    let textNodes;
    if (node.type === "text") textNodes = [node];
    else if (Array.isArray(node.content)) textNodes = node.content.filter((child) => child?.type === "text");
    else continue; // Skip non-text top-level nodes (images, embeds, ...).
    /** @type {Array<{ text: string, bold?: boolean, italic?: boolean, underline?: boolean, highlight?: string }>} */
    const segments = [];
    for (const textNode of textNodes) {
      const segment = segmentFromTextNode(textNode);
      if (segment) segments.push(segment);
    }
    paragraphSegments.push(segments);
  }
  /** @type {Array<{ text: string, bold?: boolean, italic?: boolean, underline?: boolean, highlight?: string }>} */
  const result = [];
  paragraphSegments.forEach((segments, index) => {
    if (index > 0) result.push({ text: "\n" });
    result.push(...segments);
  });
  return result.length > 0 ? result : null;
}

/**
 * Normalise optional plain text + rich-text segments the way the tools accept them.
 * When segments are given they win, and the plain `text` is derived from them.
 * @param {string | undefined} text
 * @param {Array<{ text: string, bold?: boolean, italic?: boolean, underline?: boolean, highlight?: string }> | undefined | null} segments
 * @returns {{ text: string, richText?: any } | undefined}
 */
export function formatContent(text, segments) {
  if (segments !== undefined && segments !== null) {
    const richText = segmentsToDoc(segments);
    const paragraph = richText.content[0];
    return { text: paragraph.content.map((node) => String(node.text ?? "")).join(""), richText };
  }
  if (text === undefined) return undefined;
  return { text };
}
