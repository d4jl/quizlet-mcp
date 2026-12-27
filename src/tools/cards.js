import { z } from "zod";
import { ErrorCode, QuizletError } from "../errors.js";
import { formatContent } from "../quizlet/richtext.js";
import {
  cardInputSchema,
  confirmSchema,
  defineTool,
  jsonResult,
  positiveId,
  prepareCard,
  READ,
  richTextSchema,
  WRITE,
  WRITE_DESTRUCTIVE_IDEMPOTENT,
  WRITE_IDEMPOTENT,
} from "./util.js";

export function registerCardTools(server, { client }) {
  defineTool(
    server,
    {
      name: "cards_list",
      title: "List Quizlet cards",
      description:
        "List the cards in a Quizlet study set. Each card includes its term, definition, rich text (when formatted), and images from both the term and definition sides.",
      inputSchema: { setId: positiveId("Quizlet study set ID.") },
      annotations: READ,
      meta: { tags: ["cards"] },
    },
    async ({ setId }) => jsonResult(await client.listCards(setId)),
  );

  defineTool(
    server,
    {
      name: "cards_add",
      title: "Add Quizlet cards",
      description:
        "Add one or more cards to an existing Quizlet study set in a single batch request. Use termRichText/definitionRichText for bold, italic, underline and highlights (yellow/blue/purple); pass plain term/definition for unformatted text. Requires confirm: true.",
      inputSchema: {
        setId: positiveId("Quizlet study set ID."),
        cards: z.array(cardInputSchema).min(1).max(500),
        confirm: confirmSchema,
      },
      annotations: WRITE,
      meta: { tags: ["cards", "actions"] },
    },
    async ({ setId, cards }) => {
      const added = await client.addCards(setId, cards.map(prepareCard));
      return jsonResult({ added: added.length, cards: added });
    },
  );

  defineTool(
    server,
    {
      name: "card_add",
      title: "Add a Quizlet card",
      description:
        "Add a single card to a Quizlet study set. Use termRichText/definitionRichText for formatting. Requires confirm: true.",
      inputSchema: {
        setId: positiveId("Quizlet study set ID."),
        term: z.string().min(1).max(4000).optional(),
        definition: z.string().min(1).max(4000).optional(),
        termRichText: richTextSchema.optional(),
        definitionRichText: richTextSchema.optional(),
        rank: z.number().int().nonnegative().optional(),
        confirm: confirmSchema,
      },
      annotations: WRITE,
      meta: { tags: ["cards", "actions"] },
    },
    async ({ setId, ...card }) => {
      const [created] = await client.addCards(setId, [prepareCard(card)]);
      return jsonResult(created);
    },
  );

  defineTool(
    server,
    {
      name: "card_update",
      title: "Update a Quizlet card",
      description:
        "Update a card's term, definition, rich text or rank. Passing plain term/definition replaces any existing rich-text formatting on that side; pass termRichText/definitionRichText to keep formatting. cardId is the id returned by cards_list. Requires confirm: true.",
      inputSchema: z
        .object({
          setId: positiveId("Quizlet study set ID."),
          cardId: positiveId("Card ID (from cards_list)."),
          term: z.string().min(1).optional(),
          definition: z.string().min(1).optional(),
          termRichText: richTextSchema.optional(),
          definitionRichText: richTextSchema.optional(),
          rank: z.number().int().nonnegative().optional(),
          confirm: confirmSchema,
        })
        .refine(
          (args) =>
            args.term !== undefined ||
            args.definition !== undefined ||
            args.termRichText !== undefined ||
            args.definitionRichText !== undefined ||
            args.rank !== undefined,
          { message: "Provide at least one field to update." },
        ),
      annotations: WRITE_IDEMPOTENT,
      meta: { tags: ["cards", "actions"] },
    },
    async ({ setId, cardId, term, definition, termRichText, definitionRichText, rank }) => {
      const patch = {};
      if (term !== undefined || termRichText !== undefined) {
        const word = formatContent(term, termRichText);
        if (!word?.text)
          throw new QuizletError("term or termRichText must include text.", { code: ErrorCode.INVALID_ARGUMENT });
        patch.term = word.text;
        patch.termRichText = word.richText ?? null;
      }
      if (definition !== undefined || definitionRichText !== undefined) {
        const meaning = formatContent(definition, definitionRichText);
        if (!meaning?.text)
          throw new QuizletError("definition or definitionRichText must include text.", {
            code: ErrorCode.INVALID_ARGUMENT,
          });
        patch.definition = meaning.text;
        patch.definitionRichText = meaning.richText ?? null;
      }
      if (rank !== undefined) patch.rank = rank;
      return jsonResult(await client.updateCard(setId, cardId, patch));
    },
  );

  defineTool(
    server,
    {
      name: "card_delete",
      title: "Delete a Quizlet card",
      description: "Delete a card from a Quizlet study set. This cannot be undone. Requires confirm: true.",
      inputSchema: {
        setId: positiveId("Quizlet study set ID."),
        cardId: positiveId("Card ID (from cards_list)."),
        confirm: confirmSchema,
      },
      annotations: WRITE_DESTRUCTIVE_IDEMPOTENT,
      meta: { tags: ["cards", "actions"] },
    },
    async ({ setId, cardId }) => jsonResult(await client.deleteCard(setId, cardId)),
  );
}
