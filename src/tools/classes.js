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

export function registerClassTools(server, { client }) {
  defineTool(
    server,
    {
      name: "schools_search",
      title: "Search Quizlet schools",
      description: "Search Quizlet's school directory. Use the returned school id as schoolId when creating a class.",
      inputSchema: {
        query: z.string().min(1).describe("School name (or part of it)."),
        perPage: z.number().int().min(1).max(20).optional().describe("Number of results (default 5)."),
      },
      annotations: READ,
      meta: { tags: ["classes", "search"] },
    },
    async ({ query, perPage }) => jsonResult(await client.searchSchools(query, perPage ? { perPage } : {})),
  );

  defineTool(
    server,
    {
      name: "classes_list",
      title: "List Quizlet classes",
      description: "List the Quizlet classes the signed-in user belongs to, including the user's membership info.",
      inputSchema: {},
      annotations: READ,
      meta: { tags: ["classes"] },
    },
    async () => jsonResult(await client.listClasses()),
  );

  defineTool(
    server,
    {
      name: "class_get",
      title: "Get Quizlet class",
      description: "Get a Quizlet class's details with its sets and members.",
      inputSchema: { classId: positiveId("Quizlet class ID.") },
      annotations: READ,
      meta: { tags: ["classes"] },
    },
    async ({ classId }) => jsonResult(await client.getClass(classId)),
  );

  defineTool(
    server,
    {
      name: "class_create",
      title: "Create Quizlet class",
      description:
        "Create a Quizlet class. schoolId is required; find one with schools_search. membersCanPost controls whether members may add/remove sets; membersCanInvite whether they may invite others. Requires confirm: true.",
      inputSchema: {
        title: z.string().min(1),
        schoolId: positiveId("School ID from schools_search."),
        description: z.string().optional(),
        membersCanInvite: z.boolean().default(true),
        membersCanPost: z.boolean().default(true),
        confirm: confirmSchema,
      },
      annotations: WRITE,
      meta: { tags: ["classes", "actions"] },
    },
    async ({ title, schoolId, description, membersCanInvite, membersCanPost }) =>
      jsonResult(await client.createClass({ title, schoolId, description, membersCanInvite, membersCanPost })),
  );

  defineTool(
    server,
    {
      name: "class_update",
      title: "Update Quizlet class",
      description:
        "Update a Quizlet class's title, description, school, or member permissions. Requires confirm: true.",
      inputSchema: z
        .object({
          classId: positiveId("Quizlet class ID."),
          title: z.string().min(1).optional(),
          description: z.string().optional(),
          schoolId: positiveId("School ID from schools_search.").optional(),
          membersCanInvite: z.boolean().optional(),
          membersCanPost: z.boolean().optional(),
          confirm: confirmSchema,
        })
        .refine(
          (args) =>
            args.title !== undefined ||
            args.description !== undefined ||
            args.schoolId !== undefined ||
            args.membersCanInvite !== undefined ||
            args.membersCanPost !== undefined,
          { message: "Provide at least one field to update." },
        ),
      annotations: WRITE_IDEMPOTENT,
      meta: { tags: ["classes", "actions"] },
    },
    async ({ classId, title, description, schoolId, membersCanInvite, membersCanPost }) => {
      const patch = {};
      if (title !== undefined) patch.title = title;
      if (description !== undefined) patch.description = description;
      if (schoolId !== undefined) patch.schoolId = schoolId;
      if (membersCanInvite !== undefined) patch.membersCanInvite = membersCanInvite;
      if (membersCanPost !== undefined) patch.membersCanPost = membersCanPost;
      return jsonResult(await client.updateClass(classId, patch));
    },
  );

  defineTool(
    server,
    {
      name: "class_join",
      title: "Join Quizlet class",
      description: "Join a Quizlet class by its numeric class ID using the saved session. Requires confirm: true.",
      inputSchema: { classId: positiveId("Quizlet class ID."), confirm: confirmSchema },
      annotations: WRITE_IDEMPOTENT,
      meta: { tags: ["classes", "actions"] },
    },
    async ({ classId }) => jsonResult(await client.joinClass(classId)),
  );

  defineTool(
    server,
    {
      name: "class_leave",
      title: "Leave Quizlet class",
      description:
        "Leave a Quizlet class (remove your membership). Best effort; depends on Quizlet's current web API. Requires confirm: true.",
      inputSchema: { classId: positiveId("Quizlet class ID."), confirm: confirmSchema },
      annotations: WRITE_DESTRUCTIVE_IDEMPOTENT,
      meta: { tags: ["classes", "actions"] },
    },
    async ({ classId }) => jsonResult(await client.leaveClass(classId)),
  );

  defineTool(
    server,
    {
      name: "class_add_set",
      title: "Add set to Quizlet class",
      description: "Add a study set to a Quizlet class. Requires confirm: true.",
      inputSchema: {
        classId: positiveId("Quizlet class ID."),
        setId: positiveId("Quizlet study set ID."),
        confirm: confirmSchema,
      },
      annotations: WRITE_IDEMPOTENT,
      meta: { tags: ["classes", "actions"] },
    },
    async ({ classId, setId }) => jsonResult(await client.addSetToClass(classId, setId)),
  );

  defineTool(
    server,
    {
      name: "class_remove_set",
      title: "Remove set from Quizlet class",
      description: "Remove a study set from a Quizlet class (the set itself is not deleted). Requires confirm: true.",
      inputSchema: {
        classId: positiveId("Quizlet class ID."),
        setId: positiveId("Quizlet study set ID."),
        confirm: confirmSchema,
      },
      annotations: WRITE_DESTRUCTIVE_IDEMPOTENT,
      meta: { tags: ["classes", "actions"] },
    },
    async ({ classId, setId }) => jsonResult(await client.removeSetFromClass(classId, setId)),
  );

  defineTool(
    server,
    {
      name: "class_delete",
      title: "Delete Quizlet class",
      description:
        "Permanently delete a Quizlet class you own. Members lose access and class content is removed; the sets themselves remain. Requires confirm: true.",
      inputSchema: { classId: positiveId("Quizlet class ID."), confirm: confirmSchema },
      annotations: WRITE_DESTRUCTIVE_IDEMPOTENT,
      meta: { tags: ["classes", "actions"] },
    },
    async ({ classId }) => jsonResult(await client.deleteClass(classId)),
  );
}
