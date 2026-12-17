# Working on kittu-connector-paperclip (for agents)

A Kittu connector plugin: Kittu jobs as Paperclip issues. Public and generic: no instance's ids, URLs or 1Password item names here (those live in the Kittu instance's `connector/instance/<name>.conf`); tests use made-up values. [README.md](README.md) is the overview.

| What | Command |
| --- | --- |
| Install | `npm ci` |
| Tests | `npm test` (the host suite `test/hub-*.test.ts` + `test/world.ts` runs only inside a Kittu checkout, at `connector/plugins/paperclip/`) |
| Types | `npm run typecheck` |

Rules:
- `contract.ts` is a byte copy of Kittu's `connector/src/adapter.ts`; never edit it alone. Import nothing else from Kittu outside the host suite.
- No runtime dependencies and no `node:` imports in `index.ts`, `client.ts`, `translate.ts`, `scrub.ts` (a test checks it).
- Never log a token, a comment or an issue body. Secrets are 1Password references only, never values.
- After a change, Kittu's `connector/plugins.lock` line is bumped to the new commit in a Kittu PR.
