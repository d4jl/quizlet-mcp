import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ErrorCode, QuizletError } from "../../src/errors.js";
import { marksFor, segmentsToDoc, docToSegments, formatContent } from "../../src/quizlet/richtext.js";
import {
  MAX_IMAGE_BYTES,
  SUPPORTED_IMAGE_TYPES,
  sniffImageType,
  loadImageFile,
  mediaFromImageModel,
} from "../../src/quizlet/images.js";
import {
  firstModel,
  modelList,
  normalizeSet,
  normalizeCard,
  normalizeUser,
  normalizeFolder,
  normalizeSchool,
  normalizeClass,
  normalizeClassMembership,
  normalizeClassSet,
  normalizeImage,
  textMediaForSide,
  imageMediaForSide,
} from "../../src/quizlet/normalize.js";
import { QuizletClient, mapPayloadError } from "../../src/quizlet/client.js";

// ------------------------------------------------------------------ helpers

const USER_ID = 16632678;
const QTKN = "qtkn-secret-token-value";
const QTJ = `x.${Buffer.from(JSON.stringify({ sub: String(USER_ID) })).toString("base64url")}.y`;
const COOKIE = `qltj=${QTJ}; qtkn=${QTKN}`;
const SESSION = { cookie: COOKIE, userAgent: "Mozilla/5.0 Test Browser", securityToken: QTKN };

function makeSessionStore(session = SESSION) {
  return {
    backend: "memory",
    async get() {
      return session;
    },
    async set() {},
    async clear() {},
  };
}

/**
 * Tiny fake fetch. Handler receives the recorded call and may return
 * `{ status?, body?, headers?, url? }` or throw (network errors).
 */
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: init.method || "GET",
      headers: init.headers || {},
      body: init.body,
      redirect: init.redirect,
    };
    calls.push(call);
    const result = (await handler(call, calls.length - 1)) ?? {};
    const status = result.status ?? 200;
    const rawBody = result.body;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(result.headers || {}),
      url: result.url ?? call.url,
      text: async () => {
        if (typeof rawBody === "string") return rawBody;
        if (rawBody === undefined) return "";
        return JSON.stringify(rawBody);
      },
    };
  };
  fn.calls = calls;
  return fn;
}

function makeClient(handler, { session = SESSION, ...clientOptions } = {}) {
  const fetchImpl = fakeFetch(handler);
  const client = new QuizletClient({ sessionStore: makeSessionStore(session), fetchImpl, ...clientOptions });
  return { client, calls: fetchImpl.calls };
}

function envelope(models = {}, extra = {}) {
  return { responses: [{ models, ...extra }] };
}

function paramsOf(call) {
  return new URL(call.url).searchParams;
}

function jsonBody(call) {
  assert.equal(typeof call.body, "string", "expected a JSON string body");
  return JSON.parse(call.body);
}

function pathOf(call) {
  return new URL(call.url).pathname;
}

function throwsWithCode(fn, code, messageIncludes) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof QuizletError, `expected QuizletError, got ${error}`);
    assert.equal(error.code, code);
    if (messageIncludes instanceof RegExp) assert.match(error.message, messageIncludes);
    else if (messageIncludes !== undefined) {
      assert.ok(
        error.message.includes(messageIncludes),
        `expected ${JSON.stringify(messageIncludes)} in: ${error.message}`,
      );
    }
    return true;
  });
}

async function rejectsWithCode(fn, code, messageIncludes) {
  await assert.rejects(fn, (error) => {
    assert.ok(error instanceof QuizletError, `expected QuizletError, got ${error}`);
    assert.equal(error.code, code);
    if (messageIncludes instanceof RegExp) assert.match(error.message, messageIncludes);
    else if (messageIncludes !== undefined) {
      assert.ok(
        error.message.includes(messageIncludes),
        `expected ${JSON.stringify(messageIncludes)} in: ${error.message}`,
      );
    }
    return true;
  });
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const GIF89_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
const GIF87_BYTES = Buffer.from("GIF87a\x01\x00\x01\x00", "latin1");
const WEBP_BYTES = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from("VP8 ", "ascii"),
]);

const EXISTING_CARD = {
  id: 9001,
  studiableContainerId: 77,
  studiableContainerType: 1,
  type: 2,
  rank: 2,
  isDeleted: false,
  cardSides: [
    {
      sideId: 0,
      label: "word",
      media: [
        { type: 2, code: "img-word", url: "https://o.quizlet.com/word.png", width: 10, height: 20, attribution: null },
        { type: 1, languageCode: "en", plainText: "hola", richText: null },
      ],
      distractors: [],
    },
    {
      sideId: 1,
      label: "definition",
      media: [
        {
          type: 2,
          code: "img-def",
          url: "https://o.quizlet.com/def.png",
          width: 30,
          height: 40,
          attribution: "https://flickr.example/x",
        },
        { type: 1, languageCode: "en", plainText: "hello", richText: null },
      ],
      distractors: [],
    },
  ],
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// ------------------------------------------------------------------ richtext

test("richtext: marksFor maps formatting flags to Quizlet marks", () => {
  assert.deepEqual(marksFor({ text: "plain" }), []);
  assert.deepEqual(marksFor({ text: "x", bold: true, italic: true, underline: true, highlight: "yellow" }), [
    { type: "b" },
    { type: "i" },
    { type: "u" },
    { type: "span", attrs: { class: "bgY" } },
  ]);
  assert.deepEqual(marksFor({ text: "x", highlight: "blue" }), [{ type: "span", attrs: { class: "bgB" } }]);
  assert.deepEqual(marksFor({ text: "x", highlight: "purple" }), [{ type: "span", attrs: { class: "bgP" } }]);
  assert.deepEqual(marksFor({ text: "x", highlight: "green" }), []);
});

test("richtext: segmentsToDoc builds a Quizlet doc and validates input", () => {
  const doc = segmentsToDoc([
    { text: "Hello " },
    { text: "world", bold: true, highlight: "yellow" },
    { text: "!", italic: true, underline: true },
  ]);
  assert.deepEqual(doc, {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Hello " },
          { type: "text", text: "world", marks: [{ type: "b" }, { type: "span", attrs: { class: "bgY" } }] },
          { type: "text", text: "!", marks: [{ type: "i" }, { type: "u" }] },
        ],
      },
    ],
  });
  throwsWithCode(() => segmentsToDoc([]), ErrorCode.INVALID_ARGUMENT);
  throwsWithCode(() => segmentsToDoc("not an array"), ErrorCode.INVALID_ARGUMENT);
  throwsWithCode(() => segmentsToDoc(undefined), ErrorCode.INVALID_ARGUMENT);
});

test("richtext: docToSegments maps marks, joins paragraphs with newlines, skips non-text nodes", () => {
  const doc = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "one", marks: [{ type: "u" }] },
          { type: "image", attrs: { src: "x" } },
          { type: "text", text: "two", marks: [{ type: "span", attrs: { class: "bgB" } }] },
        ],
      },
      { type: "image" },
      {
        type: "paragraph",
        content: [{ type: "text", text: "three", marks: [{ type: "i" }, { type: "span", attrs: { class: "bgP" } }] }],
      },
    ],
  };
  assert.deepEqual(docToSegments(doc), [
    { text: "one", underline: true },
    { text: "two", highlight: "blue" },
    { text: "\n" },
    { text: "three", italic: true, highlight: "purple" },
  ]);

  assert.equal(docToSegments(null), null);
  assert.equal(docToSegments({ type: "doc", content: [] }), null);
  assert.equal(docToSegments({ type: "doc", content: [{ type: "paragraph", content: [] }] }), null);
  assert.equal(docToSegments({ type: "doc", content: [{ type: "image" }] }), null);
});

test("richtext: segments round-trip through segmentsToDoc and docToSegments", () => {
  const segments = [
    { text: "alpha", bold: true },
    { text: "beta", italic: true, highlight: "yellow" },
    { text: "gamma", underline: true, highlight: "blue" },
    { text: "delta", bold: true, italic: true, underline: true, highlight: "purple" },
    { text: "plain" },
  ];
  assert.deepEqual(docToSegments(segmentsToDoc(segments)), segments);
});

test("richtext: formatContent prefers segments, derives text, and returns undefined when both are missing", () => {
  const segments = [{ text: "Hola", bold: true }, { text: "!" }];
  const withSegments = formatContent("ignored plain", segments);
  assert.equal(withSegments.text, "Hola!");
  assert.deepEqual(withSegments.richText, segmentsToDoc(segments));

  const textOnly = formatContent("plain text", undefined);
  assert.deepEqual(textOnly, { text: "plain text" });
  assert.equal(textOnly.richText, undefined);

  assert.equal(formatContent(undefined, undefined), undefined);
  throwsWithCode(() => formatContent("plain", []), ErrorCode.INVALID_ARGUMENT);
});

// ------------------------------------------------------------------ images

test("images: sniffImageType detects PNG, JPEG, GIF and WebP magic bytes", () => {
  assert.equal(sniffImageType(PNG_BYTES), "image/png");
  assert.equal(sniffImageType(JPEG_BYTES), "image/jpeg");
  assert.equal(sniffImageType(GIF89_BYTES), "image/gif");
  assert.equal(sniffImageType(GIF87_BYTES), "image/gif");
  assert.equal(sniffImageType(WEBP_BYTES), "image/webp");
  assert.equal(sniffImageType(new Uint8Array(PNG_BYTES)), "image/png");
  assert.equal(
    sniffImageType(PNG_BYTES.buffer.slice(PNG_BYTES.byteOffset, PNG_BYTES.byteOffset + PNG_BYTES.byteLength)),
    "image/png",
  );
  assert.equal(sniffImageType(Buffer.from("GIF88a")), null);
  assert.equal(sniffImageType(Buffer.from("RIFF1234WAVE")), null);
  assert.equal(sniffImageType(Buffer.from("not an image")), null);
  assert.equal(sniffImageType(Buffer.alloc(0)), null);
  assert.equal(sniffImageType(null), null);
  assert.equal(SUPPORTED_IMAGE_TYPES.png, "image/png");
  assert.equal(SUPPORTED_IMAGE_TYPES.jpeg, "image/jpeg");
  assert.equal(MAX_IMAGE_BYTES, 10 * 1024 * 1024);
});

test("images: loadImageFile validates, sniffs, and returns file metadata", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quizlet-mcp-img-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  await fs.writeFile(path.join(dir, "pic.png"), PNG_BYTES);
  await fs.writeFile(path.join(dir, "photo.JPG"), JPEG_BYTES);
  await fs.writeFile(path.join(dir, "anim.gif"), GIF89_BYTES);
  await fs.writeFile(path.join(dir, "pic.webp"), WEBP_BYTES);
  await fs.writeFile(path.join(dir, "noext"), PNG_BYTES);
  await fs.writeFile(path.join(dir, "mismatch.jpg"), PNG_BYTES);
  await fs.writeFile(path.join(dir, "bad.bmp"), PNG_BYTES);
  await fs.writeFile(path.join(dir, "unknown.png"), Buffer.from("not an image at all"));
  await fs.writeFile(path.join(dir, "empty.png"), Buffer.alloc(0));
  await fs.writeFile(path.join(dir, "huge.png"), Buffer.alloc(MAX_IMAGE_BYTES + 1, 0x61));
  await fs.mkdir(path.join(dir, "folder.png"));

  const png = await loadImageFile(path.join(dir, "pic.png"));
  assert.equal(png.mimeType, "image/png");
  assert.equal(png.extension, "png");
  assert.equal(png.fileName, "pic.png");
  assert.deepEqual(png.bytes, PNG_BYTES);

  const jpg = await loadImageFile(path.join(dir, "photo.JPG"));
  assert.equal(jpg.mimeType, "image/jpeg");
  assert.equal(jpg.extension, "jpg");
  assert.equal(jpg.fileName, "photo.JPG");

  const gif = await loadImageFile(path.join(dir, "anim.gif"));
  assert.equal(gif.mimeType, "image/gif");
  assert.equal(gif.extension, "gif");

  const webp = await loadImageFile(path.join(dir, "pic.webp"));
  assert.equal(webp.mimeType, "image/webp");
  assert.equal(webp.extension, "webp");

  const noext = await loadImageFile(path.join(dir, "noext"));
  assert.equal(noext.mimeType, "image/png");
  assert.equal(noext.extension, "png");
  assert.equal(noext.fileName, "noext");

  await rejectsWithCode(
    () => loadImageFile(path.join(dir, "mismatch.jpg")),
    ErrorCode.INVALID_ARGUMENT,
    "does not match",
  );
  await rejectsWithCode(
    () => loadImageFile(path.join(dir, "bad.bmp")),
    ErrorCode.INVALID_ARGUMENT,
    "Unsupported image file extension",
  );
  await rejectsWithCode(
    () => loadImageFile(path.join(dir, "unknown.png")),
    ErrorCode.INVALID_ARGUMENT,
    "Unsupported or invalid image file (PNG, JPEG, WebP, or GIF required)",
  );
  await rejectsWithCode(() => loadImageFile(path.join(dir, "empty.png")), ErrorCode.INVALID_ARGUMENT);
  await rejectsWithCode(
    () => loadImageFile(path.join(dir, "huge.png")),
    ErrorCode.INVALID_ARGUMENT,
    "Image is larger than 10 MB",
  );
  const missing = path.join(dir, "does-not-exist.png");
  await rejectsWithCode(() => loadImageFile(missing), ErrorCode.INVALID_ARGUMENT, `Image file not found: ${missing}`);
  await rejectsWithCode(() => loadImageFile(path.join(dir, "folder.png")), ErrorCode.INVALID_ARGUMENT, "not a file");
  await rejectsWithCode(
    () => loadImageFile(path.join(dir, "pic.png"), { maxBytes: 4 }),
    ErrorCode.INVALID_ARGUMENT,
    "Image is larger than 10 MB",
  );
});

