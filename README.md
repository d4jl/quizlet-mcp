# Quizlet MCP

An MCP stdio server for the authenticated Quizlet account. Set, card, class, account, and image-management tools call Quizlet directly through the saved session; the MCP does not expose a separate local set or image library. It expects the CLI checkout beside this repository during development. Set `QUIZLET_CLI_PATH` to the installed CLI entry point in another layout.

## Tool reference

Set, card, image, account, and class tools operate directly on the authenticated Quizlet account. Mutations require `confirm: true`; Chrome is used only by the authentication tools.

| Tool | What it does |
| --- | --- |
| `sets_list` | Lists sets owned by the authenticated account. |
| `set_get` | Retrieves a set and its cards. |
| `set_create` | Creates an empty remote set as a draft or published set. |
| `set_create_with_cards` | Creates a remote set and all supplied cards in one MCP call. |
| `set_update` | Changes a set's title, description, languages, privacy, or publication state. |
| `set_publish` | Publishes an existing draft set. |
| `set_delete` | Permanently deletes a remote set. |
| `cards_list` | Lists the cards in a remote set. |
| `card_add` | Adds a card, including supported rich text. |
| `card_update` | Updates a card's text, order, rich text, or image attachment. |
| `card_delete` | Permanently deletes a card. |
| `image_upload` | Uploads a local image to Quizlet and returns its image reference. |
| `image_upload_and_attach` | Uploads a local image and attaches it to a card's definition. |
| `account_get` | Returns the authenticated account profile. |
| `auth_status` | Reports whether a reusable Quizlet session is available. |
| `auth_login` | Opens Chrome to complete an initial interactive login and save the session. |
| `auth_reauthenticate` | Opens Chrome only when the saved session must be renewed. |
| `auth_logout` | Clears the locally stored Quizlet session. |
| `classes_list` | Lists classes for the authenticated account. |
| `class_join` | Joins a Quizlet class by class ID. |
| `class_create` | Creates a remote Quizlet class. |
| `class_delete` | Permanently deletes a remote class owned by the account. |
| `study_start` | Starts a local flashcard-study session from a remote set. |
| `study_answer` | Records an answer and returns the next study card. |
| `study_status` | Returns progress for the current local study session. |
| `remote_request` | Advanced escape hatch for an explicitly specified direct Quizlet API request. |

Set `QUIZLET_USERNAME` and `QUIZLET_PASSWORD` in the MCP host environment before starting Codex if you want `auth_reauthenticate` to work without interactive Credential Manager setup. Do not supply passwords through a conversational MCP tool.

Chrome is used only by `auth_login` and `auth_reauthenticate`; every Quizlet management call uses the locally saved authenticated API session.

`set_create_with_cards` is the preferred creation tool: it takes the entire card list in one MCP call and submits the cards as one batch request after Quizlet creates the set. Its `publication` option is `draft` by default; use `published` for a normal Quizlet URL (Quizlet requires at least two cards). Use `set_publish` to promote an existing draft. `image_upload` uploads a real local PNG, JPEG, WebP, or GIF to Quizlet directly. `image_upload_and_attach` uploads an image and attaches it to a chosen card's definition side in one MCP call. Starting or answering a study session stores only transient session progress locally; it never creates a local replacement set.

Cards can use `termRichText` and `definitionRichText`: arrays of `{ text, bold?, italic?, underline?, highlight? }`. Supported highlight choices are `yellow`, `blue`, and `purple`. The MCP converts these to Quizlet's native structured rich-text fields; do not provide HTML markup in `term` or `definition`.

```json
{
  "mcpServers": {
    "quizlet": {
      "command": "node",
      "args": ["C:/path/to/quizlet-mcp/src/index.js"]
    }
  }
}
```
