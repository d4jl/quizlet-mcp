// Opt-in live smoke test against the real Quizlet web API using an existing saved session.
// Usage:
//   QUIZLET_LIVE=1 node scripts/verify-live.js            (read-only checks)
//   QUIZLET_LIVE=1 node scripts/verify-live.js --write    (also scratch create/delete cycle)
// Run `quizlet login` first. Without --write nothing is created or changed on Quizlet.
import { loadConfig } from "../src/config.js";
import { createRuntime } from "../src/runtime.js";

const live = String(process.env.QUIZLET_LIVE || "").toLowerCase();
if (!["1", "true", "yes"].includes(live)) {
  console.error("Refusing to run: set QUIZLET_LIVE=1 to run the live smoke test against your Quizlet account.");
  process.exit(2);
}
if (["1", "true", "yes"].includes(String(process.env.QUIZLET_MOCK || "").toLowerCase())) {
  console.error("Refusing to run: QUIZLET_MOCK is set.");
  process.exit(2);
}

const writeMode =
  process.argv.includes("--write") ||
  ["1", "true", "yes"].includes(String(process.env.QUIZLET_LIVE_WRITE || "").toLowerCase());
const config = loadConfig();
const runtime = await createRuntime(config);
const { client, sessionStore } = runtime;

let failures = 0;
async function step(name, fn) {
  try {
    const detail = await fn();
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
    return detail;
  } catch (error) {
    failures += 1;
    console.log(`FAIL  ${name} — ${error?.message || error}`);
    return null;
  }
}

const session = await sessionStore.get().catch(() => null);
if (!session?.cookie) {
  console.error("No saved Quizlet session. Run `node bin/quizlet.js login` first.");
  process.exit(2);
}
console.log(
  `Session storage: ${sessionStore.backend}; saved ${session.savedAt ?? "?"}; validated ${session.validatedAt ?? "never"}`,
);

await step("account_get", async () => (await client.getAccount()).username || "ok");
const sets = await step("sets_list", async () => {
  const list = await client.listSets();
  return `${list.length} set(s)`;
});
await step("sets_search", async () => {
  const list = await client.searchSets({ query: "biology", perPage: 5 });
  return `${list.length} result(s)`;
});
if (sets && sets.length !== 0) {
  const first = (await client.listSets())[0];
  await step("set_get", async () => (await client.getSet(first.id)).title);
  await step("cards_list", async () => `${(await client.listCards(first.id)).length} card(s)`);
}
await step("folders_list", async () => `${(await client.listFolders()).length} folder(s)`);
await step("classes_list", async () => `${(await client.listClasses()).length} class(es)`);
await step(
  "schools_search",
  async () => `${(await client.searchSchools("university", { perPage: 3 })).length} school(s)`,
);

if (writeMode) {
  console.log("\n--write mode: creating scratch content and cleaning it up --");
  const stamp = Date.now();
  const imageFile = process.env.QUIZLET_LIVE_IMAGE || "";
  let scratchSetId = null;
  let copySetId = null;
  let folderId = null;
  let classId = null;
  try {
    const created = await step("set_create_with_cards (draft)", async () => {
      const result = await client.createSetWithCards({
        title: `zz-live-smoke-${stamp}`,
        cards: [
          { term: "probe term 1", definition: "probe definition 1" },
          { term: "probe term 2", definition: "probe definition 2" },
        ],
        publication: "draft",
      });
      scratchSetId = result.set.id;
      return `set ${scratchSetId}`;
    });
    if (created) {
      const cards = await client.listCards(scratchSetId);
      await step("cards_list", async () => `${cards.length} card(s)`);
      const cardId = cards[0]?.id;
      await step(
        "card_update",
        async () => (await client.updateCard(scratchSetId, cardId, { term: "probe term 1 edited" })).term,
      );
      await step(
        "cards_add",
        async () =>
          `${(await client.addCards(scratchSetId, [{ term: "probe term 3", definition: "probe definition 3" }])).length} added`,
      );
      if (imageFile) {
        await step("image_upload_and_attach (term side)", async () => {
          const result = await client.uploadAndAttachImage({
            setId: scratchSetId,
            cardId,
            side: "term",
            imagePath: imageFile,
          });
          return result.image.code;
        });
      } else {
        console.log("SKIP  image_upload_and_attach (set QUIZLET_LIVE_IMAGE to a local image path to test uploads)");
      }
      await step("set_publish", async () => `published=${(await client.publishSet(scratchSetId)).published}`);
      await step("set_unpublish", async () => `published=${(await client.unpublishSet(scratchSetId)).published}`);
      await step(
        "set_update",
        async () => (await client.updateSet(scratchSetId, { description: "live smoke scratch set" })).description,
      );
      await step("set_copy", async () => {
        const result = await client.copySet(scratchSetId);
        copySetId = result.set.id;
        return `copy ${copySetId}`;
      });
      await step("folder_create + folder_add_set + folder_get + folder_remove_set", async () => {
        const folder = await client.createFolder({ name: `zz-live-smoke-folder-${stamp}` });
        folderId = folder.id;
        await client.addSetToFolder(folderId, scratchSetId);
        const contents = await client.listFolderItems(folderId);
        await client.removeSetFromFolder(folderId, scratchSetId);
        return `${contents.length} item(s) before removal`;
      });
      await step("schools_search → class_create → class_update → class_add_set → class_remove_set", async () => {
        const schools = await client.searchSchools("university", { perPage: 1 });
        if (!schools.length) return "no school found; skipped";
        const cls = await client.createClass({ title: `zz-live-smoke-class-${stamp}`, schoolId: schools[0].id });
        classId = cls.id;
        await client.updateClass(classId, { description: "live smoke scratch class" });
        await client.addSetToClass(classId, scratchSetId);
        await client.getClass(classId);
        await client.removeSetFromClass(classId, scratchSetId);
        return `class ${classId}`;
      });
    }
  } finally {
    if (classId) await step("cleanup: class_delete", async () => String((await client.deleteClass(classId)).deleted));
    if (folderId)
      await step("cleanup: folder_delete", async () => String((await client.deleteFolder(folderId)).deleted));
    if (copySetId)
      await step("cleanup: set_delete (copy)", async () => String((await client.deleteSet(copySetId)).deleted));
    if (scratchSetId)
      await step("cleanup: set_delete (scratch)", async () => String((await client.deleteSet(scratchSetId)).deleted));
  }
}

console.log(failures ? `\n${failures} step(s) failed.` : "\nAll live smoke steps passed.");
process.exit(failures ? 1 : 0);
