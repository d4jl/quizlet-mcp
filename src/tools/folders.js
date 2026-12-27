import { z } from "zod";
import {
  confirmSchema,
  defineTool,
  jsonResult,
  positiveId,
  READ,
  WRITE,
  WRITE_DESTRUCTIVE_IDEMPOTENT,
  WRITE_IDEMPOTENT,
} from "./util.js";

export function registerFolderTools(server, { client }) {
  defineTool(
    server,
    {
      name: "folders_list",
      title: "List Quizlet folders",
      description:
        "List the signed-in user's Quizlet folders. In current Quizlet, folders are how sets are saved/organised (there is no set-level star).",
      inputSchema: {},
      annotations: READ,
      meta: { tags: ["folders"] },
    },
    async () => jsonResult(await client.listFolders()),
  );

  defineTool(
    server,
    {
      name: "folder_get",
      title: "Get Quizlet folder",
      description: "Get a Quizlet folder's details and the study materials (sets) it contains.",
      inputSchema: { folderId: positiveId("Quizlet folder ID.") },
      annotations: READ,
      meta: { tags: ["folders"] },
    },
    async ({ folderId }) => {
      const folder = await client.getFolder(folderId);
      const items = await client.listFolderItems(folderId);
      return jsonResult({ folder, items });
    },
  );

  defineTool(
    server,
    {
      name: "folder_create",
      title: "Create Quizlet folder",
      description: "Create a new Quizlet folder to organise study sets. Requires confirm: true.",
      inputSchema: {
        name: z.string().min(1).describe("Folder name."),
        description: z.string().optional(),
        confirm: confirmSchema,
      },
      annotations: WRITE,
      meta: { tags: ["folders", "actions"] },
    },
    async ({ name, description }) => jsonResult(await client.createFolder({ name, description })),
  );

  defineTool(
    server,
    {
      name: "folder_update",
      title: "Update Quizlet folder",
      description: "Rename a Quizlet folder or change its description. Requires confirm: true.",
      inputSchema: z
        .object({
          folderId: positiveId("Quizlet folder ID."),
          name: z.string().min(1).optional(),
          description: z.string().optional(),
          confirm: confirmSchema,
        })
        .refine((args) => args.name !== undefined || args.description !== undefined, {
          message: "Provide name or description to update.",
        }),
      annotations: WRITE_IDEMPOTENT,
      meta: { tags: ["folders", "actions"] },
    },
    async ({ folderId, name, description }) => {
      const patch = {};
      if (name !== undefined) patch.name = name;
      if (description !== undefined) patch.description = description;
      return jsonResult(await client.updateFolder(folderId, patch));
    },
  );

  defineTool(
    server,
    {
      name: "folder_delete",
      title: "Delete Quizlet folder",
      description:
        "Delete a Quizlet folder. Sets inside the folder are not deleted; they remain in the library. Requires confirm: true.",
      inputSchema: { folderId: positiveId("Quizlet folder ID."), confirm: confirmSchema },
      annotations: WRITE_DESTRUCTIVE_IDEMPOTENT,
      meta: { tags: ["folders", "actions"] },
    },
    async ({ folderId }) => jsonResult(await client.deleteFolder(folderId)),
  );

  defineTool(
    server,
    {
      name: "folder_add_set",
      title: "Add set to Quizlet folder",
      description: "Add (save) a study set to a Quizlet folder. Requires confirm: true.",
      inputSchema: {
        folderId: positiveId("Quizlet folder ID."),
        setId: positiveId("Quizlet study set ID."),
        confirm: confirmSchema,
      },
      annotations: WRITE_IDEMPOTENT,
      meta: { tags: ["folders", "actions"] },
    },
    async ({ folderId, setId }) => jsonResult(await client.addSetToFolder(folderId, setId)),
  );

  defineTool(
    server,
    {
      name: "folder_remove_set",
      title: "Remove set from Quizlet folder",
      description:
        "Remove a study set from a Quizlet folder (best effort; depends on Quizlet's current web API). The set itself is not deleted. Requires confirm: true.",
      inputSchema: {
        folderId: positiveId("Quizlet folder ID."),
        setId: positiveId("Quizlet study set ID."),
        confirm: confirmSchema,
      },
      annotations: WRITE_DESTRUCTIVE_IDEMPOTENT,
      meta: { tags: ["folders", "actions"] },
    },
    async ({ folderId, setId }) => jsonResult(await client.removeSetFromFolder(folderId, setId)),
  );
}
