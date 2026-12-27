# Contributing

Thanks for considering a contribution to `@d4jl/quizlet-mcp`. Bug reports, fixes, tests, and documentation improvements are welcome. Please read this file and [SECURITY.md](SECURITY.md) first; by contributing you agree that your work is licensed under [Apache-2.0](LICENSE).

This is an unofficial project that talks to Quizlet's private web API. Keep changes small, honest about what is verified, and respectful of Quizlet's service and its users.

## Development setup

- Node.js 22 or newer (the package targets Node >= 22).
- npm (the repository commits `package-lock.json`).
- Google Chrome or Chromium only if you intend to exercise sign-in or run the live smoke test.
- No build step: the source is ESM JavaScript with JSDoc types.

```sh
git clone https://github.com/d4jl/quizlet-mcp.git
cd quizlet-mcp
npm ci
npm test
```

## Tests

```sh
npm test
```

`npm test` runs `node --test` and covers unit, tool-contract, mock end-to-end, and security tests. It must stay fully offline:

- **Unit tests must never hit the network or launch real Chrome.** Inject fake `fetch` functions and fake CDP/WebSocket peers, or use the built-in mock transport. Do not open connections to `quizlet.com`, do not start a real browser, and do not touch the OS keyring.
- **No live credentials.** Never use a real Quizlet account, session cookie, or token in tests, fixtures, or recorded responses. Scrub IDs and personal content from any captured response shapes.
- Use a temporary `QUIZLET_DATA_DIR` for anything that reads or writes the data directory.

Opt-in live check (not part of `npm test`):

```sh
QUIZLET_LIVE=1 npm run verify-live              # read-only checks
QUIZLET_LIVE=1 npm run verify-live -- --write   # also creates and deletes scratch content
```

This smoke test talks to `quizlet.com` with a real signed-in account (run `quizlet login` first) and refuses to start without `QUIZLET_LIVE=1`. Run it manually before a release with scratch content that is cleaned up afterwards. If you run it, report only tool names, error codes, and pass/fail results — never cookies, tokens, or account details.

## Code style

```sh
npm run lint        # oxlint over src, test, bin, scripts
npm run typecheck   # tsc --noEmit with checkJs over JSDoc types
npm run format      # prettier --check
npm run format:fix  # apply prettier formatting
```

- Match the existing structure: tool definitions per domain, Quizlet endpoints centralized in the endpoints module, errors mapped to the closed error-code contract.
- Type your JavaScript with JSDoc where it helps `npm run typecheck`.
- Keep tool descriptions concise and factual: one-line imperative summary, limits and confirmation semantics, what is returned.
- Every new remote mutation must require `confirm: true`, carry accurate MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), and return errors through the shared error result helper so `isError` and `_meta["quizlet-mcp/error"].code` stay consistent.
- Do not log secrets. Error messages must never contain cookies, tokens, or raw upstream HTML.

## Updating the tool contract fixture

The served tool list (names, titles, annotations, input schemas, descriptions) is snapshotted in `test/fixtures/tool-contract/tools.json` and asserted by the test suite. Any intentional change to the tool surface fails that test until the fixture is updated:

```sh
npm run contract
npm test
```

Commit the regenerated fixture together with the code change, and call out the tool-surface change in your pull request. Review the fixture diff — it is the public contract that MCP clients and the README rely on. Do not hand-edit the fixture.

## What is not accepted

These contributions will be closed without review:

- Captcha, Cloudflare Turnstile, or bot-challenge bypassing, solving, or workarounds.
- Rate-limit evasion: retry storms, parallel request floods, rotating proxies or identities, or anything else that avoids Quizlet's throttling.
- Credential or cookie sharing: submitting your or anyone else's session cookies, tokens, passwords, or account access; features that export sessions for sharing or accept someone else's session.
- Scraped content sharing: bulk-extracted Quizlet sets, images, or other content in issues, fixtures, tests, or pull requests.
- Features that store user passwords, automate password form-filling, or read passwords from environment variables.
- Changes that remove or weaken `confirm: true` gating, host allowlists, redirect restrictions, upload validation, or error redaction.
- Changes that add telemetry, analytics, or network requests to hosts other than `quizlet.com`.

## Pull requests

1. Open a focused pull request; one concern per PR. For larger changes, open an issue or start a discussion first.
2. Describe what changed and how you verified it.
3. Add or update tests for behavior changes. Mock everything that would otherwise touch the network, Chrome, or the keyring.
4. Run the checks locally:

   ```sh
   npm ci
   npm run lint
   npm run typecheck
   npm run format
   npm test
   npm run contract   # only if the tool surface changed
   ```

5. Update `README.md`, `CHANGELOG.md` (under `## [Unreleased]`), and `SECURITY.md` if your change affects users, tools, configuration, or security behavior.
6. Make sure the diff contains no secrets, session cookies, tokens, personal Quizlet content, or unrelated formatting churn.

### PR checklist

- [ ] `npm test` passes offline (no network, no real Chrome, no keyring).
- [ ] `npm run lint`, `npm run typecheck`, and `npm run format` pass.
- [ ] Tests cover the new or fixed behavior, including error codes where relevant.
- [ ] New or changed tools require `confirm: true` for remote mutations and have accurate annotations.
- [ ] `npm run contract` run and the fixture diff reviewed, if the tool surface changed.
- [ ] `README.md` tool table and `CHANGELOG.md` updated when user-facing behavior changes.
- [ ] No cookies, tokens, passwords, live account data, or scraped Quizlet content in the diff.
- [ ] I have the right to submit this work under the Apache-2.0 license.

## Reporting bugs and security issues

- Bugs and feature ideas: use the GitHub issue templates. Include the tool name and the error code from `_meta["quizlet-mcp/error"].code`, plus your OS, Node.js version, package version, and MCP client. Redact private content.
- Security issues: follow [SECURITY.md](SECURITY.md) and report privately through GitHub Security Advisories. Do not open a public issue.
- Be kind: see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
