import { z } from "zod";
import { defineTool, jsonResult, LOCAL_READ, LOCAL_WRITE, positiveId } from "./util.js";

const sessionIdSchema = z.string().uuid().describe("Study session ID returned by study_start.");

export function registerStudyTools(server, { client, studyStore }) {
  defineTool(
    server,
    {
      name: "study_start",
      title: "Start Quizlet study session",
      description:
        "Start a local study session from cards fetched live from a Quizlet study set. Modes: flashcards (show term and definition), recall (grade a typed response against the definition), multiple-choice (four generated choices from the set's other definitions). Progress is stored locally only; nothing is written to Quizlet.",
      inputSchema: {
        setId: positiveId("Quizlet study set ID."),
        mode: z.enum(["flashcards", "recall", "multiple-choice"]).default("flashcards"),
        shuffle: z.boolean().default(false),
      },
      annotations: LOCAL_WRITE,
      meta: { tags: ["study"] },
    },
    async ({ setId, mode, shuffle }) => {
      const cards = await client.listCards(setId);
      return jsonResult(await studyStore.start({ setId, cards, mode, shuffle }));
    },
  );

  defineTool(
    server,
    {
      name: "study_answer",
      title: "Answer study card",
      description:
        "Record the answer for the current card and advance to the next one. Provide `correct` (boolean) when you have judged the answer, or `response` (string) to grade automatically against the definition (for multiple-choice you may pass the option letter, 1-based index, or option text). Returns the updated session state with the next card.",
      inputSchema: z
        .object({
          sessionId: sessionIdSchema,
          correct: z.boolean().optional(),
          response: z.string().max(4000).optional(),
        })
        .refine((args) => typeof args.correct === "boolean" || typeof args.response === "string", {
          message: "Provide either correct (boolean) or response (string).",
        }),
      annotations: LOCAL_WRITE,
      meta: { tags: ["study"] },
    },
    async ({ sessionId, correct, response }) => jsonResult(await studyStore.answer({ sessionId, correct, response })),
  );

  defineTool(
    server,
    {
      name: "study_status",
      title: "Get study session status",
      description:
        "Get the current state of a local study session, including progress counts and the current card (with multiple-choice options when applicable).",
      inputSchema: { sessionId: sessionIdSchema },
      annotations: LOCAL_READ,
      meta: { tags: ["study"] },
    },
    async ({ sessionId }) => jsonResult(await studyStore.status(sessionId)),
  );

  defineTool(
    server,
    {
      name: "study_end",
      title: "End study session",
      description: "End a local study session early. Progress recorded so far is kept in the local session file.",
      inputSchema: { sessionId: sessionIdSchema },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      meta: { tags: ["study"] },
    },
    async ({ sessionId }) => jsonResult(await studyStore.end(sessionId)),
  );
}
