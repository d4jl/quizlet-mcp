/**
 * Single source of truth for Quizlet web API paths.
 * Versions vary per endpoint; do not "normalise" them without re-testing against a live session.
 * See API_NOTES.md for what was live-verified on 2026-12-27.
 */
export const endpoints = Object.freeze({
  latest: "/latest",

  // Sets
  setsData: "/webapi/3.4/sets/setsData",
  setsSearch: "/webapi/3.9/sets/search",
  setsSave: "/webapi/3.2/sets/save?_method=PUT",
  set: (setId) => `/webapi/3.2/sets/${encodeURIComponent(String(setId))}`,
  setDeleteWebRoute: (setId) => `/${encodeURIComponent(String(setId))}/delete`,

  // Users
  user: (userId) => `/webapi/3.2/users/${encodeURIComponent(String(userId))}`,

  // Cards (modern studiable model)
  studiableItems: "/webapi/3.4/studiable-item-documents",
  studiableItemsSave: "/webapi/3.4/studiable-item-documents/save?_method=PUT",

  // Images
  images: "/webapi/3.2/images",
  imagesSearch: "/webapi/3.4/images/search",

  // Folders
  folders: "/webapi/3.2/folders",
  foldersSave: "/webapi/3.2/folders/save?_method=PUT",
  folder: (folderId) => `/webapi/3.2/folders/${encodeURIComponent(String(folderId))}`,
  folderStudyMaterials: "/webapi/3.4/folder-study-materials",
  folderStudyMaterialsSave: "/webapi/3.4/folder-study-materials/save",
  folderSets: "/webapi/3.4/folder-sets",

  // Classes and schools
  classMemberships: "/webapi/3.2/class-memberships",
  classMembershipsSave: "/webapi/3.2/class-memberships/save?_method=PUT",
  classMembershipsSaveDelete: "/webapi/3.2/class-memberships/save?_method=DELETE",
  classSets: "/webapi/3.2/class-sets",
  classSetsSave: "/webapi/3.2/class-sets/save",
  classesSave: "/webapi/3.2/classes/save?_method=PUT",
  class: (classId) => `/webapi/3.2/classes/${encodeURIComponent(String(classId))}`,
  schoolsSearch: "/webapi/3.4/schools/search",
});
