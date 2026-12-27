import { randomUUID } from "node:crypto";
import { ErrorCode, QuizletError } from "./errors.js";
import { loadImageFile } from "./quizlet/images.js";
import { docToSegments } from "./quizlet/richtext.js";
import { getPackageVersion } from "./config.js";

const nowIso = () => new Date().toISOString();

function clone(value) {
  return structuredClone(value);
}

function toSegments(value) {
  if (!value) return undefined;
  if (Array.isArray(value)) return value;
  if (value.type === "doc") return docToSegments(value) ?? undefined;
  return undefined;
}

/** Shape mock cards like the real QuizletClient's normalizeCard output (rich text as segments). */
function publicCard(card) {
  const out = clone(card);
  const termRichText = toSegments(out.termRichText);
  const definitionRichText = toSegments(out.definitionRichText);
  if (termRichText === undefined) delete out.termRichText;
  else out.termRichText = termRichText;
  if (definitionRichText === undefined) delete out.definitionRichText;
  else out.definitionRichText = definitionRichText;
  return out;
}

function cardFromInput(id, rank, input) {
  return {
    id,
    rank,
    term: input.term ?? "",
    definition: input.definition ?? "",
    termRichText: input.termRichText ?? undefined,
    definitionRichText: input.definitionRichText ?? undefined,
    termImageUrl: null,
    definitionImageUrl: null,
    images: [],
    isDeleted: false,
  };
}

/**
 * In-memory Quizlet client used when QUIZLET_MOCK=1. Implements the same method surface as QuizletClient.
 */
export class MockQuizletClient {
  constructor() {
    this._setSeq = 1000;
    this._cardSeq = 10000;
    this._folderSeq = 2000;
    this._classSeq = 3000;
    this._schoolSeq = 4000;
    this._imageSeq = 5000;
    this._account = {
      id: 1,
      username: "mock-user",
      displayName: "Mock User",
      email: null,
      isPlus: false,
      profileImageUrl: null,
    };
    this._schools = [
      {
        id: 4001,
        name: "Mock University",
        city: "Mock City",
        state: "Mock State",
        country: "United States",
        countryCode: "us",
        latitude: 0,
        longitude: 0,
      },
    ];

    const setId = ++this._setSeq;
    this._sets = new Map([
      [
        setId,
        {
          id: setId,
          title: "Mock Biology",
          description: "Seeded mock study set",
          wordLang: "en",
          defLang: "en",
          accessType: 2,
          publishedTimestamp: 1_800_000_000,
          published: true,
          creatorId: 1,
          url: `https://quizlet.com/${setId}/`,
          termCount: 2,
          lastModified: 1_800_000_000,
        },
      ],
    ]);
    this._seedSetId = setId;
    this._cards = new Map([
      [
        setId,
        [
          cardFromInput(++this._cardSeq, 0, { term: "cell", definition: "basic unit of life" }),
          cardFromInput(++this._cardSeq, 1, { term: "mitosis", definition: "cell division" }),
        ],
      ],
    ]);

    const folderId = ++this._folderSeq;
    this._folders = new Map([
      [
        folderId,
        {
          id: folderId,
          name: "Mock Folder",
          description: "",
          isHidden: false,
          numSets: 1,
          url: `https://quizlet.com/user/mock-user/folders/mock-folder`,
          lastModified: 1_800_000_000,
        },
      ],
    ]);
    this._folderItems = new Map([[folderId, [{ id: 20001, folderId, setId, studyMaterialType: 1 }]]]);
    this._seedFolderId = folderId;

    const classId = ++this._classSeq;
    this._classes = new Map([
      [
        classId,
        {
          id: classId,
          title: "Mock Class",
          description: "Seeded mock class",
          schoolId: 4001,
          schoolName: "Mock University",
          creatorId: 1,
          membersCanInvite: true,
          membersCanPost: true,
          numMembers: 1,
          numSets: 1,
          url: `https://quizlet.com/class/${classId}`,
        },
      ],
    ]);
    this._classMembers = new Map([[classId, [{ classId, userId: 1, lastVisited: null }]]]);
    this._classSets = new Map([[classId, [{ classId, setId, studyMaterialType: 1, folderId: null, canEdit: true }]]]);
    this._seedClassId = classId;
    this._seededImage = {
      id: ++this._imageSeq,
      code: "mockcode123",
      url: "https://o.quizlet.com/mock.jpg",
      width: 100,
      height: 100,
      attribution: null,
    };
  }

