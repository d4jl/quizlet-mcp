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

## Scope

In scope:

- **Local session and cookie handling** — capture from Chrome, storage, redaction, and cleanup; leaks of cookies, tokens, or session data into logs, tool output, error messages, state files, or crash reports.
- **Credential storage** — the keyring backend, the `session.json` fallback, file and directory permissions, and what storage selection (`QUIZLET_SESSION_STORAGE`) does.
- **Path handling** — image upload paths, the data directory, the Chrome profile directory, and file names derived from user input or Quizlet responses.
- **SSRF in image fetching** — study-card image downloads, image URLs returned by Quizlet, redirects, host and content-type allowlists, and size limits.
- **Permission gating** — enforcement of `confirm: true` for remote mutations, validation of `remote_request` (same-origin paths, `_method` overrides, non-GET methods), and any way an MCP tool can change Quizlet data or read local files without the required confirmation.
- **Browser and DevTools handling** — Chrome discovery and launch, the DevTools port and profile directory, and the strict host check when capturing cookies.

Out of scope:

- Vulnerabilities in Quizlet's own website, API, or infrastructure (report those to Quizlet).
- The risk that Quizlet changes, restricts, or blocks unofficial API access, or account or ToS consequences of using this project. See the disclaimer in the README.
- Captcha or Cloudflare challenge bypassing — this project does not bypass them, and requests to do so are not accepted.
- Issues that require an already-compromised machine, a malicious Chrome installation, or an attacker who can read your user profile or OS credential store.
- Missing hardening headers or similar findings on GitHub, npm, or `quizlet.com`.
- Outdated dependency reports that do not describe an exploitable path in this project (dependency updates are still welcome as pull requests).

## What to expect

This is a volunteer, maintainer-led project. Reports are handled on a best-effort basis; there is no guaranteed response time or remediation deadline. You can expect an acknowledgement, an assessment of impact and scope, and credit in the release notes for a fix unless you prefer otherwise. Please give the maintainer a reasonable opportunity to ship a fix before publishing details.