test("images: mediaFromImageModel normalises url fallbacks and rejects missing code", () => {
  assert.deepEqual(
    mediaFromImageModel({
      id: 5,
      code: 123,
      url: "https://o.quizlet.com/a.png",
      width: 100,
      height: 50,
      attribution: "attr",
    }),
    {
      type: 2,
      code: "123",
      url: "https://o.quizlet.com/a.png",
      width: 100,
      height: 50,
      attribution: "attr",
    },
  );
  assert.deepEqual(mediaFromImageModel({ code: "abc", _legacyUrl: "https://o.quizlet.com/legacy.png" }), {
    type: 2,
    code: "abc",
    url: "https://o.quizlet.com/legacy.png",
    width: undefined,
    height: undefined,
    attribution: null,
  });
  assert.equal(
    mediaFromImageModel({ code: "abc", imageUrl: "https://o.quizlet.com/image.png" }).url,
    "https://o.quizlet.com/image.png",
  );
  assert.equal(
    mediaFromImageModel({ code: "abc", _url: "https://o.quizlet.com/u.png" }).url,
    "https://o.quizlet.com/u.png",
  );
  assert.equal(mediaFromImageModel({ code: "abc" }).url, undefined);
  throwsWithCode(() => mediaFromImageModel({}), ErrorCode.UPSTREAM_ERROR);
  throwsWithCode(() => mediaFromImageModel(null), ErrorCode.UPSTREAM_ERROR);
  throwsWithCode(() => mediaFromImageModel({ code: "  " }), ErrorCode.UPSTREAM_ERROR);
});

// ------------------------------------------------------------------ normalize

