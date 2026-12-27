# MCP Server for Quizlet
<!-- mcp-name: io.github.d4jl/quizlet-mcp -->

<p align="left">
  <a href="https://www.npmjs.com/package/@d4jl/quizlet-mcp" target="_blank"><img src="https://img.shields.io/npm/v/@d4jl/quizlet-mcp?color=blue" alt="npm"></a>
  <a href="https://github.com/d4jl/quizlet-mcp/actions/workflows/ci.yml" target="_blank"><img src="https://github.com/d4jl/quizlet-mcp/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI Status"></a>
  <a href="https://github.com/d4jl/quizlet-mcp/blob/main/LICENSE" target="_blank"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License"></a>
</p>

Open-source MCP server and CLI that connects Quizlet to Claude, ChatGPT, Codex, Cursor and any other MCP client. It runs on your machine with your own browser session. Your agent lists, searches, creates, copies and edits sets and cards, manages images, folders, classes and schools, and runs local study sessions — without storing your password on disk.

> Independent open-source project. Not affiliated with, sponsored by, or endorsed by Quizlet, Inc. "Quizlet" is a trademark of Quizlet, Inc. and is used only to describe interoperability. Use your own account and comply with Quizlet's Terms of Service and your school's academic-integrity policy. Quizlet may change or block its endpoints at any time. Provided as is, without warranty.

## Tools

