import { z } from "zod";
import { confirmSchema, defineTool, jsonResult, positiveId, READ, WRITE, WRITE_IDEMPOTENT } from "./util.js";

const sideSchema = z
  .enum(["term", "definition"])
  .describe("Which side of the card: 'term' (word side) or 'definition'.");

export function registerImageTools(server, { client }) {
  defineTool(
    server,
    {
      name: "image_upload",
      title: "Upload image to Quizlet",
      description:
        "Upload a local PNG, JPEG, WebP or GIF image (max 10 MB, validated by file contents) to Quizlet and return its image record (including the code needed to attach it). Requires confirm: true.",
      inputSchema: {
        path: z.string().min(1).describe("Local path to an image file."),
        confirm: confirmSchema,
      },
      annotations: WRITE,
      meta: { tags: ["images", "actions"] },
    },
    async ({ path }) => jsonResult(await client.uploadImageFromFile(path)),
  );

  defineTool(
    server,
    {
      name: "image_search",
      title: "Search Quizlet images",
      description:
        "Search Quizlet's built-in image library for a term. Returns image records with id, code, url and dimensions.",
      inputSchema: {
        query: z.string().min(1).describe("What the image should show."),
        perPage: z.number().int().min(1).max(50).optional().describe("Number of results (default 24)."),
      },
      annotations: READ,
      meta: { tags: ["images", "search"] },
    },
    async ({ query, perPage }) => jsonResult(await client.searchImages(query, perPage ? { perPage } : {})),
  );

  defineTool(
    server,
    {
      name: "image_upload_and_attach",
      title: "Upload and attach image to a card",
      description:
        "Upload a local image (PNG, JPEG, WebP or GIF; max 10 MB) to Quizlet and attach it to the term or definition side of a card, replacing any image already on that side. Requires confirm: true.",
      inputSchema: {
        setId: positiveId("Quizlet study set ID."),
        cardId: positiveId("Card ID (from cards_list)."),
        path: z.string().min(1).describe("Local path to an image file."),
        side: sideSchema.default("definition"),
        confirm: confirmSchema,
      },
      annotations: WRITE,
      meta: { tags: ["images", "cards", "actions"] },
    },
    async ({ setId, cardId, path, side }) =>
      jsonResult(await client.uploadAndAttachImage({ setId, cardId, imagePath: path, side })),
  );

  defineTool(
    server,
    {
      name: "image_remove",
      title: "Remove image from a card",
      description: "Remove the image from the term or definition side of a Quizlet card. Requires confirm: true.",
      inputSchema: {
        setId: positiveId("Quizlet study set ID."),
        cardId: positiveId("Card ID (from cards_list)."),
        side: sideSchema,
        confirm: confirmSchema,
      },
      annotations: WRITE_IDEMPOTENT,
      meta: { tags: ["images", "cards", "actions"] },
    },
    async ({ setId, cardId, side }) => jsonResult(await client.removeImage(setId, cardId, side)),
  );
}