test("normalize: firstModel and modelList flatten the Quizlet envelope", () => {
  const result = {
    responses: [
      { models: { set: [{ id: 1 }, { id: 2 }] } },
      { models: { set: [{ id: 3 }], user: [{ id: 9 }] } },
      { models: {} },
    ],
  };
  assert.deepEqual(firstModel(result, "set"), { id: 1 });
  assert.deepEqual(firstModel(result, "user"), { id: 9 });
  assert.equal(firstModel(result, "missing"), undefined);
  assert.deepEqual(modelList(result, "set"), [{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.deepEqual(modelList(result, "missing"), []);
  assert.equal(firstModel(null, "set"), undefined);
  assert.deepEqual(modelList({}, "set"), []);
});

test("normalize: normalizeSet fills defaults and rejects invalid records", () => {
  const set = normalizeSet({
    id: "123",
    title: "Cells",
    description: "desc",
    wordLang: "en",
    defLang: "fr",
    accessType: "2",
    publishedTimestamp: 1700000000,
    creatorId: 9,
    _webUrl: "https://quizlet.com/123/cells-flash-cards/",
    _numTerms: 14,
    lastModified: 1700000001,
  });
  assert.deepEqual(set, {
    id: 123,
    title: "Cells",
    description: "desc",
    wordLang: "en",
    defLang: "fr",
    accessType: 2,
    publishedTimestamp: 1700000000,
    published: true,
    creatorId: 9,
    url: "https://quizlet.com/123/cells-flash-cards/",
    termCount: 14,
    lastModified: 1700000001,
  });

  const defaults = normalizeSet({ id: 7, numTerms: 4 });
  assert.deepEqual(defaults, {
    id: 7,
    title: "",
    description: "",
    wordLang: "en",
    defLang: "en",
    accessType: 0,
    publishedTimestamp: 0,
    published: false,
    creatorId: null,
    url: "https://quizlet.com/7/",
    termCount: 4,
    lastModified: null,
  });

  throwsWithCode(() => normalizeSet(null), ErrorCode.UPSTREAM_ERROR, "invalid set record");
  throwsWithCode(() => normalizeSet({ title: "no id" }), ErrorCode.UPSTREAM_ERROR, "invalid set record");
});

test("normalize: normalizeCard handles numeric and string media types, both-side images and rich text", () => {
  const termDoc = segmentsToDoc([{ text: "hola", bold: true }]);
  const definitionDoc = segmentsToDoc([{ text: "hello", highlight: "yellow" }]);
  const item = {
    id: "9001",
    rank: "3",
    isDeleted: false,
    cardSides: [
      {
        sideId: 0,
        label: "WORD",
        media: [
          { type: "2", code: "w1", url: "https://o.quizlet.com/w.png", width: 10, height: 20, attribution: null },
          { type: "1", languageCode: "en", plainText: "hola", richText: termDoc },
        ],
        distractors: [],
      },
      {
        sideId: 1,
        label: "Definition",
        media: [
          { type: 2, code: "d1", _legacyUrl: "https://o.quizlet.com/d.png", attribution: "https://flickr.example/d" },
          { type: 1, languageCode: "en", plainText: "hello", richText: definitionDoc },
        ],
        distractors: [],
      },
    ],
  };
  assert.deepEqual(normalizeCard(item), {
    id: 9001,
    rank: 3,
    term: "hola",
    definition: "hello",
    termRichText: [{ text: "hola", bold: true }],
    definitionRichText: [{ text: "hello", highlight: "yellow" }],
    termImageUrl: "https://o.quizlet.com/w.png",
    definitionImageUrl: "https://o.quizlet.com/d.png",
    images: [
      { side: "term", url: "https://o.quizlet.com/w.png", width: 10, height: 20 },
      { side: "definition", url: "https://o.quizlet.com/d.png", attribution: "https://flickr.example/d" },
    ],
    isDeleted: false,
  });

  // Tolerate missing cardSides/media, and fall back to sideId when labels are absent.
  const bare = normalizeCard({ id: 5 });
  assert.equal(bare.id, 5);
  assert.equal(bare.rank, 0);
  assert.equal(bare.term, "");
  assert.equal(bare.definition, "");
  assert.equal(bare.termRichText, undefined);
  assert.equal(bare.definitionRichText, undefined);
  assert.equal(bare.termImageUrl, null);
  assert.equal(bare.definitionImageUrl, null);
  assert.deepEqual(bare.images, []);
  assert.equal(bare.isDeleted, false);

  const bySideId = normalizeCard({
    id: 6,
    cardSides: [
      { sideId: 0, media: [{ type: 1, plainText: "term-side" }] },
      { sideId: 1, media: [{ type: 1, plainText: "def-side" }] },
    ],
  });
  assert.equal(bySideId.term, "term-side");
  assert.equal(bySideId.definition, "def-side");

  const wordSide = item.cardSides[0];
  assert.equal(textMediaForSide(wordSide).plainText, "hola");
  assert.equal(imageMediaForSide(wordSide).code, "w1");
  assert.equal(textMediaForSide(undefined), undefined);
  assert.equal(imageMediaForSide({ media: [] }), undefined);
});

test("normalize: normalizeUser, normalizeFolder, normalizeSchool, normalizeClass, memberships, class sets, images", () => {
  assert.deepEqual(
    normalizeUser({ id: "42", username: "u", display_name: "D", email: "e@x", is_plus: 1, _imageUrl: "https://img" }),
    { id: 42, username: "u", displayName: "D", email: "e@x", isPlus: true, profileImageUrl: "https://img" },
  );
  assert.deepEqual(normalizeUser({ id: 42, displayName: "Camel", isPlus: 0, profileImageUrl: "https://p" }), {
    id: 42,
    username: null,
    displayName: "Camel",
    email: null,
    isPlus: false,
    profileImageUrl: "https://p",
  });

  assert.deepEqual(
    normalizeFolder({
      id: "10",
      name: "F",
      description: "D",
      isHidden: 1,
      numSets: 3,
      _webUrl: "https://quizlet.com/folder/10",
      lastModified: 5,
    }),
    {
      id: 10,
      name: "F",
      description: "D",
      isHidden: true,
      numSets: 3,
      url: "https://quizlet.com/folder/10",
      lastModified: 5,
    },
  );
  assert.deepEqual(normalizeFolder({ id: 11 }), {
    id: 11,
    name: "",
    description: "",
    isHidden: false,
    numSets: null,
    url: null,
    lastModified: null,
  });
  throwsWithCode(() => normalizeFolder(null), ErrorCode.UPSTREAM_ERROR);

  assert.deepEqual(
    normalizeSchool({
      id: "3195076",
      name: "University of Manchester",
      city: "Manchester",
      state: null,
      country: "United Kingdom",
      countryCode: "GB",
      latitude: 53.4668,
      longitude: -2.2339,
    }),
    {
      id: 3195076,
      name: "University of Manchester",
      city: "Manchester",
      state: null,
      country: "United Kingdom",
      countryCode: "GB",
      latitude: 53.4668,
      longitude: -2.2339,
    },
  );

  assert.deepEqual(
    normalizeClass({
      id: "500",
      title: "Bio",
      description: "D",
      schoolId: 9,
      school: { id: 9, name: "Uni" },
      creatorId: 1,
      membersCanInvite: false,
      members_can_post: false,
      _numMembers: 12,
      numSets: 3,
    }),
    {
      id: 500,
      title: "Bio",
      description: "D",
      schoolId: 9,
      schoolName: "Uni",
      creatorId: 1,
      membersCanInvite: false,
      membersCanPost: false,
      numMembers: 12,
      numSets: 3,
      url: "https://quizlet.com/class/500",
    },
  );
  assert.equal(normalizeClass({ id: 1, members_can_invite: true }).membersCanInvite, true);
  throwsWithCode(() => normalizeClass({}), ErrorCode.UPSTREAM_ERROR);

  assert.deepEqual(normalizeClassMembership({ classId: "500", userId: "42", lastVisited: 99, timestamp: 5 }), {
    classId: 500,
    userId: 42,
    lastVisited: 99,
    timestamp: 5,
    isDeleted: false,
  });

  const classSet = normalizeClassSet({
    classId: "500",
    setId: "77",
    studyMaterialType: 1,
    folderId: null,
    canEdit: 1,
    set: { id: 77, title: "Cells" },
  });
  assert.equal(classSet.classId, 500);
  assert.equal(classSet.setId, 77);
  assert.equal(classSet.studyMaterialType, 1);
  assert.equal(classSet.folderId, null);
  assert.equal(classSet.canEdit, true);
  assert.equal(classSet.set.id, 77);
  assert.equal(classSet.set.title, "Cells");

  const classSetWithoutSet = normalizeClassSet({ classId: 500, setId: 78, studyMaterialId: 78 });
  assert.deepEqual(classSetWithoutSet, {
    classId: 500,
    setId: 78,
    studyMaterialType: null,
    folderId: null,
    canEdit: false,
  });
  assert.equal("set" in classSetWithoutSet, false);

  assert.deepEqual(
    normalizeImage({
      id: "321",
      code: "abc",
      _legacyUrl: "https://o.quizlet.com/x.jpg",
      width: 10,
      height: 20,
      attribution: "attr",
    }),
    {
      id: 321,
      code: "abc",
      url: "https://o.quizlet.com/x.jpg",
      width: 10,
      height: 20,
      attribution: "attr",
    },
  );
  assert.deepEqual(normalizeImage({ id: 1, code: "c" }), {
    id: 1,
    code: "c",
    url: null,
    width: null,
    height: null,
    attribution: null,
  });
});

// ------------------------------------------------------------------ client: request core

test("client: request sends browser headers, qtkn token fallback, JSON body and query params", async () => {
  const { client, calls } = makeClient(() => ({ body: { ok: true } }), {
    session: { cookie: COOKIE, userAgent: "UA/1.0" },
  });
  const result = await client.request("/webapi/3.2/sets/save?_method=PUT", {
    method: "POST",
    body: { data: [{ id: 1 }] },
    query: { "filters[quizlet]": "true", skip: undefined, page: 2, obj: { a: 1 } },
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.method, "POST");
  assert.equal(call.redirect, "manual");
  assert.equal(call.headers["X-Requested-With"], "XMLHttpRequest");
  assert.equal(call.headers["CS-Token"], QTKN);
  assert.equal(call.headers["X-Quizlet-API-Security-ID"], QTKN);
  assert.equal(call.headers.Cookie, COOKIE);
  assert.equal(call.headers.Accept, "application/json, text/plain, */*");
  assert.equal(call.headers.Origin, "https://quizlet.com");
  assert.equal(call.headers.Referer, "https://quizlet.com/latest");
  assert.equal(call.headers["User-Agent"], "UA/1.0");
  assert.equal(call.headers["Content-Type"], "application/json");
  assert.deepEqual(jsonBody(call), { data: [{ id: 1 }] });

  const url = new URL(call.url);
  assert.equal(url.origin, "https://quizlet.com");
  assert.equal(url.pathname, "/webapi/3.2/sets/save");
  assert.equal(url.searchParams.get("_method"), "PUT");
  assert.equal(url.searchParams.get("filters[quizlet]"), "true");
  assert.equal(url.searchParams.get("page"), "2");
  assert.equal(url.searchParams.get("obj"), JSON.stringify({ a: 1 }));
  assert.equal(url.searchParams.has("skip"), false);
  assert.ok(call.url.includes("filters%5Bquizlet%5D=true"));
});

test("client: request prefers session.securityToken, omits CS-Token without a token, and uses fallback user agent", async () => {
  const { client, calls } = makeClient(() => ({ body: {} }), {
    session: { cookie: "qltj=abc; other=1", userAgent: "UA/1.0", securityToken: "explicit-token" },
  });
  await client.request("/x");
  assert.equal(calls[0].headers["CS-Token"], "explicit-token");
  assert.equal(calls[0].headers["X-Quizlet-API-Security-ID"], "explicit-token");
  assert.equal(calls[0].headers["User-Agent"], "UA/1.0");
  assert.equal(calls[0].headers["Content-Type"], undefined);
  assert.equal(calls[0].body, undefined);

  const { client: noTokenClient, calls: noTokenCalls } = makeClient(() => ({ body: {} }), {
    session: { cookie: "qltj=abc", userAgent: "UA" },
  });
  await noTokenClient.request("/x");
  assert.equal(noTokenCalls[0].headers["CS-Token"], undefined);
  assert.equal(noTokenCalls[0].headers["X-Quizlet-API-Security-ID"], undefined);
  assert.equal(noTokenCalls[0].headers["User-Agent"], "UA");

  // Explicit session objects (e.g. validateSession candidates) may omit userAgent; fall back to client UA then default.
  const { client: fallbackClient, calls: fallbackCalls } = makeClient(() => ({ body: {} }), {
    userAgent: "fallback-agent",
  });
  await fallbackClient.request("/x", { session: { cookie: "qltj=abc" } });
  assert.equal(fallbackCalls[0].headers["User-Agent"], "fallback-agent");
  assert.equal(fallbackCalls[0].headers["CS-Token"], undefined);

  const { client: defaultClient, calls: defaultCalls } = makeClient(() => ({ body: {} }));
  await defaultClient.request("/x", { session: { cookie: "qltj=abc" } });
  assert.equal(defaultCalls[0].headers["User-Agent"], "quizlet-mcp");
});

test("client: request rejects GET bodies, invalid paths and absolute URLs before fetching", async () => {
  const { client, calls } = makeClient(() => ({ body: {} }));
  await rejectsWithCode(
    () => client.request("/x", { body: { a: 1 } }),
    ErrorCode.INVALID_ARGUMENT,
    "GET requests cannot include a body.",
  );
  await rejectsWithCode(() => client.request("https://evil.example/steal"), ErrorCode.INVALID_ARGUMENT);
  await rejectsWithCode(() => client.request("//evil.example/steal"), ErrorCode.INVALID_ARGUMENT);
  await rejectsWithCode(() => client.request("relative/path"), ErrorCode.INVALID_ARGUMENT);
  await rejectsWithCode(() => client.request(""), ErrorCode.INVALID_ARGUMENT);
  assert.equal(calls.length, 0);
});

test("client: request requires a configured session store and a saved cookie + user agent", async () => {
  const fetchImpl = fakeFetch(() => ({ body: {} }));
  const noStore = new QuizletClient({ fetchImpl });
  await rejectsWithCode(
    () => noStore.request("/x"),
    ErrorCode.AUTH_REQUIRED,
    "No Quizlet session store is configured.",
  );

  const { client: emptyClient } = makeClient(() => ({ body: {} }), { session: null });
  await rejectsWithCode(() => emptyClient.request("/x"), ErrorCode.AUTH_REQUIRED, "No saved Quizlet session");

  const { client: noUaClient } = makeClient(() => ({ body: {} }), { session: { cookie: COOKIE } });
  await rejectsWithCode(() => noUaClient.request("/x"), ErrorCode.AUTH_REQUIRED, "No saved Quizlet session");
});

test("client: request follows same-origin redirects and enforces origin, login and redirect limits", async () => {
  // Same-origin 302 is followed.
  {
    const { client, calls } = makeClient(() =>
      calls.length === 1
        ? { status: 302, headers: { location: "/webapi/3.2/sets/42" } }
        : { body: envelope({ set: [{ id: 42, title: "Redirected" }] }) },
    );
    const set = await client.getSet(42);
    assert.equal(set.title, "Redirected");
    assert.equal(calls.length, 2);
    assert.equal(pathOf(calls[1]), "/webapi/3.2/sets/42");
    assert.equal(calls[1].headers.Cookie, COOKIE);
  }

  // Cross-origin redirects are rejected.
  {
    const { client, calls } = makeClient(() => ({ status: 302, headers: { location: "https://evil.example/steal" } }));
    await rejectsWithCode(() => client.request("/x"), ErrorCode.NETWORK, "unexpected origin");
    assert.equal(calls.length, 1);
  }

  // Redirect to /login means the session is no longer authenticated.
  {
    const { client, calls } = makeClient(() => ({ status: 302, headers: { location: "/login?redir=%2Fsets" } }));
    await rejectsWithCode(() => client.request("/x"), ErrorCode.AUTH_REQUIRED, "auth_login");
    assert.equal(calls.length, 1);
  }

  // Redirect loops stop after 3 followed redirects.
  {
    const { client, calls } = makeClient(() => ({ status: 302, headers: { location: "/loop" } }));
    await rejectsWithCode(() => client.request("/loop"), ErrorCode.UPSTREAM_ERROR, "too many redirects");
    assert.equal(calls.length, 4);
  }

  // 303 switches to GET without a body.
  {
    const { client, calls } = makeClient(() =>
      calls.length === 1 ? { status: 303, headers: { location: "/after" } } : { body: { done: true } },
    );
    const result = await client.request("/before", { method: "POST", body: { a: 1 } });
    assert.deepEqual(result, { done: true });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, "GET");
    assert.equal(calls[1].body, undefined);
    assert.equal(pathOf(calls[1]), "/after");
  }
});

test("client: request maps 401, 403 challenge, 403 JSON, 429 and 404 responses", async () => {
  {
    const { client } = makeClient(() => ({ status: 401, body: { error: { message: "nope" } } }));
    await rejectsWithCode(() => client.request("/x"), ErrorCode.AUTH_REQUIRED, "auth_login");
  }
  {
    const { client } = makeClient(() => ({
      status: 403,
      headers: { "content-type": "text/html" },
      body: "<!DOCTYPE html><html>Just a moment...</html>",
    }));
    await rejectsWithCode(
      () => client.request("/x"),
      ErrorCode.BLOCKED_OR_CAPTCHA,
      "Quizlet blocked the request with a Cloudflare challenge. Sign in again in a browser or complete the challenge, then retry.",
    );
  }
  {
    const { client } = makeClient(() => ({
      status: 403,
      headers: { "cf-mitigated": "challenge" },
      body: { ok: false },
    }));
    await rejectsWithCode(() => client.request("/x"), ErrorCode.BLOCKED_OR_CAPTCHA, "Cloudflare challenge");
  }
  {
    const { client } = makeClient(() => ({
      status: 403,
      body: {
        error: { message: "Invalid access", code: "exception_invalid_access", identifier: "exception_invalid_access" },
      },
    }));
    await rejectsWithCode(
      () => client.request("/webapi/3.2/sets/1", { method: "PUT", body: {} }),
      ErrorCode.UPSTREAM_ERROR,
      "(403): Invalid access",
    );
  }
  {
    const { client } = makeClient(() => ({ status: 403, body: "" }));
    await rejectsWithCode(() => client.request("/x"), ErrorCode.BLOCKED_OR_CAPTCHA);
  }
  {
    const { client } = makeClient(() => ({ status: 429, headers: { "retry-after": "120" }, body: "" }));
    await assert.rejects(
      () => client.request("/x"),
      (error) => {
        assert.equal(error.code, ErrorCode.RATE_LIMITED);
        assert.equal(error.retryAfter, 120);
        assert.equal(error.status, 429);
        assert.equal(error.message, "Quizlet rate-limited the request. Wait 120 seconds before retrying.");
        return true;
      },
    );
  }
  {
    const { client } = makeClient(() => ({ status: 429, body: "" }));
    await assert.rejects(
      () => client.request("/x"),
      (error) => {
        assert.equal(error.code, ErrorCode.RATE_LIMITED);
        assert.equal(error.retryAfter, 60);
        assert.equal(error.message, "Quizlet rate-limited the request. Wait 60 seconds before retrying.");
        return true;
      },
    );
  }
  {
    const { client } = makeClient(() => ({ status: 404, body: { error: { message: "missing" } } }));
    await rejectsWithCode(
      () => client.request("/webapi/3.2/sets/9"),
      ErrorCode.NOT_FOUND,
      "Quizlet resource not found (GET /webapi/3.2/sets/9).",
    );
  }
});

test("client: request maps JSON error envelopes and 5xx responses", async () => {
  {
    const { client } = makeClient(() => ({ body: { error: { message: "Top level failure", code: "exception_bad" } } }));
    await rejectsWithCode(
      () => client.request("/webapi/3.2/sets/1"),
      ErrorCode.UPSTREAM_ERROR,
      "Quizlet API request GET /webapi/3.2/sets/1 failed (200): Top level failure",
    );
  }
  {
    const { client } = makeClient(() => ({
      body: { responses: [{ models: {}, error: { message: "Response failure" } }] },
    }));
    await rejectsWithCode(
      () => client.request("/x"),
      ErrorCode.UPSTREAM_ERROR,
      "Quizlet API request GET /x failed (200): Response failure",
    );
  }
  {
    const { client } = makeClient(() => ({ status: 400, body: { error: { message: "Bad request data" } } }));
    await rejectsWithCode(
      () => client.request("/x", { method: "POST", body: {} }),
      ErrorCode.UPSTREAM_ERROR,
      "(400): Bad request data",
    );
  }
  {
    const { client } = makeClient(() => ({
      status: 500,
      body: "<html>Internal error</html>",
      headers: { "content-type": "text/html" },
    }));
    await assert.rejects(
      () => client.request("/x"),
      (error) => {
        assert.equal(error.code, ErrorCode.UPSTREAM_ERROR);
        assert.equal(error.status, 500);
        assert.match(error.message, /failed with HTTP 500/);
        assert.ok(!error.message.includes("<html>"));
        return true;
      },
    );
  }
  {
    const { client } = makeClient(() => ({ status: 503, body: { error: { message: "Overloaded" } } }));
    await rejectsWithCode(() => client.request("/x"), ErrorCode.UPSTREAM_ERROR, "(503): Overloaded");
  }
});

test("client: request maps JSON error envelopes by status code through mapPayloadError", () => {
  assert.equal(mapPayloadError({ message: "x" }, 401, "GET", "/x").code, ErrorCode.AUTH_REQUIRED);
  assert.equal(mapPayloadError({ message: "x" }, 404, "GET", "/x").code, ErrorCode.NOT_FOUND);
  assert.equal(mapPayloadError({ message: "x" }, 429, "GET", "/x").code, ErrorCode.RATE_LIMITED);
  assert.equal(mapPayloadError({ message: "x" }, 400, "GET", "/x").code, ErrorCode.UPSTREAM_ERROR);
  const mapped = mapPayloadError({ identifier: "exception_uri_not_found" }, 404, "POST", "/a");
  assert.equal(mapped.message, "Quizlet API request POST /a failed (404): exception_uri_not_found");
  assert.equal(
    mapPayloadError({}, 500, "GET", "/a").message,
    "Quizlet API request GET /a failed (500): Unknown Quizlet error.",
  );
});

test("client: request maps timeouts and network failures to network errors", async () => {
  {
    const { client } = makeClient(
      () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
      { timeoutMs: 1234 },
    );
    await rejectsWithCode(
      () => client.request("/x"),
      ErrorCode.NETWORK,
      "Request to quizlet.com timed out after 1234 ms.",
    );
  }
  {
    const { client } = makeClient(() => {
      throw new DOMException("aborted", "AbortError");
    });
    await rejectsWithCode(() => client.request("/x"), ErrorCode.NETWORK, "timed out after 20000 ms");
  }
  {
    const { client } = makeClient(() => {
      throw new TypeError("fetch failed");
    });
    await rejectsWithCode(
      () => client.request("/x"),
      ErrorCode.NETWORK,
      "Could not reach quizlet.com (fetch failed). Check your connection and retry.",
    );
  }
});

test("client: request treats HTML/non-JSON 200 as textPreview and /login response URLs as auth failures", async () => {
  {
    const { client } = makeClient(() => ({ body: "<html><body>Latest</body></html>" }));
    const result = await client.request("/latest");
    assert.deepEqual(result, { textPreview: "<html><body>Latest</body></html>" });
  }
  {
    const { client } = makeClient(() => ({
      status: 200,
      body: "<html>Sign in</html>",
      url: "https://quizlet.com/login?redir=%2Fsets",
    }));
    await rejectsWithCode(() => client.request("/sets"), ErrorCode.AUTH_REQUIRED, "auth_login");
  }
});

test("client: request never leaks cookies or tokens into error messages", async () => {
  const secretCookie = "qltj=super-secret-cookie-value; qtkn=super-secret-token-value";
  const secretSession = { cookie: secretCookie, userAgent: "UA" };
  const handlers = [
    () => ({ status: 403, body: "<html>challenge</html>" }),
    () => ({ status: 500, body: { error: { message: "server exploded" } } }),
    () => ({ status: 400, body: "" }),
    () => ({ url: "https://quizlet.com/login" }),
    () => {
      throw new TypeError("fetch failed");
    },
  ];
  for (const handler of handlers) {
    const { client } = makeClient(handler, { session: secretSession });
    await assert.rejects(
      () => client.request("/webapi/3.2/sets/1", { method: "POST", body: { data: [] } }),
      (error) => {
        assert.ok(error instanceof QuizletError);
        assert.ok(!error.message.includes("super-secret-cookie-value"), `cookie leaked: ${error.message}`);
        assert.ok(!error.message.includes("super-secret-token-value"), `token leaked: ${error.message}`);
        assert.ok(!String(error.stack || "").includes("super-secret-cookie-value"));
        return true;
      },
    );
  }
});

test("client: onValidated runs after successful responses and its failures are ignored", async () => {
  let validated = 0;
  const { client, calls } = makeClient(() => ({ body: { ok: true } }), {
    onValidated: () => {
      validated += 1;
      throw new Error("validation hook failed");
    },
  });
  assert.deepEqual(await client.request("/x"), { ok: true });
  assert.equal(validated, 1);

  let failed = 0;
  const { client: failingClient } = makeClient(() => ({ status: 500, body: "" }), {
    onValidated: () => {
      failed += 1;
    },
  });
  await rejectsWithCode(() => failingClient.request("/x"), ErrorCode.UPSTREAM_ERROR);
  assert.equal(failed, 0);
  assert.equal(calls.length, 1);
});

test("client: validateSession returns true on success, false on AUTH_REQUIRED, and rethrows other failures", async () => {
  {
    const fetchImpl = fakeFetch(() => ({ body: "<html>latest</html>" }));
    const client = new QuizletClient({ fetchImpl });
    assert.equal(await client.validateSession({ cookie: COOKIE, userAgent: "UA" }), true);
    assert.equal(pathOf({ url: fetchImpl.calls[0].url }), "/latest");
  }
  {
    const { client } = makeClient(() => ({ status: 401, body: "" }));
    assert.equal(await client.validateSession(SESSION), false);
  }
  {
    const { client } = makeClient(() => ({ status: 500, body: "" }));
    await rejectsWithCode(() => client.validateSession(SESSION), ErrorCode.UPSTREAM_ERROR);
  }
});

// ------------------------------------------------------------------ accounts

test("client: currentUserId decodes qltj and getAccount fetches the user model", async () => {
  const { client, calls } = makeClient(() => ({
    body: envelope({
      user: [
        {
          id: USER_ID,
          username: "dan",
          display_name: "Daniel",
          email: "d@example.com",
          is_plus: true,
          _imageUrl: "https://o.quizlet.com/avatar.png",
        },
      ],
    }),
  }));
  assert.equal(await client.currentUserId(), USER_ID);
  const account = await client.getAccount();
  assert.equal(calls.length, 1);
  assert.equal(pathOf(calls[0]), `/webapi/3.2/users/${USER_ID}`);
  assert.equal(calls[0].method, "GET");
  assert.deepEqual(account, {
    id: USER_ID,
    username: "dan",
    displayName: "Daniel",
    email: "d@example.com",
    isPlus: true,
    profileImageUrl: "https://o.quizlet.com/avatar.png",
  });

  const { client: noQtj } = makeClient(() => ({ body: envelope({}) }), {
    session: { cookie: "qtkn=abc", userAgent: "UA" },
  });
  await rejectsWithCode(
    () => noQtj.currentUserId(),
    ErrorCode.AUTH_REQUIRED,
    "does not include the account identifier",
  );

  const { client: missingUser } = makeClient(() => ({ body: envelope({}) }));
  await rejectsWithCode(() => missingUser.getAccount(), ErrorCode.NOT_FOUND);
});

// ------------------------------------------------------------------ sets

test("client: listSets reads setChooserModalData.sets and falls back to the set model", async () => {
  {
    const { client, calls } = makeClient(() => ({
      body: { setChooserModalData: { sets: [{ id: 11, title: "A", _numTerms: 3, publishedTimestamp: 100 }] } },
    }));
    const sets = await client.listSets();
    assert.equal(calls[0].url, "https://quizlet.com/webapi/3.4/sets/setsData");
    assert.equal(sets.length, 1);
    assert.equal(sets[0].id, 11);
    assert.equal(sets[0].title, "A");
    assert.equal(sets[0].termCount, 3);
    assert.equal(sets[0].published, true);
  }
  {
    const { client } = makeClient(() => ({ body: envelope({ set: [{ id: 12, title: "B" }] }) }));
    const sets = await client.listSets();
    assert.deepEqual(
      sets.map((set) => set.id),
      [12],
    );
  }
});

test("client: searchSets validates the query, sends params and tolerates a missing model", async () => {
  const { client, calls } = makeClient(() => ({ body: envelope({ set: [{ id: 5, title: "Biology" }] }) }));
  const results = await client.searchSets({ query: "  biology ", page: 2, perPage: 10 });
  assert.equal(results.length, 1);
  assert.equal(results[0].id, 5);
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/webapi/3.9/sets/search");
  assert.equal(url.searchParams.get("query"), "biology");
  assert.equal(url.searchParams.get("page"), "2");
  assert.equal(url.searchParams.get("perPage"), "10");
  assert.equal(url.searchParams.get("numTerms"), "10");

  const { client: emptyClient, calls: emptyCalls } = makeClient(() => ({ body: { responses: [{ models: {} }] } }));
  assert.deepEqual(await emptyClient.searchSets({ query: "x" }), []);
  assert.equal(emptyCalls.length, 1);

  await rejectsWithCode(() => client.searchSets({ query: "   " }), ErrorCode.INVALID_ARGUMENT);
  await rejectsWithCode(() => client.searchSets({}), ErrorCode.INVALID_ARGUMENT);
});

test("client: getSet returns a normalised set or NOT_FOUND", async () => {
  const { client, calls } = makeClient(() => ({
    body: envelope({ set: [{ id: 42, title: "Cells", description: "D", _numTerms: 7 }] }),
  }));
  const set = await client.getSet(42);
  assert.equal(pathOf(calls[0]), "/webapi/3.2/sets/42");
  assert.equal(set.id, 42);
  assert.equal(set.title, "Cells");
  assert.equal(set.termCount, 7);

  const { client: missingClient } = makeClient(() => ({ body: envelope({}) }));
  await rejectsWithCode(() => missingClient.getSet(999), ErrorCode.NOT_FOUND, "Quizlet set 999 was not found.");
});

test("client: createSet validates the title, posts the save payload and requires a returned id", async () => {
  const { client, calls } = makeClient(() => ({
    body: envelope({
      set: [{ id: 555, title: "New", description: "d", wordLang: "en", defLang: "fr", accessType: 2 }],
    }),
  }));
  const set = await client.createSet({ title: " New ", description: "d", defLang: "fr" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(pathOf(calls[0]), "/webapi/3.2/sets/save");
  assert.equal(paramsOf(calls[0]).get("_method"), "PUT");
  assert.deepEqual(jsonBody(calls[0]), {
    data: [{ title: "New", description: "d", wordLang: "en", defLang: "fr", accessType: 2 }],
  });
  assert.equal(set.id, 555);
  assert.equal(set.title, "New");

  const { client: invalidClient, calls: invalidCalls } = makeClient(() => ({ body: envelope({}) }));
  await rejectsWithCode(() => invalidClient.createSet({ title: "  " }), ErrorCode.INVALID_ARGUMENT);
  await rejectsWithCode(() => invalidClient.createSet({}), ErrorCode.INVALID_ARGUMENT);
  assert.equal(invalidCalls.length, 0);

  const { client: noIdClient } = makeClient(() => ({ body: envelope({ set: [{}] }) }));
  await rejectsWithCode(() => noIdClient.createSet({ title: "X" }), ErrorCode.UPSTREAM_ERROR, "did not return an ID");
});

test("client: updateSet validates fields, posts partial data, and publish/unpublish set timestamps", async () => {
  const { client, calls } = makeClient((call) => {
    const body = jsonBody(call);
    const data = body.data[0];
    return {
      body: envelope({
        set: [
          {
            id: data.id,
            title: data.title ?? "Cells",
            accessType: data.accessType ?? 0,
            publishedTimestamp: data.publishedTimestamp ?? 0,
          },
        ],
      }),
    };
  });

  await rejectsWithCode(
    () => client.updateSet(555, {}),
    ErrorCode.INVALID_ARGUMENT,
    "Provide at least one field to update.",
  );
  await rejectsWithCode(() => client.updateSet(555), ErrorCode.INVALID_ARGUMENT);
  assert.equal(calls.length, 0);

  const updated = await client.updateSet(555, { title: "Renamed", accessType: 0, ignored: "x" });
  assert.equal(pathOf(calls[0]), "/webapi/3.2/sets/save");
  assert.deepEqual(jsonBody(calls[0]), { data: [{ id: 555, title: "Renamed", accessType: 0 }] });
  assert.equal(updated.title, "Renamed");
  assert.equal(updated.accessType, 0);

  const before = Math.floor(Date.now() / 1000);
  const published = await client.publishSet(555);
  const publishBody = jsonBody(calls[1]);
  assert.ok(publishBody.data[0].publishedTimestamp >= before);
  assert.ok(publishBody.data[0].publishedTimestamp <= Math.floor(Date.now() / 1000));
  assert.equal(published.published, true);
  assert.equal(published.publishedTimestamp, publishBody.data[0].publishedTimestamp);

  // Quizlet ignores publishedTimestamp: 0; unpublish/hide makes the set private instead.
  const unpublished = await client.unpublishSet(555);
  assert.deepEqual(jsonBody(calls[2]), { data: [{ id: 555, accessType: 0 }] });
  assert.equal(unpublished.accessType, 0);

  // Fallback when Quizlet returns no set record.
  const { client: emptyClient } = makeClient(() => ({ body: envelope({}) }));
  assert.deepEqual(await emptyClient.updateSet(555, { description: "only" }), { id: 555, description: "only" });
});

test("client: deleteSet posts to the web delete route", async () => {
  const { client, calls } = makeClient(() => ({ body: {} }));
  const result = await client.deleteSet(123);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, "https://quizlet.com/123/delete");
  assert.equal(calls[0].body, undefined);
  assert.deepEqual(result, { deleted: true, setId: 123 });
});

// ------------------------------------------------------------------ cards

test("client: getStudiableItems paginates with pagingToken, respects total, and filters deleted items", async () => {
  const page1 = Array.from({ length: 500 }, (_, index) => ({
    id: index + 1,
    rank: index,
    isDeleted: false,
    cardSides: [
      { sideId: 0, label: "word", media: [{ type: 1, languageCode: "en", plainText: `t${index}`, richText: null }] },
      {
        sideId: 1,
        label: "definition",
        media: [{ type: 1, languageCode: "en", plainText: `d${index}`, richText: null }],
      },
    ],
  }));
  const page2 = [
    { id: 501, rank: 500, isDeleted: false, cardSides: [] },
    { id: 502, rank: 501, isDeleted: true, cardSides: [] },
  ];
  const { client, calls } = makeClient((call) => {
    const params = paramsOf(call);
    if (params.get("page") === "1") {
      return {
        body: envelope({ studiableItem: page1 }, { paging: { page: 1, perPage: 500, total: 503, token: "tok-2" } }),
      };
    }
    return { body: envelope({ studiableItem: page2 }, { paging: { page: 2, perPage: 500, total: 503 } }) };
  });
  const items = await client.getStudiableItems(77);
  assert.equal(calls.length, 2);
  assert.equal(pathOf(calls[0]), "/webapi/3.4/studiable-item-documents");
  assert.equal(paramsOf(calls[0]).get("filters[studiableContainerId]"), "77");
  assert.equal(paramsOf(calls[0]).get("filters[studiableContainerType]"), "1");
  assert.equal(paramsOf(calls[0]).get("perPage"), "500");
  assert.equal(paramsOf(calls[0]).get("page"), "1");
  assert.equal(paramsOf(calls[0]).has("pagingToken"), false);
  assert.equal(paramsOf(calls[1]).get("page"), "2");
  assert.equal(paramsOf(calls[1]).get("pagingToken"), "tok-2");
  assert.equal(items.length, 501);
  assert.equal(items[0].id, 1);
  assert.equal(items[500].id, 501);
  assert.ok(items.every((item) => !item.isDeleted));

  // Exactly `total` items on the first page stops pagination even with a token present.
  const { client: exactClient, calls: exactCalls } = makeClient(() => ({
    body: envelope({ studiableItem: page1 }, { paging: { page: 1, perPage: 500, total: 500, token: "next" } }),
  }));
  const exactItems = await exactClient.getStudiableItems(77);
  assert.equal(exactCalls.length, 1);
  assert.equal(exactItems.length, 500);

  // A short page stops pagination.
  const { client: shortClient, calls: shortCalls } = makeClient(() => ({
    body: envelope({ studiableItem: [page2[0]] }, { paging: { page: 1, perPage: 500, total: 1 } }),
  }));
  assert.equal((await shortClient.getStudiableItems(77)).length, 1);
  assert.equal(shortCalls.length, 1);
});

test("client: listCards sorts normalised cards by rank", async () => {
  const { client } = makeClient(() => ({
    body: envelope({
      studiableItem: [
        { id: 2, rank: 5, cardSides: [{ sideId: 0, label: "word", media: [{ type: 1, plainText: "five" }] }] },
        { id: 1, rank: 1, cardSides: [{ sideId: 0, label: "word", media: [{ type: 1, plainText: "one" }] }] },
      ],
    }),
  }));
  const cards = await client.listCards(77);
  assert.deepEqual(
    cards.map((card) => card.id),
    [1, 2],
  );
  assert.deepEqual(
    cards.map((card) => card.rank),
    [1, 5],
  );
});

test("client: addCards continues ranks and posts the live-verified cardSides payload shape", async () => {
  const termDoc = segmentsToDoc([{ text: "hola", bold: true }]);
  const emptyDefDoc = segmentsToDoc([{ text: "hello" }]);
  const { client, calls } = makeClient((call) => {
    if (call.method === "GET") {
      return { body: envelope({ studiableItem: [{ id: 1, rank: 3, isDeleted: false, cardSides: [] }] }) };
    }
    const body = jsonBody(call);
    return { body: envelope({ studiableItem: body.data.map((item, index) => ({ ...item, id: 1000 + index })) }) };
  });

  const saved = await client.addCards(77, [
    { term: "hola", definition: "hello", termRichText: termDoc, definitionRichText: emptyDefDoc },
    { term: "gato", definition: "cat", rank: 9, termRichText: null },
  ]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[1].method, "POST");
  assert.equal(pathOf(calls[1]), "/webapi/3.4/studiable-item-documents/save");
  assert.equal(paramsOf(calls[1]).get("_method"), "PUT");

  const payload = jsonBody(calls[1]).data;
  assert.equal(payload.length, 2);
  assert.deepEqual(payload[0], {
    studiableContainerId: 77,
    studiableContainerType: 1,
    type: 2,
    rank: 4,
    cardSides: [
      {
        sideId: 0,
        label: "word",
        media: [{ type: 1, languageCode: "en", plainText: "hola", richText: termDoc }],
        distractors: [],
      },
      {
        sideId: 1,
        label: "definition",
        media: [{ type: 1, languageCode: "en", plainText: "hello", richText: emptyDefDoc }],
        distractors: [],
      },
    ],
  });
  assert.equal(payload[1].rank, 9);
  assert.equal(payload[1].cardSides[0].media[0].richText, null);
  assert.equal(payload[1].cardSides[1].media[0].plainText, "cat");

  assert.deepEqual(
    saved.map((card) => card.id),
    [1000, 1001],
  );
  assert.equal(saved[0].term, "hola");
  assert.equal(saved[0].definition, "hello");
  assert.deepEqual(saved[0].termRichText, [{ text: "hola", bold: true }]);
  assert.equal(saved[1].term, "gato");
  assert.equal(saved[1].rank, 9);

  const { client: invalidClient, calls: invalidCalls } = makeClient(() => ({ body: envelope({}) }));
  await rejectsWithCode(
    () => invalidClient.addCards(77, []),
    ErrorCode.INVALID_ARGUMENT,
    "At least one card is required.",
  );
  await rejectsWithCode(() => invalidClient.addCards(77, [{ term: "only term" }]), ErrorCode.INVALID_ARGUMENT);
  await rejectsWithCode(() => invalidClient.addCards(77, [{ term: " ", definition: "x" }]), ErrorCode.INVALID_ARGUMENT);
  assert.equal(invalidCalls.length, 0);

  const { client: noSavedClient } = makeClient((call) =>
    call.method === "GET" ? { body: envelope({ studiableItem: [] }) } : { body: envelope({}) },
  );
  await rejectsWithCode(
    () => noSavedClient.addCards(77, [{ term: "a", definition: "b" }]),
    ErrorCode.UPSTREAM_ERROR,
    "did not return the saved cards",
  );
});

test("client: addCards re-reads the set when Quizlet returns only part of the batch", async () => {
  function card(id, rank, term, definition) {
    return {
      id,
      rank,
      isDeleted: false,
      cardSides: [
        { sideId: 0, label: "word", media: [{ type: 1, plainText: term }] },
        { sideId: 1, label: "definition", media: [{ type: 1, plainText: definition }] },
      ],
    };
  }
  let getCount = 0;
  const { client, calls } = makeClient((call) => {
    if (call.method === "GET") {
      getCount += 1;
      return {
        body: envelope({
          studiableItem: getCount === 1 ? [] : [card(1, 0, "one", "1"), card(2, 1, "two", "2")],
        }),
      };
    }
    return { body: envelope({ studiableItem: [card(1, 0, "one", "1")] }) };
  });
  const saved = await client.addCards(77, [
    { term: "one", definition: "1" },
    { term: "two", definition: "2" },
  ]);
  assert.equal(calls.filter((call) => call.method === "GET").length, 2);
  assert.equal(saved.length, 2);
  assert.deepEqual(
    saved.map((entry) => entry.id),
    [1, 2],
  );
});

test("client: createSetWithCards validates, adds cards, publishes, and rolls back on failure", async () => {
  // Draft happy path.
  {
    const { client, calls } = makeClient((call) => {
      const url = new URL(call.url);
      if (call.method === "POST" && url.pathname === "/webapi/3.2/sets/save") {
        return { body: envelope({ set: [{ id: 888, title: "T", publishedTimestamp: 0 }] }) };
      }
      if (call.method === "GET" && url.pathname === "/webapi/3.4/studiable-item-documents") {
        return { body: envelope({ studiableItem: [] }) };
      }
      if (call.method === "POST" && url.pathname === "/webapi/3.4/studiable-item-documents/save") {
        const body = jsonBody(call);
        return { body: envelope({ studiableItem: body.data.map((item, index) => ({ ...item, id: 2000 + index })) }) };
      }
      throw new Error(`Unexpected request: ${call.method} ${call.url}`);
    });
    const result = await client.createSetWithCards({ title: "T", cards: [{ term: "a", definition: "b" }] });
    assert.equal(result.set.id, 888);
    assert.equal(result.set.published, false);
    assert.equal(result.cards.length, 1);
    assert.equal(result.cards[0].id, 2000);
    assert.equal(result.cards[0].term, "a");
    assert.equal(calls.length, 3);
    assert.equal(jsonBody(calls[0]).data[0].accessType, 2);
  }

  // Published requires at least two cards and validates publication before any request.
  {
    const { client, calls } = makeClient(() => ({}));
    await rejectsWithCode(
      () =>
        client.createSetWithCards({ title: "T", publication: "published", cards: [{ term: "a", definition: "b" }] }),
      ErrorCode.INVALID_ARGUMENT,
      "at least two cards",
    );
    await rejectsWithCode(
      () => client.createSetWithCards({ title: "T", publication: "live", cards: [{ term: "a", definition: "b" }] }),
      ErrorCode.INVALID_ARGUMENT,
    );
    await rejectsWithCode(() => client.createSetWithCards({ title: "T", cards: [] }), ErrorCode.INVALID_ARGUMENT);
    assert.equal(calls.length, 0);
  }

  // Published happy path.
  {
    const { client, calls } = makeClient((call) => {
      const url = new URL(call.url);
      if (call.method === "POST" && url.pathname === "/webapi/3.2/sets/save") {
        const data = jsonBody(call).data[0];
        if (data.publishedTimestamp !== undefined) {
          return { body: envelope({ set: [{ id: 888, title: "T", publishedTimestamp: data.publishedTimestamp }] }) };
        }
        return { body: envelope({ set: [{ id: 888, title: "T", publishedTimestamp: 0 }] }) };
      }
      if (call.method === "GET" && url.pathname === "/webapi/3.4/studiable-item-documents") {
        return { body: envelope({ studiableItem: [] }) };
      }
      if (call.method === "POST" && url.pathname === "/webapi/3.4/studiable-item-documents/save") {
        const body = jsonBody(call);
        return { body: envelope({ studiableItem: body.data.map((item, index) => ({ ...item, id: 2000 + index })) }) };
      }
      throw new Error(`Unexpected request: ${call.method} ${call.url}`);
    });
    const result = await client.createSetWithCards({
      title: "T",
      publication: "published",
      cards: [
        { term: "a", definition: "b" },
        { term: "c", definition: "d" },
      ],
    });
    assert.equal(result.set.published, true);
    assert.equal(result.cards.length, 2);
    const publishCall = calls.at(-1);
    assert.equal(pathOf(publishCall), "/webapi/3.2/sets/save");
    assert.ok(typeof jsonBody(publishCall).data[0].publishedTimestamp === "number");
    assert.equal(jsonBody(publishCall).data[0].id, 888);
  }

  // Rollback deletes the created set and rethrows the original failure (even if delete also fails).
  for (const deleteFails of [false, true]) {
    const { client, calls } = makeClient((call) => {
      const url = new URL(call.url);
      if (call.method === "POST" && url.pathname === "/webapi/3.2/sets/save") {
        return { body: envelope({ set: [{ id: 888, title: "T" }] }) };
      }
      if (call.method === "GET" && url.pathname === "/webapi/3.4/studiable-item-documents") {
        return { body: envelope({ studiableItem: [] }) };
      }
      if (call.method === "POST" && url.pathname === "/webapi/3.4/studiable-item-documents/save") {
        return { status: 500, body: { error: { message: "save blew up" } } };
      }
      if (call.method === "POST" && url.pathname === "/888/delete") {
        return deleteFails ? { status: 500, body: { error: { message: "delete blew up" } } } : { body: {} };
      }
      throw new Error(`Unexpected request: ${call.method} ${call.url}`);
    });
    await rejectsWithCode(
      () => client.createSetWithCards({ title: "T", cards: [{ term: "a", definition: "b" }] }),
      ErrorCode.UPSTREAM_ERROR,
      "save blew up",
    );
    const deleteCall = calls.find((call) => pathOf(call) === "/888/delete");
    assert.ok(deleteCall, "expected the created set to be deleted on rollback");
    assert.equal(deleteCall.method, "POST");
    assert.equal(calls.at(-1), deleteCall);
  }
});

test("client: updateCard preserves image media, updates text/rich text/rank, and validates input", async () => {
  const richDoc = segmentsToDoc([{ text: "hola!", bold: true }]);
  const { client, calls } = makeClient((call) => {
    if (call.method === "GET") return { body: envelope({ studiableItem: [clone(EXISTING_CARD)] }) };
    return { body: envelope({ studiableItem: jsonBody(call).data }) };
  });

  const updated = await client.updateCard(77, 9001, { term: "hola!", termRichText: richDoc, rank: 5 });
  assert.equal(calls.length, 2);
  assert.equal(pathOf(calls[1]), "/webapi/3.4/studiable-item-documents/save");
  const saved = jsonBody(calls[1]).data[0];
  assert.equal(saved.id, 9001);
  assert.equal(saved.rank, 5);
  const savedWord = saved.cardSides.find((side) => side.label === "word");
  const savedDefinition = saved.cardSides.find((side) => side.label === "definition");
  assert.deepEqual(savedWord.media[0], EXISTING_CARD.cardSides[0].media[0]);
  assert.equal(savedWord.media[1].plainText, "hola!");
  assert.deepEqual(savedWord.media[1].richText, richDoc);
  assert.deepEqual(savedDefinition.media, EXISTING_CARD.cardSides[1].media);

  assert.equal(updated.id, 9001);
  assert.equal(updated.rank, 5);
  assert.equal(updated.term, "hola!");
  assert.equal(updated.definition, "hello");
  assert.deepEqual(updated.termRichText, [{ text: "hola!", bold: true }]);
  assert.equal(updated.termImageUrl, "https://o.quizlet.com/word.png");
  assert.equal(updated.definitionImageUrl, "https://o.quizlet.com/def.png");
  assert.deepEqual(updated.images, [
    { side: "term", url: "https://o.quizlet.com/word.png", width: 10, height: 20 },
    {
      side: "definition",
      url: "https://o.quizlet.com/def.png",
      width: 30,
      height: 40,
      attribution: "https://flickr.example/x",
    },
  ]);

  await rejectsWithCode(
    () => client.updateCard(77, 9001, {}),
    ErrorCode.INVALID_ARGUMENT,
    "Provide at least one field to update.",
  );
  await rejectsWithCode(
    () => client.updateCard(77, 12345, { term: "ghost" }),
    ErrorCode.NOT_FOUND,
    "Card 12345 was not found in set 77.",
  );

  // Updating only the definition keeps the word side's image and text media untouched.
  const { client: defClient, calls: defCalls } = makeClient((call) => {
    if (call.method === "GET") return { body: envelope({ studiableItem: [clone(EXISTING_CARD)] }) };
    return { body: envelope({}) };
  });
  const defUpdated = await defClient.updateCard(77, 9001, { definition: "hi", definitionRichText: null });
  const defSaved = jsonBody(defCalls[1]).data[0];
  assert.deepEqual(defSaved.cardSides[0].media, EXISTING_CARD.cardSides[0].media);
  assert.equal(defSaved.cardSides[1].media[0].code, "img-def");
  assert.equal(defSaved.cardSides[1].media[1].plainText, "hi");
  assert.equal(defSaved.cardSides[1].media[1].richText, null);
  assert.equal(defSaved.rank, 2);
  assert.equal(defUpdated.definition, "hi");
  assert.equal(defUpdated.termImageUrl, "https://o.quizlet.com/word.png");

  // A side with only an image gets a new text media entry when patched.
  const imageOnlyDef = clone(EXISTING_CARD);
  imageOnlyDef.cardSides[1].media = [clone(EXISTING_CARD.cardSides[1].media[0])];
  const { client: imgOnlyClient, calls: imgOnlyCalls } = makeClient((call) => {
    if (call.method === "GET") return { body: envelope({ studiableItem: [imageOnlyDef] }) };
    return { body: envelope({}) };
  });
  await imgOnlyClient.updateCard(77, 9001, { definition: "fresh" });
  const imgOnlySaved = jsonBody(imgOnlyCalls[1]).data[0];
  assert.equal(imgOnlySaved.cardSides[1].media.length, 2);
  assert.equal(imgOnlySaved.cardSides[1].media[0].code, "img-def");
  assert.deepEqual(imgOnlySaved.cardSides[1].media[1], {
    type: 1,
    languageCode: "en",
    plainText: "fresh",
    richText: null,
  });
});

test("client: deleteCard marks the cloned card as deleted and returns not_found for unknown cards", async () => {
  const fixture = clone(EXISTING_CARD);
  const { client, calls } = makeClient((call) => {
    if (call.method === "GET") return { body: envelope({ studiableItem: [fixture] }) };
    return { body: {} };
  });
  const result = await client.deleteCard(77, 9001);
  assert.deepEqual(result, { deleted: true, cardId: 9001 });
  assert.equal(calls.length, 2);
  const saved = jsonBody(calls[1]).data[0];
  assert.equal(saved.id, 9001);
  assert.equal(saved.isDeleted, true);
  assert.deepEqual(saved.cardSides, EXISTING_CARD.cardSides);
  assert.equal(fixture.isDeleted, false, "fixture must not be mutated");

  await rejectsWithCode(() => client.deleteCard(77, 404), ErrorCode.NOT_FOUND, "Card 404 was not found in set 77.");
});

test("client: attachImage replaces only that side's image, keeps text, and normalises media", async () => {
  const { client, calls } = makeClient((call) => {
    if (call.method === "GET") return { body: envelope({ studiableItem: [clone(EXISTING_CARD)] }) };
    return { body: envelope({ studiableItem: jsonBody(call).data }) };
  });
  const updated = await client.attachImage(77, 9001, "term", {
    type: 2,
    code: "new-code",
    url: "https://o.quizlet.com/new.png",
    width: 5,
    height: 6,
    attribution: null,
  });
  assert.equal(calls.length, 2);
  const saved = jsonBody(calls[1]).data[0];
  const wordSide = saved.cardSides[0];
  const defSide = saved.cardSides[1];
  assert.deepEqual(wordSide.media, [
    { type: 2, code: "new-code", url: "https://o.quizlet.com/new.png", width: 5, height: 6, attribution: null },
    { type: 1, languageCode: "en", plainText: "hola", richText: null },
  ]);
  assert.equal(wordSide.media.filter((entry) => Number(entry.type) === 2).length, 1);
  assert.deepEqual(defSide.media, EXISTING_CARD.cardSides[1].media);

  assert.equal(updated.termImageUrl, "https://o.quizlet.com/new.png");
  assert.equal(updated.definitionImageUrl, "https://o.quizlet.com/def.png");
  assert.equal(updated.term, "hola");
  assert.deepEqual(updated.images, [
    { side: "term", url: "https://o.quizlet.com/new.png", width: 5, height: 6 },
    {
      side: "definition",
      url: "https://o.quizlet.com/def.png",
      width: 30,
      height: 40,
      attribution: "https://flickr.example/x",
    },
  ]);

  // Definition side replacement leaves the word side alone.
  const { client: defClient, calls: defCalls } = makeClient((call) => {
    if (call.method === "GET") return { body: envelope({ studiableItem: [clone(EXISTING_CARD)] }) };
    return { body: envelope({}) };
  });
  const defUpdated = await defClient.attachImage(77, 9001, "definition", {
    code: 555,
    imageUrl: "https://o.quizlet.com/newdef.png",
  });
  const defSaved = jsonBody(defCalls[1]).data[0];
  assert.deepEqual(defSaved.cardSides[0].media, EXISTING_CARD.cardSides[0].media);
  assert.deepEqual(defSaved.cardSides[1].media, [
    { type: 2, code: "555", url: "https://o.quizlet.com/newdef.png", attribution: null },
    { type: 1, languageCode: "en", plainText: "hello", richText: null },
  ]);
  assert.equal(defUpdated.definitionImageUrl, "https://o.quizlet.com/newdef.png");
  assert.equal(defUpdated.termImageUrl, "https://o.quizlet.com/word.png");

  await rejectsWithCode(
    () => client.attachImage(77, 9001, "word", { code: "c" }),
    ErrorCode.INVALID_ARGUMENT,
    'side must be "term" or "definition".',
  );
  await rejectsWithCode(() => client.attachImage(77, 9001, "term", {}), ErrorCode.INVALID_ARGUMENT, "requires a code");
  await rejectsWithCode(() => client.attachImage(77, 404, "term", { code: "c" }), ErrorCode.NOT_FOUND);
});

test("client: removeImage strips the type-2 media on one side only, keeping text and the other side", async () => {
  const { client, calls } = makeClient((call) => {
    if (call.method === "GET") return { body: envelope({ studiableItem: [clone(EXISTING_CARD)] }) };
    return { body: envelope({ studiableItem: jsonBody(call).data }) };
  });
  const updated = await client.removeImage(77, 9001, "term");
  const saved = jsonBody(calls[1]).data[0];
  assert.deepEqual(saved.cardSides[0].media, [{ type: 1, languageCode: "en", plainText: "hola", richText: null }]);
  assert.deepEqual(saved.cardSides[1].media, EXISTING_CARD.cardSides[1].media);
  assert.equal(updated.termImageUrl, null);
  assert.equal(updated.definitionImageUrl, "https://o.quizlet.com/def.png");
  assert.deepEqual(updated.images, [
    {
      side: "definition",
      url: "https://o.quizlet.com/def.png",
      width: 30,
      height: 40,
      attribution: "https://flickr.example/x",
    },
  ]);
  assert.equal(updated.term, "hola");

  await rejectsWithCode(() => client.removeImage(77, 9001, "both"), ErrorCode.INVALID_ARGUMENT);
  await rejectsWithCode(() => client.removeImage(77, 404, "term"), ErrorCode.NOT_FOUND);
});

test("client: uploadImageFromFile posts multipart FormData with the sniffed mime type", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quizlet-mcp-upload-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const imagePath = path.join(dir, "pic.png");
  await fs.writeFile(imagePath, PNG_BYTES);

  const { client, calls } = makeClient(() => ({
    body: envelope({
      image: [{ id: "321", code: "uploaded-code", _legacyUrl: "https://o.quizlet.com/up.png", width: 12, height: 34 }],
    }),
  }));
  const image = await client.uploadImageFromFile(imagePath);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(pathOf(calls[0]), "/webapi/3.2/images");
  assert.ok(calls[0].body instanceof FormData, "request body must be FormData");
  assert.equal(calls[0].headers["Content-Type"], undefined, "fetch must set the multipart boundary itself");
  const form = calls[0].body;
  assert.equal(form.get("data"), "[{}]");
  const file = form.get("image[]");
  assert.equal(file.name, "pic.png");
  assert.equal(file.type, "image/png");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), PNG_BYTES);
  assert.deepEqual(image, {
    id: 321,
    code: "uploaded-code",
    url: "https://o.quizlet.com/up.png",
    width: 12,
    height: 34,
    attribution: null,
  });

  const { client: noRecordClient } = makeClient(() => ({ body: envelope({}) }));
  await rejectsWithCode(
    () => noRecordClient.uploadImageFromFile(imagePath),
    ErrorCode.UPSTREAM_ERROR,
    "did not return the uploaded image record",
  );

  await rejectsWithCode(
    () => client.uploadImageFromFile(path.join(dir, "missing.png")),
    ErrorCode.INVALID_ARGUMENT,
    "Image file not found",
  );
});

test("client: uploadAndAttachImage uploads then attaches the image to the definition side by default", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quizlet-mcp-attach-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const imagePath = path.join(dir, "pic.jpg");
  await fs.writeFile(imagePath, JPEG_BYTES);

  const { client, calls } = makeClient((call) => {
    const url = new URL(call.url);
    if (call.method === "POST" && url.pathname === "/webapi/3.2/images") {
      return {
        body: envelope({
          image: [{ id: 7, code: "up-1", url: "https://o.quizlet.com/up1.png", width: 10, height: 10 }],
        }),
      };
    }
    if (call.method === "GET") return { body: envelope({ studiableItem: [clone(EXISTING_CARD)] }) };
    if (call.method === "POST" && url.pathname === "/webapi/3.4/studiable-item-documents/save") {
      return { body: envelope({ studiableItem: jsonBody(call).data }) };
    }
    throw new Error(`Unexpected request: ${call.method} ${call.url}`);
  });

  const result = await client.uploadAndAttachImage({ setId: 77, cardId: 9001, imagePath });
  assert.equal(calls.length, 3);
  assert.equal(result.image.code, "up-1");
  assert.equal(result.image.url, "https://o.quizlet.com/up1.png");
  assert.equal(result.card.definitionImageUrl, "https://o.quizlet.com/up1.png");
  assert.equal(result.card.termImageUrl, "https://o.quizlet.com/word.png");
  const saved = jsonBody(calls[2]).data[0];
  assert.equal(saved.cardSides[1].media[0].code, "up-1");
  assert.equal(saved.cardSides[1].media.filter((entry) => Number(entry.type) === 2).length, 1);
  assert.equal(saved.cardSides[1].media[1].plainText, "hello");
  assert.equal(saved.cardSides[0].media[0].code, "img-word");
});

