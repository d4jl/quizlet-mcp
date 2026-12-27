# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Gemini CLI setup instructions and a Gemini CLI install badge in the README (`gemini mcp add --scope user quizlet npx -y @d4jl/quizlet-mcp`, `~/.gemini/settings.json`).

## [0.1.4] - 2026-12-27

### Added

- Docker image `ghcr.io/d4jl/quizlet-mcp` (linux/amd64 and linux/arm64): multi-stage `Dockerfile` with Chromium on Xvfb, non-root `node` user, `docker-compose.yml`, `.dockerignore`, and a `Docker` workflow that publishes the image for each GitHub release (or backfills a tag with `workflow_dispatch`). Sign in on the host with `QUIZLET_SESSION_STORAGE=file` and mount `~/.quizlet-mcp`, or use the in-chat `open_login` view.
- Google Antigravity setup instructions for the App, CLI and IDE (`~/.gemini/config/mcp_config.json`, workspace `.agents/mcp_config.json`, `agy mcp add`).
- CI job `Docker image` that builds the image and smoke-tests the CLI, the container login message and the MCP stdio handshake.

### Changed

- Inside the Docker image (`QUIZLET_DOCKER=1`) the sign-in Chromium runs with `--no-sandbox --disable-dev-shm-usage`, and `auth_login`, `quizlet login` and plain-client `open_login` return a clear `browser_unavailable` message instead of starting an invisible window.

### Fixed

- Test isolation: in-process mock runtimes in the end-to-end tests now set `mock: true`, so `auth_logout` during `npm test` no longer clears the developer's real OS keyring session.

## [0.1.3] - 2026-12-27

### Fixed

- Sign-in no longer fails when the session is too large for one OS keyring entry (`Failed to save session to OS keyring: ... longer than the platform limit of 2560 chars` on Windows). The full Quizlet cookie header can exceed Windows Credential Manager's 1280-character password limit, so larger sessions are now split across several entries (`session:<generation>:<index>`) with a small manifest in `session`. Existing single-entry sessions remain readable; logout clears the manifest, every chunk and any orphaned chunks.

## [0.1.2] - 2026-12-27

### Added

- MCP Bundle (`.mcpb`) packaging for Claude Desktop: `mcpb/manifest.json`, `npm run build:mcpb` (`scripts/build-mcpb.js`), a bundle handshake check (`scripts/check-mcpb.js`), and an `MCP Bundle` workflow that builds `quizlet-mcp.mcpb` and attaches it to each published GitHub release. The README documents the one-click Claude Desktop install.

### Fixed

- The sign-in Chrome window no longer reports `navigator.webdriver === true`. Recent Chrome versions treat the ephemeral `--remote-debugging-port=0` flag as automation, which made Cloudflare's challenge loop on `quizlet.com` and blocked `auth_login` / `open_login` sign-in. The sign-in window now passes `--disable-blink-features=AutomationControlled`, so a human can sign in normally; Quizlet's own 2FA and captcha challenges still apply.

## [0.1.1] - 2026-12-27

### Changed

- Refreshed the README: the full tool reference now sits directly below the intro, install badges add one-click installs for Cursor and VS Code, per-client setup sections cover Claude Desktop, Codex, Claude Code, Cursor and VS Code, and troubleshooting and FAQ are collapsible.
- Upgraded development dependencies to TypeScript 7.1.2 and `@types/node` 26.6.12.

### Fixed

- Typed the `StudySessionStore.#exclusive` callback as a zero-argument function so `npm run typecheck` passes with TypeScript 7 (type-only change; no runtime impact).

## [0.1.0] - 2026-12-27

### Added

- Initial public release of `@d4jl/quizlet-mcp`: an unofficial MCP stdio server and CLI for Quizlet in a single npm package, with `quizlet-mcp` and `quizlet` binaries and the MCP Registry name `io.github.d4jl/quizlet-mcp`.
- 40+ MCP tools:
  - sets: `sets_list`, `sets_search`, `set_get`, `set_create`, `set_create_with_cards`, `set_update`, `set_publish`, `set_unpublish`, `set_delete`, `set_copy`;
  - cards: `cards_list`, `cards_add`, `card_add`, `card_update`, `card_delete`;
  - images: `image_upload`, `image_search`, `image_upload_and_attach`, `image_remove`;
  - folders: `folders_list`, `folder_get`, `folder_create`, `folder_update`, `folder_delete`, `folder_add_set`, `folder_remove_set`;
  - classes and schools: `schools_search`, `classes_list`, `class_get`, `class_create`, `class_update`, `class_join`, `class_leave`, `class_delete`, `class_add_set`, `class_remove_set`;
  - account: `account_get`;
  - local study sessions: `study_start`, `study_answer`, `study_status`, `study_end`;
  - authentication: `auth_login`, `auth_status`, `auth_logout`;
  - advanced: `remote_request`.