Every tool is listed below: 46 model-visible tools, plus 3 app-only tools (`login_view_attach`, `login_view_frame`, `login_view_input`) that only the in-chat sign-in view calls — 49 tools in total. Mutating tools (including `auth_logout`) require `confirm: true`; read-only tools and the local `study_*` tools do not. See [Confirmations and errors](#confirmations-and-errors) for what `confirm` does and does not guarantee.

### Auth and session

| Tool | Description |
| --- | --- |
| `auth_login` | Opens a dedicated Chrome window for manual Quizlet sign-in; waits briefly, then continues in the background. |
| `open_login` | Shows the Quizlet sign-in inside the chat in MCP Apps clients (streaming screenshots and forwarding input); falls back to `auth_login` when the client cannot render the view. |
| `auth_status` | Reports local session state; no network and no browser. |
| `auth_logout` | Clears the saved session (keyring and file fallback), the dedicated Chrome profile and any open sign-in view. |

### Sets

| Tool | Description |
| --- | --- |
| `sets_list` | Lists the sets in your Quizlet library. |
| `sets_search` | Searches public Quizlet sets by keyword. |
| `set_get` | Gets a set's details; set `includeCards` to also return its cards. |
| `set_create` | Creates an empty draft set (Quizlet requires at least two cards before publishing). Visibility defaults to Everyone (`accessType: 2`); pass `accessType: 0` for Just me. |
| `set_create_with_cards` | Creates a set and all of its cards in one call, sending the cards as a single batch request; can publish immediately. Visibility defaults to Everyone (`accessType: 2`); pass `accessType: 0` for Just me. |
| `set_update` | Changes a set's title, description, languages or visibility. |
| `set_publish` | Publishes a draft set (Quizlet requires at least two cards). |
| `set_unpublish` | Hides a published set by making it private (`accessType: 0`, "Just me"). Quizlet's API cannot clear the published timestamp, so this does not revert the set to a draft. |
| `set_delete` | Permanently deletes a set and its cards. |
| `set_copy` | Client-side copy: reads a set (cards, rich text, images) and creates a new private set with it, optionally published. |

### Cards

| Tool | Description |
| --- | --- |
| `cards_list` | Lists a set's cards, including text and term/definition images. |
| `cards_add` | Adds several cards to a set in one batch request. |
| `card_add` | Adds a single card, with optional rich text. |
| `card_update` | Updates a card's term, definition, rich text or position. |
| `card_delete` | Permanently deletes a card. |

### Images

| Tool | Description |
| --- | --- |
| `image_upload` | Uploads a local PNG, JPEG, WebP or GIF image (max 10 MB) to Quizlet and returns its image record. |
| `image_search` | Searches Quizlet's built-in image library. |
| `image_upload_and_attach` | Uploads a local image and attaches it to a card's `term` or `definition` side, replacing any image already there. |
| `image_remove` | Removes the image from a card's `term` or `definition` side. |

### Folders

| Tool | Description |
| --- | --- |
| `folders_list` | Lists your folders. |
| `folder_get` | Gets a folder's details and the sets it contains. |
| `folder_create` | Creates a folder. |
| `folder_update` | Renames a folder or changes its description. |
| `folder_delete` | Deletes a folder; the sets inside it are not deleted. |
| `folder_add_set` | Adds (saves) a set to a folder. |
| `folder_remove_set` | Removes a set from a folder; the set itself is not deleted. |

### Classes and schools

| Tool | Description |
| --- | --- |
| `schools_search` | Searches Quizlet's school directory; use the returned school ID for `class_create`. |
| `classes_list` | Lists the classes you belong to. |
| `class_get` | Gets a class's details with its sets and members. |
| `class_create` | Creates a class (a school ID from `schools_search` is required). |
| `class_update` | Updates a class's title, description, school or member permissions. |
| `class_join` | Joins a class by ID. |
| `class_leave` | Leaves a class you belong to. |
| `class_delete` | Permanently deletes a class you own; the sets themselves remain. |
| `class_add_set` | Adds a set to a class. |
| `class_remove_set` | Removes a set from a class; the set itself is not deleted. |

### Account

| Tool | Description |
| --- | --- |
| `account_get` | Returns your Quizlet account profile. |

### Study (local progress)

| Tool | Description |
| --- | --- |
| `study_start` | Starts a local study session from a set's cards in `flashcards`, `recall` or `multiple-choice` mode. |
| `study_answer` | Records an answer (`correct`, or a typed `response` to grade) and advances to the next card. |
| `study_status` | Shows progress and the current card of a study session. |
| `study_end` | Ends a study session early; progress so far stays in the local session file. |

Study sessions keep a local copy of their cards (term, definition, image URLs) and answers in `study-sessions.json` (`0600` on macOS and Linux; up to 100 sessions, completed ones pruned after 7 days). They never sync progress with Quizlet.

### Advanced

| Tool | Description |
| --- | --- |
| `remote_request` | Advanced escape hatch: sends a request to a same-origin Quizlet path using the saved session. Non-GET requests and `_method` overrides require `confirm: true`; GET requests cannot include a body. |

`set_create_with_cards` and `cards_add` send all of their cards in a single request. When creating a set, use `set_create_with_cards` with `publication: "draft"` (the default) and publish later with `set_publish`. In the Quizlet web editor you can also use Import to paste a term/definition list if you prefer.

## Ask your agent

`set_create_with_cards` creates a set and all of its cards in one request:

```text
Add these ten biology terms as cards
to a new draft set called "Bio 101 – Chapter 4".
```

`sets_search`, `set_copy` and `cards_add` find a set, copy it and extend the copy:

```text
Find my "Spanish 101" set, copy it as
"Spanish 101 – Midterm", and add the five new words to the copy.
```

`image_upload_and_attach` and `study_start` attach an image and start studying:

```text
Upload ./diagram.png and attach it to the definition side
of the first card in set 123456789, then start a
multiple-choice study session on that set.
```

---

## Install the Quizlet MCP Server

<p align="left">
  <a href="#connect-quizlet-to-any-mcp-client-with-npx-recommended"><img src="https://img.shields.io/badge/npx-Quick_Install-CB3837?style=for-the-badge&logo=npm&logoColor=white" alt="npx - Quick Install"></a>
  <a href="#claude-desktop-mcp-bundle"><img src="https://img.shields.io/badge/Claude_Desktop-MCPB-d97757?style=for-the-badge&logo=anthropic&logoColor=white" alt="Claude Desktop - MCPB"></a>
  <a href="#gemini-cli"><img src="https://img.shields.io/badge/Gemini_CLI-Setup-4285F4?style=for-the-badge&logo=googlegemini&logoColor=white" alt="Gemini CLI - Setup"></a>
  <a href="#codex"><img src="https://img.shields.io/badge/Codex-Setup-24292f?style=for-the-badge&logo=openai&logoColor=white" alt="Codex - Setup"></a>
  <a href="#claude-code"><img src="https://img.shields.io/badge/Claude_Code-Setup-d97757?style=for-the-badge&logo=claude&logoColor=white" alt="Claude Code - Setup"></a>
  <a href="https://cursor.com/install-mcp?name=quizlet&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBkNGpsL3F1aXpsZXQtbWNwIl19" target="_blank"><img src="https://img.shields.io/badge/Cursor-Install-000000?style=for-the-badge&logo=cursor&logoColor=white" alt="Cursor - Install"></a>
  <a href="https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522quizlet%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522%2540d4jl%252Fquizlet-mcp%2522%255D%257D" target="_blank"><img src="https://img.shields.io/badge/VS_Code-Install-007ACC?style=for-the-badge&logo=visualstudiocode&logoColor=white" alt="VS Code - Install"></a>
  <a href="#run-the-quizlet-mcp-server-in-docker"><img src="https://img.shields.io/badge/Docker-Universal_MCP-008fe2?style=for-the-badge&logo=docker&logoColor=white" alt="Docker - Universal MCP"></a>
</p>

**Prerequisites:** [Node.js 22 or newer](https://nodejs.org/), Google Chrome or Chromium (used only for the interactive sign-in; set `QUIZLET_CHROME_PATH` if it is not found automatically), and a Quizlet account. After connecting, [sign in once](#sign-in).

### Connect Quizlet to any MCP client with npx (Recommended)

#### 1. Sign in once

```sh
npx -y @d4jl/quizlet-mcp login
```

A dedicated Chrome window opens on Quizlet's sign-in page; sign in there. The session is saved automatically and the window closes. See [Sign in](#sign-in) for details.

#### 2. Add the server to your MCP client

```json
{
  "mcpServers": {
    "quizlet": {
      "command": "npx",
      "args": ["-y", "@d4jl/quizlet-mcp"]
    }
  }
}
```

### Claude Desktop (MCP Bundle)

Claude Desktop can install Quizlet MCP as a one-file extension. Download **[`quizlet-mcp.mcpb`](https://github.com/d4jl/quizlet-mcp/releases/latest/download/quizlet-mcp.mcpb)** from the latest release and open it (or drag it into Claude Desktop) to install the bundled server. No separate package install is needed.

1. Open the downloaded `quizlet-mcp.mcpb` with Claude Desktop and confirm the installation.
2. Ask Claude to call `auth_login` (opens a dedicated Chrome window) or `open_login` (in-chat sign-in view) and finish signing in to Quizlet.

The bundle declares Node.js 22 or newer and supports macOS, Windows and Linux MCPB clients. Because the optional native `@napi-rs/keyring` module is not bundled, sessions from the extension are kept in `session.json` under `~/.quizlet-mcp` (see [How sessions are stored](#how-sessions-are-stored)).

### Client setup

#### Claude Desktop

To configure Claude Desktop manually instead of using the [MCP Bundle](#claude-desktop-mcp-bundle), open Settings → Developer → Edit Config and add the `quizlet` entry above to `claude_desktop_config.json` (`%APPDATA%\Claude\claude_desktop_config.json` on Windows, `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS), then restart Claude Desktop.

#### Codex

Add the server from the Codex CLI:

```sh
codex mcp add quizlet -- npx -y @d4jl/quizlet-mcp
```

Or add it to `~/.codex/config.toml` yourself:

```toml
[mcp_servers.quizlet]
command = "npx"
args = ["-y", "@d4jl/quizlet-mcp"]
```

#### Claude Code

```sh
claude mcp add --scope user quizlet -- npx -y @d4jl/quizlet-mcp
```

Omit `--scope user` to register the server only for the current project. Check the connection with `claude mcp list`.

#### Cursor

Click the **Cursor — Install** badge above, or add the `quizlet` entry above to `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` in a project, or add the server from Settings → MCP, then reload.

#### VS Code

Click the **VS Code — Install** badge above to review and install the server, or run **MCP: Add Server** from the Command Palette and choose `stdio` with the command `npx -y @d4jl/quizlet-mcp`.

#### Gemini CLI

Gemini CLI reads MCP servers from the `mcpServers` object in `~/.gemini/settings.json` (user scope) or `.gemini/settings.json` in a project. Add the server with:

```sh
gemini mcp add --scope user quizlet npx -y @d4jl/quizlet-mcp
```

Or add the `quizlet` entry from step 2 to `~/.gemini/settings.json` yourself. Check the connection with `gemini mcp list` or `/mcp` inside a session. Without `--scope user` (or `--scope project`, the default) the entry applies only to the current project. Gemini CLI asks for tool-call confirmation by default; avoid `--trust` unless you want to skip those prompts.

If you use the Docker image, add the `docker` entry from [Run the Quizlet MCP Server in Docker](#run-the-quizlet-mcp-server-in-docker) to `~/.gemini/settings.json` instead.

#### Google Antigravity

Antigravity (App, CLI and IDE) reads local stdio servers from `~/.gemini/config/mcp_config.json` (`%USERPROFILE%\.gemini\config\mcp_config.json` on Windows) or `.agents/mcp_config.json` in a workspace. Add the `quizlet` entry from step 2 to that `mcp_config.json`:

```json
{
  "mcpServers": {
    "quizlet": {
      "command": "npx",
      "args": ["-y", "@d4jl/quizlet-mcp"]
    }
  }
}
```

- **Antigravity App:** open **Plugins → Installed → MCP Servers**, click **Add MCP Server (+)** and **Copy Config File Path** to open `mcp_config.json`, add the entry, then use **⋮ → Restart** next to the server. In the Knowledge Work layout, switch **Settings → General → Interface Layout → Software Engineering** first so **MCP Servers** is visible.
- **Antigravity IDE:** open the agent panel's **…** menu → **MCP Servers → Manage MCP Servers → View raw config** and add the entry.
- **Antigravity CLI:** run `agy mcp add quizlet -- npx -y @d4jl/quizlet-mcp` (or edit the config; `/mcp` restarts and shows status, and `agy mcp list` lists configured servers).

If an Antigravity client renders MCP Apps, `open_login` can show the sign-in view inside the chat; otherwise use `auth_login`. To use the Docker image instead of `npx`, add the `docker` entry from [Run the Quizlet MCP Server in Docker](#run-the-quizlet-mcp-server-in-docker) to `mcp_config.json`.

#### Other clients

Use the `mcpServers` entry from step 2 with any MCP client that supports stdio servers. On Windows, if your client cannot launch `npx` directly, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "@d4jl/quizlet-mcp"]`. The package installs two binaries: `quizlet-mcp` (the MCP stdio server used by these configurations) and `quizlet` (the CLI).

## Run the Quizlet MCP Server in Docker

The image [`ghcr.io/d4jl/quizlet-mcp`](https://github.com/d4jl/quizlet-mcp/pkgs/container/quizlet-mcp) runs the server as a stdio MCP process and ships Chromium on a virtual display (Xvfb), so the in-chat `open_login` view works inside the container too. It runs as the unprivileged `node` user and stores the session in `session.json` (file storage) under `/home/node/.quizlet-mcp`.

**Prerequisites:** [Docker](https://docs.docker.com/get-docker/) and a Quizlet account.

### Sign in once

Pick one of these before connecting your MCP client:

- **Sign in on the host (works with every client).** Create a file-backed session in the default data directory:
  ```sh
  QUIZLET_SESSION_STORAGE=file npx -y @d4jl/quizlet-mcp login
  ```
  In PowerShell: `$env:QUIZLET_SESSION_STORAGE = "file"; npx -y @d4jl/quizlet-mcp login`. This writes `~/.quizlet-mcp/session.json`; the container reads it when you mount `~/.quizlet-mcp` at `/home/node/.quizlet-mcp`.
- **Sign in from the chat (MCP Apps clients).** Call `open_login`: Chromium opens on the container's virtual display, the view streams screenshots and forwards your input, and the session is saved as `session.json` in the mounted data directory. `auth_login` and `quizlet login` are disabled inside the container because that window is not visible; they return a message pointing to these two options.

### Connect an MCP client

Add this entry to your MCP client's configuration. Use an **absolute** host path; a leading `~` is not expanded when an MCP client launches `docker` directly.

macOS / Linux:

```json
{
  "mcpServers": {
    "quizlet": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "-v", "/absolute/path/to/.quizlet-mcp:/home/node/.quizlet-mcp",
        "ghcr.io/d4jl/quizlet-mcp:latest"
      ]
    }
  }
}
```

Windows: use a forward-slash path in JSON (replace `Alice` with your username; `$env:USERPROFILE\.quizlet-mcp` when building the path outside JSON):

```json
{
  "mcpServers": {
    "quizlet": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "-v", "C:/Users/Alice/.quizlet-mcp:/home/node/.quizlet-mcp",
        "ghcr.io/d4jl/quizlet-mcp:latest"
      ]
    }
  }
}
```

For example, on Codex: `codex mcp add quizlet -- docker run -i --rm -v C:/Users/Alice/.quizlet-mcp:/home/node/.quizlet-mcp ghcr.io/d4jl/quizlet-mcp:latest`; on Claude Code: `claude mcp add --scope user quizlet -- docker run -i --rm -v /absolute/path/to/.quizlet-mcp:/home/node/.quizlet-mcp ghcr.io/d4jl/quizlet-mcp:latest`. On Antigravity, add the `docker` entry to `mcp_config.json` instead of the `npx` entry shown above.

The same image runs CLI commands when you pass them after the image name:

```sh
docker run --rm -v ~/.quizlet-mcp:/home/node/.quizlet-mcp ghcr.io/d4jl/quizlet-mcp:latest status
docker run --rm -v ~/.quizlet-mcp:/home/node/.quizlet-mcp ghcr.io/d4jl/quizlet-mcp:latest logout
```

A [`docker-compose.yml`](docker-compose.yml) with the same mount and optional timeout variables is included for `docker compose run --rm quizlet-mcp`.

Notes:

- The image sets `QUIZLET_SESSION_STORAGE=file`, `QUIZLET_CHROME_PATH=/usr/bin/chromium` and `QUIZLET_DOCKER=1`. A session saved through the OS keyring on the host is not shared with the container: sign in on the host with `QUIZLET_SESSION_STORAGE=file` as shown above, or use `open_login` in the container.
- Version tags such as `ghcr.io/d4jl/quizlet-mcp:0.1.4` are published alongside `:latest` for each release.
- Inside the container Chromium runs with `--no-sandbox` and `--disable-dev-shm-usage` because Docker's default seccomp profile blocks Chromium's namespace sandbox and `/dev/shm` is small; the server itself still runs as the unprivileged `node` user.
- On Linux, if an older rootful Docker run left `~/.quizlet-mcp` owned by root, repair it with `sudo chown -R 1000:1000 ~/.quizlet-mcp` (the container user is uid 1000).
- Pass other settings with `-e`, for example `-e QUIZLET_HTTP_TIMEOUT_MS=40000` or `-e QUIZLET_LOGIN_TIMEOUT_SECONDS=600`.

## Sign in

1. Run `npx -y @d4jl/quizlet-mcp login`, or ask your agent to call the `auth_login` tool. In MCP Apps clients (for example Claude Desktop), your agent can also call `open_login` to sign in inside the chat — see [In-chat sign-in (MCP Apps)](#in-chat-sign-in-mcp-apps).
2. A dedicated Chrome window opens on Quizlet's sign-in page. Sign in manually, including any 2FA or captcha in the browser. The window uses its own browser profile, separate from your everyday Chrome.
3. Once the sign-in validates, the session is captured and stored automatically and the window closes. No password is stored.

When `auth_login` is called through MCP, it waits briefly (20 seconds by default) so a quick sign-in finishes in the same call. If you need longer, it returns a pending status and keeps waiting in the background (up to `QUIZLET_LOGIN_TIMEOUT_SECONDS`, 300 seconds by default). Finish in the Chrome window, then check `auth_status`. The CLI command `quizlet login` waits until sign-in completes or the timeout expires.

| Command (binary `quizlet`) | Description |
| --- | --- |
| `quizlet login` | Opens the sign-in window and saves the session. |
| `quizlet status` | Shows local session state (no network, no browser). |
| `quizlet logout` | Removes the saved session and the dedicated Chrome profile. |

If the package is not installed globally, run the same commands with `npx -y -p @d4jl/quizlet-mcp quizlet <command>`.

### In-chat sign-in (MCP Apps)

In clients that support [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) (such as Claude Desktop, Claude web, ChatGPT, VS Code Copilot, Cursor, Goose, Postman, and MCP Inspector), `open_login` shows the Quizlet sign-in inside a chat view instead of switching to a separate window. The view streams screenshots of the dedicated sign-in Chrome window and forwards your clicks, scrolling, keystrokes, typing and paste to it. You still sign in to Quizlet itself, and no password is stored. When the view says "Signed in", retry the original request.

- **Typing in the view passes through the MCP server.** Keystrokes and pasted text become `login_view_input` tool arguments (never logged or persisted by the server) before being forwarded to the dedicated Chrome window. If you want your password to stay only inside Chrome, use `auth_login` or `quizlet login` instead.
- **Clients without MCP Apps support** (for example Claude Code or OpenCode) cannot render the view; `open_login` then falls back to the normal `auth_login` Chrome-window flow.
- **ChatGPT desktop app / Codex host.** Local MCP Apps rendering is behind Codex's under-development `enable_mcp_apps` flag. Add `[features]` with `enable_mcp_apps = true` to `~/.codex/config.toml` (or run `codex features enable enable_mcp_apps`) and restart the app. Without it the client does not advertise MCP Apps to local MCP servers, and `open_login` uses the Chrome-window fallback above.
- **App-only helpers.** The view talks to three tools that are marked app-only for the host: `login_view_attach`, `login_view_frame` and `login_view_input`. The short-lived open id from `open_login` is exchanged for a polling grant (valid for 30 minutes, replaced by each new `open_login`, and cleared by `auth_logout`); the grant is passed only in tool metadata, never in model-visible text. App-only visibility is enforced by the host, so see [SECURITY.md](SECURITY.md#security-model-and-known-limitations) for the trust model. Grant state is kept in `login-view.json` so the separate server processes a desktop host may use for model calls and view calls share the same sign-in.
- **If the view does not load or reports that it could not open the sign-in.** Update to the latest package and restart the client; if it still fails (some hosts or older builds cannot attach app views to local stdio servers), use `auth_login` instead.

## Configuration

Every variable is optional; defaults are shown below. See [`.env.example`](.env.example) for a copyable template, which also lists the test-only `QUIZLET_MOCK` switch.

| Variable | Default | Description |
| --- | --- | --- |
| `QUIZLET_DATA_DIR` | `~/.quizlet-mcp` | Where the Chrome profile, session, state and study progress are kept. |
| `QUIZLET_CHROME_PATH` | auto-detected | Path to the Chrome or Chromium executable used for sign-in. `CHROME_PATH` is honored as a fallback. |
| `QUIZLET_SESSION_STORAGE` | `auto` | `auto`, `keyring` or `file`. `auto` uses the OS credential store when the optional `@napi-rs/keyring` module is available and otherwise falls back to `session.json`; `keyring` requires the OS credential store; `file` always uses `session.json`. |
| `QUIZLET_HTTP_TIMEOUT_MS` | `20000` | Timeout for each HTTP request to Quizlet, in milliseconds. |
| `QUIZLET_LOGIN_TIMEOUT_SECONDS` | `300` | How long a login attempt waits for you to finish in the browser. |

## Sessions and privacy

### How sessions are stored

Everything is kept in `~/.quizlet-mcp/` (override with `QUIZLET_DATA_DIR`):

| Path | Contents |
| --- | --- |
| `profile/` | Dedicated Chrome profile used for sign-in. |
| `session.json` | Optional fallback copy of the session (cookie, user agent, security token), written with `0600` permissions on macOS and Linux. Used only when the OS credential store is not in use (for example when `@napi-rs/keyring` is unavailable, or when `QUIZLET_SESSION_STORAGE=file`). |
| `state.json` | Non-secret session metadata and login status. |
| `login-view.json` | Short-lived grant for an open in-chat sign-in view (`0600` on macOS and Linux), removed by `auth_logout`. |
| `study-sessions.json` | Local progress for `study_*` sessions. |

- **OS credential store first.** The session is stored through the optional `@napi-rs/keyring` package when it is installed and loads (macOS Keychain, Windows Credential Manager, Linux Secret Service), under the service `quizlet-mcp` and account `session`. If the module is not available — for example, optional dependencies were skipped — the session is stored in `session.json` instead. On Linux, if the module loads but no Secret Service is reachable, set `QUIZLET_SESSION_STORAGE=file` to use `session.json`. Sessions larger than a single keyring entry allows — the full Quizlet cookie header can exceed Windows Credential Manager's 1280-character password limit — are split across several entries (`session:<generation>:<index>`) with a small manifest in `session`, and removed together on logout.
- **Claude Desktop MCP Bundle.** The `quizlet-mcp.mcpb` extension omits the optional native `@napi-rs/keyring` module, so sessions from that install are stored in `session.json`.
- **No password storage.** Sign-in happens only in the Chrome window; only the resulting session is saved.
- **Profile cookies.** The dedicated Chrome profile in `profile/` keeps Quizlet cookies on disk until `quizlet logout` / `auth_logout` removes it, even when the session itself is stored in the OS keyring.
- **Windows note.** `session.json` protection relies on the ACL of your user profile.
- **Logout.** `quizlet logout` (or `auth_logout` with `confirm: true`) clears the saved session from the OS keyring and `session.json`, deletes `profile/` and `login-view.json`, and marks the local state as signed out. It works offline and does not need Chrome.

### Privacy

- Runs locally on your machine as a stdio process launched by your MCP client. There is no hosted backend.
- No telemetry, analytics, or usage reporting.
- The server sends requests only to `quizlet.com`; tool calls send your saved session only to Quizlet. During sign-in, Chrome loads Quizlet's pages and the resources they pull in (for example Quizlet's asset CDN and Cloudflare's challenge script), and like any Chrome window it may contact Google's own background services.
- Your session never leaves your machine except as part of requests sent to Quizlet.
- The in-chat sign-in view is served from a local MCP resource with the bundled `@modelcontextprotocol/ext-apps` client inlined; it makes no network requests of its own.

## Confirmations and errors

### Confirmations

Every mutating tool requires `confirm: true` when called through MCP (including `auth_logout`), or `--confirm true` for `quizlet raw` on the CLI; a call without confirmation is refused before anything is sent. `remote_request` requires `confirm: true` for any non-GET method and for any path carrying a `_method` override (including URL-encoded forms). Destructive tools also carry MCP `destructiveHint` annotations.

Note that the model supplies `confirm` itself: it prevents accidental calls and signals intent, but user approval comes from your MCP client's tool-approval flow, so keep those prompts enabled for write tools. On the CLI, the equivalent advanced escape hatch is `quizlet raw --path /webapi/... [--method POST --body '{...}'] --confirm true`.

### Errors

Tool failures are returned as MCP tool results with `isError: true` and a machine-readable code in `_meta["quizlet-mcp/error"]`:

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "No saved Quizlet session. Call auth_login to sign in." }],
  "_meta": { "quizlet-mcp/error": { "v": 1, "code": "auth_required" } }
}
```

| Code | Meaning |
| --- | --- |
| `auth_required` | No valid saved session. Call `auth_login` and finish signing in in the Chrome window. |
| `browser_unavailable` | Chrome or Chromium could not be found or launched. Install it or set `QUIZLET_CHROME_PATH`. |
| `login_pending` | Sign-in has not completed yet. Finish in the Chrome window, then check `auth_status`. |
| `blocked_or_captcha` | Quizlet refused the request (for example a 403 or a challenge). Complete the challenge in the browser or retry later. |
| `rate_limited` | Quizlet rate-limited the request. Wait and retry; a `retry_after` hint (seconds) may be included. |
| `not_found` | The set, card, folder, class, or other resource does not exist or is not accessible to your account. |
| `invalid_argument` | The tool input was invalid. |
| `network` | The request failed or timed out (`QUIZLET_HTTP_TIMEOUT_MS`). |
| `upstream_error` | Quizlet returned an unexpected error. |
| `internal` | An unexpected local error occurred. |

Error messages never include session cookies or tokens; upstream Quizlet error details are stripped of markup and length-capped.

## Troubleshooting

<details>
<summary><b>❗ Login issues</b></summary>

- **Blocked, 403, or Cloudflare challenge (`blocked_or_captcha`)** — Quizlet may challenge requests, especially from VPNs, datacenter IPs, or after bursts. Disconnect the VPN, complete the challenge in the dedicated Chrome window (or run `quizlet login` again), and retry.
- **Session expired (`auth_required`)** — call `auth_login` (or `quizlet login`) to sign in again. The saved session is replaced only after the new sign-in validates.
- **Login still pending (`login_pending`)** — finish signing in in the Chrome window, then call `auth_status`. The background wait keeps running until it succeeds or reaches the login timeout.
- **The browser window did not open** — look for a separate Chrome window on the taskbar; the sign-in window uses the dedicated profile and is not part of your normal Chrome session. If it still does not appear, confirm Chrome is installed (or set `QUIZLET_CHROME_PATH`), close any stale Chrome process using the `~/.quizlet-mcp/profile` directory, and retry `auth_login`.

</details>

<details>
<summary><b>❗ Browser and session issues</b></summary>

- **Chrome not found (`browser_unavailable`)** — install Google Chrome or Chromium, or set `QUIZLET_CHROME_PATH` to the Chrome/Chromium executable.
- **Linux keyring** — on Linux the OS credential store is the Secret Service. If it is unavailable (common on minimal desktops, WSL, or containers), keyring operations fail with an `internal` error; set `QUIZLET_SESSION_STORAGE=file` to store the session in `session.json`. With the default `auto`, the file fallback is chosen automatically only when the optional `@napi-rs/keyring` module cannot be loaded.

</details>

<details>
<summary><b>❗ Request and API issues</b></summary>

- **Quizlet API changes (`upstream_error`, `not_found`, unexpected results)** — the endpoints are unofficial and can change without notice. Update to the latest release first; if the problem persists, open an issue with the error code and tool name (never include cookies or tokens).
- **Timeouts (`network`)** — if your connection to Quizlet is slow, raise `QUIZLET_HTTP_TIMEOUT_MS` (default `20000`).
- **Rate limits (`rate_limited`)** — Quizlet rate-limited the request. Wait and retry; a `retry_after` hint (seconds) may be included.

</details>

## Development

Requires Node.js 22 or newer.

```sh
npm ci
npm test           # unit, contract, mock end-to-end, and security tests; no network or real Chrome
npm run lint
npm run typecheck
npm run build:mcpb # builds dist/quizlet-mcp.mcpb for Claude Desktop; node scripts/check-mcpb.js smoke-tests it
```

`npm run verify-live` is an opt-in smoke test that talks to the real `quizlet.com` API using your saved session (run `quizlet login` first). It refuses to run unless `QUIZLET_LIVE=1` is set:

```sh
QUIZLET_LIVE=1 npm run verify-live              # read-only checks
QUIZLET_LIVE=1 npm run verify-live -- --write   # also creates and deletes scratch content
```

It is never part of `npm test`. In PowerShell, set `$env:QUIZLET_LIVE = "1"` first. See [CONTRIBUTING.md](CONTRIBUTING.md) for the test rules, the tool contract fixture, and what contributions are not accepted.

## FAQ

<details>
<summary><strong>Is this safe to use? Will I get banned?</strong></summary>
<br/>

No tool can promise that. This project signs in through a real Chrome window on your own account, does not bypass captchas or rate limits, and does not store your password. However, Quizlet's Terms of Service restrict automated access and scraping, and Quizlet may limit or block accounts, sessions, or endpoints that use unofficial clients. You use it at your own risk: keep within Quizlet's Terms of Service and your school's academic-integrity policy, and do not use it to scrape or redistribute Quizlet content.

</details>

<details>
<summary><strong>What does this server do to protect my account?</strong></summary>
<br/>

It runs locally, signs in only through Quizlet's own Chrome sign-in page, and saves only the resulting session — in your OS credential store when available, otherwise in `session.json` (`0600` on macOS and Linux). Mutating tools require `confirm: true`, and destructive tools carry MCP `destructiveHint` annotations. Because the model supplies `confirm`, treat it as an intent guard rather than a security boundary and keep your MCP client's tool-approval prompts enabled for write tools. See [SECURITY.md](SECURITY.md#security-model-and-known-limitations) for the full trust model.

</details>

<details>
<summary><strong>Does it use the official Quizlet API?</strong></summary>
<br/>

No. Quizlet has no public API for these features. The tools call the same web API endpoints the Quizlet web app uses, with the session from your browser sign-in. Those endpoints are unofficial and can change or stop working without notice; most were verified against Quizlet's live web API on 2026-12-27 using scratch content.

</details>

<details>
<summary><strong>Does it store my password?</strong></summary>
<br/>

No. You type your password only into Quizlet's own sign-in page in the dedicated Chrome window. Only the resulting session is stored (in your OS credential store or `session.json`), and no password is ever saved.

</details>

<details>
<summary><strong>Does it collect telemetry?</strong></summary>
<br/>

No. There is no analytics or usage reporting. The MCP server runs locally and only contacts `quizlet.com` (see [Privacy](#privacy) for what the sign-in Chrome window loads).

</details>

<details>
<summary><strong>Where is my data, and how do I remove it?</strong></summary>
<br/>

Everything is under `~/.quizlet-mcp/` unless you set `QUIZLET_DATA_DIR`. Run `quizlet logout` (or call `auth_logout`) to remove the saved session and the sign-in profile, then delete the data directory if you also want to remove local state and study progress.

</details>

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) for attribution and trademark notices.

Unofficial project. Not affiliated with, sponsored by, or endorsed by Quizlet, Inc. Quizlet is a trademark of Quizlet, Inc.