test("client: searchImages validates query and maps image models", async () => {
  const { client, calls } = makeClient(() => ({
    body: envelope({
      image: [
        { id: "1", code: "c1", _legacyUrl: "https://o.quizlet.com/1.jpg", width: 100, height: 50, attribution: "attr" },
        { id: 2, code: "c2", url: "https://o.quizlet.com/2.jpg" },
      ],
    }),
  }));
  const images = await client.searchImages("  moon ", { perPage: 10, language: "fr" });
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/webapi/3.4/images/search");
  assert.equal(url.searchParams.get("query"), "moon");
  assert.equal(url.searchParams.get("perPage"), "10");
  assert.equal(url.searchParams.get("languages[0]"), "fr");
  assert.deepEqual(images, [
    { id: 1, code: "c1", url: "https://o.quizlet.com/1.jpg", width: 100, height: 50, attribution: "attr" },
    { id: 2, code: "c2", url: "https://o.quizlet.com/2.jpg", width: null, height: null, attribution: null },
  ]);

  await rejectsWithCode(() => client.searchImages(""), ErrorCode.INVALID_ARGUMENT);
});

// ------------------------------------------------------------------ folders

test("client: folder listing, create, get, update, and delete", async () => {
  // listFolders
  {
    const { client, calls } = makeClient(() => ({
      body: envelope({
        folder: [
          { id: 1, name: "F1", description: "desc", numSets: 2, _webUrl: "https://quizlet.com/folder/1" },
          { id: 2, name: "Deleted", isDeleted: true },
        ],
      }),
    }));
    const folders = await client.listFolders();
    const url = new URL(calls[0].url);
    assert.equal(url.pathname, "/webapi/3.2/folders");
    assert.equal(url.searchParams.get("filters[isDeleted]"), "false");
    assert.equal(url.searchParams.get("filters[isHidden]"), "false");
    assert.equal(url.searchParams.get("filters[personId]"), String(USER_ID));
    assert.equal(url.searchParams.get("include[folder][]"), "user");
    assert.equal(url.searchParams.get("page"), "1");
    assert.equal(folders.length, 1);
    assert.equal(folders[0].id, 1);
    assert.equal(folders[0].name, "F1");
    assert.equal(folders[0].url, "https://quizlet.com/folder/1");
  }

  // createFolder
  {
    const { client, calls } = makeClient(() => ({
      body: envelope({ folder: [{ id: 10, name: "Biology", description: "stuff", isHidden: false }] }),
    }));
    const folder = await client.createFolder({ name: " Biology ", description: "stuff" });
    assert.equal(calls[0].method, "POST");
    assert.equal(pathOf(calls[0]), "/webapi/3.2/folders/save");
    assert.equal(paramsOf(calls[0]).get("_method"), "PUT");
    assert.deepEqual(jsonBody(calls[0]), { data: [{ name: "Biology", description: "stuff" }] });
    assert.equal(folder.id, 10);
    assert.equal(folder.name, "Biology");

    const { client: noDescClient, calls: noDescCalls } = makeClient(() => ({
      body: envelope({ folder: [{ id: 11, name: "Plain" }] }),
    }));
    await noDescClient.createFolder({ name: "Plain" });
    assert.deepEqual(jsonBody(noDescCalls[0]), { data: [{ name: "Plain" }] });
  }
  {
    const { client, calls } = makeClient(() => ({ body: envelope({}) }));
    await rejectsWithCode(() => client.createFolder({ name: "   " }), ErrorCode.INVALID_ARGUMENT);
    await rejectsWithCode(() => client.createFolder({ name: "X" }), ErrorCode.UPSTREAM_ERROR, "did not return an ID");
    assert.equal(calls.length, 1);
  }

  // updateFolder (fetch existing first, then save)
  {
    const { client, calls } = makeClient((call) => {
      if (call.method === "GET")
        return { body: envelope({ folder: [{ id: 10, name: "Old", description: "old desc" }] }) };
      return { body: envelope({ folder: [{ id: 10, name: "New", description: "new desc", isHidden: false }] }) };
    });
    const folder = await client.updateFolder(10, { name: "New", description: "new desc" });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, "GET");
    assert.equal(pathOf(calls[0]), "/webapi/3.2/folders/10");
    assert.equal(paramsOf(calls[0]).get("include[folder][]"), "user");
    assert.equal(calls[1].method, "POST");
    assert.equal(pathOf(calls[1]), "/webapi/3.2/folders/save");
    assert.deepEqual(jsonBody(calls[1]), { data: [{ id: 10, name: "New", description: "new desc" }] });
    assert.equal(folder.name, "New");
  }
  {
    // Fallback merges with the existing folder when the save response omits the model.
    const { client, calls } = makeClient((call) => {
      if (call.method === "GET")
        return { body: envelope({ folder: [{ id: 10, name: "Old", description: "old desc", isHidden: true }] }) };
      return { body: envelope({}) };
    });
    const folder = await client.updateFolder(10, { name: "New" });
    assert.deepEqual(jsonBody(calls[1]), { data: [{ id: 10, name: "New" }] });
    assert.equal(folder.id, 10);
    assert.equal(folder.name, "New");
    assert.equal(folder.description, "old desc");
    assert.equal(folder.isHidden, true);

    await rejectsWithCode(() => client.updateFolder(10, {}), ErrorCode.INVALID_ARGUMENT);
  }

  // getFolder / deleteFolder
  {
    const { client, calls } = makeClient((call) =>
      call.method === "GET" ? { body: envelope({ folder: [{ id: 10, name: "F" }] }) } : { body: {} },
    );
    const folder = await client.getFolder(10);
    assert.equal(folder.id, 10);
    assert.equal(paramsOf(calls[0]).get("include[folder][]"), "user");
    const result = await client.deleteFolder(10);
    assert.equal(calls[1].method, "DELETE");
    assert.equal(pathOf(calls[1]), "/webapi/3.2/folders/10");
    assert.deepEqual(result, { deleted: true, folderId: 10 });

    const { client: missingClient } = makeClient(() => ({ body: envelope({}) }));
    await rejectsWithCode(() => missingClient.getFolder(99), ErrorCode.NOT_FOUND, "Quizlet folder 99 was not found.");
  }
});