- Passwordless manual sign-in: `auth_login` / `quizlet login` opens a dedicated Chrome window and profile, waits while you sign in (including 2FA and captcha), then validates, captures, and stores the session automatically. No password is stored.
- In-chat sign-in MCP App: `open_login` shows the Quizlet sign-in inside MCP Apps clients (such as Claude Desktop) and falls back to `auth_login` when the client cannot render the view. Three app-only tools — `login_view_attach`, `login_view_frame`, and `login_view_input` — exchange a one-time open id for a 30-minute grant, stream screenshots of the dedicated sign-in Chrome window, and forward clicks, scrolling, keys, typing, and paste to it. Grant state is shared across server processes through `login-view.json` and cleared by `auth_logout`.
- Session storage in the OS credential store through the optional `@napi-rs/keyring` package, with an optional `session.json` fallback (permissions `0600` on POSIX).
- CLI commands `quizlet login`, `quizlet status`, and `quizlet logout`.
- Machine-readable error contract: tool failures return `isError: true` with `_meta["quizlet-mcp/error"].code` (`auth_required`, `browser_unavailable`, `login_pending`, `blocked_or_captcha`, `rate_limited`, `not_found`, `invalid_argument`, `network`, `upstream_error`, `internal`).
- Batch card creation through `set_create_with_cards` and `cards_add`, which send all cards in a single request.
- Client-side `set_copy`: reads the set and its cards, creates a new set, and saves the cards into it.
- Local study modes (`flashcards`, `recall`, `multiple-choice`) with progress kept in `study-sessions.json`.
- Confirmation gating for every remote mutation (`confirm: true` in MCP, `--confirm true` on the CLI), with `remote_request` also gating `_method` overrides and non-GET requests.
- Tool-contract snapshot fixture, mocked end-to-end MCP tests, security tests, and a GitHub Actions CI matrix.

### Changed

- Consolidated the previously separate MCP server and CLI into one package and one codebase; MCP tools now call Quizlet directly through a shared HTTP client instead of spawning a sibling CLI process.
- Sign-in is now passwordless and interactive only; stored Quizlet email/password credentials, password form-filling, and their configuration were removed.
- Study sets and related resources are no longer mirrored in a local library; only study progress is stored locally.
- Errors from Quizlet are classified into the closed error-code contract instead of being surfaced as generic failures.

### Fixed

- Hardened the HTTP client: same-origin-only redirects without forwarding credentials to other origins, request timeouts, a 10 MB response size cap, and error messages redacted of cookies and tokens with upstream error details stripped of markup and length-capped.
- Hardened image handling: uploads validate file contents (magic bytes), extension, and a 10 MB size cap; study cards expose Quizlet's image URLs as text and the server never downloads them.
- Security review fixes: canonicalized `_method` override detection (including URL-encoded forms) for `remote_request` / `quizlet raw` confirmation; `auth_logout` now requires `confirm: true` and clears both keyring and file session backends; DevTools WebSocket URLs are restricted to loopback on the expected port; sign-in views are bound to their login attempt; `updateClass` aborts instead of writing blank fields when the existing class cannot be read; publish workflow separates OIDC publishing from tests and runs only on `v*` tags.
- Hardened path handling for `remote_request` (relative same-origin API paths only) and Chrome session capture (strict Quizlet host check for cookies).
- Card and set updates now merge with existing data before saving, preserving rich text and images on both sides; empty updates are rejected; a failed `set_create_with_cards` rolls back the set it created.
- `logout` works offline without Chrome and removes the dedicated Chrome profile; failed or timed-out sign-ins leave the previously saved session untouched.
- Fixed pre-release bugs in the authentication flow that broke `logout`.

[Unreleased]: https://github.com/d4jl/quizlet-mcp/compare/v0.1.4...HEAD
[0.1.4]: https://github.com/d4jl/quizlet-mcp/releases/tag/v0.1.4
[0.1.3]: https://github.com/d4jl/quizlet-mcp/releases/tag/v0.1.3
[0.1.2]: https://github.com/d4jl/quizlet-mcp/releases/tag/v0.1.2
[0.1.1]: https://github.com/d4jl/quizlet-mcp/releases/tag/v0.1.1
[0.1.0]: https://github.com/d4jl/quizlet-mcp/releases/tag/v0.1.0
