import { z } from "zod";
import { ErrorCode, QuizletError } from "../errors.js";
import {
  cardInputSchema,
  confirmSchema,
  defineTool,
  jsonResult,
  positiveId,
  prepareCard,
  READ,
  WRITE,
  WRITE_DESTRUCTIVE_IDEMPOTENT,
  WRITE_IDEMPOTENT,
} from "./util.js";

const accessTypeSchema = z
  .union([z.literal(0), z.literal(1), z.literal(2)])
  .describe("Visibility: 0 = Just me, 1 = people with a password / legacy class access, 2 = Everyone (public).");

export function registerSetTools(server, { client }) {
  defineTool(
    server,
    {
      name: "sets_list",
      title: "List Quizlet sets",
      description: "List the study sets in the signed-in user's Quizlet library.",
      inputSchema: {},
      annotations: READ,
      meta: { tags: ["sets"] },
    },
    async () => jsonResult(await client.listSets()),
  );

  defineTool(
    server,
    {
      name: "sets_search",
      title: "Search Quizlet sets",
      description:
        "Search public Quizlet study sets by keyword (best effort; relies on Quizlet's web search API, which may change). Returns a list of matching sets.",
      inputSchema: {
        query: z.string().min(1).describe("Search keywords."),
        page: z.number().int().positive().optional().describe("Page number (default 1)."),
        perPage: z.number().int().min(1).max(50).optional().describe("Results per page (default 20)."),
      },
      annotations: READ,
      meta: { tags: ["sets", "search"] },
    },
    async ({ query, page, perPage }) => jsonResult(await client.searchSets({ query, page, perPage })),
  );

  defineTool(
    server,
    {
      name: "set_get",
      title: "Get Quizlet set",
      description:
        "Get a study set's details. Set includeCards to true to also return its cards (term/definition, rich text, both-side images).",
      inputSchema: {
        setId: positiveId("Quizlet study set ID."),
        includeCards: z.boolean().optional().describe("Also fetch and include the set's cards (default false)."),
      },
      annotations: READ,
      meta: { tags: ["sets"] },
    },
    async ({ setId, includeCards }) => {
      const set = await client.getSet(setId);
      if (!includeCards) return jsonResult(set);
      const cards = await client.listCards(setId);
      return jsonResult({ ...set, cards });
    },
  );

  defineTool(
    server,
    {
      name: "set_create",
      title: "Create Quizlet set",
      description:
        "Create an empty Quizlet study set as a draft. Requires confirm: true. Quizlet requires at least two cards before a set can be published, so use set_create_with_cards with publication 'published' to create and publish in one step. Visibility defaults to accessType 2 (Everyone); pass accessType 0 for Just me.",
      inputSchema: {
        title: z.string().min(1).max(300),
        description: z.string().max(5000).optional(),
        wordLang: z.string().min(2).max(12).default("en"),
        defLang: z.string().min(2).max(12).default("en"),
        publication: z.enum(["draft", "published"]).default("draft"),
        accessType: accessTypeSchema.optional(),
        confirm: confirmSchema,
      },
      annotations: WRITE,
      meta: { tags: ["sets", "actions"] },
    },
    async ({ title, description = "", wordLang, defLang, publication, accessType }) => {
      if (publication === "published") {
        throw new QuizletError(
          "Publishing requires at least two cards. Use set_create_with_cards with publication 'published'.",
          {
            code: ErrorCode.INVALID_ARGUMENT,
          },
        );
      }
      const set = await client.createSet({
        title,
        description,
        wordLang,
        defLang,
        ...(accessType !== undefined ? { accessType } : {}),
      });
      return jsonResult(set);
    },
  );

  defineTool(
    server,
    {
      name: "set_create_with_cards",
      title: "Create Quizlet set with cards",
      description:
        "Create a Quizlet study set and all of its cards in one call; the cards are saved in a single batch request. Cards may use termRichText/definitionRichText (bold, italic, underline, highlight yellow/blue/purple). Set publication to 'published' to publish immediately (requires at least two cards); draft otherwise. Visibility defaults to accessType 2 (Everyone); pass accessType 0 for Just me. Requires confirm: true.",
      inputSchema: {
        title: z.string().min(1).max(300),
        description: z.string().max(5000).optional(),
        wordLang: z.string().min(2).max(12).default("en"),
        defLang: z.string().min(2).max(12).default("en"),
        publication: z.enum(["draft", "published"]).default("draft"),
        accessType: accessTypeSchema.optional(),
        cards: z.array(cardInputSchema).min(1).max(500),
        confirm: confirmSchema,
      },
      annotations: WRITE,
      meta: { tags: ["sets", "actions"] },
    },
    async ({ title, description = "", wordLang, defLang, publication, accessType, cards }) =>
      jsonResult(
        await client.createSetWithCards({
          title,
          description,
          wordLang,
          defLang,
          publication,
          ...(accessType !== undefined ? { accessType } : {}),
          cards: cards.map(prepareCard),
        }),
      ),
  );

  defineTool(
    server,
    {
      name: "set_update",
      title: "Update Quizlet set",
      description:
        "Update a Quizlet study set's title, description, word/definition languages, or visibility (accessType: 0 = Just me, 1 = password/class legacy, 2 = Everyone). Requires confirm: true.",
      inputSchema: z
        .object({
          setId: positiveId("Quizlet study set ID."),
          title: z.string().min(1).max(300).optional(),
          description: z.string().max(5000).optional(),
          wordLang: z.string().min(2).max(12).optional(),
          defLang: z.string().min(2).max(12).optional(),
          accessType: accessTypeSchema.optional(),
          confirm: confirmSchema,
        })
        .refine(
          (args) =>
            args.title !== undefined ||
            args.description !== undefined ||
            args.wordLang !== undefined ||
            args.defLang !== undefined ||
            args.accessType !== undefined,
          { message: "Provide at least one field to update." },
        ),
      annotations: WRITE_IDEMPOTENT,
      meta: { tags: ["sets", "actions"] },
    },
    async ({ setId, title, description, wordLang, defLang, accessType }) => {
      const fields = {};
      if (title !== undefined) fields.title = title;
      if (description !== undefined) fields.description = description;
      if (wordLang !== undefined) fields.wordLang = wordLang;
      if (defLang !== undefined) fields.defLang = defLang;
      if (accessType !== undefined) fields.accessType = accessType;
      return jsonResult(await client.updateSet(setId, fields));
    },
  );

  defineTool(
    server,
    {
      name: "set_publish",
      title: "Publish Quizlet set",
      description:
        "Publish a Quizlet draft set (sets its published timestamp so the set gets a normal public quizlet.com URL). Quizlet requires at least two cards. Requires confirm: true.",
      inputSchema: { setId: positiveId("Quizlet study set ID."), confirm: confirmSchema },
      annotations: WRITE_IDEMPOTENT,
      meta: { tags: ["sets", "actions"] },
    },
    async ({ setId }) => jsonResult(await client.publishSet(setId)),
  );

  defineTool(
    server,
    {
      name: "set_unpublish",
      title: "Hide Quizlet set (make private)",
      description:
        "Hide a Quizlet set by setting its visibility to 'Just me' (accessType 0). Quizlet's web API does not allow clearing the published timestamp, so this makes the set private rather than reverting it to a draft. Requires confirm: true.",
      inputSchema: { setId: positiveId("Quizlet study set ID."), confirm: confirmSchema },
      annotations: WRITE_IDEMPOTENT,
      meta: { tags: ["sets", "actions"] },
    },
    async ({ setId }) => jsonResult(await client.unpublishSet(setId)),
  );

  defineTool(
    server,
    {
      name: "set_delete",
      title: "Delete Quizlet set",
      description:
        "Permanently delete a Quizlet study set and all of its cards. This cannot be undone. Requires confirm: true.",
      inputSchema: { setId: positiveId("Quizlet study set ID."), confirm: confirmSchema },
      annotations: WRITE_DESTRUCTIVE_IDEMPOTENT,
      meta: { tags: ["sets", "actions"] },
    },
    async ({ setId }) => jsonResult(await client.deleteSet(setId)),
  );

  defineTool(
    server,
    {
      name: "set_copy",
      title: "Copy Quizlet set",
      description:
        "Copy a Quizlet study set (including its cards, rich text and images) into the signed-in user's account as a new private set. With publication 'published' the copy is published afterwards (requires at least two cards). Requires confirm: true.",
      inputSchema: {
        setId: positiveId("Quizlet study set ID to copy."),
        title: z.string().min(1).optional().describe("Title for the copy (default '<original title> (copy)')."),
        publication: z.enum(["draft", "published"]).default("draft"),
        confirm: confirmSchema,
      },
      annotations: WRITE,
      meta: { tags: ["sets", "actions"] },
    },
    async ({ setId, title, publication }) => jsonResult(await client.copySet(setId, { title, publication })),
  );
}