test("client: folder items and adding/removing sets", async () => {
  // listFolderItems
  {
    const { client, calls } = makeClient(() => ({
      body: envelope({
        folderStudyMaterial: [
          { id: 5, folderId: 10, studyMaterialId: 77, studyMaterialType: 1, extra: "ignored" },
          { id: 6, folderId: 10, setId: 88, studyMaterialType: 1 },
          { id: 7, folderId: 10, setId: 99, studyMaterialType: 1, isDeleted: true },
        ],
      }),
    }));
    const items = await client.listFolderItems(10);
    assert.equal(pathOf(calls[0]), "/webapi/3.4/folder-study-materials");
    assert.equal(paramsOf(calls[0]).get("filters[folderId]"), "10");
    assert.equal(paramsOf(calls[0]).get("page"), "1");
    assert.deepEqual(items, [
      { id: 5, folderId: 10, setId: 77, studyMaterialType: 1 },
      { id: 6, folderId: 10, setId: 88, studyMaterialType: 1 },
    ]);
  }

  // addSetToFolder (POST with data[0][...] query params, no body)
  {
    const { client, calls } = makeClient(() => ({
      body: envelope({ folderStudyMaterial: [{ id: 5, folderId: 10, setId: 77, studyMaterialType: 1 }] }),
    }));
    const result = await client.addSetToFolder(10, 77);
    assert.equal(calls[0].method, "POST");
    assert.equal(pathOf(calls[0]), "/webapi/3.4/folder-study-materials/save");
    const params = paramsOf(calls[0]);
    assert.equal(params.get("data[0][studyMaterialId]"), "77");
    assert.equal(params.get("data[0][studyMaterialType]"), "1");
    assert.equal(params.get("data[0][folderId]"), "10");
    assert.equal(calls[0].body, undefined);
    assert.deepEqual(result, {
      added: true,
      folderId: 10,
      setId: 77,
      item: { id: 5, folderId: 10, setId: 77, studyMaterialType: 1 },
    });

    const { client: emptyClient } = makeClient(() => ({ body: envelope({}) }));
    assert.equal((await emptyClient.addSetToFolder(10, 77)).item, null);
  }

  // removeSetFromFolder: find the active folderStudyMaterial row, then DELETE it by id.
  {
    const { client, calls } = makeClient((call) =>
      call.method === "GET"
        ? {
            body: envelope({
              folderStudyMaterial: [
                { id: 5, folderId: 10, setId: 77, studyMaterialType: 1 },
                { id: 9, folderId: 10, setId: 77, studyMaterialType: 1, isDeleted: true },
              ],
            }),
          }
        : { body: envelope({ folderStudyMaterial: [{ id: 5, isDeleted: true }] }) },
    );
    const result = await client.removeSetFromFolder(10, 77);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, "GET");
    assert.equal(pathOf(calls[0]), "/webapi/3.4/folder-study-materials");
    assert.equal(paramsOf(calls[0]).get("filters[folderId]"), "10");
    assert.equal(paramsOf(calls[0]).get("page"), "1");
    assert.equal(calls[1].method, "DELETE");
    assert.equal(pathOf(calls[1]), "/webapi/3.4/folder-study-materials/5");
    assert.equal(calls[1].body, undefined);
    assert.deepEqual(result, { removed: true, folderId: 10, setId: 77 });

    const { client: absentClient, calls: absentCalls } = makeClient(() => ({
      body: envelope({ folderStudyMaterial: [] }),
    }));
    assert.deepEqual(await absentClient.removeSetFromFolder(10, 77), { removed: false, folderId: 10, setId: 77 });
    assert.equal(absentCalls.length, 1);
  }
});

