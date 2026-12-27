import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { McpTestClient } from "../helpers/mcp-test-client.js";

// 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function setup(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "quizlet-mcp-e2e-"));
  const imagePath = path.join(dataDir, "pixel.png");
  await writeFile(imagePath, TINY_PNG);
  const client = new McpTestClient({ dataDir });
  t.after(async () => {
    await client.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { client, dataDir, imagePath };
}

test("every MCP tool works end-to-end against the mock runtime", async (t) => {
  const { client, imagePath } = await setup(t);

  // auth
  assert.equal((await client.call("auth_status")).authenticated, false);
  assert.equal((await client.call("auth_login")).status, "authenticated");
  const afterLogin = await client.call("auth_status");
  assert.equal(afterLogin.authenticated, true);
  assert.equal(afterLogin.userId, 1);

  // account & sets
  assert.equal((await client.call("account_get")).username, "mock-user");
  const sets = await client.call("sets_list");
  assert.equal(sets.length, 1);
  const seededSetId = sets[0].id;
  assert.equal((await client.call("sets_search", { query: "biology" })).length, 1);
  const gotSet = await client.call("set_get", { setId: seededSetId, includeCards: true });
  assert.equal(gotSet.cards.length, 2);

  const created = await client.call("set_create", { title: "Remote Biology", confirm: true });
  assert.equal(created.published, false);
  const withCards = await client.call("set_create_with_cards", {
    title: "Published Set",
    publication: "published",
    cards: [
      { term: "A", definition: "1" },
      { term: "B", definition: "2" },
    ],
    confirm: true,
  });
  assert.equal(withCards.set.published, true);
  assert.equal(withCards.cards.length, 2);

  const updated = await client.call("set_update", {
    setId: created.id,
    title: "Remote Cell Biology",
    accessType: 0,
    confirm: true,
  });
  assert.equal(updated.title, "Remote Cell Biology");
  assert.equal(updated.accessType, 0);
  assert.equal((await client.call("set_publish", { setId: created.id, confirm: true })).published, true);
  assert.equal((await client.call("set_unpublish", { setId: created.id, confirm: true })).accessType, 0);
  const copied = await client.call("set_copy", { setId: withCards.set.id, confirm: true });
  assert.equal(copied.set.title, "Published Set (copy)");
  assert.equal(copied.set.accessType, 0);
  assert.equal((await client.call("set_delete", { setId: copied.set.id, confirm: true })).deleted, true);

  // cards
  assert.equal((await client.call("cards_list", { setId: created.id })).length, 0);
  const added = await client.call("cards_add", {
    setId: created.id,
    cards: [
      { term: "Cell", definition: "Unit" },
      {
        termRichText: [{ text: "Bold", bold: true }],
        definitionRichText: [{ text: "Italic", italic: true, highlight: "yellow" }],
      },
    ],
    confirm: true,
  });
  assert.equal(added.added, 2);
  assert.equal(added.cards[1].term, "Bold");
  assert.deepEqual(added.cards[1].termRichText, [{ text: "Bold", bold: true }]);

  const single = await client.call("card_add", {
    setId: created.id,
    term: "DNA",
    definition: "Genetic code",
    confirm: true,
  });
  assert.equal(single.term, "DNA");
  const cardUpdated = await client.call("card_update", {
    setId: created.id,
    cardId: single.id,
    definition: "Hereditary material",
    rank: 5,
    confirm: true,
  });
  assert.equal(cardUpdated.definition, "Hereditary material");
  assert.equal(cardUpdated.rank, 5);

  // images
  const uploaded = await client.call("image_upload", { path: imagePath, confirm: true });
  assert.ok(uploaded.code);
  assert.ok((await client.call("image_search", { query: "moon" })).length >= 1);
  const attached = await client.call("image_upload_and_attach", {
    setId: created.id,
    cardId: single.id,
    path: imagePath,
    side: "term",
    confirm: true,
  });
  assert.ok(attached.card.termImageUrl);
  const removedImage = await client.call("image_remove", {
    setId: created.id,
    cardId: single.id,
    side: "term",
    confirm: true,
  });
  assert.equal(removedImage.termImageUrl, null);
  assert.equal(
    (await client.call("card_delete", { setId: created.id, cardId: single.id, confirm: true })).deleted,
    true,
  );

  // folders
  assert.equal((await client.call("folders_list")).length, 1);
  const folder = await client.call("folder_create", { name: "Probe Folder", confirm: true });
  assert.equal(folder.name, "Probe Folder");
  assert.equal(
    (await client.call("folder_update", { folderId: folder.id, name: "Renamed Folder", confirm: true })).name,
    "Renamed Folder",
  );
  assert.equal(
    (await client.call("folder_add_set", { folderId: folder.id, setId: seededSetId, confirm: true })).added,
    true,
  );
  assert.equal((await client.call("folder_get", { folderId: folder.id })).items.length, 1);
  assert.equal(
    (await client.call("folder_remove_set", { folderId: folder.id, setId: seededSetId, confirm: true })).removed,
    true,
  );
  assert.equal((await client.call("folder_delete", { folderId: folder.id, confirm: true })).deleted, true);

  // classes & schools
  const schools = await client.call("schools_search", { query: "mock" });
  assert.equal(schools.length, 1);
  const schoolId = schools[0].id;
  const classes = await client.call("classes_list");
  assert.equal(classes.length, 1);
  const classDetails = await client.call("class_get", { classId: classes[0].id });
  assert.equal(classDetails.class.title, "Mock Class");
  assert.equal(classDetails.sets.length, 1);

  const newClass = await client.call("class_create", { title: "Probe Class", schoolId, confirm: true });
  assert.equal(newClass.title, "Probe Class");
  const classUpdated = await client.call("class_update", {
    classId: newClass.id,
    description: "Updated",
    membersCanInvite: false,
    confirm: true,
  });
  assert.equal(classUpdated.membersCanInvite, false);
  assert.equal((await client.call("class_join", { classId: newClass.id, confirm: true })).joined, true);
  assert.equal(
    (await client.call("class_add_set", { classId: newClass.id, setId: seededSetId, confirm: true })).added,
    true,
  );
  assert.equal(
    (await client.call("class_remove_set", { classId: newClass.id, setId: seededSetId, confirm: true })).removed,
    true,
  );
  assert.equal((await client.call("class_leave", { classId: newClass.id, confirm: true })).left, true);
  assert.equal((await client.call("class_delete", { classId: newClass.id, confirm: true })).deleted, true);

  // study
  const session = await client.call("study_start", { setId: seededSetId, mode: "flashcards", shuffle: false });
  assert.equal(session.total, 2);
  assert.equal(session.currentCard.term, "cell");
  const halfway = await client.call("study_answer", { sessionId: session.id, correct: true });
  assert.equal(halfway.position, 1);
  assert.equal(halfway.correct, 1);
  const completed = await client.call("study_answer", { sessionId: session.id, response: "cell division" });
  assert.equal(completed.completed, true);
  assert.equal(completed.correct, 2);
  assert.equal((await client.call("study_status", { sessionId: session.id })).completed, true);

  const mc = await client.call("study_start", { setId: seededSetId, mode: "multiple-choice" });
  assert.equal(mc.currentCard.choices.length, 2);
  assert.equal(mc.currentCard.correctIndex, undefined);
  assert.equal((await client.call("study_answer", { sessionId: mc.id, response: "A" })).answered, 1);
  assert.equal((await client.call("study_end", { sessionId: mc.id })).completed, true);

  // remote_request
  assert.equal((await client.call("remote_request", { path: "/latest", method: "GET" })).mock, true);
  const remotePost = await client.call("remote_request", {
    path: "/webapi/3.2/sets/save?_method=PUT",
    method: "POST",
    body: { data: [] },
    confirm: true,
  });
  assert.equal(remotePost.method, "POST");

  // logout
  assert.equal((await client.call("auth_logout", { confirm: true })).loggedOut, true);
  assert.equal((await client.call("auth_status")).authenticated, false);
});

test("confirm gating, validation and error results", async (t) => {
  const { client } = await setup(t);
  await client.call("auth_login");

  const missingConfirm = await client.callRaw("set_delete", { setId: 1001 });
  assert.equal(missingConfirm.isError, true);

  const remoteNoConfirm = await client.callRaw("remote_request", { path: "/webapi/x", method: "POST" });
  assert.equal(remoteNoConfirm.isError, true);
  assert.equal(remoteNoConfirm._meta["quizlet-mcp/error"].code, "invalid_argument");

  const methodOverrideNoConfirm = await client.callRaw("remote_request", {
    path: "/webapi/3.2/sets/1?_method=DELETE",
    method: "GET",
  });
  assert.equal(methodOverrideNoConfirm.isError, true);
  assert.equal(methodOverrideNoConfirm._meta["quizlet-mcp/error"].code, "invalid_argument");

  // URL-encoded and double-encoded _method overrides must also require confirmation.
  for (const path of [
    "/webapi/3.2/sets/1?%5Fmethod=DELETE",
    "/webapi/3.2/sets/1?%255Fmethod=DELETE",
    "/webapi/3.2/sets/1?%25255Fmethod=DELETE",
    "/webapi/3.2/sets/1?x=1&%5fmethod=delete",
  ]) {
    const encodedOverride = await client.callRaw("remote_request", { path, method: "GET" });
    assert.equal(encodedOverride.isError, true, `${path} should require confirm`);
    assert.equal(encodedOverride._meta["quizlet-mcp/error"].code, "invalid_argument");
  }

  assert.equal((await client.callRaw("remote_request", { path: "//evil.example/x", method: "GET" })).isError, true);
  assert.equal((await client.callRaw("remote_request", { path: "/x", method: "GET", body: { a: 1 } })).isError, true);

  const unknownSession = await client.callRaw("study_status", { sessionId: "00000000-0000-4000-8000-000000000000" });
  assert.equal(unknownSession.isError, true);
  assert.equal(unknownSession._meta["quizlet-mcp/error"].code, "not_found");

  const publishEmpty = await client.callRaw("set_create", { title: "x", publication: "published", confirm: true });
  assert.equal(publishEmpty.isError, true);
  assert.equal(publishEmpty._meta["quizlet-mcp/error"].code, "invalid_argument");

  assert.equal((await client.callRaw("set_update", { setId: 1001, confirm: true })).isError, true);
  assert.equal((await client.callRaw("set_publish", { setId: 999999, confirm: true })).isError, true);
  assert.equal((await client.callRaw("card_delete", { setId: 1001, cardId: 1, confirm: true })).isError, true);
  assert.equal((await client.callRaw("image_upload", { path: "Z:/does/not/exist.png", confirm: true })).isError, true);
});
