import crypto from "node:crypto";
import { ErrorCode, QuizletError } from "./errors.js";
import { readJsonFile, writeJsonAtomic } from "./state.js";

export const STUDY_MODES = ["flashcards", "recall", "multiple-choice"];

const MAX_SESSIONS = 100;
const COMPLETED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Fisher-Yates shuffle on a copy.
 * @template T
 * @param {T[]} array
 * @param {() => number} [rng]
 * @returns {T[]}
 */
export function shuffle(array, rng = Math.random) {
  const copy = Array.from(array);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.min(i, Math.max(0, Math.floor(rng() * (i + 1))));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/** @param {unknown} value */
export function normalizeAnswer(value) {
  return String(value ?? "")
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Build multiple-choice options for the card at `index`.
 * @param {{ definition?: unknown }[]} cards
 * @param {number} index
 * @param {number} [count]
 * @param {() => number} [rng]
 */
export function generateChoices(cards, index, count = 4, rng = Math.random) {
  const correct = String(cards[index]?.definition ?? "");
  const seen = new Set([normalizeAnswer(correct)]);
  const pool = [];
  for (const card of cards) {
    const key = normalizeAnswer(card?.definition);
    if (seen.has(key)) continue;
    seen.add(key);
    pool.push(String(card?.definition ?? ""));
  }
  const distractors = shuffle(pool, rng).slice(0, Math.max(0, count - 1));
  const choices = shuffle([correct, ...distractors], rng);
  return { choices, correctIndex: choices.indexOf(correct) };
}

/**
 * @param {{ card: { term?: string, definition?: string }, response: unknown, mode?: string, choices?: string[] | null, correctIndex?: number | null }} input
 */
export function gradeResponse({ card, response, mode = "flashcards", choices = null, correctIndex = null }) {
  if (typeof response !== "string") return false;
  const trimmed = response.trim();
  if (!trimmed) return false;
  const expectedText = (options) =>
    Array.isArray(options) && Number.isInteger(correctIndex) && correctIndex >= 0 && correctIndex < options.length
      ? options[correctIndex]
      : (card?.definition ?? "");
  if (mode === "multiple-choice") {
    const options = Array.isArray(choices) ? choices : [];
    if (/^[A-Za-z]$/.test(trimmed)) {
      const index = trimmed.toUpperCase().charCodeAt(0) - 65;
      if (index >= 0 && index < options.length) return index === correctIndex;
      return normalizeAnswer(trimmed) === normalizeAnswer(expectedText(options));
    }
    if (/^\d+$/.test(trimmed)) {
      const index = Number.parseInt(trimmed, 10) - 1;
      if (index >= 0 && index < options.length) return index === correctIndex;
      return normalizeAnswer(trimmed) === normalizeAnswer(expectedText(options));
    }
    return normalizeAnswer(trimmed) === normalizeAnswer(expectedText(options));
  }
  return normalizeAnswer(trimmed) === normalizeAnswer(card?.definition);
}

/**
 * @param {any} session
 */
export function statusView(session) {
  const total = session.cards.length;
  const position = Math.min(session.position, total);
  const completed = Boolean(session.completedAt);
  const current = completed ? null : session.cards[position];
  /** @type {any} */
  let currentCard = null;
  if (current) {
    currentCard = {
      id: current.id,
      term: current.term,
      definition: current.definition,
      termImageUrl: current.termImageUrl,
      definitionImageUrl: current.definitionImageUrl,
      images: current.images,
    };
    if (session.mode === "multiple-choice") {
      const entry = Array.isArray(session.choices) ? session.choices[position] : null;
      currentCard.choices = Array.isArray(entry?.choices) ? entry.choices : [current.definition];
    }
  }
  return {
    id: session.id,
    setId: session.setId,
    mode: session.mode,
    total,
    position,
    correct: session.answers.filter((answer) => answer.correct).length,
    answered: session.answers.length,
    completed,
    startedAt: session.startedAt,
    completedAt: session.completedAt ?? null,
    currentCard,
  };
}

export class StudyStore {
  /** @param {string} filePath */
  constructor(filePath) {
    this.filePath = filePath;
    /** @type {Promise<unknown>} */
    this.queue = Promise.resolve();
  }

  /**
   * @param {{ setId: string | number, cards: any[], mode?: string, shuffle?: boolean, rng?: () => number }} options
   */
  start(options) {
    const { setId, cards, mode = "flashcards", shuffle: shouldShuffle = false, rng = Math.random } = options ?? {};
    return this.#exclusive(async () => {
      if (!STUDY_MODES.includes(mode)) {
        throw new QuizletError(`Unsupported study mode: ${String(mode)}.`, { code: ErrorCode.INVALID_ARGUMENT });
      }
      if (!Array.isArray(cards) || cards.length === 0) {
        throw new QuizletError("Cannot study an empty set.", { code: ErrorCode.INVALID_ARGUMENT });
      }
      const normalized = cards.map((card) => ({
        id: String(card.id),
        term: card.term ?? "",
        definition: card.definition ?? "",
        termImageUrl: card.termImageUrl ?? null,
        definitionImageUrl: card.definitionImageUrl ?? null,
        images: Array.isArray(card.images) ? card.images : [],
      }));
      const ordered = shouldShuffle ? shuffle(normalized, rng) : normalized;
      const choices =
        mode === "multiple-choice" ? ordered.map((_, index) => generateChoices(ordered, index, 4, rng)) : null;
      const session = {
        id: crypto.randomUUID(),
        setId: String(setId),
        mode,
        cards: ordered,
        position: 0,
        answers: [],
        choices,
        startedAt: new Date().toISOString(),
        completedAt: null,
      };
      const store = await this.#load();
      const now = Date.now();
      const kept = store.sessions.filter((item) => {
        if (!item.completedAt) return true;
        const completedMs = Date.parse(item.completedAt);
        return Number.isFinite(completedMs) && now - completedMs <= COMPLETED_RETENTION_MS;
      });
      kept.push(session);
      while (kept.length > MAX_SESSIONS) {
        let oldestIndex = -1;
        let oldestTime = Infinity;
        for (let i = 0; i < kept.length; i += 1) {
          if (!kept[i].completedAt) continue;
          const time = Date.parse(kept[i].completedAt) || 0;
          if (time < oldestTime) {
            oldestTime = time;
            oldestIndex = i;
          }
        }
        kept.splice(oldestIndex === -1 ? 0 : oldestIndex, 1);
      }
      store.sessions = kept;
      await writeJsonAtomic(this.filePath, store);
      return statusView(session);
    });
  }

  /** @param {string} sessionId */
  async status(sessionId) {
    const store = await this.#load();
    return statusView(this.#find(store, sessionId));
  }

  /** @param {{ sessionId: string, correct?: boolean, response?: string, rng?: () => number }} options */
  answer(options) {
    const { sessionId, correct, response } = options ?? {};
    return this.#mutate(sessionId, (session) => {
      if (session.completedAt) {
        throw new QuizletError("This study session is already complete.", { code: ErrorCode.INVALID_ARGUMENT });
      }
      const position = session.position;
      const card = session.cards[position];
      let isCorrect;
      if (typeof correct === "boolean") {
        isCorrect = correct;
      } else if (typeof response === "string") {
        const entry = session.mode === "multiple-choice" ? session.choices?.[position] : null;
        isCorrect = gradeResponse({
          card,
          response,
          mode: session.mode,
          choices: entry?.choices ?? null,
          correctIndex: entry?.correctIndex ?? null,
        });
      } else {
        throw new QuizletError("Provide either a boolean `correct` or a string `response`.", {
          code: ErrorCode.INVALID_ARGUMENT,
        });
      }
      const answeredAt = new Date().toISOString();
      session.answers.push({
        cardIndex: position,
        correct: isCorrect,
        ...(response !== undefined ? { response } : {}),
        answeredAt,
      });
      session.position = position + 1;
      if (session.position >= session.cards.length) session.completedAt = answeredAt;
      return true;
    });
  }

  /** @param {string} sessionId */
  end(sessionId) {
    return this.#mutate(sessionId, (session) => {
      if (session.completedAt) return false;
      session.completedAt = new Date().toISOString();
      return true;
    });
  }

  /** @param {string} sessionId @param {(session: any) => boolean | Promise<boolean>} mutate */
  #mutate(sessionId, mutate) {
    return this.#exclusive(async () => {
      const store = await this.#load();
      const session = this.#find(store, sessionId);
      if ((await mutate(session)) !== false) await writeJsonAtomic(this.filePath, store);
      return statusView(session);
    });
  }

  /** @param {(session: any) => any} fn */
  #exclusive(fn) {
    const run = () => fn();
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  async #load() {
    const raw = await readJsonFile(this.filePath, null);
    const sessions = Array.isArray(raw?.sessions)
      ? raw.sessions.filter((item) => Boolean(item) && typeof item === "object")
      : [];
    return { v: 1, sessions };
  }

  /** @param {{ sessions: any[] }} store @param {string} sessionId */
  #find(store, sessionId) {
    const session = store.sessions.find((item) => item.id === sessionId);
    if (!session) {
      throw new QuizletError(`Study session ${sessionId} was not found.`, { code: ErrorCode.NOT_FOUND });
    }
    return session;
  }
}
