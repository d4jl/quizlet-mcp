import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ErrorCode, QuizletError } from "../../src/errors.js";
import {
  STUDY_MODES,
  StudyStore,
  generateChoices,
  gradeResponse,
  normalizeAnswer,
  shuffle,
  statusView,
} from "../../src/study.js";

const CARDS = [
  { id: 1, term: "Cell", definition: "Basic unit of life" },
  { id: 2, term: "Atom", definition: "Smallest unit of matter" },
  { id: 3, term: "Tissue", definition: "Group of similar cells" },
  { id: 4, term: "Organ", definition: "Group of tissues working together" },
  { id: 5, term: "Molecule", definition: "Group of bonded atoms" },
];

function seededRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function tempStudyFile(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quizlet-study-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, "study-sessions.json");
}

async function readStoreFile(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function readStoredSession(file, sessionId) {
  const raw = await readStoreFile(file);
  return raw.sessions.find((session) => session.id === sessionId);
}

function isNotFound(error) {
  return error instanceof QuizletError && error.code === ErrorCode.NOT_FOUND;
}

function assertQuizletError(error, code, pattern) {
  assert.ok(error instanceof QuizletError, `expected QuizletError, got ${error?.name}`);
  assert.equal(error.name, "QuizletError");
  assert.equal(error.code, code);
  if (pattern) assert.match(error.message, pattern);
  return true;
}

test("STUDY_MODES lists the supported local study modes", () => {
  assert.deepEqual(STUDY_MODES, ["flashcards", "recall", "multiple-choice"]);
});

test("shuffle returns a new permutation and is deterministic for a fixed rng", () => {
  const input = [1, 2, 3, 4, 5];
  const result = shuffle(input, seededRng(123));
  assert.notEqual(result, input);
  assert.deepEqual(input, [1, 2, 3, 4, 5]);
  assert.deepEqual(
    [...result].sort((a, b) => a - b),
    input,
  );
  assert.deepEqual(shuffle(input, seededRng(123)), result);

  // rng() === 0 always swaps the current last element with index 0.
  assert.deepEqual(
    shuffle([1, 2, 3, 4], () => 0),
    [2, 3, 4, 1],
  );
  // rng() === 0.5 picks floor(0.5 * (i + 1)).
  assert.deepEqual(
    shuffle([1, 2, 3, 4], () => 0.5),
    [1, 4, 2, 3],
  );
  // Boundary rng values stay in range; singletons and empty arrays are copies.
  const high = shuffle([1, 2, 3, 4, 5], () => 0.999999999);
  assert.deepEqual(
    [...high].sort((a, b) => a - b),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(shuffle([9]), [9]);
  assert.deepEqual(shuffle([]), []);
});

test("normalizeAnswer lowercases, normalizes NFKC, strips punctuation and collapses whitespace", () => {
  assert.equal(normalizeAnswer("  Héllo,   WORLD!! "), "héllo world");
  assert.equal(normalizeAnswer("ＡＢＣ１２３"), "abc123");
  assert.equal(normalizeAnswer("co-op; don't"), "co op don t");
  assert.equal(normalizeAnswer("ﬁle"), "file");
  assert.equal(normalizeAnswer("line\nbreak\t tab"), "line break tab");
  assert.equal(normalizeAnswer(null), "");
  assert.equal(normalizeAnswer(undefined), "");
  assert.equal(normalizeAnswer("  !!!  "), "");
  assert.equal(normalizeAnswer(42), "42");
});

test("generateChoices returns unique options with exactly one correct answer", () => {
  const { choices, correctIndex } = generateChoices(CARDS, 0, 4, seededRng(7));
  assert.equal(choices.length, 4);
  assert.equal(new Set(choices.map(normalizeAnswer)).size, 4);
  assert.equal(choices[correctIndex], "Basic unit of life");
  assert.ok(choices.includes("Basic unit of life"));
  assert.equal(choices.filter((choice) => normalizeAnswer(choice) === normalizeAnswer("Basic unit of life")).length, 1);
  assert.deepEqual(generateChoices(CARDS, 0, 4, seededRng(7)), { choices, correctIndex });

  // Duplicate normalized definitions never become distractors or duplicate the correct answer.
  const withDuplicates = [
    { definition: "Photosynthesis" },
    { definition: "photosynthesis!" },
    { definition: "Respiration" },
    { definition: "RESPIRATION?" },
    { definition: "Osmosis" },
  ];
  const deduped = generateChoices(withDuplicates, 0, 4, seededRng(3));
  assert.equal(deduped.choices.length, 3);
  assert.equal(deduped.choices[deduped.correctIndex], "Photosynthesis");
  assert.equal(new Set(deduped.choices.map(normalizeAnswer)).size, 3);

  // Single card or count of 1 gives only the correct option.
  assert.deepEqual(generateChoices([{ definition: "Only" }], 0), { choices: ["Only"], correctIndex: 0 });
  assert.deepEqual(generateChoices(CARDS, 2, 1, seededRng(5)), {
    choices: ["Group of similar cells"],
    correctIndex: 0,
  });

  // Not enough distractors returns fewer choices, still with the correct one.
  const short = generateChoices(CARDS.slice(0, 2), 1, 4, seededRng(11));
  assert.equal(short.choices.length, 2);
  assert.equal(short.choices[short.correctIndex], "Smallest unit of matter");

  // Extreme rng values still produce a valid answer key.
  const extreme = generateChoices(CARDS, 4, 4, () => 0.999999999);
  assert.equal(extreme.choices.length, 4);
  assert.equal(extreme.choices[extreme.correctIndex], "Group of bonded atoms");
});

test("gradeResponse grades recall responses against the definition only", () => {
  const card = { term: "Cell", definition: "Basic unit of life" };
  assert.equal(gradeResponse({ card, response: "basic unit of LIFE!" }), true);
  assert.equal(gradeResponse({ card, response: "  Basic   unit of life. " }), true);
  assert.equal(gradeResponse({ card, response: "basic unit", mode: "recall" }), false);
  assert.equal(gradeResponse({ card, response: "Cell", mode: "recall" }), false);
  assert.equal(gradeResponse({ card, response: "", mode: "recall" }), false);
  assert.equal(gradeResponse({ card, response: "   ", mode: "recall" }), false);

  // Non-string responses are never correct.
  for (const response of [true, false, null, undefined, 1, ["Basic unit of life"], { text: "Basic unit of life" }]) {
    assert.equal(gradeResponse({ card, response }), false);
  }
});

test("gradeResponse grades multiple-choice by letter, number or text", () => {
  const card = { term: "Cell", definition: "Basic unit of life" };
  const choices = ["Smallest unit of matter", "Basic unit of life", "Group of similar cells", "Group of bonded atoms"];
  const base = { card, mode: "multiple-choice", choices, correctIndex: 1 };

  // Letters: A=0 .. Z=25, case-insensitive, trimmed.
  assert.equal(gradeResponse({ ...base, response: "B" }), true);
  assert.equal(gradeResponse({ ...base, response: " b " }), true);
  assert.equal(gradeResponse({ ...base, response: "A" }), false);
  assert.equal(gradeResponse({ ...base, response: "D" }), false);
  assert.equal(gradeResponse({ ...base, response: "E" }), false);
  assert.equal(gradeResponse({ ...base, response: "Z" }), false);

  // Numbers are 1-based.
  assert.equal(gradeResponse({ ...base, response: "2" }), true);
  assert.equal(gradeResponse({ ...base, response: " 02 " }), true);
  assert.equal(gradeResponse({ ...base, response: "1" }), false);
  assert.equal(gradeResponse({ ...base, response: "5" }), false);
  assert.equal(gradeResponse({ ...base, response: "0" }), false);

  // Free-text answers compare normalized text against the correct option.
  assert.equal(gradeResponse({ ...base, response: "basic unit of life!" }), true);
  assert.equal(gradeResponse({ ...base, response: "BASIC UNIT OF LIFE" }), true);
  assert.equal(gradeResponse({ ...base, response: "group of similar cells" }), false);
  assert.equal(gradeResponse({ ...base, response: "" }), false);
  assert.equal(gradeResponse({ ...base, response: "   " }), false);

  // Out-of-range letters fall back to text comparison (against the correct option or the definition).
  assert.equal(gradeResponse({ ...base, response: "E", choices: ["One", "Two"], correctIndex: 1 }), false);
  assert.equal(
    gradeResponse({ card, response: "basic unit of life", mode: "multiple-choice", choices: null, correctIndex: null }),
    true,
  );
  assert.equal(
    gradeResponse({ card, response: "nope", mode: "multiple-choice", choices: null, correctIndex: null }),
    false,
  );
});

test("StudyStore.start rejects invalid modes and empty card lists", async (t) => {
  const file = await tempStudyFile(t);
  const store = new StudyStore(file);

  await assert.rejects(store.start({ setId: 1, cards: CARDS, mode: "quiz" }), (error) =>
    assertQuizletError(error, ErrorCode.INVALID_ARGUMENT, /Unsupported study mode: quiz\./),
  );
  await assert.rejects(store.start({ setId: 1, cards: [] }), (error) =>
    assertQuizletError(error, ErrorCode.INVALID_ARGUMENT, /^Cannot study an empty set\.$/),
  );
  await assert.rejects(store.start({ setId: 1, cards: null, mode: "recall" }), (error) =>
    assertQuizletError(error, ErrorCode.INVALID_ARGUMENT, /Cannot study an empty set\./),
  );
  await assert.rejects(readFile(file, "utf8"), { code: "ENOENT" });

  await assert.rejects(store.status("missing-session"), (error) =>
    assertQuizletError(error, ErrorCode.NOT_FOUND, /^Study session missing-session was not found\.$/),
  );
  await assert.rejects(store.end("missing-session"), (error) => isNotFound(error));
  await assert.rejects(store.answer({ sessionId: "missing-session", correct: true }), (error) => isNotFound(error));
});

test("StudyStore.start creates a flashcards session and reports statusView", async (t) => {
  const file = await tempStudyFile(t);
  const store = new StudyStore(file);

  const started = await store.start({ setId: 42, cards: CARDS });
  assert.match(started.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(started.setId, "42");
  assert.equal(started.mode, "flashcards");
  assert.equal(started.total, 5);
  assert.equal(started.position, 0);
  assert.equal(started.correct, 0);
  assert.equal(started.answered, 0);
  assert.equal(started.completed, false);
  assert.equal(Number.isNaN(Date.parse(started.startedAt)), false);
  assert.equal(started.completedAt, null);
  assert.deepEqual(started.currentCard, {
    id: "1",
    term: "Cell",
    definition: "Basic unit of life",
    termImageUrl: null,
    definitionImageUrl: null,
    images: [],
  });
  assert.equal("choices" in started.currentCard, false);
  assert.equal("answers" in started, false);

  assert.deepEqual(await store.status(started.id), started);
  assert.deepEqual(statusView(await readStoredSession(file, started.id)), started);

  const stored = await readStoreFile(file);
  assert.equal(stored.v, 1);
  assert.equal(stored.sessions.length, 1);
  assert.equal(stored.sessions[0].choices, null);
  assert.deepEqual(stored.sessions[0].answers, []);
});

test("StudyStore.start normalizes cards and honours shuffle", async (t) => {
  const file = await tempStudyFile(t);
  const store = new StudyStore(file);

  const sparseCards = [
    { id: 7, term: "Term", images: ["front.png"] },
    {
      id: "8",
      definition: "Def",
      termImageUrl: "term.png",
      definitionImageUrl: "def.png",
      images: "not-an-array",
    },
    { id: 9, term: "T3", definition: "D3", images: [] },
  ];
  const started = await store.start({ setId: 123, cards: sparseCards });
  assert.equal(started.currentCard.id, "7");
  assert.deepEqual(started.currentCard, {
    id: "7",
    term: "Term",
    definition: "",
    termImageUrl: null,
    definitionImageUrl: null,
    images: ["front.png"],
  });
  const afterFirst = await store.answer({ sessionId: started.id, correct: true });
  assert.deepEqual(afterFirst.currentCard, {
    id: "8",
    term: "",
    definition: "Def",
    termImageUrl: "term.png",
    definitionImageUrl: "def.png",
    images: [],
  });

  const shuffled = await store.start({ setId: 5, cards: CARDS, shuffle: true, rng: seededRng(99) });
  const stored = await readStoredSession(file, shuffled.id);
  const expectedIds = shuffle(
    CARDS.map((card) => String(card.id)),
    seededRng(99),
  );
  assert.deepEqual(
    stored.cards.map((card) => card.id),
    expectedIds,
  );
  assert.equal(shuffled.currentCard.id, expectedIds[0]);

  const unshuffled = await store.start({ setId: 5, cards: CARDS, shuffle: false, rng: seededRng(99) });
  assert.deepEqual(
    (await readStoredSession(file, unshuffled.id)).cards.map((card) => card.id),
    ["1", "2", "3", "4", "5"],
  );
});

test("StudyStore.answer advances with boolean results, completes at the end and rejects late answers", async (t) => {
  const file = await tempStudyFile(t);
  const store = new StudyStore(file);
  const started = await store.start({ setId: 10, cards: CARDS.slice(0, 3) });

  const one = await store.answer({ sessionId: started.id, correct: true });
  assert.equal(one.position, 1);
  assert.equal(one.answered, 1);
  assert.equal(one.correct, 1);
  assert.equal(one.completed, false);
  assert.equal(one.currentCard.id, "2");

  const two = await store.answer({ sessionId: started.id, correct: false });
  assert.equal(two.position, 2);
  assert.equal(two.answered, 2);
  assert.equal(two.correct, 1);
  assert.equal(two.completed, false);
  assert.equal(two.currentCard.id, "3");

  const three = await store.answer({ sessionId: started.id, correct: true });
  assert.equal(three.position, 3);
  assert.equal(three.answered, 3);
  assert.equal(three.correct, 2);
  assert.equal(three.completed, true);
  assert.equal(three.currentCard, null);
  assert.equal(Number.isNaN(Date.parse(three.completedAt)), false);

  const stored = await readStoredSession(file, started.id);
  assert.equal(stored.position, 3);
  assert.equal(stored.completedAt, three.completedAt);
  assert.deepEqual(
    stored.answers.map((answer) => ({ cardIndex: answer.cardIndex, correct: answer.correct })),
    [
      { cardIndex: 0, correct: true },
      { cardIndex: 1, correct: false },
      { cardIndex: 2, correct: true },
    ],
  );
  for (const answer of stored.answers) {
    assert.equal("response" in answer, false);
    assert.equal(Number.isNaN(Date.parse(answer.answeredAt)), false);
  }

  await assert.rejects(store.answer({ sessionId: started.id, correct: true }), (error) =>
    assertQuizletError(error, ErrorCode.INVALID_ARGUMENT, /^This study session is already complete\.$/),
  );
  await assert.rejects(store.answer({ sessionId: started.id, response: "Basic unit of life" }), (error) =>
    assertQuizletError(error, ErrorCode.INVALID_ARGUMENT, /already complete/),
  );
  assert.deepEqual(await store.status(started.id), three);
});

test("StudyStore.answer requires a boolean correct value or string response", async (t) => {
  const file = await tempStudyFile(t);
  const store = new StudyStore(file);
  const started = await store.start({ setId: 10, cards: CARDS.slice(0, 2) });

  for (const bad of [
    {},
    { correct: undefined },
    { correct: "yes" },
    { correct: 1 },
    { response: 123 },
    { response: null },
  ]) {
    await assert.rejects(store.answer({ sessionId: started.id, ...bad }), (error) =>
      assertQuizletError(
        error,
        ErrorCode.INVALID_ARGUMENT,
        /^Provide either a boolean `correct` or a string `response`\.$/,
      ),
    );
  }
  const unchanged = await store.status(started.id);
  assert.equal(unchanged.position, 0);
  assert.equal(unchanged.answered, 0);

  // A boolean takes precedence; a supplied response string is still recorded.
  const answered = await store.answer({ sessionId: started.id, correct: true, response: "anything" });
  assert.equal(answered.correct, 1);
  const stored = await readStoredSession(file, started.id);
  assert.equal(stored.answers[0].correct, true);
  assert.equal(stored.answers[0].response, "anything");
});

test("StudyStore.answer grades recall and flashcards text responses against the definition", async (t) => {
  const file = await tempStudyFile(t);
  const store = new StudyStore(file);

  const recall = await store.start({ setId: 3, cards: CARDS.slice(0, 3), mode: "recall" });
  assert.equal("choices" in recall.currentCard, false);

  const right = await store.answer({ sessionId: recall.id, response: "basic, unit of LIFE!" });
  assert.equal(right.position, 1);
  assert.equal(right.correct, 1);
  assert.equal(right.answered, 1);
  assert.equal(right.currentCard.id, "2");

  // Recalling the term instead of the definition is wrong.
  const wrong = await store.answer({ sessionId: recall.id, response: "Atom" });
  assert.equal(wrong.position, 2);
  assert.equal(wrong.correct, 1);
  assert.equal(wrong.answered, 2);

  const empty = await store.answer({ sessionId: recall.id, response: "   " });
  assert.equal(empty.position, 3);
  assert.equal(empty.correct, 1);
  assert.equal(empty.answered, 3);
  assert.equal(empty.completed, true);
  assert.equal(empty.currentCard, null);

  const stored = await readStoredSession(file, recall.id);
  assert.equal(stored.answers[0].response, "basic, unit of LIFE!");
  assert.equal(stored.answers[0].correct, true);
  assert.equal(stored.answers[1].response, "Atom");
  assert.equal(stored.answers[1].correct, false);
  assert.equal(stored.answers[2].response, "   ");
  assert.equal(stored.answers[2].correct, false);

  const flashcards = await store.start({ setId: 3, cards: CARDS.slice(0, 1) });
  const card = await store.answer({ sessionId: flashcards.id, response: "  Basic Unit of Life. " });
  assert.equal(card.correct, 1);
  assert.equal(card.completed, true);
});

test("StudyStore multiple-choice sessions hide the key and accept letter, number or text answers", async (t) => {
  const file = await tempStudyFile(t);
  const store = new StudyStore(file);
  const rng = seededRng(2024);
  const started = await store.start({ setId: 77, cards: CARDS, mode: "multiple-choice", rng });
  assert.equal(started.mode, "multiple-choice");
  assert.equal(started.total, 5);

  const stored = await readStoredSession(file, started.id);
  assert.equal(stored.choices.length, 5);
  for (let i = 0; i < CARDS.length; i += 1) {
    const entry = stored.choices[i];
    assert.equal(entry.choices.length, 4);
    assert.equal(new Set(entry.choices.map(normalizeAnswer)).size, 4);
    assert.ok(entry.choices.includes(CARDS[i].definition));
    assert.ok(entry.correctIndex >= 0 && entry.correctIndex < 4);
    assert.equal(normalizeAnswer(entry.choices[entry.correctIndex]), normalizeAnswer(CARDS[i].definition));
  }

  // Never expose the answer key through status or answer views.
  assert.equal("correctIndex" in started.currentCard, false);
  assert.equal(JSON.stringify(started).includes("correctIndex"), false);
  assert.deepEqual(started.currentCard.choices, stored.choices[0].choices);

  const key = stored.choices.map((entry) => entry.correctIndex);

  // Card 0: correct letter, lowercased.
  const first = await store.answer({
    sessionId: started.id,
    response: String.fromCharCode(97 + key[0]),
  });
  assert.equal(first.correct, 1);
  assert.equal(first.position, 1);
  assert.equal("correctIndex" in first, false);
  assert.equal(JSON.stringify(first).includes("correctIndex"), false);

  // Card 1: wrong letter.
  const wrongLetter = String.fromCharCode(65 + ((key[1] + 1) % 4));
  const second = await store.answer({ sessionId: started.id, response: wrongLetter });
  assert.equal(second.correct, 1);
  assert.equal(second.answered, 2);
  assert.equal(second.position, 2);

  // Card 2: correct 1-based number with padding.
  const third = await store.answer({ sessionId: started.id, response: ` ${key[2] + 1} ` });
  assert.equal(third.correct, 2);
  assert.equal(third.position, 3);

  // Card 3: correct definition as free text with different case and punctuation.
  const fourth = await store.answer({
    sessionId: started.id,
    response: `${CARDS[3].definition.toUpperCase()}!`,
  });
  assert.equal(fourth.correct, 3);
  assert.equal(fourth.position, 4);

  // Card 4: incorrect free text completes the session.
  const fifth = await store.answer({ sessionId: started.id, response: "definitely not the answer" });
  assert.equal(fifth.correct, 3);
  assert.equal(fifth.answered, 5);
  assert.equal(fifth.position, 5);
  assert.equal(fifth.completed, true);
  assert.equal(fifth.currentCard, null);

  const finished = await readStoredSession(file, started.id);
  assert.deepEqual(
    finished.answers.map((answer) => answer.correct),
    [true, false, true, true, false],
  );
  assert.deepEqual(
    finished.answers.map((answer) => answer.response),
    [
      String.fromCharCode(97 + key[0]),
      wrongLetter,
      ` ${key[2] + 1} `,
      `${CARDS[3].definition.toUpperCase()}!`,
      "definitely not the answer",
    ],
  );
  assert.equal(finished.completedAt, fifth.completedAt);

  // Wrong numeric answer and out-of-range letter in a second session.
  const second2 = await store.start({
    setId: 78,
    cards: CARDS.slice(0, 2),
    mode: "multiple-choice",
    rng: seededRng(5),
  });
  const secondStored = await readStoredSession(file, second2.id);
  const wrongNumber = String(((secondStored.choices[0].correctIndex + 1) % second2.currentCard.choices.length) + 1);
  const numeric = await store.answer({ sessionId: second2.id, response: wrongNumber });
  assert.equal(numeric.correct, 0);
  assert.equal(numeric.position, 1);
  assert.equal(numeric.answered, 1);
  const outOfRange = await store.answer({ sessionId: second2.id, response: "Z" });
  assert.equal(outOfRange.correct, 0);
  assert.equal(outOfRange.completed, true);
});

test("StudyStore.end marks a session complete and is idempotent", async (t) => {
  const file = await tempStudyFile(t);
  const store = new StudyStore(file);
  const started = await store.start({ setId: 11, cards: CARDS.slice(0, 3) });
  await store.answer({ sessionId: started.id, correct: true });

  const ended = await store.end(started.id);
  assert.equal(ended.completed, true);
  assert.equal(ended.currentCard, null);
  assert.equal(ended.position, 1);
  assert.equal(ended.answered, 1);
  assert.equal(ended.correct, 1);
  assert.equal(Number.isNaN(Date.parse(ended.completedAt)), false);
  assert.equal(ended.startedAt, started.startedAt);

  const endedAgain = await store.end(started.id);
  assert.deepEqual(endedAgain, ended);

  await assert.rejects(store.answer({ sessionId: started.id, correct: true }), (error) =>
    assertQuizletError(error, ErrorCode.INVALID_ARGUMENT, /already complete/),
  );
});

test("StudyStore persists sessions across instances and serializes concurrent answers", async (t) => {
  const file = await tempStudyFile(t);
  const writer = new StudyStore(file);
  const started = await writer.start({ setId: 12, cards: CARDS });
  await writer.answer({ sessionId: started.id, correct: true });

  const reader = new StudyStore(file);
  const seen = await reader.status(started.id);
  assert.equal(seen.position, 1);
  assert.equal(seen.correct, 1);
  assert.equal(seen.currentCard.id, "2");

  // Fire all remaining answers at once: the queue must not lose any update.
  const remaining = [true, false, true, false];
  const views = await Promise.all(remaining.map((correct) => reader.answer({ sessionId: started.id, correct })));
  assert.deepEqual(
    views.map((view) => view.position),
    [2, 3, 4, 5],
  );
  const final = await writer.status(started.id);
  assert.equal(final.position, 5);
  assert.equal(final.answered, 5);
  assert.equal(final.correct, 3);
  assert.equal(final.completed, true);
  assert.equal(final.currentCard, null);

  const stored = await readStoredSession(file, started.id);
  assert.deepEqual(
    stored.answers.map((answer) => answer.cardIndex),
    [0, 1, 2, 3, 4],
  );
  assert.deepEqual(
    stored.answers.map((answer) => answer.correct),
    [true, true, false, true, false],
  );
});

test("StudyStore.start prunes completed sessions older than 7 days but keeps active ones", async (t) => {
  const file = await tempStudyFile(t);
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  const seed = (id, startedAt, completedAt) => ({
    id,
    setId: "1",
    mode: "flashcards",
    cards: [{ id: "1", term: "T", definition: "D", termImageUrl: null, definitionImageUrl: null, images: [] }],
    position: 0,
    answers: [],
    choices: null,
    startedAt,
    completedAt,
  });
  const day = 24 * 60 * 60 * 1000;
  await writeFile(
    file,
    JSON.stringify({
      v: 1,
      sessions: [
        seed("old-completed", iso(9 * day), iso(8 * day)),
        seed("active-long-ago", iso(30 * day), null),
        seed("recently-completed", iso(10 * day), iso(2 * day)),
        seed("recent-completed", iso(2 * day), iso(1 * day)),
      ],
    }),
    "utf8",
  );

  const store = new StudyStore(file);
  const started = await store.start({ setId: 1, cards: CARDS.slice(0, 1) });
  const raw = await readStoreFile(file);
  assert.equal(raw.v, 1);
  assert.deepEqual(
    raw.sessions.map((session) => session.id),
    ["active-long-ago", "recently-completed", "recent-completed", started.id],
  );
  assert.deepEqual(await store.status("active-long-ago"), statusView(raw.sessions[0]));
  assert.deepEqual(await store.status(started.id), started);
});

test("StudyStore.start caps stored sessions at 100, dropping the oldest completed first", async (t) => {
  const file = await tempStudyFile(t);
  const now = Date.now();
  const sessions = [];
  for (let i = 0; i < 100; i += 1) {
    sessions.push({
      id: `seed-${String(i).padStart(2, "0")}`,
      setId: "1",
      mode: "flashcards",
      cards: [{ id: "1", term: "T", definition: "D", termImageUrl: null, definitionImageUrl: null, images: [] }],
      position: 1,
      answers: [],
      choices: null,
      startedAt: new Date(now - (i + 2) * 60_000).toISOString(),
      // Seed 0 is an old active session; seeds 1..99 are completed, with seed 99 the oldest.
      completedAt: i === 0 ? null : new Date(now - (i + 1) * 60_000).toISOString(),
    });
  }
  await writeFile(file, JSON.stringify({ v: 1, sessions }), "utf8");

  const store = new StudyStore(file);
  const started = await store.start({ setId: 1, cards: CARDS.slice(0, 1) });
  const raw = await readStoreFile(file);
  assert.equal(raw.sessions.length, 100);
  const ids = raw.sessions.map((session) => session.id);
  assert.equal(ids.includes("seed-99"), false);
  assert.equal(ids.includes("seed-00"), true);
  assert.equal(ids.includes("seed-01"), true);
  assert.equal(ids.includes(started.id), true);
  assert.equal(ids[ids.length - 1], started.id);

  // Starting another session keeps the count at 100 and drops the next oldest completed one.
  const second = await store.start({ setId: 1, cards: CARDS.slice(0, 1) });
  const rawAgain = await readStoreFile(file);
  assert.equal(rawAgain.sessions.length, 100);
  const idsAgain = rawAgain.sessions.map((session) => session.id);
  assert.equal(idsAgain.includes("seed-98"), false);
  assert.equal(idsAgain.includes("seed-00"), true);
  assert.equal(idsAgain.includes(started.id), true);
  assert.equal(idsAgain.includes(second.id), true);
  assert.deepEqual(await store.status(second.id), second);
});