// ------------------------------------------------------------------ classes & schools

test("client: listClasses joins memberships with included classes and schools", async () => {
  const { client, calls } = makeClient(() => ({
    body: envelope({
      classMembership: [
        { classId: 500, userId: USER_ID, lastVisited: 111 },
        { classId: 501, userId: USER_ID, isDeleted: true },
      ],
      class: [
        {
          id: 500,
          title: "Bio",
          schoolId: 9,
          membersCanInvite: true,
          membersCanPost: false,
          _numMembers: 12,
          numSets: 3,
        },
        { id: 502, title: "No school" },
      ],
      school: [{ id: 9, name: "University of Manchester", city: "Manchester" }],
    }),
  }));
  const classes = await client.listClasses();
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/webapi/3.2/class-memberships");
  assert.equal(url.searchParams.get("filters[userId]"), String(USER_ID));
  assert.equal(url.searchParams.get("filters[isDeleted]"), "false");
  assert.equal(url.searchParams.get("include[classMembership][class]"), "school");
  assert.equal(url.searchParams.get("page"), "1");
  assert.equal(classes.length, 1);
  assert.deepEqual(classes[0].membership, {
    classId: 500,
    userId: USER_ID,
    lastVisited: 111,
    timestamp: null,
    isDeleted: false,
  });
  assert.equal(classes[0].id, 500);
  assert.equal(classes[0].title, "Bio");
  assert.equal(classes[0].schoolName, "University of Manchester");
  assert.equal(classes[0].membersCanInvite, true);
  assert.equal(classes[0].membersCanPost, false);
  assert.equal(classes[0].numMembers, 12);
  assert.equal(classes[0].numSets, 3);
  assert.equal(classes[0].url, "https://quizlet.com/class/500");

  // Membership without an included class model yields a minimal entry.
  const { client: minimalClient } = makeClient(() => ({
    body: envelope({ classMembership: [{ classId: 502, userId: USER_ID }] }),
  }));
  const minimal = await minimalClient.listClasses();
  assert.equal(minimal.length, 1);
  assert.equal(minimal[0].id, 502);
  assert.equal(minimal[0].title, "");
  assert.equal(minimal[0].membership.classId, 502);
});

