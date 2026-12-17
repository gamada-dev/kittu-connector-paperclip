# kittu-connector-paperclip

A connector plugin for Kittu: it runs Kittu jobs on Paperclip. Each job becomes an issue in the route's Paperclip project, assigned to the company's coordinator agent, which hands it to the right agent. Kittu reads the job by the issue's status:

| Paperclip | Kittu |
| --- | --- |
| `todo`, `in_progress`, `backlog` | working (the agents' newest comment is the state line) |
| `in_review` | a review gate: the task waits for its owner |
| `blocked` on a person, or a pending `ask_user_questions` interaction | a question |
| `blocked` on its own agents, and a child down its open blockers waits on a person (its pending question, or blocked on a person) | that child's question (no key, no link); checked once the issue is quiet for 5 minutes |
| `done` | the result (the agents' last comment; the pull request link from the issue or a comment). A code-change job's first `done` with no pull request known is a review gate instead, saying no PR was found: M's reply reopens the issue for the agents, and their next `done` (or a PR found meanwhile) ends the job |
| `cancelled` by a person | gone: the task is cancelled |

What goes out says nothing of Paperclip (`scrub.ts`): its issue links go, the job's own key becomes the origin ticket (or "this ticket"), and a key of the job's sub-issues (listed by parent, best-effort) becomes "a sub-task", whatever the company prefix. Known limits: a key inside a code span stays; a Paperclip URL on another host than `PAPERCLIP_URL` stays; with the same prefix as the tracker, a real ticket key equal to a sub-issue's key reads "a sub-task"; a bare link taken out of a sentence leaves its spaces.

A reply from Linear, Slack or GitHub arrives as one labelled comment ("Reply from Linear (via Kittu):") that wakes the assignee; an answer to a pending question goes to the interaction. While a child waits on its owner, the reply goes to that child (its question, or a comment that wakes its agent); a review, checks or merge notice still goes to the job's issue. A cancel is a tree hold `cancel`; over the cost cap, or a Stop in Kittu (a pause, the stop's `why: "pause"`), a tree hold `pause` that the next reply releases (a merge notice while it holds is not posted and releases nothing). When Paperclip or an agent's machine is unreachable for 2 hours (no work anywhere in the issue's tree, and no child waiting on its owner), the task is blocked with a stall line and goes on by itself when the agents are back. What goes out to Linear and Slack says nothing of Paperclip: its links are dropped, the job's own key becomes its origin ticket ("this ticket" when it has none), and the keys of its sub-issues become "a sub-task" (`scrub.ts`; a key it does not know, a branch name, a PR number or text in code is left as it is). The sub-issues are listed from Paperclip only when a text names a key not known yet. Nothing logs a token, a comment or an issue body.

## Files

| File | What |
| --- | --- |
| `index.ts` | the plugin module (`export default`: kind `paperclip`, its secrets, the route target check, `create`) and the adapter |
| `client.ts` | the Paperclip REST client (board API key as Bearer token, https only, no redirect followed) |
| `translate.ts` | pure: the issue's status and comments as Kittu reports, and Kittu's says as Paperclip comments |
| `scrub.ts` | pure: takes Paperclip's links and keys out of the text a read relays |
| `contract.ts` | a byte copy of Kittu's `connector/src/adapter.ts` (the runner contract); the only thing the plugin imports from Kittu |
| `env.tpl` | the plugin's settings, with placeholders (below) |
| `test/adapter.test.ts`, `test/fake.ts` | the plugin's own suite, against a fake Paperclip server |
| `test/hub-paperclip.test.ts`, `test/world.ts` | the host suite: the plugin on Kittu's real hub and connector core; runs only inside a Kittu checkout |

## Settings (`env.tpl`)

| Setting | Value |
| --- | --- |
| `PAPERCLIP_URL` | the Paperclip server's public origin, `https://...`, no path |
| `PAPERCLIP_COMPANY_ID` | the company's id (UUID). One connector serves one company |
| `PAPERCLIP_ASSIGNEE_AGENT_ID` | the coordinator agent's id (UUID); every new issue is assigned to it |
| `PAPERCLIP_TOKEN` | a Paperclip board API key, made with no expiry, as a 1Password reference (`op://Kittu/<item>/<field>`), never the value |

The route target is `project=<Paperclip project id>` (a UUID), and nothing else: `route NAME=TEAM paperclip OWNER/REPO project=<uuid>`.

## Add it to a Kittu instance

1. **Lock line.** In the Kittu repo, add to `connector/plugins.lock`:
   ```text
   paperclip https://github.com/<owner>/kittu-connector-paperclip.git <40-hex commit sha>
   ```
   then `bash connector/plugins.sh` installs it at that commit in `connector/plugins/paperclip/` (git-ignored). The folder name is the kind.
2. **Instance file.** For each connector name that offers `paperclip`, set every setting of `env.tpl` in `connector/instance/<connector-name>.conf` (tracked in the instance's repo: ids and `op://Kittu/...` references only):
   ```text
   PAPERCLIP_URL=https://paperclip.example.com
   PAPERCLIP_COMPANY_ID=<company uuid>
   PAPERCLIP_ASSIGNEE_AGENT_ID=<coordinator agent uuid>
   PAPERCLIP_TOKEN=op://Kittu/<item>/credential
   ```
   `node src/main.ts env --name <connector-name> ...` (or `connector/deploy/connector-env.sh` / `connector-vps.sh`) merges Kittu's core settings, this `env.tpl` and that file; it refuses a missing file or setting, an unknown key, and a secret that is not an `op://Kittu/...` reference.
3. **Pools.** Grant the pool on the connector's config line (`connector NAME ed25519:... pools=paperclip slots=N`, or `paperclip@LABEL` for a second company on its own connector), and point routes at it (`route ... paperclip OWNER/REPO project=<uuid>`).

Kittu's own CI runs the host suite and checks that `contract.ts` is byte-identical to its `connector/src/adapter.ts`. A contract change is made here first, then the lock line is bumped.

## Develop

```sh
npm ci
npm test          # the plugin's own suite
npm run typecheck
```

Node 24 or later; no runtime dependencies. To try an unpushed commit in a Kittu checkout: `bash connector/plugins.sh --src paperclip=/path/to/this/clone` (fetches the lock's commit from the clone; `--allow-unpinned` takes the clone's HEAD instead, for development only).
