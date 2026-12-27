import { z } from "zod";
import { ErrorCode, QuizletError, toToolResult } from "../errors.js";
import { formatContent } from "../quizlet/richtext.js";

export const confirmSchema = z
  .literal(true)
  .describe("Must be true. Confirms this action changes your Quizlet account or local session.");

export const READ = Object.freeze({ readOnlyHint: true, openWorldHint: true });
export const LOCAL_READ = Object.freeze({ readOnlyHint: true, openWorldHint: false });
export const WRITE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
});
export const WRITE_IDEMPOTENT = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});
export const WRITE_DESTRUCTIVE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
});
export const WRITE_DESTRUCTIVE_IDEMPOTENT = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
});
export const LOCAL_WRITE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

/** @param {unknown} value */
export function jsonResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/**
 * Register a tool via McpServer.registerTool with uniform error wrapping.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{ name: string, title: string, description: string, inputSchema?: any, outputSchema?: any, annotations?: Record<string, boolean>, meta?: Record<string, unknown> }} config
 * @param {(args: any, extra: any) => Promise<any>} handler
 */
export function defineTool(
  server,
  { name, title, description, inputSchema = {}, outputSchema, annotations, meta },
  handler,
) {
  const config = {
    title,
    description,
    inputSchema,
    annotations: annotations ?? {},
    ...(outputSchema ? { outputSchema } : {}),
    ...(meta ? { _meta: meta } : {}),
  };
  return server.registerTool(name, config, async (args, extra) => {
    try {
      return await handler(args ?? {}, extra);
    } catch (error) {
      return toToolResult(error);
    }
  });
}

export const highlightSchema = z.enum(["yellow", "blue", "purple"]);

export const richTextSchema = z
  .array(
    z.object({
      text: z.string().min(1).max(4000),
      bold: z.boolean().optional(),
      italic: z.boolean().optional(),
      underline: z.boolean().optional(),
      highlight: highlightSchema.optional(),
    }),
  )
  .min(1)
  .max(200)
  .describe("Formatted segments: bold, italic, underline, highlight (yellow/blue/purple).");

export const cardInputSchema = z
  .object({
    term: z.string().min(1).max(4000).optional(),
    definition: z.string().min(1).max(4000).optional(),
    termRichText: richTextSchema.optional(),
    definitionRichText: richTextSchema.optional(),
    rank: z.number().int().nonnegative().optional(),
  })
  .refine((card) => card.term !== undefined || card.termRichText !== undefined, {
    message: "term or termRichText is required",
  })
  .refine((card) => card.definition !== undefined || card.definitionRichText !== undefined, {
    message: "definition or definitionRichText is required",
  });

/** @param {{ term?: string, definition?: string, termRichText?: any[], definitionRichText?: any[], rank?: number }} card */
export function prepareCard(card) {
  const word = formatContent(card.term, card.termRichText);
  const meaning = formatContent(card.definition, card.definitionRichText);
  if (!word?.text || !meaning?.text) {
    throw new QuizletError("Each card requires term and definition text.", { code: ErrorCode.INVALID_ARGUMENT });
  }
  return {
    term: word.text,
    termRichText: word.richText ?? null,
    definition: meaning.text,
    definitionRichText: meaning.richText ?? null,
    ...(card.rank !== undefined ? { rank: card.rank } : {}),
  };
}

/** @param {string} label */
export function positiveId(label) {
  return z.number().int().positive().describe(label);
}
