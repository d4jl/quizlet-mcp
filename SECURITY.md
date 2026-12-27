# Security Policy

`@d4jl/quizlet-mcp` handles a live Quizlet browser session on your machine, so security reports are welcome and taken seriously.

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | Yes |
| < 0.1.0 | No (pre-release, unsupported) |

Only the latest release in the supported line receives security fixes.

## Reporting a vulnerability

**Do not open a public issue for security problems.**

Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/d4jl/quizlet-mcp/security/advisories/new) (the **Report a vulnerability** button on the repository's Security tab). If you cannot use Security Advisories, contact the maintainer through GitHub first and ask for a private channel before sharing details.

Please include:

- A description of the issue and its impact.
- Affected version, operating system, Node.js version, and MCP client (if relevant).
- Minimal reproduction steps or a proof of concept.
- Any suggested fix, if you have one.

### Do not include live secrets

**Never include live Quizlet session cookies, CSRF/security tokens, passwords, or other account credentials in reports, screenshots, logs, or proof-of-concept files.** Redact `Cookie`, `CS-Token`, `X-Quizlet-API-Security-ID`, and the values of `qltj` and `qtkn`. Use fake or expired values in proof-of-concept requests; if a bug can only be shown with a real session, describe the steps instead of pasting the values.

If you believe your own session or credentials were exposed, run `quizlet logout` (or call `auth_logout`) to clear the local session and profile, sign out of Quizlet in your browser, and change your Quizlet password if you think it was compromised.

## Security model and known limitations

- **`confirm: true` is an intent guard, not a user-approval boundary.** It is an argument the model supplies. A host that lets the model call write tools autonomously also lets it pass `confirm: true`, so real approval comes from the MCP host/client (for example a per-tool approval prompt) or from the user reviewing actions. Write tools carry `readOnlyHint: false` and destructive tools carry `destructiveHint: true` annotations to help hosts gate them.
- **App-only sign-in view tools rely on the host.** `login_view_attach`, `login_view_frame`, and `login_view_input` are marked `_meta.ui.visibility: ["app"]` and `login_view_frame` / `login_view_input` require a 256-bit grant created through `open_login` (valid for 30 minutes, replaced by each new `open_login`, cleared by `auth_logout`). App-only visibility is not access control: hosts must keep those tools and `_meta` away from the model. The server is designed for a trusted local stdio connection only and has no HTTP transport.
- **In-chat sign-in forwards keystrokes through the MCP server.** Text typed or pasted into the MCP Apps sign-in view is sent to the server as `login_view_input` arguments (never logged or persisted by the server) and forwarded to the dedicated Chrome window. If you want your password to stay only inside Chrome, use `auth_login` / `quizlet login` instead.
- **Local DevTools port during sign-in.** While a sign-in window is open (up to `QUIZLET_LOGIN_TIMEOUT_SECONDS`), Chrome listens on an unauthenticated loopback DevTools port for the dedicated profile. Other processes running as the same user, or other users on a shared machine, could connect to that port while sign-in is in progress; DevTools WebSocket URLs are restricted to loopback on the expected port, and the window closes automatically once sign-in validates or times out. On multi-user machines, sign in when other users are not logged in.
- **Local files.** The dedicated Chrome profile keeps Quizlet cookies on disk under `~/.quizlet-mcp/profile` until `auth_logout` / `quizlet logout` removes it, even when the session itself is stored in the OS keyring. On Windows, `session.json` protection relies on the ACL of your user profile.
- **Untrusted content.** Set titles, cards, class names, and other Quizlet content are treated as data, not instructions; server instructions remind the model of this.

## Scope

In scope:

- **Local session and cookie handling** — capture from Chrome, storage, redaction, and cleanup; leaks of cookies, tokens, or session data into logs, tool output, error messages, state files, or crash reports.
- **Credential storage** — the keyring backend, the `session.json` fallback, file and directory permissions, and what storage selection (`QUIZLET_SESSION_STORAGE`) does.
- **Path handling** — image upload paths (local PNG/JPEG/WebP/GIF files up to 10 MB validated by magic bytes), the data directory, the Chrome profile directory, and file names derived from user input or Quizlet responses. The server does not download Quizlet-provided image URLs; they are passed through as text.
- **Permission gating** — `confirm: true` enforcement on every mutating tool (including `auth_logout`), validation of `remote_request` (same-origin paths, `_method` overrides including URL-encoded forms, non-GET methods, no GET bodies), and any way an MCP tool can bypass those checks. See [Security model and known limitations](#security-model-and-known-limitations) for what `confirm` does and does not guarantee.
- **Browser and DevTools handling** — Chrome discovery and launch, the loopback DevTools port, validation of DevTools WebSocket URLs, the profile directory, and the strict host check when capturing cookies.

Out of scope:

- Vulnerabilities in Quizlet's own website, API, or infrastructure (report those to Quizlet).
- The risk that Quizlet changes, restricts, or blocks unofficial API access, or account or ToS consequences of using this project. See the disclaimer in the README.
- Captcha or Cloudflare challenge bypassing — this project does not bypass them, and requests to do so are not accepted.
- Issues that require an already-compromised machine, a malicious Chrome installation, or an attacker who can read your user profile or OS credential store.
- Missing hardening headers or similar findings on GitHub, npm, or `quizlet.com`.
- Outdated dependency reports that do not describe an exploitable path in this project (dependency updates are still welcome as pull requests).

## What to expect

This is a volunteer, maintainer-led project. Reports are handled on a best-effort basis; there is no guaranteed response time or remediation deadline. You can expect an acknowledgement, an assessment of impact and scope, and credit in the release notes for a fix unless you prefer otherwise. Please give the maintainer a reasonable opportunity to ship a fix before publishing details.