test("client: getClass fetches the class plus its sets and members in parallel", async () => {
  const { client, calls } = makeClient((call) => {
    const url = new URL(call.url);
    if (url.pathname === "/webapi/3.2/classes/500") {
      return {
        body: envelope({
          class: [
            {
              id: 500,
              title: "Bio",
              description: "D",
              schoolId: 9,
              school: { id: 9, name: "Uni" },
              creatorId: 1,
              membersCanInvite: true,
              membersCanPost: true,
              _numMembers: 2,
            },
          ],
        }),
      };
    }
    if (url.pathname === "/webapi/3.2/class-sets") {
      return {
        body: envelope({
          classSet: [
            {
              classId: 500,
              setId: 77,
              studyMaterialType: 1,
              canEdit: true,
              set: { id: 77, title: "Cells", _numTerms: 10 },
            },
            { classId: 500, setId: 78, isDeleted: true },
          ],
        }),
      };
    }
    if (url.pathname === "/webapi/3.2/class-memberships") {
      return {
        body: envelope({
          classMembership: [
            { classId: 500, userId: 1, lastVisited: 50 },
            { classId: 500, userId: 2, isDeleted: true },
          ],
        }),
      };
    }
    throw new Error(`Unexpected request: ${call.url}`);
  });

  const detail = await client.getClass(500);
  assert.equal(calls.length, 3);
  const classCall = calls.find((call) => pathOf(call) === "/webapi/3.2/classes/500");
  assert.equal(paramsOf(classCall).get("include[class][]"), "school");
  const setsCall = calls.find((call) => pathOf(call) === "/webapi/3.2/class-sets");
  assert.equal(paramsOf(setsCall).get("filters[classId]"), "500");
  assert.equal(paramsOf(setsCall).get("filters[isDeleted]"), "false");
  assert.equal(paramsOf(setsCall).get("page"), "1");
  const membersCall = calls.find((call) => pathOf(call) === "/webapi/3.2/class-memberships");
  assert.equal(paramsOf(membersCall).get("filters[classId]"), "500");
  assert.equal(paramsOf(membersCall).get("filters[isDeleted]"), "false");
  assert.equal(paramsOf(membersCall).get("page"), "1");

  assert.equal(detail.class.id, 500);
  assert.equal(detail.class.schoolName, "Uni");
  assert.equal(detail.sets.length, 1);
  assert.equal(detail.sets[0].classId, 500);
  assert.equal(detail.sets[0].setId, 77);
  assert.equal(detail.sets[0].canEdit, true);
  assert.equal(detail.sets[0].set.title, "Cells");
  assert.deepEqual(detail.members, [{ classId: 500, userId: 1, lastVisited: 50, timestamp: null, isDeleted: false }]);

  const { client: missingClient, calls: missingCalls } = makeClient(() => ({ body: envelope({}) }));
  await rejectsWithCode(() => missingClient.getClass(999), ErrorCode.NOT_FOUND, "Quizlet class 999 was not found.");
  assert.equal(missingCalls.length, 1);
});

test("client: searchSchools maps school models and validates input", async () => {
  const { client, calls } = makeClient(() => ({
    body: envelope({
      school: [
        {
          id: "3195076",
          name: "University of Manchester",
          city: "Manchester",
          state: null,
          country: "United Kingdom",
          countryCode: "GB",
          latitude: 53.4668,
          longitude: -2.2339,
        },
      ],
    }),
  }));
  const schools = await client.searchSchools("  manchester ", { perPage: 3 });
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/webapi/3.4/schools/search");
  assert.equal(url.searchParams.get("query"), "manchester");
  assert.equal(url.searchParams.get("perPage"), "3");
  assert.equal(url.searchParams.get("isFilterSearch"), "false");
  assert.equal(schools.length, 1);
  assert.equal(schools[0].id, 3195076);
  assert.equal(schools[0].name, "University of Manchester");
  assert.equal(schools[0].countryCode, "GB");

  await rejectsWithCode(() => client.searchSchools(""), ErrorCode.INVALID_ARGUMENT);
});

test("client: createClass posts snake_case fields, validates, and requires an id", async () => {
  const { client, calls } = makeClient(() => ({
    body: envelope({
      class: [
        {
          id: 33261884,
          title: "Bio 101",
          description: "d",
          schoolId: 3195076,
          school: { id: 3195076, name: "University of Manchester" },
          creatorId: USER_ID,
          membersCanInvite: false,
          membersCanPost: true,
        },
      ],
    }),
  }));
  const cls = await client.createClass({
    title: " Bio 101 ",
    schoolId: 3195076,
    description: "d",
    membersCanInvite: false,
    membersCanPost: true,
  });
  assert.equal(calls[0].method, "POST");
  assert.equal(pathOf(calls[0]), "/webapi/3.2/classes/save");
  assert.equal(paramsOf(calls[0]).get("_method"), "PUT");
  assert.deepEqual(jsonBody(calls[0]), {
    data: [
      {
        title: "Bio 101",
        description: "d",
        members_can_invite: false,
        members_can_post: true,
        schoolId: 3195076,
      },
    ],
  });
  assert.equal(cls.id, 33261884);
  assert.equal(cls.title, "Bio 101");
  assert.equal(cls.schoolName, "University of Manchester");
  assert.equal(cls.membersCanInvite, false);
  assert.equal(cls.membersCanPost, true);
  assert.equal(cls.url, "https://quizlet.com/class/33261884");

  // Default permissions are true.
  const { client: defaultsClient, calls: defaultsCalls } = makeClient(() => ({
    body: envelope({ class: [{ id: 1, title: "Defaults" }] }),
  }));
  await defaultsClient.createClass({ title: "Defaults", schoolId: "3195076" });
  assert.deepEqual(jsonBody(defaultsCalls[0]), {
    data: [{ title: "Defaults", description: "", members_can_invite: true, members_can_post: true, schoolId: 3195076 }],
  });

  const { client: invalidClient, calls: invalidCalls } = makeClient(() => ({ body: envelope({}) }));
  await rejectsWithCode(() => invalidClient.createClass({ title: " ", schoolId: 1 }), ErrorCode.INVALID_ARGUMENT);
  await rejectsWithCode(() => invalidClient.createClass({ title: "X", schoolId: 0 }), ErrorCode.INVALID_ARGUMENT);
  await rejectsWithCode(() => invalidClient.createClass({ title: "X", schoolId: "abc" }), ErrorCode.INVALID_ARGUMENT);
  await rejectsWithCode(() => invalidClient.createClass({ title: "X", schoolId: 1.5 }), ErrorCode.INVALID_ARGUMENT);
  assert.equal(invalidCalls.length, 0);

  const { client: noIdClient } = makeClient(() => ({ body: envelope({ class: [{}] }) }));
  await rejectsWithCode(
    () => noIdClient.createClass({ title: "X", schoolId: 1 }),
    ErrorCode.UPSTREAM_ERROR,
    "did not return an ID",
  );
});