  async validateSession() {
    return true;
  }

  async currentUserId() {
    return 1;
  }

  async getAccount() {
    return clone(this._account);
  }

  _requireSet(setId) {
    const set = this._sets.get(Number(setId));
    if (!set) throw new QuizletError(`Quizlet set ${setId} was not found.`, { code: ErrorCode.NOT_FOUND });
    return set;
  }

  async listSets() {
    return [...this._sets.values()].map(clone);
  }

  async searchSets({ query, page = 1, perPage = 20 }) {
    if (!query || !String(query).trim())
      throw new QuizletError("query is required", { code: ErrorCode.INVALID_ARGUMENT });
    const q = String(query).toLowerCase();
    const matches = [...this._sets.values()].filter(
      (s) => s.title.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
    return matches.slice((page - 1) * perPage, page * perPage).map(clone);
  }

  async getSet(setId) {
    return clone(this._requireSet(setId));
  }

  async createSet({ title, description = "", wordLang = "en", defLang = "en", accessType = 2 }) {
    if (!title || !String(title).trim())
      throw new QuizletError("A set title is required.", { code: ErrorCode.INVALID_ARGUMENT });
    const id = ++this._setSeq;
    const set = {
      id,
      title: String(title),
      description: String(description ?? ""),
      wordLang,
      defLang,
      accessType,
      publishedTimestamp: 0,
      published: false,
      creatorId: 1,
      url: `https://quizlet.com/${id}/`,
      termCount: 0,
      lastModified: Math.floor(Date.now() / 1000),
    };
    this._sets.set(id, set);
    this._cards.set(id, []);
    return clone(set);
  }

  async updateSet(setId, fields) {
    const set = this._requireSet(setId);
    const keys = Object.keys(fields).filter((k) => fields[k] !== undefined);
    if (!keys.length)
      throw new QuizletError("Provide at least one field to update.", { code: ErrorCode.INVALID_ARGUMENT });
    for (const key of keys) set[key] = fields[key];
    if (fields.publishedTimestamp !== undefined) set.published = Number(fields.publishedTimestamp) > 0;
    set.lastModified = Math.floor(Date.now() / 1000);
    return clone(set);
  }

  async publishSet(setId) {
    return this.updateSet(setId, { publishedTimestamp: Math.floor(Date.now() / 1000) });
  }

  async unpublishSet(setId) {
    // Like the real API, the published timestamp cannot be cleared; make the set private instead.
    return this.updateSet(setId, { accessType: 0 });
  }

  async deleteSet(setId) {
    this._requireSet(setId);
    this._sets.delete(Number(setId));
    this._cards.delete(Number(setId));
    for (const items of this._folderItems.values()) {
      for (let i = items.length - 1; i >= 0; i -= 1) if (items[i].setId === Number(setId)) items.splice(i, 1);
    }
    for (const list of this._classSets.values()) {
      for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].setId === Number(setId)) list.splice(i, 1);
    }
    return { deleted: true, setId: Number(setId) };
  }

  /**
   * @param {number} setId
   * @param {{ title?: string, publication?: "draft" | "published" }} [options]
   */
  async copySet(setId, { title, publication = "draft" } = {}) {
    const original = this._requireSet(setId);
    const items = this._cards.get(Number(setId)) || [];
    if (publication === "published" && items.length < 2) {
      throw new QuizletError("Quizlet requires at least two cards before a set can be published.", {
        code: ErrorCode.INVALID_ARGUMENT,
      });
    }
    const copy = await this.createSet({
      title: title || `${original.title} (copy)`,
      description: original.description,
      wordLang: original.wordLang,
      defLang: original.defLang,
      accessType: 0,
    });
    let nextCard = this._cardSeq;
    this._cards.set(
      copy.id,
      items.map((item, index) => ({ ...clone(item), id: ++nextCard, rank: index })),
    );
    this._cardSeq = nextCard;
    copy.termCount = items.length;
    const finalSet = publication === "published" ? await this.publishSet(copy.id) : copy;
    return { set: clone(finalSet), sourceSetId: Number(setId) };
  }

  async listCards(setId) {
    this._requireSet(setId);
    return (this._cards.get(Number(setId)) || [])
      .filter((c) => !c.isDeleted)
      .sort((a, b) => a.rank - b.rank)
      .map(publicCard);
  }

  async addCards(setId, cards) {
    const set = this._requireSet(setId);
    if (!Array.isArray(cards) || cards.length === 0)
      throw new QuizletError("At least one card is required.", { code: ErrorCode.INVALID_ARGUMENT });
    const list = this._cards.get(Number(setId)) || [];
    let nextRank = list.reduce((max, c) => Math.max(max, Number(c.rank ?? 0)), -1) + 1;
    const created = cards.map((card, index) => cardFromInput(++this._cardSeq, card.rank ?? nextRank + index, card));
    list.push(...created);
    this._cards.set(Number(setId), list);
    set.termCount = list.filter((c) => !c.isDeleted).length;
    return created.map(publicCard);
  }

  async createSetWithCards({
    title,
    description = "",
    wordLang = "en",
    defLang = "en",
    publication = "draft",
    accessType = 2,
    cards,
  }) {
    if (!Array.isArray(cards) || cards.length === 0)
      throw new QuizletError("At least one card is required.", { code: ErrorCode.INVALID_ARGUMENT });
    if (publication === "published" && cards.length < 2) {
      throw new QuizletError("Quizlet requires at least two cards before a set can be published.", {
        code: ErrorCode.INVALID_ARGUMENT,
      });
    }
    if (!["draft", "published"].includes(publication))
      throw new QuizletError("publication must be draft or published.", { code: ErrorCode.INVALID_ARGUMENT });
    const set = await this.createSet({ title, description, wordLang, defLang, accessType });
    const added = await this.addCards(set.id, cards);
    const finalSet = publication === "published" ? await this.publishSet(set.id) : set;
    return { set: clone(finalSet), cards: added };
  }

  _requireCard(setId, cardId) {
    const list = this._cards.get(Number(setId));
    if (!list) throw new QuizletError(`Quizlet set ${setId} was not found.`, { code: ErrorCode.NOT_FOUND });
    const card = list.find((c) => String(c.id) === String(cardId) && !c.isDeleted);
    if (!card) throw new QuizletError(`Card ${cardId} was not found in set ${setId}.`, { code: ErrorCode.NOT_FOUND });
    return card;
  }

  async updateCard(setId, cardId, patch) {
    const card = this._requireCard(setId, cardId);
    const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
    if (!keys.length)
      throw new QuizletError("Provide at least one field to update.", { code: ErrorCode.INVALID_ARGUMENT });
    if (patch.term !== undefined) card.term = patch.term;
    if (patch.termRichText !== undefined) card.termRichText = patch.termRichText ?? undefined;
    if (patch.definition !== undefined) card.definition = patch.definition;
    if (patch.definitionRichText !== undefined) card.definitionRichText = patch.definitionRichText ?? undefined;
    if (patch.rank !== undefined) card.rank = Number(patch.rank);
    return publicCard(card);
  }

  async deleteCard(setId, cardId) {
    const card = this._requireCard(setId, cardId);
    card.isDeleted = true;
    const list = this._cards.get(Number(setId)) || [];
    const set = this._sets.get(Number(setId));
    if (set) set.termCount = list.filter((c) => !c.isDeleted).length;
    return { deleted: true, cardId: Number(cardId) };
  }

  async attachImage(setId, cardId, side, media) {
    if (!["term", "definition"].includes(side))
      throw new QuizletError("side must be 'term' or 'definition'.", { code: ErrorCode.INVALID_ARGUMENT });
    if (!media || Number(media.type) !== 2 || !media.code)
      throw new QuizletError("Image media requires a code.", { code: ErrorCode.INVALID_ARGUMENT });
    const card = this._requireCard(setId, cardId);
    card.images = (card.images || []).filter((img) => img.side !== side);
    card.images.push({
      side,
      url: media.url ?? null,
      width: media.width ?? null,
      height: media.height ?? null,
      attribution: media.attribution ?? null,
    });
    if (side === "term") card.termImageUrl = media.url ?? null;
    else card.definitionImageUrl = media.url ?? null;
    return publicCard(card);
  }

  async removeImage(setId, cardId, side) {
    if (!["term", "definition"].includes(side))
      throw new QuizletError("side must be 'term' or 'definition'.", { code: ErrorCode.INVALID_ARGUMENT });
    const card = this._requireCard(setId, cardId);
    card.images = (card.images || []).filter((img) => img.side !== side);
    if (side === "term") card.termImageUrl = null;
    else card.definitionImageUrl = null;
    return publicCard(card);
  }

  async uploadImageFromFile(imagePath) {
    await loadImageFile(imagePath);
    const id = ++this._imageSeq;
    return {
      id,
      code: `mockcode${id}`,
      url: `https://o.quizlet.com/mock-${id}.png`,
      width: 1,
      height: 1,
      attribution: null,
    };
  }

  async uploadAndAttachImage({ setId, cardId, side = "definition", imagePath }) {
    const image = await this.uploadImageFromFile(imagePath);
    const card = await this.attachImage(setId, cardId, side, { type: 2, ...image });
    return { image, card };
  }

  async searchImages(query, { perPage = 24 } = {}) {
    if (!query || !String(query).trim())
      throw new QuizletError("query is required", { code: ErrorCode.INVALID_ARGUMENT });
    return Array.from({ length: Math.min(perPage, 3) }, (_, i) => ({
      ...this._seededImage,
      id: this._seededImage.id + i,
      code: `mockcode${i + 1}`,
    }));
  }

  async listFolders() {
    return [...this._folders.values()].map(clone);
  }

  async getFolder(folderId) {
    const folder = this._folders.get(Number(folderId));
    if (!folder) throw new QuizletError(`Quizlet folder ${folderId} was not found.`, { code: ErrorCode.NOT_FOUND });
    return clone(folder);
  }

  async listFolderItems(folderId) {
    await this.getFolder(folderId);
    return clone(this._folderItems.get(Number(folderId)) || []);
  }

  async createFolder({ name, description = "" }) {
    if (!name || !String(name).trim())
      throw new QuizletError("A folder name is required.", { code: ErrorCode.INVALID_ARGUMENT });
    const id = ++this._folderSeq;
    const folder = {
      id,
      name: String(name).trim(),
      description: String(description ?? ""),
      isHidden: false,
      numSets: 0,
      url: `https://quizlet.com/user/mock-user/folders/${id}`,
      lastModified: Math.floor(Date.now() / 1000),
    };
    this._folders.set(id, folder);
    this._folderItems.set(id, []);
    return clone(folder);
  }

  async updateFolder(folderId, { name, description }) {
    const folder = this._folders.get(Number(folderId));
    if (!folder) throw new QuizletError(`Quizlet folder ${folderId} was not found.`, { code: ErrorCode.NOT_FOUND });
    if (name === undefined && description === undefined)
      throw new QuizletError("Provide name or description to update.", { code: ErrorCode.INVALID_ARGUMENT });
    if (name !== undefined) folder.name = name;
    if (description !== undefined) folder.description = description;
    return clone(folder);
  }

  async deleteFolder(folderId) {
    if (!this._folders.has(Number(folderId)))
      throw new QuizletError(`Quizlet folder ${folderId} was not found.`, { code: ErrorCode.NOT_FOUND });
    this._folders.delete(Number(folderId));
    this._folderItems.delete(Number(folderId));
    return { deleted: true, folderId: Number(folderId) };
  }

  async addSetToFolder(folderId, setId) {
    await this.getFolder(folderId);
    this._requireSet(setId);
    const items = this._folderItems.get(Number(folderId)) || [];
    const existing = items.find((i) => i.setId === Number(setId));
    if (existing) return { added: true, folderId: Number(folderId), setId: Number(setId), item: clone(existing) };
    const item = {
      id: ++this._cardSeq + 900000,
      folderId: Number(folderId),
      setId: Number(setId),
      studyMaterialType: 1,
    };
    items.push(item);
    this._folderItems.set(Number(folderId), items);
    this._folders.get(Number(folderId)).numSets = items.length;
    return { added: true, folderId: Number(folderId), setId: Number(setId), item: clone(item) };
  }

  async removeSetFromFolder(folderId, setId) {
    await this.getFolder(folderId);
    const items = this._folderItems.get(Number(folderId)) || [];
    const remaining = items.filter((i) => i.setId !== Number(setId));
    this._folderItems.set(Number(folderId), remaining);
    this._folders.get(Number(folderId)).numSets = remaining.length;
    return { removed: true, folderId: Number(folderId), setId: Number(setId) };
  }

  async searchSchools(query, { perPage = 5 } = {}) {
    const q = String(query || "").toLowerCase();
    return this._schools
      .filter((s) => s.name.toLowerCase().includes(q))
      .slice(0, perPage)
      .map(clone);
  }

  async listClasses() {
    return [...this._classes.values()].map((cls) => ({
      ...clone(cls),
      membership: clone((this._classMembers.get(cls.id) || [])[0] || { classId: cls.id, userId: 1 }),
    }));
  }

  async listClassSets(classId) {
    return clone(this._classSets.get(Number(classId)) || []);
  }

  async listClassMembers(classId) {
    return clone(this._classMembers.get(Number(classId)) || []);
  }

  async getClass(classId) {
    const cls = this._classes.get(Number(classId));
    if (!cls) throw new QuizletError(`Quizlet class ${classId} was not found.`, { code: ErrorCode.NOT_FOUND });
    return {
      class: clone(cls),
      sets: await this.listClassSets(classId),
      members: await this.listClassMembers(classId),
    };
  }

  async createClass({ title, schoolId, description = "", membersCanInvite = true, membersCanPost = true }) {
    if (!title || !String(title).trim())
      throw new QuizletError("A class title is required.", { code: ErrorCode.INVALID_ARGUMENT });
    const school = this._schools.find((s) => s.id === Number(schoolId));
    if (!school)
      throw new QuizletError(`School ${schoolId} is not a valid schoolId. Use schools_search.`, {
        code: ErrorCode.INVALID_ARGUMENT,
      });
    const id = ++this._classSeq;
    const cls = {
      id,
      title: String(title),
      description: String(description ?? ""),
      schoolId: school.id,
      schoolName: school.name,
      creatorId: 1,
      membersCanInvite: Boolean(membersCanInvite),
      membersCanPost: Boolean(membersCanPost),
      numMembers: 1,
      numSets: 0,
      url: `https://quizlet.com/class/${id}`,
    };
    this._classes.set(id, cls);
    this._classMembers.set(id, [{ classId: id, userId: 1, lastVisited: null }]);
    this._classSets.set(id, []);
    return clone(cls);
  }

  async updateClass(classId, patch) {
    const cls = this._classes.get(Number(classId));
    if (!cls) throw new QuizletError(`Quizlet class ${classId} was not found.`, { code: ErrorCode.NOT_FOUND });
    const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
    if (!keys.length)
      throw new QuizletError("Provide at least one field to update.", { code: ErrorCode.INVALID_ARGUMENT });
    if (patch.title !== undefined) cls.title = patch.title;
    if (patch.description !== undefined) cls.description = patch.description;
    if (patch.schoolId !== undefined) cls.schoolId = Number(patch.schoolId);
    if (patch.membersCanInvite !== undefined) cls.membersCanInvite = Boolean(patch.membersCanInvite);
    if (patch.membersCanPost !== undefined) cls.membersCanPost = Boolean(patch.membersCanPost);
    return clone(cls);
  }

  async deleteClass(classId) {
    if (!this._classes.has(Number(classId)))
      throw new QuizletError(`Quizlet class ${classId} was not found.`, { code: ErrorCode.NOT_FOUND });
    this._classes.delete(Number(classId));
    this._classMembers.delete(Number(classId));
    this._classSets.delete(Number(classId));
    return { deleted: true, classId: Number(classId) };
  }

  async joinClass(classId) {
    if (!this._classes.has(Number(classId)))
      throw new QuizletError(`Quizlet class ${classId} was not found.`, { code: ErrorCode.NOT_FOUND });
    const members = this._classMembers.get(Number(classId));
    if (!members.some((m) => m.userId === 1)) members.push({ classId: Number(classId), userId: 1, lastVisited: null });
    return { joined: true, classId: Number(classId) };
  }

  async leaveClass(classId) {
    const members = this._classMembers.get(Number(classId));
    if (members) {
      const index = members.findIndex((m) => m.userId === 1);
      if (index >= 0) members.splice(index, 1);
    }
    return { left: true, classId: Number(classId) };
  }

  async addSetToClass(classId, setId) {
    if (!this._classes.has(Number(classId)))
      throw new QuizletError(`Quizlet class ${classId} was not found.`, { code: ErrorCode.NOT_FOUND });
    this._requireSet(setId);
    const list = this._classSets.get(Number(classId)) || [];
    if (!list.some((c) => c.setId === Number(setId)))
      list.push({
        classId: Number(classId),
        setId: Number(setId),
        studyMaterialType: 1,
        folderId: null,
        canEdit: true,
      });
    this._classSets.set(Number(classId), list);
    this._classes.get(Number(classId)).numSets = list.length;
    return { added: true, classId: Number(classId), setId: Number(setId), item: clone(list[list.length - 1]) };
  }

  async removeSetFromClass(classId, setId) {
    if (!this._classes.has(Number(classId)))
      throw new QuizletError(`Quizlet class ${classId} was not found.`, { code: ErrorCode.NOT_FOUND });
    const list = (this._classSets.get(Number(classId)) || []).filter((c) => c.setId !== Number(setId));
    this._classSets.set(Number(classId), list);
    this._classes.get(Number(classId)).numSets = list.length;
    return { removed: true, classId: Number(classId), setId: Number(setId) };
  }

  /**
   * @param {string} path
   * @param {{ method?: string, body?: unknown }} [options]
   */
  async request(path, { method = "GET", body } = {}) {
    if (typeof path !== "string" || !/^\/(?!\/)/.test(path))
      throw new QuizletError("Quizlet API paths must begin with a single '/'.", { code: ErrorCode.INVALID_ARGUMENT });
    return { mock: true, path, method, ...(body !== undefined ? { body } : {}) };
  }
}

