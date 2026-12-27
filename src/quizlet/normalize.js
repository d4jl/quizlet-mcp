import { ErrorCode, QuizletError } from "../errors.js";
import { docToSegments } from "./richtext.js";

/**
 * Quizlet API envelope helpers.
 * Envelope shape: `{ responses: [{ models: { <model>: [...] }, paging: {...}, error? }], error? }`.
 */

/**
 * First record of a model across all responses in an envelope, or undefined.
 * @param {any} result
 * @param {string} modelName
 * @returns {any}
 */
export function firstModel(result, modelName) {
  const responses = Array.isArray(result?.responses) ? result.responses : [];
  for (const response of responses) {
    const list = response?.models?.[modelName];
    if (Array.isArray(list) && list.length > 0) return list[0];
  }
  return undefined;
}

/**
 * Flattened list of a model across all responses in an envelope.
 * @param {any} result
 * @param {string} modelName
 * @returns {any[]}
 */
export function modelList(result, modelName) {
  const responses = Array.isArray(result?.responses) ? result.responses : [];
  /** @type {any[]} */
  const out = [];
  for (const response of responses) {
    const list = response?.models?.[modelName];
    if (Array.isArray(list)) out.push(...list);
  }
  return out;
}

/**
 * @param {any} setId
 * @returns {boolean}
 */
function isValidId(setId) {
  return setId !== undefined && setId !== null && String(setId).trim() !== "" && Number.isFinite(Number(setId));
}

/**
 * @param {any} set
 * @returns {{
 *   id: number, title: string, description: string, wordLang: string, defLang: string, accessType: number,
 *   publishedTimestamp: number, published: boolean, creatorId: any, url: string, termCount: number | null, lastModified: any
 * }}
 */
export function normalizeSet(set) {
  if (!set || typeof set !== "object" || !isValidId(set.id)) {
    throw new QuizletError("Quizlet returned an invalid set record.", { code: ErrorCode.UPSTREAM_ERROR });
  }
  const publishedTimestamp = Number(set.publishedTimestamp ?? 0);
  return {
    id: Number(set.id),
    title: set.title ?? "",
    description: set.description ?? "",
    wordLang: set.wordLang ?? "en",
    defLang: set.defLang ?? "en",
    accessType: Number(set.accessType ?? 0),
    publishedTimestamp,
    published: publishedTimestamp > 0,
    creatorId: set.creatorId ?? null,
    url: set._webUrl || `https://quizlet.com/${set.id}/`,
    termCount: set._numTerms ?? set.numTerms ?? null,
    lastModified: set.lastModified ?? null,
  };
}

/**
 * Model-facing label for a Quizlet card side ("word" or "definition"), case-insensitive, or null.
 * @param {any} side
 * @returns {"word" | "definition" | null}
 */
export function sideLabel(side) {
  const label = String(side?.label ?? "")
    .trim()
    .toLowerCase();
  if (label === "word") return "word";
  if (label === "definition") return "definition";
  return null;
}

/**
 * Find a card side by label ("word" / "definition"), falling back to sideId 0 / 1.
 * @param {any} item
 * @param {"word" | "definition"} kind
 * @returns {any}
 */
export function cardSide(item, kind) {
  const sides = Array.isArray(item?.cardSides) ? item.cardSides : [];
  const wanted = kind === "definition" ? "definition" : "word";
  const byLabel = sides.find((side) => sideLabel(side) === wanted);
  if (byLabel) return byLabel;
  const sideId = wanted === "word" ? 0 : 1;
  return sides.find((side) => Number(side?.sideId) === sideId);
}

/**
 * @param {any} side
 * @returns {any}
 */
export function textMediaForSide(side) {
  const media = Array.isArray(side?.media) ? side.media : [];
  return media.find((entry) => entry && Number(entry.type) === 1);
}

/**
 * @param {any} side
 * @returns {any}
 */
export function imageMediaForSide(side) {
  const media = Array.isArray(side?.media) ? side.media : [];
  return media.find((entry) => entry && Number(entry.type) === 2);
}

/**
 * @param {any} image
 * @returns {string | null}
 */
function imageUrl(image) {
  return image?.url || image?._legacyUrl || image?.imageUrl || image?._url || null;
}

/**
 * Normalise a studiable item (card) into the model-facing card shape.
 * Tolerates missing cardSides/media and media types encoded as strings.
 * @param {any} item
 */
