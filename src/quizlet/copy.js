import { ErrorCode, QuizletError } from "../errors.js";
import { endpoints } from "./endpoints.js";

/**
 * Client-side copy of a Quizlet set: Quizlet's server-side copy endpoint rejects copying your own
 * set, so read the set and its studiable items, create a new set, batch-save cloned cards,
 * and optionally publish. Deletes the new set if a later step fails.
 * @param {import("./client.js").QuizletClient} client
 * @param {string | number} setId
 * @param {{ title?: string, publication?: "draft" | "published", accessType?: number }} [options]
 */
export async function copySet(client, setId, { title, publication = "draft", accessType = 0 } = {}) {
  if (publication !== "draft" && publication !== "published") {
    throw new QuizletError('publication must be "draft" or "published".', { code: ErrorCode.INVALID_ARGUMENT });
  }
  const original = await client.getSet(setId);
  const items = await client.getStudiableItems(setId);
  if (publication === "published" && items.length < 2) {
    throw new QuizletError("Quizlet requires at least two cards before a set can be published.", {
      code: ErrorCode.INVALID_ARGUMENT,
    });
  }
  const newSet = await client.createSet({
    title: title || `${original.title} (copy)`,
    description: original.description,
    wordLang: original.wordLang,
    defLang: original.defLang,
    accessType,
  });
  try {
    if (items.length > 0) {
      const sorted = [...items].sort((a, b) => Number(a?.rank ?? 0) - Number(b?.rank ?? 0));
      const payload = sorted.map((item, index) => {
        const sides = Array.isArray(item.cardSides) ? structuredClone(item.cardSides) : [];
        return {
          studiableContainerId: newSet.id,
          studiableContainerType: 1,
          type: item.type ?? 2,
          rank: index,
          cardSides: sides.map((side) => ({
            ...side,
            sideId:
              side.sideId ??
              (String(side.label ?? "")
                .trim()
                .toLowerCase() === "definition"
                ? 1
                : 0),
            label: side.label || (Number(side.sideId) === 1 ? "definition" : "word"),
            media: Array.isArray(side.media) ? side.media : [],
            distractors: Array.isArray(side.distractors) ? side.distractors : [],
          })),
        };
      });
      await client.request(endpoints.studiableItemsSave, { method: "POST", body: { data: payload } });
    }
    const finalSet = publication === "published" ? await client.publishSet(newSet.id) : newSet;
    return { set: finalSet, sourceSetId: Number(setId) };
  } catch (error) {
    try {
      await client.deleteSet(newSet.id);
    } catch {
      // Best-effort rollback; surface the original failure.
    }
    throw error;
  }
}