/** Fake login manager for QUIZLET_MOCK=1 so auth tools work end-to-end without Chrome. */
export class MockLoginManager {
  constructor({ stateStore, sessionStore, profileDir }) {
    this.stateStore = stateStore;
    this.sessionStore = sessionStore;
    this.profileDir = profileDir;
    this._state = { attemptId: null, status: "idle", startedAt: null, finishedAt: null, reason: null };
  }

  snapshot() {
    const pending = ["starting", "waiting", "validating"].includes(this._state.status);
    return { ...this._state, pending };
  }

  async login() {
    const startedAt = nowIso();
    const attemptId = randomUUID();
    const now = nowIso();
    await this.sessionStore.set({
      v: 1,
      cookie: "qltj=mock; qtkn=mock",
      userAgent: `quizlet-mcp-mock/${getPackageVersion()}`,
      securityToken: "mock",
      savedAt: now,
      validatedAt: now,
      userId: 1,
    });
    await this.stateStore.update({
      session: {
        authenticated: true,
        storage: this.sessionStore.backend,
        savedAt: now,
        validatedAt: now,
        userId: 1,
        username: "mock-user",
      },
      login: { attemptId, status: "authenticated", startedAt, finishedAt: now, reason: null },
    });
    this._state = { attemptId, status: "authenticated", startedAt, finishedAt: now, reason: null };
    return this.snapshot();
  }

  async cancel() {
    this._state = { attemptId: null, status: "idle", startedAt: null, finishedAt: null, reason: null };
    return this.snapshot();
  }
}