export function normalizeCard(item) {
  const wordSide = cardSide(item, "word");
  const definitionSide = cardSide(item, "definition");
  const wordText = textMediaForSide(wordSide);
  const definitionText = textMediaForSide(definitionSide);
  const wordImage = imageMediaForSide(wordSide);
  const definitionImage = imageMediaForSide(definitionSide);
  /** @type {Array<{ side: "term" | "definition", url: string, width?: number, height?: number, attribution?: any }>} */
  const images = [];
  for (const [side, image] of [
    ["term", wordImage],
    ["definition", definitionImage],
  ]) {
    if (!image) continue;
    const url = imageUrl(image);
    if (!url) continue;
    images.push({
      side: /** @type {"term" | "definition"} */ (side),
      url,
      ...(image.width !== undefined && image.width !== null ? { width: image.width } : {}),
      ...(image.height !== undefined && image.height !== null ? { height: image.height } : {}),
      ...(image.attribution !== undefined && image.attribution !== null ? { attribution: image.attribution } : {}),
    });
  }
  return {
    id: Number(item?.id),
    rank: Number(item?.rank ?? 0),
    term: wordText?.plainText ?? "",
    definition: definitionText?.plainText ?? "",
    termRichText: docToSegments(wordText?.richText) || undefined,
    definitionRichText: docToSegments(definitionText?.richText) || undefined,
    termImageUrl: wordImage ? imageUrl(wordImage) : null,
    definitionImageUrl: definitionImage ? imageUrl(definitionImage) : null,
    images,
    isDeleted: Boolean(item?.isDeleted),
  };
}

/**
 * @param {any} user
 */
export function normalizeUser(user) {
  return {
    id: isValidId(user?.id) ? Number(user.id) : null,
    username: user?.username ?? null,
    displayName: user?.display_name ?? user?.displayName ?? null,
    email: user?.email ?? null,
    isPlus: Boolean(user?.is_plus ?? user?.isPlus),
    profileImageUrl: user?._imageUrl ?? user?.profileImageUrl ?? null,
  };
}

/**
 * @param {any} folder
 */
export function normalizeFolder(folder) {
  if (!folder || typeof folder !== "object" || !isValidId(folder.id)) {
    throw new QuizletError("Quizlet returned an invalid folder record.", { code: ErrorCode.UPSTREAM_ERROR });
  }
  return {
    id: Number(folder.id),
    name: folder.name ?? "",
    description: folder.description ?? "",
    isHidden: Boolean(folder.isHidden),
    numSets: folder.numSets ?? null,
    url: folder._webUrl ?? null,
    lastModified: folder.lastModified ?? null,
  };
}

/**
 * @param {any} school
 */
export function normalizeSchool(school) {
  return {
    id: Number(school?.id),
    name: school?.name ?? null,
    city: school?.city ?? null,
    state: school?.state ?? null,
    country: school?.country ?? null,
    countryCode: school?.countryCode ?? null,
    latitude: school?.latitude ?? null,
    longitude: school?.longitude ?? null,
  };
}

/**
 * @param {any} cls
 */
export function normalizeClass(cls) {
  if (!cls || typeof cls !== "object" || !isValidId(cls.id)) {
    throw new QuizletError("Quizlet returned an invalid class record.", { code: ErrorCode.UPSTREAM_ERROR });
  }
  return {
    id: Number(cls.id),
    title: cls.title ?? "",
    description: cls.description ?? "",
    schoolId: cls.schoolId ?? null,
    schoolName: cls.school?.name ?? cls.schoolName ?? null,
    creatorId: cls.creatorId ?? null,
    membersCanInvite: Boolean(cls.membersCanInvite ?? cls.members_can_invite),
    membersCanPost: Boolean(cls.membersCanPost ?? cls.members_can_post),
    numMembers: cls._numMembers ?? cls.numMembers ?? null,
    numSets: cls.numSets ?? null,
    url: `https://quizlet.com/class/${cls.id}`,
  };
}

/**
 * @param {any} membership
 */
export function normalizeClassMembership(membership) {
  return {
    classId: Number(membership?.classId),
    userId: Number(membership?.userId),
    lastVisited: membership?.lastVisited ?? null,
    timestamp: membership?.timestamp ?? null,
    isDeleted: Boolean(membership?.isDeleted),
  };
}

/**
 * @param {any} classSet
 */
export function normalizeClassSet(classSet) {
  /** @type {Record<string, any>} */
  const result = {
    classId: Number(classSet?.classId),
    setId: Number(classSet?.setId ?? classSet?.studyMaterialId),
    studyMaterialType: classSet?.studyMaterialType ?? null,
    folderId: classSet?.folderId ?? null,
    canEdit: Boolean(classSet?.canEdit),
  };
  if (classSet?.set) result.set = normalizeSet(classSet.set);
  return result;
}

/**
 * @param {any} image
 */
export function normalizeImage(image) {
  return {
    id: Number(image?.id),
    code: image?.code,
    url: image?.url || image?._legacyUrl || image?.imageUrl || null,
    width: image?.width ?? null,
    height: image?.height ?? null,
    attribution: image?.attribution ?? null,
  };
}