test("client: updateClass merges existing values, aborts when the fetch fails, and validates fields", async () => {
  // Happy path: fetch existing class, merge changes, post full snake_case payload.
  {
    const { client, calls } = makeClient((call) => {
      if (call.method === "GET") {
        return {
          body: envelope({
            class: [
              {
                id: 500,
                title: "Old",
                description: "old",
                schoolId: 9,
                membersCanInvite: true,
                membersCanPost: true,
                creatorId: 1,
              },
            ],
          }),
        };
      }
      const data = jsonBody(call).data[0];
      return {
        body: envelope({
          class: [
            {
              id: data.id,
              title: data.title,
              description: data.description,
              schoolId: data.schoolId,
              membersCanInvite: data.members_can_invite,
              membersCanPost: data.members_can_post,
            },
          ],
        }),
      };
    });
    const cls = await client.updateClass(500, { title: "New", membersCanInvite: false });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, "GET");
    assert.equal(pathOf(calls[0]), "/webapi/3.2/classes/500");
    assert.equal(calls[1].method, "POST");
    assert.equal(pathOf(calls[1]), "/webapi/3.2/classes/save");
    assert.deepEqual(jsonBody(calls[1]), {
      data: [
        {
          id: 500,
          title: "New",
          description: "old",
          schoolId: 9,
          members_can_invite: false,
          members_can_post: true,
        },
      ],
    });
    assert.equal(cls.id, 500);
    assert.equal(cls.title, "New");
    assert.equal(cls.description, "old");
    assert.equal(cls.schoolId, 9);
    assert.equal(cls.membersCanInvite, false);
    assert.equal(cls.membersCanPost, true);

    await rejectsWithCode(
      () => client.updateClass(500, {}),
      ErrorCode.INVALID_ARGUMENT,
      "Provide at least one field to update.",
    );
  }

  // Existing fetch fails: abort the update; never write synthesised blank fields.
  {
    const { client, calls } = makeClient((call) => {
      if (call.method === "GET") return { status: 500, body: "" };
      return { body: envelope({}) };
    });
    await rejectsWithCode(
      () => client.updateClass(500, { description: "only desc" }),
      ErrorCode.UPSTREAM_ERROR,
      "Could not load Quizlet class 500 before updating",
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
  }

  // Class missing from the GET response: NOT_FOUND, nothing posted.
  {
    const { client, calls } = makeClient(() => ({ body: envelope({}) }));
    await rejectsWithCode(
      () => client.updateClass(500, { title: "x" }),
      ErrorCode.NOT_FOUND,
      "Quizlet class 500 was not found.",
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
  }
});

test("client: class delete, join, leave, addSetToClass and removeSetFromClass", async () => {
  // deleteClass
  {
    const { client, calls } = makeClient(() => ({ body: {} }));
    const result = await client.deleteClass(500);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "https://quizlet.com/webapi/3.2/classes/500?_method=DELETE");
    assert.equal(calls[0].body, undefined);
    assert.deepEqual(result, { deleted: true, classId: 500 });
  }

  // joinClass
  {
    const { client, calls } = makeClient(() => ({ body: {} }));
    const result = await client.joinClass(500);
    assert.equal(calls[0].method, "POST");
    assert.equal(pathOf(calls[0]), "/webapi/3.2/class-memberships/save");
    assert.equal(paramsOf(calls[0]).get("_method"), "PUT");
    assert.deepEqual(jsonBody(calls[0]), { data: [{ classId: 500, userId: USER_ID }] });
    assert.deepEqual(result, { joined: true, classId: 500 });
  }

  // leaveClass: native DELETE on class-memberships (class-memberships/save?_method=DELETE is a 404).
  {
    const { client, calls } = makeClient(() => ({ body: {} }));
    const result = await client.leaveClass(500);
    assert.equal(calls[0].method, "DELETE");
    assert.equal(pathOf(calls[0]), "/webapi/3.2/class-memberships");
    assert.equal(paramsOf(calls[0]).get("_method"), null);
    assert.deepEqual(jsonBody(calls[0]), { data: [{ classId: 500, userId: USER_ID }] });
    assert.deepEqual(result, { left: true, classId: 500 });
  }

  // addSetToClass (POST with query params, no body)
  {
    const { client, calls } = makeClient(() => ({
      body: envelope({ classSet: [{ classId: 500, setId: 77, studyMaterialType: 1, canEdit: true }] }),
    }));
    const result = await client.addSetToClass(500, 77);
    assert.equal(calls[0].method, "POST");
    assert.equal(pathOf(calls[0]), "/webapi/3.2/class-sets/save");
    assert.equal(paramsOf(calls[0]).get("data[0][classId]"), "500");
    assert.equal(paramsOf(calls[0]).get("data[0][setId]"), "77");
    assert.equal(calls[0].body, undefined);
    assert.deepEqual(result, {
      added: true,
      classId: 500,
      setId: 77,
      item: { classId: 500, setId: 77, studyMaterialType: 1, canEdit: true },
    });

    const { client: emptyClient } = makeClient(() => ({ body: envelope({}) }));
    assert.equal((await emptyClient.addSetToClass(500, 77)).item, null);
  }

  // removeSetFromClass (native DELETE with JSON body)
  {
    const { client, calls } = makeClient(() => ({ body: {} }));
    const result = await client.removeSetFromClass(500, 77);
    assert.equal(calls[0].method, "DELETE");
    assert.equal(pathOf(calls[0]), "/webapi/3.2/class-sets");
    assert.equal(calls[0].headers["Content-Type"], "application/json");
    assert.deepEqual(jsonBody(calls[0]), { data: [{ classId: 500, setId: 77 }] });
    assert.deepEqual(result, { removed: true, classId: 500, setId: 77 });
  }
});

// ------------------------------------------------------------------ copySet

function copySourceItems() {
  return [
    {
      id: 101,
      studiableContainerId: 100,
      studiableContainerType: 1,
      type: 2,
      rank: 5,
      creatorId: 1,
      isDeleted: false,
      cardSides: [
        {
          sideId: 0,
          label: "word",
          media: [
            { type: 2, code: "img-a", url: "https://o.quizlet.com/a.png", width: 10, height: 10, attribution: null },
            {
              type: 1,
              languageCode: "en",
              plainText: "alpha",
              richText: segmentsToDoc([{ text: "alpha", bold: true }]),
              ttsUrl: null,
              ttsSlowUrl: null,
            },
          ],
          distractors: [],
        },
        {
          sideId: 1,
          label: "definition",
          media: [{ type: 1, languageCode: "en", plainText: "first", richText: null }],
          distractors: [],
        },
      ],
    },
    {
      id: 102,
      studiableContainerId: 100,
      studiableContainerType: 1,
      type: 2,
      rank: 2,
      creatorId: 1,
      isDeleted: false,
      cardSides: [
        {
          sideId: 0,
          label: "word",
          media: [{ type: 1, languageCode: "en", plainText: "beta", richText: null }],
          distractors: [],
        },
        {
          sideId: 1,
          label: "definition",
          media: [
            { type: 2, code: "img-b", url: "https://o.quizlet.com/b.png", width: 20, height: 20, attribution: null },
            { type: 1, languageCode: "en", plainText: "second", richText: null },
          ],
          distractors: [],
        },
      ],
    },
  ];
}

test("client: copySet creates a draft copy, batch-saves re-indexed cloned cards without source ids, and reuses titles", async () => {
  const { client, calls } = makeClient((call) => {
    const url = new URL(call.url);
    if (call.method === "GET" && url.pathname === "/webapi/3.2/sets/100") {
      return {
        body: envelope({
          set: [
            { id: 100, title: "Cells", description: "d", wordLang: "en", defLang: "fr", accessType: 0, _numTerms: 2 },
          ],
        }),
      };
    }
    if (call.method === "GET" && url.pathname === "/webapi/3.4/studiable-item-documents") {
      return { body: envelope({ studiableItem: copySourceItems() }) };
    }
    if (call.method === "POST" && url.pathname === "/webapi/3.2/sets/save") {
      const data = jsonBody(call).data[0];
      return { body: envelope({ set: [{ id: 200, ...data, publishedTimestamp: 0 }] }) };
    }
    if (call.method === "POST" && url.pathname === "/webapi/3.4/studiable-item-documents/save") {
      const body = jsonBody(call);
      return { body: envelope({ studiableItem: body.data.map((item, index) => ({ ...item, id: 300 + index })) }) };
    }
    throw new Error(`Unexpected request: ${call.method} ${call.url}`);
  });

  const result = await client.copySet(100);
  assert.equal(result.sourceSetId, 100);
  assert.equal(result.set.id, 200);
  assert.equal(result.set.title, "Cells (copy)");
  assert.equal(calls.length, 4);

  const createCall = calls.find((call) => call.method === "POST" && pathOf(call) === "/webapi/3.2/sets/save");
  assert.deepEqual(jsonBody(createCall), {
    data: [{ title: "Cells (copy)", description: "d", wordLang: "en", defLang: "fr", accessType: 0 }],
  });

  const saveCall = calls.find(
    (call) => call.method === "POST" && pathOf(call) === "/webapi/3.4/studiable-item-documents/save",
  );
  const payload = jsonBody(saveCall).data;
  assert.equal(payload.length, 2);
  // Sorted by original rank (2 then 5) and re-indexed 0, 1.
  assert.deepEqual(
    payload.map((item) => item.rank),
    [0, 1],
  );
  assert.deepEqual(
    payload.map((item) => item.cardSides[0].media.find((media) => Number(media.type) === 1).plainText),
    ["beta", "alpha"],
  );
  for (const item of payload) {
    assert.equal("id" in item, false, "copied items must not carry the source item id");
    assert.equal(item.studiableContainerId, 200);
    assert.equal(item.studiableContainerType, 1);
    assert.equal(item.type, 2);
    assert.equal(item.cardSides.length, 2);
  }
  const sourceItems = copySourceItems();
  const alphaItem = payload.find((item) => item.cardSides[0].media.some((media) => media.plainText === "alpha"));
  assert.deepEqual(alphaItem.cardSides, sourceItems[0].cardSides);
  assert.notEqual(alphaItem.cardSides, sourceItems[0].cardSides);
  assert.equal(alphaItem.cardSides[0].media[0].code, "img-a");
  assert.equal(alphaItem.cardSides[0].label, "word");
  assert.equal(alphaItem.cardSides[1].label, "definition");
  assert.deepEqual(alphaItem.cardSides[0].distractors, []);

  // Custom title and accessType are passed through.
  const { client: customClient, calls: customCalls } = makeClient((call) => {
    const url = new URL(call.url);
    if (call.method === "GET" && url.pathname === "/webapi/3.2/sets/100") {
      return { body: envelope({ set: [{ id: 100, title: "Cells", description: "", wordLang: "en", defLang: "en" }] }) };
    }
    if (call.method === "GET") return { body: envelope({ studiableItem: [] }) };
    const data = jsonBody(call).data[0];
    return { body: envelope({ set: [{ id: 201, title: data.title, accessType: data.accessType }] }) };
  });
  const custom = await customClient.copySet(100, { title: "My copy", accessType: 2 });
  assert.equal(custom.set.title, "My copy");
  const customCreate = customCalls.find((call) => call.method === "POST");
  assert.deepEqual(jsonBody(customCreate), {
    data: [{ title: "My copy", description: "", wordLang: "en", defLang: "en", accessType: 2 }],
  });
  assert.equal(customCalls.length, 3, "empty sets skip the studiable-items save");
});

test("client: copySet publishes when requested, rejects publishing fewer than two cards, and rolls back failures", async () => {
  const makeCopyHandler =
    ({ failSave = false, failDelete = false } = {}) =>
    (call) => {
      const url = new URL(call.url);
      if (call.method === "GET" && url.pathname === "/webapi/3.2/sets/100") {
        return {
          body: envelope({ set: [{ id: 100, title: "Cells", description: "d", wordLang: "en", defLang: "en" }] }),
        };
      }
      if (call.method === "GET" && url.pathname === "/webapi/3.4/studiable-item-documents") {
        return { body: envelope({ studiableItem: copySourceItems() }) };
      }
      if (call.method === "POST" && url.pathname === "/webapi/3.2/sets/save") {
        const data = jsonBody(call).data[0];
        if (data.publishedTimestamp !== undefined) {
          return {
            body: envelope({ set: [{ id: 200, title: "Cells (copy)", publishedTimestamp: data.publishedTimestamp }] }),
          };
        }
        return {
          body: envelope({
            set: [
              {
                id: 200,
                title: data.title,
                description: data.description,
                accessType: data.accessType,
                publishedTimestamp: 0,
              },
            ],
          }),
        };
      }
      if (call.method === "POST" && url.pathname === "/webapi/3.4/studiable-item-documents/save") {
        if (failSave) return { status: 500, body: { error: { message: "copy save failed" } } };
        return {
          body: envelope({ studiableItem: jsonBody(call).data.map((item, index) => ({ ...item, id: 400 + index })) }),
        };
      }
      if (call.method === "POST" && url.pathname === "/200/delete") {
        return failDelete ? { status: 500, body: { error: { message: "delete failed" } } } : { body: {} };
      }
      throw new Error(`Unexpected request: ${call.method} ${call.url}`);
    };

  // Published copy calls publishSet after saving cards.
  {
    const { client, calls } = makeClient(makeCopyHandler());
    const result = await client.copySet(100, { publication: "published" });
    assert.equal(result.set.published, true);
    assert.equal(result.sourceSetId, 100);
    const publishCall = calls.at(-1);
    assert.equal(pathOf(publishCall), "/webapi/3.2/sets/save");
    const publishData = jsonBody(publishCall).data[0];
    assert.equal(publishData.id, 200);
    assert.equal(typeof publishData.publishedTimestamp, "number");
  }

  // Publishing a set with fewer than two cards fails before creating anything.
  {
    const { client, calls } = makeClient((call) => {
      const url = new URL(call.url);
      if (url.pathname === "/webapi/3.2/sets/100") {
        return { body: envelope({ set: [{ id: 100, title: "Cells" }] }) };
      }
      return { body: envelope({ studiableItem: [copySourceItems()[0]] }) };
    });
    await rejectsWithCode(
      () => client.copySet(100, { publication: "published" }),
      ErrorCode.INVALID_ARGUMENT,
      "at least two cards",
    );
    assert.equal(calls.length, 2);
  }

  // Save failure rolls back (deletes) the new set and rethrows the save error.
  for (const failDelete of [false, true]) {
    const { client, calls } = makeClient(makeCopyHandler({ failSave: true, failDelete }));
    await rejectsWithCode(() => client.copySet(100), ErrorCode.UPSTREAM_ERROR, "copy save failed");
    const deleteCall = calls.find((call) => pathOf(call) === "/200/delete");
    assert.ok(deleteCall, "expected the new set to be deleted on rollback");
    assert.equal(deleteCall.method, "POST");
    assert.equal(calls.at(-1), deleteCall);
  }
});

test("client: enforces a response size cap and sanitizes upstream error details", async () => {
  const { client } = makeClient(() => ({ body: envelope({ set: [] }) }), { maxResponseBytes: 32 });
  await rejectsWithCode(() => client.listSets(), ErrorCode.UPSTREAM_ERROR, "larger than the 32 bytes limit");

  const { client: errorClient } = makeClient(() => ({
    status: 400,
    body: { error: { message: "<b>" + "x".repeat(600) + "</b>" } },
  }));
  await assert.rejects(
    () => errorClient.listSets(),
    (error) => {
      assert.ok(error instanceof QuizletError);
      assert.equal(error.code, ErrorCode.UPSTREAM_ERROR);
      assert.ok(!error.message.includes("<b>"), "markup should be stripped");
      assert.ok(error.message.length < 400, "detail should be capped");
      return true;
    },
  );
});
