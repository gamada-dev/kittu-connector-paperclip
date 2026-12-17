// The paperclip adapter against a fake Paperclip server (fake.ts): its settings and route target, open and its idempotency, the read of every status, the PR link, Kittu's own comments, say and its
// idempotency, a question interaction (its report, its answer, the comment fallback), halt, a vanished issue (two 404s 2 min apart), the stalled runner, the cost, health and the comment pages. The clock is faked (Date only).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Envelope, type ReportBody } from "../contract.ts";
import { paperclipConfig, uuidv5 } from "../client.ts";
import mod, { PaperclipAdapter, type PaperclipState } from "../index.ts";
import { askAnswers, COST_EVERY, GONE_CONFIRM_MS, NO_PR_LINE, PAGE, PAGES, POLL_MS, QUESTION_FRAME, SLOW_AFTER_MS, SLOW_POLL_MS, STALL_MS, statusReports, WAIT_AFTER_MS, type AskQuestion } from "../translate.ts";
import { BOARD_USER, COMPANY, DEV_LEAD, FakePaperclip, fetchOf, type FakeIssue, type FakeQuestion, KITTU_AGENT, PAPERCLIP_TOKEN, PAPERCLIP_URL, PROJECT } from "./fake.ts";

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const REPO = "acme/shop";
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

const ENV = { PAPERCLIP_URL, PAPERCLIP_TOKEN, PAPERCLIP_COMPANY_ID: COMPANY, PAPERCLIP_ASSIGNEE_AGENT_ID: KITTU_AGENT };

function setup() {
  const fake = new FakePaperclip();
  const ad = mod.create(ENV, { fetch: fetchOf(fake) }) as PaperclipAdapter;
  const env = (state: unknown, o: Partial<Envelope> = {}): Envelope => ({
    v: 1, job: "sv-7", gen: 1, lease: 1, seq: 0, key: "linear:SHP-12", kind: "change", route: "shop", runner: "paperclip", repo: REPO, target: { project: PROJECT }, title: "SHP-12 Fix the export date",
    text: "The export shows yesterday's date.", tail: ["Linear: SHP-12", "Source: linear SHP-12"], state, ...o,
  });
  /** Open the job: the issue and its state. */
  const opened = async (o: Partial<Envelope> = {}): Promise<{ issue: FakeIssue; state: PaperclipState }> => {
    const r = await ad.open(env(null, o));
    return { issue: fake.byTask("sv-7")!, state: r.state };
  };
  /** One read, and the state it leaves. */
  const read = async (s: PaperclipState) => ad.read(env(s));
  return { fake, ad, env, opened, read };
}
const lines = (rs: ReportBody[]) => rs.map((r) => (r.kind === "state" ? `${r.line}${r.if_active ? " [if_active]" : ""}` : r.kind === "result" ? `result: ${r.text}` : r.kind === "pr" ? `pr: ${r.url}` : r.kind === "usage" ? `usage: ${r.cost}` : r.kind));

describe("settings and the route target", () => {
  it("needs the URL, the token, the company and the assignee, all real: a placeholder, a non-UUID or another scheme is no runner (the kind is not offered)", () => {
    expect(paperclipConfig(ENV)).toEqual({ url: PAPERCLIP_URL, token: PAPERCLIP_TOKEN, company: COMPANY, assignee: KITTU_AGENT });
    expect(paperclipConfig({ ...ENV, PAPERCLIP_URL: `${PAPERCLIP_URL}/` })?.url).toBe(PAPERCLIP_URL);
    for (const bad of [{ PAPERCLIP_TOKEN: undefined }, { PAPERCLIP_TOKEN: "REPLACE_ME" }, { PAPERCLIP_COMPANY_ID: "acme" }, { PAPERCLIP_ASSIGNEE_AGENT_ID: "" }, { PAPERCLIP_URL: "ftp://x" }])
      expect(paperclipConfig({ ...ENV, ...bad })).toBeNull();
    expect(mod.create({})).toBeNull();
    expect(mod.kind).toBe("paperclip");
    expect(mod.secrets).toEqual(["PAPERCLIP_TOKEN"]);
  });

  it("a route's target is project=<the Paperclip project id> only", () => {
    expect(mod.checkTarget({ project: PROJECT })).toEqual([]);
    expect(mod.checkTarget({})).toEqual(["project= must be the Paperclip project id (a UUID)"]);
    expect(mod.checkTarget({ project: "shop" })).toHaveLength(1);
    expect(mod.checkTarget({ project: PROJECT, company: COMPANY })).toEqual([expect.stringMatching(/^company= is not a paperclip target/)]);
  });

  it("the adapter's code is runtime-free: no node: module, fetch and WebCrypto only (the connector Worker could host it)", () => {
    for (const f of ["../index.ts", "../client.ts", "../translate.ts", "../scrub.ts"]) expect(readFileSync(new URL(f, import.meta.url), "utf8"), f).not.toMatch(/from "node:|require\(/);
  });
});

describe("open", () => {
  it("files one issue in the route's project for the coordinator agent, to do, with the job id as its idempotency key and no task id in its title; the mention links of the text are broken", async () => {
    const { fake, ad, env } = setup();
    const r = await ad.open(env(null, { text: "See [Dev lead](agent://d25276b1) and user://x" }));
    const i = fake.byTask("sv-7")!;
    expect(i).toMatchObject({ title: "SHP-12 Fix the export date", projectId: PROJECT, assigneeAgentId: KITTU_AGENT, status: "todo" });
    expect(i.description).toContain("Linear: SHP-12\nSource: linear SHP-12");
    expect(i.description).not.toMatch(/agent:\/\/|user:\/\//);
    expect(fake.seen.find((s) => s.method === "POST")?.body).toMatchObject({ idempotencyKey: "kittu:sv-7", status: "todo" });
    expect(r).toEqual({ ref: i.identifier, url: `${PAPERCLIP_URL}/ACM/issues/${i.identifier}`, state: expect.objectContaining({ issue: i.id, key: i.identifier, cursor: null, status: "todo", lastAt: T0, said: [] }) });
  });

  it("is idempotent: a repeat (a lost answer, a new attempt) answers the same issue; a state naming a live issue keeps it with its cursor and cost", async () => {
    const { fake, ad, env } = setup();
    const a = await ad.open(env(null));
    const b = await ad.open(env(null));
    expect(fake.issues.size).toBe(1);
    expect(b.state.issue).toBe(a.state.issue);
    const kept = await ad.open(env({ ...a.state, cursor: "00000000-0000-4000-8000-0000000000ff", costCents: 120 }));
    expect(fake.issues.size).toBe(1);
    expect(kept.state).toMatchObject({ issue: a.state.issue, cursor: "00000000-0000-4000-8000-0000000000ff", costCents: 120 });
    expect(fake.seen.filter((s) => s.method === "POST")).toHaveLength(2); // the third looked first, and created nothing
  });

  it("a question carries the question frame first", async () => {
    const { fake, opened } = setup();
    await opened({ kind: "question", text: "Which export formats do we support?" });
    expect(fake.byTask("sv-7")!.description.startsWith(`${QUESTION_FRAME}\n\nWhich export formats`)).toBe(true);
  });

  it("a bad target or a job id the hub did not make is refused, non-retryable, before any call", async () => {
    const { fake, ad, env } = setup();
    await expect(ad.open(env(null, { target: { project: "shop" } }))).rejects.toMatchObject({ code: "bad-target", retryable: false });
    await expect(ad.open(env(null, { job: "../x" }))).rejects.toMatchObject({ code: "http-400", retryable: false });
    expect(fake.seen.filter((s) => s.method === "POST")).toEqual([]);
  });
});

describe("read: the status decides, the agents' comments give the text", () => {
  it("todo then in_progress: working (if_active) when the status moves or an agent speaks; nothing on a quiet read", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    const quiet = await read(state);
    expect(quiet.reports).toEqual([]);
    expect(quiet.nextMs).toBe(POLL_MS);
    issue.status = "in_progress";
    fake.agentSays(issue, "Routing to Dev lead.\nDetails below.");
    const a = await read(quiet.state);
    expect(lines(a.reports)).toEqual(["working Routing to Dev lead. [if_active]"]);
    fake.agentSays(issue, "Dev lead started on the branch.", DEV_LEAD);
    const b = await read(a.state);
    expect(lines(b.reports)).toEqual(["working Dev lead started on the branch. [if_active]"]);
    expect((await read(b.state)).reports).toEqual([]);
  });

  it("in_review: the review gate with the newest agent comment, and the route's PR once", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_review";
    fake.agentSays(issue, `PR ready for review: https://github.com/${REPO}/pull/42\n- every criterion has evidence`);
    const a = await read(state);
    expect(lines(a.reports)).toEqual([`pr: https://github.com/${REPO}/pull/42`, `review review PR ready for review: https://github.com/${REPO}/pull/42\n- every criterion has evidence`]);
    expect(a.state.pr).toBe(`https://github.com/${REPO}/pull/42`);
    // the same PR named again is not reported again; a quiet read at the gate reports nothing
    fake.agentSays(issue, `Still waiting on https://github.com/${REPO}/pull/42`);
    const b = await read(a.state);
    expect(lines(b.reports)).toEqual([`review review Still waiting on https://github.com/${REPO}/pull/42`]);
    expect((await read(b.state)).reports).toEqual([]);
  });

  it("a PR of another repository, or a lookalike, is not a pr report", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    fake.agentSays(issue, "https://github.com/acme/shop-fork/pull/3 and https://github.com/other/shop/pull/4 and xhttps://github.com/acme/shop/pull/5");
    expect((await read(state)).reports.filter((r) => r.kind === "pr")).toEqual([]);
  });

  it("the status moves without a new comment: the gate's text is the newest comment kept from before", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_progress";
    fake.agentSays(issue, "Opened the PR, checking the criteria.");
    const a = await read(state);
    issue.status = "in_review";
    const b = await read(a.state);
    expect(lines(b.reports)).toEqual(["review review Opened the PR, checking the criteria."]);
  });

  it("blocked on a person (the coordinator's question, the board as unblock owner): a question (waiting); blocked on other agents (an open blocker issue, an agent owner): working", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "blocked";
    issue.unblockDescriptor = { owner: "board", action: "answer the question" };
    fake.agentSays(issue, "Which date format should the export use?");
    const a = await read(state);
    expect(lines(a.reports)).toEqual(["waiting Which date format should the export use?"]);
    expect(fake.seen.some((s) => s.method === "GET" && /^\/issues\/[^/?]+$/.test(s.path))).toBe(true); // the full view, for its blockers
    const v = setup();
    const o = await v.opened();
    o.issue.status = "blocked";
    o.issue.blockedBy = [{ id: "00000000-0000-4000-8000-0000000000aa", identifier: "ACM-9", status: "in_progress" }];
    v.fake.agentSays(o.issue, "Waiting on ACM-9 (Dev lead).");
    expect(lines((await v.read(o.state)).reports)).toEqual(["working Waiting on ACM-9 (Dev lead). [if_active]"]);
    const w = setup();
    const p = await w.opened();
    p.issue.status = "blocked";
    p.issue.unblockDescriptor = { owner: { agentId: DEV_LEAD }, action: "finish the child" };
    expect(lines((await w.read(p.state)).reports)).toEqual(["working [if_active]"]);
  });

  it("done: the newest agent comment is the result, then done (a question's answer the same way); the cost is read with it", async () => {
    const { fake, ad, env, opened } = setup();
    const { issue, state } = await opened({ kind: "question" });
    const read = async (s: PaperclipState) => ad.read(env(s, { kind: "question" }));
    issue.status = "done";
    issue.costCents = 250;
    fake.agentSays(issue, "We support CSV and PDF.");
    const a = await read(state);
    expect(lines(a.reports)).toEqual(["result: We support CSV and PDF.", "done", "usage: 2.5"]);
    expect((await read(a.state)).reports).toEqual([]);
    // moved to done with no agent comment ever
    const v = setup();
    const o = await v.opened({ kind: "question" });
    o.issue.status = "done";
    expect(lines((await v.ad.read(v.env(o.state, { kind: "question" }))).reports)).toEqual(["result: Moved to done in Paperclip.", "done"]);
  });

  it("a change job moved to done with no PR known: once the review gate that says so (M decides), not the result; a later done ends it; a done with the PR is the result", async () => {
    const { fake, ad, env, opened, read } = setup();
    const { issue, state } = await opened();
    fake.agentSays(issue, "Fixed the export date; the change is in my workspace.");
    issue.status = "done";
    const a = await read(state);
    expect(lines(a.reports)).toEqual([`review review Fixed the export date; the change is in my workspace.\n\n${NO_PR_LINE}`]);
    expect(a.state.unproven).toBe(true);
    expect((await read(a.state)).reports).toEqual([]);
    // M sends it back: the say reopens the done issue (recorded as todo); the agents' next done ends the job, PR or not, even when no read saw the reopen
    const s = await ad.say(env(a.state), { sections: [{ source: "linear", text: "Please commit, push and open the PR." }], key: "kittu-u1" });
    expect(issue.status).not.toBe("done");
    expect(s.state).toMatchObject({ unproven: true, status: "todo" });
    fake.agentSays(issue, "Still no PR: the hook ran out of memory.");
    issue.status = "done";
    expect(lines((await read(s.state)).reports)).toEqual(["result: Still no PR: the hook ran out of memory.", "done"]);
    // a PR found while the gate waits: the result after all
    const g = setup();
    const q = await g.opened();
    q.issue.status = "done";
    const qa = await g.read(q.state);
    expect(lines(qa.reports)).toEqual([`review review ${NO_PR_LINE}`]);
    g.fake.agentSays(q.issue, `Pushed it: https://github.com/${REPO}/pull/12`);
    expect(lines((await g.read(qa.state)).reports)).toEqual([`pr: https://github.com/${REPO}/pull/12`, `result: Pushed it: https://github.com/${REPO}/pull/12`, "done"]);
    // a PR known from an earlier read, then done: the result
    const k = setup();
    const r = await k.opened();
    k.fake.agentSays(r.issue, `Opened https://github.com/${REPO}/pull/13`);
    const ra = await k.read(r.state);
    k.fake.agentSays(r.issue, "Merged and closed.");
    r.issue.status = "done";
    expect(lines((await k.read(ra.state)).reports)).toEqual(["result: Merged and closed.", "done"]);
    // over PAGE * PAGES unread comments with the PR on the last page: the gate on the first read, then the PR, the result and done on the next
    const m = setup();
    const n = await m.opened();
    for (let i = 0; i < PAGE * PAGES + 5; i++) m.fake.agentSays(n.issue, `step ${i}`);
    m.fake.agentSays(n.issue, `Done: https://github.com/${REPO}/pull/14`);
    n.issue.status = "done";
    const na = await m.read(n.state);
    expect(lines(na.reports).filter((l) => l.startsWith("review") || l.startsWith("result") || l === "done")).toEqual([expect.stringMatching(/^review review /)]);
    expect(na.nextMs).toBe(1000);
    expect(lines((await m.read(na.state)).reports)).toEqual([`pr: https://github.com/${REPO}/pull/14`, `result: Done: https://github.com/${REPO}/pull/14`, "done"]);
    // state from before the gate existed, already done: nothing (a done is reported once, on the move); a non-boolean flag is dropped
    const d = setup();
    const e = await d.opened();
    e.issue.status = "done";
    expect((await d.read({ ...e.state, status: "done" })).reports).toEqual([]);
    expect((await d.read({ ...e.state, status: "done", unproven: "yes" as unknown as boolean })).state.unproven).toBeUndefined();
    // no comment at all: the gate's line alone
    const v = setup();
    const o = await v.opened();
    o.issue.status = "done";
    expect(lines((await v.read(o.state)).reports)).toEqual([`review review ${NO_PR_LINE}`]);
    // a PR seen in the same read: the result, as before
    const w = setup();
    const p = await w.opened();
    w.fake.agentSays(p.issue, `Done: https://github.com/${REPO}/pull/9`);
    p.issue.status = "done";
    expect(lines((await w.read(p.state)).reports)).toEqual([`pr: https://github.com/${REPO}/pull/9`, `result: Done: https://github.com/${REPO}/pull/9`, "done"]);
  });

  it("cancelled in Paperclip (by M) is gone, last; Kittu's own cancel is not; backlog reads as working", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "cancelled";
    issue.costCents = 100;
    fake.agentSays(issue, "Stopping.");
    expect(lines((await read(state)).reports)).toEqual(["usage: 1", "gone"]);
    const v = setup();
    const o = await v.opened();
    const halted = await v.ad.halt(v.env(o.state), "cancel");
    expect(o.issue.status).toBe("cancelled");
    expect((await v.read(halted.state!)).reports).toEqual([]);
    const w = setup();
    const p = await w.opened();
    p.issue.status = "backlog";
    expect(lines((await w.read(p.state)).reports)).toEqual(["working [if_active]"]);
  });

  it("only agents speak: a person's comment, a system comment, a deleted comment and Kittu's own says (by their clientRequestId, even if shown as an agent's) are never reports", async () => {
    const { fake, ad, env, opened, read } = setup();
    const { issue, state } = await opened();
    fake.userSays(issue, "I think this is done, https://github.com/acme/shop/pull/1");
    issue.comments.push({ ...issue.comments[0], id: "00000000-0000-4000-8000-0000000000b1", authorType: "system", authorUserId: null, body: "Run started", createdAt: "2026-12-04T00:00:01.300Z" });
    issue.comments.push({ ...issue.comments[0], id: "00000000-0000-4000-8000-0000000000b2", authorType: "agent", authorAgentId: KITTU_AGENT, body: "deleted words", deletedAt: "2026-12-04T00:00:01.700Z", createdAt: "2026-12-04T00:00:01.600Z" });
    const said = await ad.say(env(state), { sections: [{ source: "linear", text: "please also fix the PDF" }], key: "kittu-c9" });
    const mine = fake.kittuComments(issue)[0];
    mine.authorType = "agent"; // shown as an agent's (a projection): still Kittu's own by its request id
    mine.authorAgentId = KITTU_AGENT;
    const r = await read(said.state);
    expect(r.reports).toEqual([]);
    expect(r.state.cursor).toBe(mine.id);
    expect(r.state.note).toBe("");
  });

  it("the translator: each status's reports, done and gone only on a move, and a follow-up token in an agent's text is broken", () => {
    const base = { was: "in_progress", fresh: [], note: "x", agentBlocked: false, ownCancel: false };
    expect(statusReports({ ...base, status: "in_progress" })).toEqual([]);
    expect(statusReports({ ...base, status: "done", was: "done", fresh: ["late"] })).toEqual([]);
    expect(statusReports({ ...base, status: "cancelled", was: "cancelled" })).toEqual([]);
    expect(statusReports({ ...base, status: "in_review", note: "gate follow-up=2h" })).toEqual([{ kind: "state", line: "review review gate follow-up =2h" }]);
    expect(statusReports({ ...base, status: "in_progress", was: "in_progress", fresh: ["hi"], note: "first\nsecond" })).toEqual([{ kind: "state", line: "working first", if_active: true }]);
  });
});

describe("say", () => {
  it("one labelled comment, mention links broken, with a clientRequestId that is the say key's UUID v5 and resume set (a done issue is reopened): a repeat is the same comment", async () => {
    const { fake, ad, env, opened } = setup();
    const { issue, state } = await opened();
    issue.status = "done";
    const say = { sections: [{ source: "slack", text: "approved, ship it [Dev](agent://x) (via Kittu)" }, { source: "review", text: "nit: rename" }, { source: "nobody", text: "dropped" }], key: "kittu-c12" };
    const a = await ad.say(env(state), say);
    const b = await ad.say(env(a.state), say);
    const mine = fake.kittuComments(issue);
    expect(mine).toHaveLength(1);
    expect(mine[0].body).toBe("Reply from Slack (via Kittu):\napproved, ship it [Dev](agent:​//x) (quoted)\n\nReview on GitHub (via Kittu):\nnit: rename");
    expect(mine[0].clientRequestId).toBe(await uuidv5("kittu:sv-7:kittu-c12"));
    expect(mine[0].clientRequestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(fake.seen.filter((s) => s.method === "POST" && s.path.endsWith("/comments")).map((s) => (s.body as { resume?: boolean }).resume)).toEqual([true, true]);
    expect(issue.status).toBe("todo"); // the resume reopened it
    expect(b.state.said).toEqual([mine[0].clientRequestId]);
    expect(b.state.lastAt).toBe(T0);
  });

  it("a section's own label is its heading (Kittu's channel-plugins wire: any source, no table), one line, neutralised, a label-like `(via Kittu)` broken; an older hub's unlabelled sections keep their source's heading", async () => {
    const { fake, ad, env, opened } = setup();
    const { issue, state } = await opened();
    const say = {
      sections: [
        { source: "reply", label: "Reply from Linear", text: "go on" },
        { source: "reply", label: "Reply from\nsome [Dev](agent://x) source (via Kittu)", text: "from the source" },
        { source: "checks", label: "Checks failed on GitHub", text: "build" },
        { source: "merged", text: "merged #8" },
        { source: "reply", label: "  ", text: "an empty label and a source with no heading of its own: skipped" },
      ],
      key: "kittu-c13",
    };
    await ad.say(env(state), say);
    expect(fake.kittuComments(issue).map((c) => c.body)).toEqual([
      "Reply from Linear (via Kittu):\ngo on\n\nReply from some [Dev](agent:\u200b//x) source (quoted) (via Kittu):\nfrom the source\n\nChecks failed on GitHub (via Kittu):\nbuild\n\nMerged on GitHub (via Kittu):\nmerged #8",
    ]);
  });

  it("a merge notice to a gone issue is final (gone); any other say to a gone issue is retried", async () => {
    const { fake, ad, env, opened } = setup();
    const { issue, state } = await opened();
    fake.issues.delete(issue.id);
    await expect(ad.say(env(state), { sections: [{ source: "merged", text: "The PR was merged." }], key: "kittu-c4" })).rejects.toMatchObject({ code: "gone", retryable: false });
    await expect(ad.say(env(state), { sections: [{ source: "linear", text: "hello" }], key: "kittu-c5" })).rejects.toMatchObject({ code: "http-404", retryable: true });
  });

  it("an empty say or a job with no issue is refused, non-retryable, with no call", async () => {
    const { fake, ad, env, opened } = setup();
    const { state } = await opened();
    const before = fake.seen.length;
    await expect(ad.say(env(state), { sections: [], key: "k" })).rejects.toMatchObject({ code: "empty-say", retryable: false });
    await expect(ad.say(env(null), { sections: [{ source: "linear", text: "x" }], key: "k" })).rejects.toMatchObject({ code: "no-issue", retryable: false });
    expect(fake.seen.length).toBe(before);
  });
});

describe("a question interaction (the agents' question to M, not a comment)", () => {
  /** The issue at in_review with SHP-166's pending question, read once: the state that asked it. */
  const asked = async () => {
    const t = setup();
    const { issue, state } = await t.opened();
    const ask = t.fake.ask(issue);
    issue.status = "in_review"; // Paperclip's "governed response waiting"
    const r = await t.read(state);
    return { ...t, issue, ask, r };
  };
  const QUESTION = [
    "waiting SHP-166: first sentence already ends with a period",
    "On main, README.md's first sentence already ends with a period. There's nothing to add. What should happen?",
    "",
    "How should SHP-166 proceed?",
    "1. Close as already done (recommended): No change needed; the sentence already ends with a period.",
    '2. Add a period to the "# Shop" heading: Change the heading instead.',
    "3. Different change: Describe the intended edit below.",
    "Or your own answer (Describe the intended change).",
    "",
    "Reply with an option number or label, or your own words.",
  ].join("\n");

  it("in_review with a pending ask_user_questions: a question (waiting) with the title, summary, prompt and numbered options, the recommended one marked; reported once", async () => {
    const { fake, issue, ask, r, read } = await asked();
    expect(lines(r.reports)).toEqual([QUESTION]);
    expect(r.state).toMatchObject({ ask: ask.id, asked: ask.id, status: "in_review" });
    expect(r.state.parkedAt).toBe(T0);
    // still pending: nothing again, even when an agent speaks at the gate (no review gate over the question)
    fake.agentSays(issue, "Waiting on M's answer.");
    const again = await read(r.state);
    expect(again.reports).toEqual([]);
    expect(again.state.ask).toBe(ask.id);
    expect(fake.seen.filter((s) => s.path.endsWith("/interactions")).length).toBe(2); // one call per parked read
  });

  it("in_review with no pending question (none, another kind, or one answered) is still the review gate", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    fake.ask(issue, { kind: "request_confirmation" });
    fake.ask(issue, { status: "answered" });
    issue.status = "in_review";
    fake.agentSays(issue, "PR ready.");
    const a = await read(state);
    expect(lines(a.reports)).toEqual(["review review PR ready."]);
    expect(a.state).toMatchObject({ ask: null, asked: null });
  });

  it("blocked on a person with a pending question: the question; an older Paperclip without interactions (404): the blocked reading as before", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    fake.ask(issue);
    issue.status = "blocked";
    expect(lines((await read(state)).reports)[0]).toMatch(/^waiting SHP-166: first sentence/);
    const t = setup();
    const o = await t.opened();
    o.issue.status = "blocked";
    t.fake.agentSays(o.issue, "Which date format?");
    t.fake.failOnce.push({ match: /^GET \/issues\/[^/]+\/interactions$/, status: 404 });
    expect(lines((await t.read(o.state)).reports)).toEqual(["waiting Which date format?"]);
  });

  it("a failed interactions read is best-effort: the read goes on; a question known pending keeps the review gate out", async () => {
    const { fake, issue, r, read } = await asked();
    fake.failOnce.push({ match: /\/interactions$/, status: 500 });
    fake.agentSays(issue, "Still waiting.");
    const b = await read(r.state);
    expect(b.reports).toEqual([]);
    expect(b.state.ask).toBe(r.state.ask);
  });

  it("a labelled `reply` section (Kittu's channel-plugins wire) answers it like an older hub's `linear` or `slack` one; a say with a review too goes as the comment", async () => {
    const { fake, ad, env, issue, ask, r } = await asked();
    await ad.say(env(r.state), { sections: [{ source: "reply", label: "Reply from Linear", text: "2" }], key: "k1" });
    expect(ask.status).toBe("answered");
    expect(ask.result?.answers).toEqual([{ questionId: "scope", optionIds: ["heading"] }]);
    expect(ask.result?.summaryMarkdown).toBe("Reply from Linear (via Kittu):\n2");
    expect(fake.kittuComments(issue)).toEqual([]);
    const t = await asked();
    await t.ad.say(t.env(t.r.state), { sections: [{ source: "reply", label: "Reply from Slack", text: "2" }, { source: "review", label: "Review on GitHub", text: "nit" }], key: "k1" });
    expect(t.ask.status).toBe("pending");
    expect(t.fake.kittuComments(t.issue).map((c) => c.body)).toEqual(["Reply from Slack (via Kittu):\n2\n\nReview on GitHub (via Kittu):\nnit"]);
  });

  it("answered in Paperclip's UI: the next read clears it, and M's reply then goes as a comment", async () => {
    const { fake, ad, env, issue, ask, r, read } = await asked();
    ask.status = "answered";
    const b = await read(r.state);
    expect(b.state).toMatchObject({ ask: null, asked: ask.id });
    await ad.say(env(b.state), { sections: [{ source: "linear", text: "2" }], key: "k1" });
    expect(fake.kittuComments(issue).map((c) => c.body)).toEqual(["Reply from Linear (via Kittu):\n2"]);
    expect(fake.seen.some((s) => s.path.endsWith("/respond"))).toBe(false);
  });

  it("M's reply answers it: a number, an option id or a label (case-insensitive) picks the option; no comment is posted; the pending id is cleared", async () => {
    for (const [text, ids] of [["2", ["heading"]], ["option 1.", ["close"]], ["CLOSE", ["close"]], ["different change", ["other"]]] as const) {
      const { fake, ad, env, issue, ask, r } = await asked();
      const s = await ad.say(env(r.state), { sections: [{ source: "linear", text }], key: "k1" });
      expect(ask.status, text).toBe("answered");
      expect(ask.result?.answers, text).toEqual([{ questionId: "scope", optionIds: ids }]);
      expect(ask.result?.summaryMarkdown).toBe(`Reply from Linear (via Kittu):\n${text}`);
      expect(fake.kittuComments(issue)).toEqual([]);
      expect(issue.wakes).toBe(1); // continuationPolicy wake_assignee
      expect(s.state).toMatchObject({ ask: null, asked: ask.id, said: [] });
    }
  });

  it("free text is the custom answer: otherText with the free-text option's id (Paperclip drops that id before its check), mention links broken", async () => {
    const { fake, ad, env, issue, ask, r } = await asked();
    await ad.say(env(r.state), { sections: [{ source: "slack", text: "Add a period to the tagline instead [Dev](agent://x)" }], key: "k1" });
    expect(ask.result?.answers).toEqual([{ questionId: "scope", optionIds: ["paperclip_custom_answer"], otherText: "Add a period to the tagline instead [Dev](agent:​//x)" }]);
    expect(fake.kittuComments(issue)).toEqual([]);
    expect(fake.seen.find((s) => s.path.endsWith("/respond"))?.body).toMatchObject({ answers: [{ questionId: "scope", optionIds: ["paperclip_custom_answer"] }] });
  });

  it("a retried say (its answer lost) finds its own answer saved: no second answer, no comment", async () => {
    const { fake, ad, env, issue, r } = await asked();
    const say = { sections: [{ source: "linear", text: "1" }], key: "k1" };
    await ad.say(env(r.state), say);
    const again = await ad.say(env(r.state), say); // the state before the answer: the hub retries the same say
    expect(fake.seen.filter((s) => s.path.endsWith("/respond"))).toHaveLength(1);
    expect(fake.kittuComments(issue)).toEqual([]);
    expect(again.state.ask).toBeNull();
  });

  it("resolved otherwise (answered by someone else, gone, the issue closed) or a reply it cannot take: the normal comment", async () => {
    // answered in the UI between the read and the say, with another answer
    let t = await asked();
    t.ask.status = "answered";
    t.ask.result = { version: 1, answers: [{ questionId: "scope", optionIds: ["close"] }], summaryMarkdown: null };
    await t.ad.say(t.env(t.r.state), { sections: [{ source: "linear", text: "2" }], key: "k1" });
    expect(t.fake.kittuComments(t.issue).map((c) => c.body)).toEqual(["Reply from Linear (via Kittu):\n2"]);
    // the interaction gone
    t = await asked();
    t.issue.interactions.length = 0;
    await t.ad.say(t.env(t.r.state), { sections: [{ source: "linear", text: "2" }], key: "k1" });
    expect(t.fake.kittuComments(t.issue)).toHaveLength(1);
    // Paperclip refuses the answer (409: the issue closed meanwhile)
    t = await asked();
    t.issue.status = "done";
    const s = await t.ad.say(t.env(t.r.state), { sections: [{ source: "linear", text: "1" }], key: "k1" });
    expect(t.fake.seen.filter((x) => x.path.endsWith("/respond"))).toHaveLength(1);
    expect(t.fake.kittuComments(t.issue)).toHaveLength(1);
    expect(s.state.ask).toBeNull();
    // options only (no custom answer) and a reply that names none
    t = setup() as Awaited<ReturnType<typeof asked>>;
    const o = await t.opened();
    const only: FakeQuestion[] = [{ id: "go", prompt: "Ship it?", selectionMode: "single", required: true, allowOther: false, options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }];
    const x = t.fake.ask(o.issue, { questions: only });
    o.issue.status = "in_review";
    const rr = await t.read(o.state);
    expect(lines(rr.reports)[0]).toContain("1. Yes (recommended)\n2. No\n\nReply with an option number or label.");
    await t.ad.say(t.env(rr.state), { sections: [{ source: "linear", text: "maybe later" }], key: "k1" });
    expect(x.status).toBe("pending");
    expect(t.fake.kittuComments(o.issue)).toHaveLength(1);
  });

  it("a say that is not only M's reply (a review, checks, a merge notice) is a comment; the question stays pending for the reply, and no longer hides a later gate", async () => {
    const { fake, ad, env, issue, ask, r, read } = await asked();
    const s = await ad.say(env(r.state), { sections: [{ source: "review", text: "nit" }], key: "k1" });
    expect(ask.status).toBe("pending");
    expect(fake.kittuComments(issue)).toHaveLength(1);
    expect(s.state.askedOver).toBe(ask.id);
    // Paperclip keeps it pending (a comment does not supersede it): the agents work on, then a PR is ready at in_review
    issue.status = "in_progress";
    fake.agentSays(issue, "Working on the review comment.");
    const a = await read(s.state);
    expect(lines(a.reports)).toEqual(["working Working on the review comment. [if_active]"]);
    issue.status = "in_review";
    fake.agentSays(issue, "PR ready.");
    const b = await read(a.state);
    expect(lines(b.reports)).toEqual(["review review PR ready."]);
    expect(b.state.ask).toBe(ask.id); // M's reply can still answer it
    await ad.say(env(b.state), { sections: [{ source: "linear", text: "1" }], key: "k2" });
    expect(ask.status).toBe("answered");
  });

  it("a reply that falls back to a comment (options only, it fits none) does not hide a later gate either", async () => {
    const t = setup();
    const o = await t.opened();
    const x = t.fake.ask(o.issue, { questions: [{ id: "go", prompt: "Ship it?", selectionMode: "single", required: true, allowOther: false, options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }] });
    o.issue.status = "in_review";
    const r = await t.read(o.state);
    const s = await t.ad.say(t.env(r.state), { sections: [{ source: "linear", text: "maybe later" }], key: "k1" });
    expect(x.status).toBe("pending");
    t.fake.agentSays(o.issue, "PR ready.");
    expect(lines((await t.read(s.state)).reports)).toEqual(["review review PR ready."]);
  });

  it("a retried say whose answer was applied and lost, after a read saw it answered: no second answer, no comment; a later new say is a comment", async () => {
    const { fake, ad, env, issue, ask, r, read } = await asked();
    const say = { sections: [{ source: "linear", text: "1" }], key: "k1" };
    await ad.say(env(r.state), say); // applied; its answer lost, so the hub keeps r.state
    const seen = await read(r.state);
    expect(seen.state).toMatchObject({ ask: null, asked: ask.id, answered: null });
    const again = await ad.say(env(seen.state), say);
    expect(fake.seen.filter((x) => x.path.endsWith("/respond"))).toHaveLength(1);
    expect(fake.kittuComments(issue)).toEqual([]);
    expect(issue.wakes).toBe(1);
    expect(again.state.answered).toBe(ask.id);
    // M says "1" again later, about something else: a comment, never taken for that answer
    await ad.say(env(again.state), { sections: [{ source: "linear", text: "1" }], key: "k2" });
    expect(fake.kittuComments(issue)).toHaveLength(1);
  });

  it("a 403 on the answer (an interaction addressed to someone else, a chat another user owns) is refused: the reply goes as a comment", async () => {
    const { fake, ad, env, issue, ask, r } = await asked();
    fake.failOnce.push({ match: /\/respond$/, status: 403 });
    const s = await ad.say(env(r.state), { sections: [{ source: "linear", text: "1" }], key: "k1" });
    expect(ask.status).toBe("pending");
    expect(fake.kittuComments(issue).map((c) => c.body)).toEqual(["Reply from Linear (via Kittu):\n1"]);
    expect(s.state.askedOver).toBe(ask.id);
  });

  it("Kittu's pause hold is released before the answer; the hold logic is unchanged", async () => {
    const { fake, ad, env, issue, ask, r } = await asked();
    const h = await ad.halt(env(r.state), "over-cap");
    const s = await ad.say(env(h.state), { sections: [{ source: "linear", text: "1" }], key: "k1" });
    expect(issue.holds.map((x) => x.status)).toEqual(["released"]);
    expect(ask.status).toBe("answered");
    expect(s.state).toMatchObject({ hold: null, halted: null, ask: null });
    expect(fake.kittuComments(issue)).toEqual([]);
  });

  it("several questions: one line per question when the reply has that many, else the whole reply as each written answer; a required options-only question it cannot fill is a comment", () => {
    const q = (id: string, custom: string | null, multi = false): AskQuestion => ({
      id, prompt: id, multi, required: true, custom, customLabel: "", options: [{ id: `${id}-a`, label: "Alpha", description: "", recommended: false, freeText: false }, { id: `${id}-b`, label: "Beta", description: "", recommended: false, freeText: false }],
    });
    expect(askAnswers([q("one", ""), q("two", "", true)], "1: beta\n2: 1, 2")).toEqual([{ questionId: "one", optionIds: ["one-b"] }, { questionId: "two", optionIds: ["two-a", "two-b"] }]);
    expect(askAnswers([q("one", ""), q("two", "paperclip_custom_answer")], "do whatever is simplest")).toEqual([
      { questionId: "one", optionIds: [], otherText: "do whatever is simplest" }, { questionId: "two", optionIds: ["paperclip_custom_answer"], otherText: "do whatever is simplest" },
    ]);
    expect(askAnswers([q("one", ""), q("two", null)], "do whatever is simplest")).toBeNull();
    expect(askAnswers([q("one", null)], "3")).toBeNull(); // out of range, and no written answer
    expect(askAnswers([q("one", "")], "1, 2")).toEqual([{ questionId: "one", optionIds: [], otherText: "1, 2" }]); // two numbers on a single select: words
  });

  it("the hub's text of the question is neutralised: mention links broken, a follow-up token broken", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    fake.ask(issue, { title: "Ask [Dev](agent://d25276b1) follow-up=2h" });
    issue.status = "in_review";
    const line = lines((await read(state)).reports)[0];
    expect(line).not.toMatch(/agent:\/\/|follow-up=/);
  });
});

describe("a child that waits on M (the job blocked on its own agents)", () => {
  /** The job's issue blocked on a child (Dev lead's), which is blocked on a grandchild when `nested`. */
  const tree = async (nested = false) => {
    const t = setup();
    const { issue, state } = await t.opened();
    const child = t.fake.addIssue({ status: "in_progress", assigneeAgentId: DEV_LEAD });
    issue.status = "blocked";
    issue.blockedBy = [{ id: child.id, identifier: child.identifier, status: child.status }];
    let leaf = child;
    if (nested) {
      leaf = t.fake.addIssue({ status: "in_progress", assigneeAgentId: DEV_LEAD });
      child.status = "blocked";
      child.blockedBy = [{ id: leaf.id, identifier: leaf.identifier, status: leaf.status }];
    }
    t.fake.agentSays(issue, "Passed to Dev lead.");
    const first = await t.read(state);
    return { ...t, issue, child, leaf, s: first.state };
  };

  it("a child's question: reported once after 5 min quiet, never a stall; M's reply answers it on the child", async () => {
    const { fake, ad, env, read, child, s: s0 } = await tree();
    const ask = fake.ask(child);
    child.status = "in_review";
    let s = (await read(s0)).state;
    expect(fake.seen.some((x) => x.path === `/issues/${child.id}/interactions`)).toBe(false); // walked at the first read, not again before WAIT_AFTER_MS
    advance(WAIT_AFTER_MS);
    const q = await read(s);
    expect(lines(q.reports)).toEqual([expect.stringMatching(/^waiting SHP-166: first sentence/)]);
    expect(q.state).toMatchObject({ ask: ask.id, asked: ask.id, askIssue: child.id, wait: child.id });
    advance(STALL_MS + MIN);
    s = (await read(q.state)).state;
    advance(STALL_MS + MIN);
    const later = await read(s);
    expect(later.reports).toEqual([]); // once, and no stall while the child waits on M
    await ad.say(env(later.state), { key: "linear:c1", sections: [{ source: "linear", text: "1" }] });
    expect(ask.status).toBe("answered");
    expect(ask.result?.answers).toEqual([{ questionId: "scope", optionIds: ["close"] }]);
    expect(fake.kittuComments(child)).toEqual([]);
  });

  it("a grandchild blocked on a person: its newest agent comment with its link, once; M's reply is a comment there; once it moves on, working again", async () => {
    const { fake, ad, env, read, issue, leaf, s: s0 } = await tree(true);
    leaf.status = "blocked";
    fake.agentSays(leaf, "I can't run the browser check: no browser in this container.", DEV_LEAD);
    advance(WAIT_AFTER_MS);
    const q = await read(s0);
    expect(lines(q.reports)).toEqual([`waiting A sub-task needs you:\nI can't run the browser check: no browser in this container.`]);
    expect(q.state.wait).toBe(leaf.id);
    const again = await read(q.state);
    expect(again.reports).toEqual([]);
    await ad.say(env(again.state), { key: "linear:c2", sections: [{ source: "linear", text: "Use agent-browser, it is installed now." }] });
    expect(fake.kittuComments(leaf).map((c) => c.body)).toEqual(["Reply from Linear (via Kittu):\nUse agent-browser, it is installed now."]);
    expect(fake.kittuComments(issue)).toEqual([]);
    expect(fake.seen.find((x) => x.method === "POST" && x.path === `/issues/${leaf.id}/comments`)?.body).toMatchObject({ resume: true });
    // a review is not M's reply: it goes to the job's issue
    await ad.say(env(again.state), { key: "github:r1", sections: [{ source: "review", text: "Looks good." }] });
    expect(fake.kittuComments(issue).length).toBe(1);
    leaf.status = "in_progress";
    const moved = await read(again.state);
    expect(lines(moved.reports)).toEqual(["working Paperclip is working on the issue again"]);
    expect(moved.state.wait).toBeNull();
  });

  it("the job then blocked on a person itself (the child done): no wait is kept; its own question is read and answered there", async () => {
    const { fake, ad, env, read, issue, child, s: s0 } = await tree();
    child.status = "blocked";
    fake.agentSays(child, "Which layout?", DEV_LEAD);
    advance(WAIT_AFTER_MS);
    const q = await read(s0);
    expect(q.state.wait).toBe(child.id);
    child.status = "done";
    issue.unblockDescriptor = { owner: "board", action: "answer" };
    const own = fake.ask(issue);
    const r = await read(q.state);
    expect(lines(r.reports)).toEqual([expect.stringMatching(/^waiting SHP-166/)]);
    expect(r.state).toMatchObject({ wait: null, ask: own.id, askIssue: null });
    await ad.say(env(r.state), { key: "linear:o1", sections: [{ source: "linear", text: "1" }] });
    expect(own.status).toBe("answered");
    expect(fake.kittuComments(child)).toEqual([]);
  });

  it("the job's own question while a child already waits on a person: the job's question is reported", async () => {
    const { fake, read, issue, child, s: s0 } = await tree();
    child.status = "blocked";
    fake.agentSays(child, "Which layout?", DEV_LEAD);
    advance(WAIT_AFTER_MS);
    const q = await read(s0);
    expect(lines(q.reports)).toEqual([expect.stringMatching(/^waiting A sub-task needs you:/)]);
    fake.ask(issue);
    advance(WAIT_AFTER_MS);
    expect(lines((await read(q.state)).reports)).toEqual([expect.stringMatching(/^waiting SHP-166/)]);
  });

  it("a child still blocked right after M answered its question: its older comment is not asked again; a new one is", async () => {
    const { fake, ad, env, read, child, s: s0 } = await tree();
    fake.agentSays(child, "Which layout? (asked at 08:58)", DEV_LEAD);
    fake.ask(child);
    child.status = "blocked";
    advance(WAIT_AFTER_MS);
    const q = await read(s0);
    expect(lines(q.reports)).toEqual([expect.stringMatching(/^waiting SHP-166/)]);
    advance(MIN);
    const a = await ad.say(env(q.state), { key: "linear:a1", sections: [{ source: "linear", text: "1" }] });
    expect(a.state.waitSeen).toMatch(new RegExp(`^${child.id}:`)); // the comment M answered
    const r = await read(a.state);
    expect(r.reports).toEqual([]);
    expect(r.state.wait).toBe(child.id);
    advance(MIN);
    fake.agentSays(child, "No browser here: blocked.", DEV_LEAD);
    expect(lines((await read(r.state)).reports)).toEqual([expect.stringMatching(/needs you:\nNo browser here: blocked\.$/s)]);
  });

  it("a retried reply whose first attempt reached the child, after the child moved on: not posted again on the job's issue", async () => {
    const { fake, ad, env, read, issue, child, s: s0 } = await tree();
    child.status = "blocked";
    fake.agentSays(child, "Which layout?", DEV_LEAD);
    advance(WAIT_AFTER_MS);
    const q = await read(s0);
    const say = { key: "linear:r1", sections: [{ source: "linear" as const, text: "The compact one." }] };
    await ad.say(env(q.state), say); // its answer lost: the hub keeps q.state
    child.status = "in_progress";
    const moved = await read(q.state);
    expect(moved.state).toMatchObject({ wait: null, waitLast: child.id });
    await ad.say(env(moved.state), say);
    expect(fake.kittuComments(child).length).toBe(1);
    expect(fake.kittuComments(issue)).toEqual([]);
  });

  it("a child's question M replied to by a comment (it fits no option) no longer hides the child's later block", async () => {
    const { fake, ad, env, read, child, s: s0 } = await tree();
    fake.ask(child, { payload: { version: 1, supersedeOnUserComment: false, questions: [{ id: "q", prompt: "Pick", selectionMode: "single", required: true, allowOther: false, options: [{ id: "a", label: "A" }] }] } });
    child.status = "blocked";
    advance(WAIT_AFTER_MS);
    const q = await read(s0);
    const a = await ad.say(env(q.state), { key: "linear:x1", sections: [{ source: "linear", text: "Neither, see the ticket." }] });
    expect(fake.kittuComments(child).length).toBe(1);
    expect(child.status).toBe("todo"); // M's comment reopened it
    const back = await read(a.state);
    expect(lines(back.reports)).toEqual(["working Paperclip is working on the issue again"]);
    expect(back.state.askedOver).not.toBeNull();
    advance(WAIT_AFTER_MS); // the next walk
    child.status = "blocked"; // its interaction is still pending in Paperclip
    fake.agentSays(child, "Then I need a browser.", DEV_LEAD);
    expect(lines((await read(back.state)).reports)).toEqual([expect.stringMatching(/needs you:\nThen I need a browser\.$/s)]);
  });

  it("M answers the job's own question while a child also waits on a person: the answer stays on the job's issue, and the child's block is reported after", async () => {
    const { fake, ad, env, read, issue, child, s: s0 } = await tree();
    const own = fake.ask(issue);
    child.status = "blocked";
    fake.agentSays(child, "Which layout?", DEV_LEAD);
    advance(WAIT_AFTER_MS);
    const q = await read(s0);
    expect(lines(q.reports)).toEqual([expect.stringMatching(/^waiting SHP-166/)]);
    expect(q.state.wait).toBe(child.id);
    const a = await ad.say(env(q.state), { key: "linear:j1", sections: [{ source: "linear", text: "1" }] });
    expect(own.status).toBe("answered");
    expect(fake.kittuComments(child)).toEqual([]);
    expect(a.state.waitSeen).toBe(q.state.waitSeen);
    expect(lines((await read(a.state)).reports)).toEqual([expect.stringMatching(/needs you:\nWhich layout\?$/s)]);
  });

  it("two children blocked on a person: after M's reply to the first moves it on, the second's block is reported", async () => {
    const { fake, ad, env, read, issue, child, s: s0 } = await tree();
    const second = fake.addIssue({ status: "blocked", assigneeAgentId: DEV_LEAD });
    issue.blockedBy.push({ id: second.id, identifier: second.identifier, status: "blocked" });
    fake.agentSays(second, "Second: need a device.", DEV_LEAD);
    child.status = "blocked";
    fake.agentSays(child, "First: which layout?", DEV_LEAD);
    advance(WAIT_AFTER_MS);
    const q = await read(s0);
    expect(lines(q.reports)).toEqual([expect.stringMatching(/First: which layout\?$/)]);
    const a = await ad.say(env(q.state), { key: "linear:t1", sections: [{ source: "linear", text: "The compact one." }] });
    expect(child.status).toBe("todo"); // reopened by M's comment
    expect(lines((await read(a.state)).reports)).toEqual([expect.stringMatching(/needs you:\nSecond: need a device\.$/s)]);
  });

  it("a retried reply whose waitLast child Paperclip no longer shows: posted on the job's issue", async () => {
    const { fake, ad, env, issue, child, s: s0 } = await tree();
    const st = { ...s0, wait: null, waitLast: child.id };
    fake.issues.delete(child.id);
    await ad.say(env(st), { key: "linear:g1", sections: [{ source: "linear", text: "Still there?" }] });
    expect(fake.kittuComments(issue).length).toBe(1);
  });

  it("the job's own question already replied to by a comment does not keep M's reply from a waiting child; a child with no agent comment is not asked again after M's reply", async () => {
    const { fake, ad, env, read, issue, child, s: s0 } = await tree();
    child.status = "blocked"; // blocked on a person, no comment
    advance(WAIT_AFTER_MS);
    const q = await read(s0);
    expect(lines(q.reports)).toEqual([expect.stringMatching(/needs you:\nBlocked on a person in Paperclip\.$/s)]);
    const st = { ...q.state, ask: "00000000-0000-4000-8000-00000000abcd", asked: "00000000-0000-4000-8000-00000000abcd", askedOver: "00000000-0000-4000-8000-00000000abcd", askIssue: null };
    const a = await ad.say(env(st), { key: "linear:n1", sections: [{ source: "linear", text: "Go ahead." }] });
    expect(fake.kittuComments(child).length).toBe(1);
    expect(fake.kittuComments(issue)).toEqual([]);
    expect(a.state.waitSeen).toBe(`${child.id}:`);
    child.status = "blocked";
    expect((await read(a.state)).reports).toEqual([]);
  });

  it("a child's question answered while the child has no agent comment: it is not asked again as a block; a reply to a child never answers the job's stale question", async () => {
    const { fake, ad, env, read, issue, child, s: s0 } = await tree();
    fake.ask(child);
    child.status = "blocked";
    advance(WAIT_AFTER_MS);
    const q = await read(s0);
    expect(q.state.waitSeen).toBeNull();
    const a = await ad.say(env(q.state), { key: "linear:k1", sections: [{ source: "linear", text: "1" }] });
    expect(a.state.waitSeen).toBe(`${child.id}:`);
    const r = await read(a.state);
    expect(r.reports).toEqual([]);
    // the job's own question replied to by a comment (askedOver) and a child waiting on a person: "1" goes to the child, not into the job's question
    const own = fake.ask(issue);
    const st = { ...r.state, ask: own.id, asked: own.id, askedOver: own.id, askIssue: null, wait: child.id };
    await ad.say(env(st), { key: "linear:k2", sections: [{ source: "linear", text: "1" }] });
    expect(own.status).toBe("pending");
    expect(fake.kittuComments(child).length).toBe(1);
  });

  it("a state from before this change (no askIssue, wait, waitSeen, waitLast, walkedAt) reads as none", async () => {
    const { read, s: s0 } = await tree();
    const old = { ...s0 } as Partial<PaperclipState>;
    for (const k of ["askIssue", "wait", "waitSeen", "waitLast", "walkedAt"] as const) delete old[k];
    const r = await read(old as PaperclipState);
    expect(r.state).toMatchObject({ askIssue: null, wait: null, waitLast: null, walkedAt: Date.now() });
  });

  it("children all at work: no question, and the stall rule still applies; a failed walk is best-effort", async () => {
    const { fake, read, child, s: s0 } = await tree();
    advance(WAIT_AFTER_MS);
    fake.failOnce.push({ match: new RegExp(`^GET /issues/${child.id}$`), status: 500 });
    let r = await read(s0);
    expect(r.reports).toEqual([]);
    r = await read(r.state);
    expect(r.reports).toEqual([]);
    advance(STALL_MS);
    expect(lines((await read(r.state)).reports)).toEqual([expect.stringMatching(/^blocked Paperclip has not worked on this issue for 2 hours/)]);
  });
});

describe("halt", () => {
  it("cancel: a tree hold `cancel` (the issue's and its children's runs stop, their statuses go cancelled); recorded as Kittu's, so no gone", async () => {
    const { fake, ad, env, opened } = setup();
    const { issue, state } = await opened();
    const h = await ad.halt(env(state), "cancel");
    expect(fake.seen.at(-1)).toMatchObject({ method: "POST", path: `/issues/${issue.id}/tree-holds`, body: { mode: "cancel" } });
    expect(h.state).toMatchObject({ status: "cancelled", halted: "cancel", parkedAt: T0 });
    expect(fake.kittuComments(issue)).toEqual([]);
  });

  it("a Paperclip without tree holds: cancel and over-cap both set the status to cancelled", async () => {
    const { fake, ad, env, opened } = setup();
    const { issue, state } = await opened();
    fake.noHolds = true;
    const h = await ad.halt(env(state), "over-cap");
    expect(issue.status).toBe("cancelled");
    expect(fake.seen.at(-1)).toMatchObject({ method: "PATCH", body: { status: "cancelled" } });
    expect(h.state).toMatchObject({ status: "cancelled", halted: "cancel" });
  });

  it("over the cap: a pause hold; the next say releases it before its comment (Paperclip refuses a comment on a paused tree)", async () => {
    const { fake, ad, env, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_progress";
    const h = await ad.halt(env((await read(state)).state), "over-cap");
    expect(issue.holds).toEqual([expect.objectContaining({ mode: "pause", status: "active" })]);
    expect(h.state).toMatchObject({ halted: "over-cap", hold: issue.holds[0].id, status: "in_progress" });
    // halted: a quiet tree is not a stall
    advance(3 * STALL_MS);
    expect((await read(h.state!)).reports).toEqual([]);
    const s = await ad.say(env(h.state), { sections: [{ source: "linear", text: "go on" }], key: "kittu-c20" });
    expect(issue.holds[0].status).toBe("released");
    expect(fake.kittuComments(issue)).toHaveLength(1);
    expect(s.state).toMatchObject({ hold: null, halted: null, parkedAt: null });
  });

  it("pause (a Stop in Kittu): a pause hold, reused when the stop comes again; a merge notice leaves it held and posts nothing", async () => {
    const { fake, ad, env, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_progress";
    const s0 = (await read(state)).state;
    const h = await ad.halt(env(s0), "pause");
    expect(issue.holds).toEqual([{ id: expect.any(String), mode: "pause", status: "active", reason: "Paused from Kittu (Stop in Linear)" }]);
    expect(h.state).toMatchObject({ halted: "pause", hold: issue.holds[0].id, status: "in_progress", parkedAt: T0 });
    const again = await ad.halt(env(s0), "pause"); // the first answer was lost: the hub sent the stop again with the old state
    expect(issue.holds).toHaveLength(1);
    expect(again.state!.hold).toBe(h.state!.hold);
    // a merge notice while paused: Paperclip would refuse the comment (409, the hold named) and the say's retry would release the hold; it is skipped before either
    const seen = fake.seen.length;
    const m = await ad.say(env(h.state), { sections: [{ source: "merged", text: "The PR was merged." }], key: "kittu-m9" });
    expect(fake.seen.slice(seen)).toEqual([]);
    expect(m.state).toEqual(h.state);
  });

  it("a job with no issue has nothing to halt", async () => {
    const { ad, env } = setup();
    expect(await ad.halt(env(null), "cancel")).toEqual({ state: null });
  });
});

describe("a vanished issue", () => {
  it("is gone only when a second read at least 2 min after the first still gets 404 'Issue not found'; a read that finds it again starts over", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    fake.issues.delete(issue.id);
    const a = await read(state);
    expect(a.reports).toEqual([]);
    expect(a.state.missingAt).toBe(T0);
    expect(a.nextMs).toBe(GONE_CONFIRM_MS);
    advance(MIN);
    const b = await read(a.state);
    expect(b.reports).toEqual([]);
    // back (a restart, a lagging replica): cleared
    fake.issues.set(issue.id, issue);
    const c = await read(b.state);
    expect(c.state.missingAt).toBeUndefined();
    fake.issues.delete(issue.id);
    const d = await read(c.state);
    advance(GONE_CONFIRM_MS);
    expect((await read(d.state)).reports).toEqual([{ kind: "gone" }]);
  });

  it("another 404 (a route an older Paperclip lacks, a proxy) is not proof: a retryable error, never gone", async () => {
    const { fake, opened, read } = setup();
    const { state } = await opened();
    fake.failOnce.push({ match: /^GET \/issues\/[^/]+$/, status: 404 });
    await expect(read(state)).rejects.toMatchObject({ code: "http-404", retryable: true });
  });
});

describe("a stalled runner (Paperclip down or the machine offline)", () => {
  it("no sign of work for 2 h while the issue should run: one blocked report (if_active); the agents back: working again, not if_active", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_progress";
    let s = (await read(state)).state;
    advance(STALL_MS - MIN);
    s = (await read(s)).state;
    expect(s.stalledAt).toBeNull();
    advance(2 * MIN);
    const stalled = await read(s);
    expect(lines(stalled.reports)).toEqual([expect.stringMatching(/^blocked Paperclip has not worked on this issue for 2 hours.* \[if_active\]$/)]);
    advance(30 * MIN);
    const again = await read(stalled.state);
    expect(again.reports).toEqual([]); // once
    fake.agentSays(issue, "Back on it: tests pass now.", DEV_LEAD);
    const back = await read(again.state);
    expect(lines(back.reports)).toEqual(["working Back on it: tests pass now."]);
    expect(back.state.stalledAt).toBeNull();
  });

  it("run time growing in the issue's tree (a child's agent at work) is work: no stall", async () => {
    const { opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_progress";
    let s = (await read(state)).state;
    for (let t = 0; t < 4; t++) {
      advance(STALL_MS / 2);
      issue.runtimeMs += 60_000;
      const r = await read(s);
      expect(r.reports).toEqual([]);
      s = r.state;
    }
  });

  it("the stalled issue moves to a gate: the gate applies (not if_active), since the stall's own block would drop it", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    advance(STALL_MS + MIN);
    const stalled = await read(state);
    expect(stalled.state.stalledAt).not.toBeNull();
    issue.status = "in_review";
    fake.agentSays(issue, "PR is ready.");
    expect(lines((await read(stalled.state)).reports)).toEqual(["review review PR is ready."]);
  });

  it("Paperclip unreachable for 2 h while the task runs: the read reports the stall once instead of failing; health says down", async () => {
    const { fake, ad, opened, read } = setup();
    const { state } = await opened();
    fake.down = true;
    await expect(read(state)).rejects.toMatchObject({ code: "network", retryable: true });
    advance(STALL_MS);
    const r = await read(state);
    expect(lines(r.reports)).toEqual([expect.stringMatching(/^blocked Paperclip has not worked.* \[if_active\]$/)]);
    await expect(read(r.state)).rejects.toMatchObject({ code: "network" });
    expect(await ad.health()).toBe("down");
  });

  it("a parked issue (a gate, a question, done) never stalls, and is read every 5 min after an hour", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_review";
    fake.agentSays(issue, "Ready.");
    const a = await read(state);
    expect(a.nextMs).toBe(POLL_MS);
    advance(SLOW_AFTER_MS + MIN);
    const b = await read(a.state);
    expect(b.nextMs).toBe(SLOW_POLL_MS);
    advance(3 * STALL_MS);
    expect((await read(b.state)).reports).toEqual([]);
  });
});

describe("cost", () => {
  it("the tree's cost is read every COST_EVERY reads; its growth is a usage report in USD, once; zero (a subscription) reports nothing", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_progress";
    issue.costCents = 0;
    let s = state;
    const costReads = () => fake.seen.filter((x) => x.path.endsWith("/cost-summary")).length;
    for (let k = 0; k < COST_EVERY; k++) s = (await read(s)).state;
    expect(costReads()).toBe(1);
    issue.costCents = 375;
    const reports: ReportBody[] = [];
    for (let k = 0; k < COST_EVERY; k++) {
      const r = await read(s);
      reports.push(...r.reports);
      s = r.state;
    }
    expect(costReads()).toBe(2);
    expect(reports).toEqual([{ kind: "usage", cost: 3.75 }]);
    expect(s.costCents).toBe(375);
  });
});

describe("health and paging", () => {
  it("a 401 is auth (retryable); an outage is down; a good call clears it; the hourly check reads the company once a job was seen", async () => {
    const { fake, ad, opened, read } = setup();
    expect(await ad.health()).toBe("ok");
    expect(fake.seen).toEqual([]); // no job yet: no check
    const { state } = await opened();
    fake.failOnce.push({ match: /^GET \/issues/, status: 401 });
    await expect(read(state)).rejects.toMatchObject({ code: "auth", retryable: true });
    expect(await ad.health()).toBe("auth");
    await read(state);
    expect(await ad.health()).toBe("ok");
    advance(60 * MIN);
    fake.seen.length = 0;
    expect(await ad.health()).toBe("ok");
    expect(fake.seen.map((s) => `${s.method} ${s.path}`)).toEqual([`GET /companies/${COMPANY}`]);
  });

  it("comments are paged after the cursor (at most 3 pages a read, the rest one second later)", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_progress";
    for (let k = 0; k < 3 * PAGE + 20; k++) fake.agentSays(issue, `step ${k}`);
    fake.seen.length = 0;
    const a = await read(state);
    expect(a.nextMs).toBe(1000);
    expect(fake.seen.filter((s) => s.path.includes("/comments")).map((s) => s.path.includes("after="))).toEqual([false, true, true]);
    fake.seen.length = 0;
    const b = await read(a.state);
    expect(lines(b.reports)).toEqual([`working step ${3 * PAGE + 19} [if_active]`]);
    expect(b.nextMs).toBe(POLL_MS);
  });

  it("an inclusive server (after=<id> answers that comment first): the cursor comment is not read again", async () => {
    const { fake, opened, read } = setup();
    fake.inclusiveAfter = true;
    const { issue, state } = await opened();
    issue.status = "in_review";
    fake.agentSays(issue, `PR ready for review: https://github.com/${REPO}/pull/42`);
    const a = await read(state);
    expect(lines(a.reports)).toContain(`review review PR ready for review: https://github.com/${REPO}/pull/42`);
    expect(a.state.cursor).toBeTruthy();
    const b = await read(a.state);
    expect(lines(b.reports)).toEqual([]);
    expect(b.state.cursor).toBe(a.state.cursor);
  });

  it("an inclusive server: a new agent comment after the cursor is the only fresh one", async () => {
    const { fake, opened, read } = setup();
    fake.inclusiveAfter = true;
    const { issue, state } = await opened();
    issue.status = "in_progress";
    fake.agentSays(issue, "first step");
    const a = await read(state);
    expect(lines(a.reports)).toEqual(["working first step [if_active]"]);
    fake.agentSays(issue, "second step");
    const b = await read(a.state);
    expect(lines(b.reports)).toEqual(["working second step [if_active]"]);
    expect(b.state.cursor).toBe(issue.comments[issue.comments.length - 1].id);
    expect((await read(b.state)).reports).toEqual([]);
  });

  it("an inclusive server pages without loss or repeats", async () => {
    const { fake, opened, read } = setup();
    fake.inclusiveAfter = true;
    const { issue, state } = await opened();
    issue.status = "in_progress";
    for (let k = 0; k < 2 * PAGE + 5; k++) fake.agentSays(issue, `step ${k}`);
    const a = await read(state);
    expect(lines(a.reports)).toEqual([`working step ${2 * PAGE + 4} [if_active]`]);
    expect(a.state.cursor).toBe(issue.comments[issue.comments.length - 1].id);
    expect((await read(a.state)).reports).toEqual([]);
  });

  it("the token goes only as the Authorization header to PAPERCLIP_URL; a comment is posted as the board user", async () => {
    const { fake, ad, env, opened } = setup();
    const { issue, state } = await opened();
    await ad.say(env(state), { sections: [{ source: "linear", text: "x" }], key: "k1" });
    expect(fake.kittuComments(issue)[0].authorUserId).toBe(BOARD_USER);
    expect(JSON.stringify(fake.seen)).not.toContain(PAPERCLIP_TOKEN);
  });
});

describe("the review against Paperclip's source (routes/issues.js, issue-tree-control.js)", () => {
  const posts = (fake: FakePaperclip) => fake.seen.filter((s) => s.method === "POST" && s.path.endsWith("/comments")).map((s) => (s.body as { resume?: boolean }).resume ?? false);

  it("1. resume only where Paperclip takes it: in_review and backlog get a plain comment (it wakes the assignee); a resume refused (a blocked issue's open blocker) is sent again without it", async () => {
    const { fake, ad, env, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_review";
    const s = (await read(state)).state;
    await ad.say(env(s), { sections: [{ source: "review", text: "please rename" }], key: "kittu-r1" });
    expect(posts(fake)).toEqual([false]);
    expect(fake.kittuComments(issue)).toHaveLength(1);
    expect(issue).toMatchObject({ status: "in_review", wakes: 1 });
    // the state says todo, Paperclip has it blocked on an open child: the resume is refused, the plain comment goes
    const v = setup();
    const o = await v.opened();
    o.issue.status = "blocked";
    o.issue.blockedBy = [{ id: "00000000-0000-4000-8000-0000000000aa", identifier: "ACM-9", status: "in_progress" }];
    await v.ad.say(v.env(o.state), { sections: [{ source: "linear", text: "any news?" }], key: "kittu-r2" });
    expect(posts(v.fake)).toEqual([true, false]);
    expect(v.fake.kittuComments(o.issue)).toHaveLength(1);
    expect(o.issue.status).toBe("blocked");
  });

  it("2. a merge notice never reopens a done (or cancelled) issue: it is not posted there; at a gate it goes without resume", async () => {
    const { fake, ad, env, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "done";
    fake.agentSays(issue, "Shipped.");
    const s = (await read(state)).state;
    const r = await ad.say(env(s), { sections: [{ source: "merged", text: "The PR was merged." }], key: "kittu-m1" });
    expect(fake.kittuComments(issue)).toEqual([]);
    expect(issue).toMatchObject({ status: "done", wakes: 0 });
    expect(r.state.status).toBe("done");
    const v = setup();
    const o = await v.opened();
    o.issue.status = "in_review";
    await v.ad.say(v.env(o.state), { sections: [{ source: "merged", text: "The PR was merged." }], key: "kittu-m2" });
    expect(posts(v.fake)).toEqual([false]);
    expect(o.issue.status).toBe("in_review");
  });

  it("3. over the cap twice (a retried stop) makes one pause hold; a say releases Kittu's stray hold Paperclip names and posts; a pause M made is left alone", async () => {
    const { fake, ad, env, opened } = setup();
    const { issue, state } = await opened();
    const a = await ad.halt(env(state), "over-cap");
    const b = await ad.halt(env(state), "over-cap"); // the first answer was lost: the hub sent the stop again with the old state
    expect(issue.holds.filter((h) => h.status === "active")).toHaveLength(1);
    expect(b.state!.hold).toBe(a.state!.hold);
    // a stray second hold (made before this fix, or by a race): the say releases its own, Paperclip names the other, it is released too
    issue.holds.push({ id: "00000000-0000-4000-8000-0000000000d1", mode: "pause", status: "active", reason: "Kittu: over the cost cap" });
    await ad.say(env(a.state), { sections: [{ source: "linear", text: "cap raised, go on" }], key: "kittu-h1" });
    expect(issue.holds.map((h) => h.status)).toEqual(["released", "released"]);
    expect(fake.kittuComments(issue)).toHaveLength(1);
    // M paused the tree in Paperclip: Kittu does not undo it
    const v = setup();
    const o = await v.opened();
    o.issue.holds.push({ id: "00000000-0000-4000-8000-0000000000d2", mode: "pause", status: "active", reason: "M: hold on" });
    await expect(v.ad.say(v.env(o.state), { sections: [{ source: "linear", text: "x" }], key: "kittu-h2" })).rejects.toMatchObject({ code: "paused", retryable: false });
    expect(o.issue.holds[0].status).toBe("active");
  });

  it("4. Paperclip unreachable: after a network failure the other reads of the tick are skipped (no more 15 s timeouts); a parked job keeps its slow poll", async () => {
    const { fake, ad, env, opened, read } = setup();
    const { state } = await opened();
    const jobs = ["sv-8", "sv-9", "sv-10"];
    const states: PaperclipState[] = [];
    for (const job of jobs) states.push((await ad.open(env(null, { job }))).state);
    fake.down = true;
    fake.seen.length = 0;
    for (const s of [state, ...states]) await expect(read(s)).rejects.toMatchObject({ code: "network", retryable: true });
    expect(fake.seen).toHaveLength(1); // one attempt, then the others fail fast
    advance(MIN);
    await expect(read(state)).rejects.toMatchObject({ code: "network" });
    expect(fake.seen).toHaveLength(2); // tried again on a later tick
    // parked an hour (a gate): a failed read keeps the 5 min poll
    fake.down = false;
    advance(MIN);
    const v = setup();
    const o = await v.opened();
    o.issue.status = "in_review";
    v.fake.agentSays(o.issue, "Ready.");
    const g = await v.read(o.state);
    advance(SLOW_AFTER_MS + MIN);
    v.fake.down = true;
    const r = await v.read(g.state);
    expect(r).toMatchObject({ reports: [], nextMs: SLOW_POLL_MS });
    expect(await v.ad.health()).toBe("down");
  });

  it("5. a question or a review gate reached while the task is parked (at a gate, blocked) still applies: no if_active on them", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_review";
    fake.agentSays(issue, "PR ready.");
    const a = await read(state);
    expect(lines(a.reports)).toEqual(["review review PR ready."]);
    issue.status = "blocked";
    issue.unblockDescriptor = { owner: "board", action: "answer" };
    fake.agentSays(issue, "Should the date be UTC?");
    expect(lines((await read(a.state)).reports)).toEqual(["waiting Should the date be UTC?"]);
  });

  it("6. blocked by Paperclip itself (an execution blocker, a recovery action) is not a question to M: working, and it can stall", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "blocked";
    issue.unblockDescriptor = { owner: "board", action: "x" };
    issue.executionBlocker = { cause: "workspace_repair", nextAction: "Paperclip repairs the workspace" };
    fake.agentSays(issue, "Workspace broke, recovering.");
    const a = await read(state);
    expect(lines(a.reports)).toEqual(["working Workspace broke, recovering. [if_active]"]);
    advance(STALL_MS + MIN);
    expect(lines((await read(a.state)).reports)).toEqual([expect.stringMatching(/^blocked Paperclip has not worked.* \[if_active\]$/)]);
    const v = setup();
    const o = await v.opened();
    o.issue.status = "blocked";
    o.issue.activeRecoveryAction = { id: "00000000-0000-4000-8000-0000000000e1", kind: "retry" };
    expect(lines((await v.read(o.state)).reports)).toEqual(["working [if_active]"]);
  });

  it("7. a local-CLI agent's comment (posted under a user, its agent derived) is an agent's", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_progress";
    fake.cliAgentSays(issue, "Dev lead (CLI): tests written.");
    expect(lines((await read(state)).reports)).toEqual(["working Dev lead (CLI): tests written. [if_active]"]);
  });

  it("8. the PR from the issue's work products; the result is the comment with the PR or the answer, not a trailing 'Marking done'", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_progress";
    issue.workProducts = [{ id: "00000000-0000-4000-8000-0000000000f1", type: "pull_request", provider: "github", url: `https://github.com/${REPO}/pull/77`, isPrimary: true }];
    const a = await read(state);
    expect(lines(a.reports)).toContain(`pr: https://github.com/${REPO}/pull/77`);
    expect(lines((await read(a.state)).reports)).toEqual([]); // once
    fake.agentSays(issue, `Merged-ready: https://github.com/${REPO}/pull/77 — export now uses the local date; tests added.`);
    const b = await read(a.state);
    fake.agentSays(issue, "Marking done.");
    issue.status = "done";
    expect(lines((await read(b.state)).reports)).toEqual([`result: Merged-ready: https://github.com/${REPO}/pull/77 — export now uses the local date; tests added.`, "done"]);
    // a question: the answer, not the status note after it
    const v = setup();
    const o = await v.opened({ kind: "question" });
    v.fake.agentSays(o.issue, "CSV and PDF.");
    v.fake.agentSays(o.issue, "Moving this to done.");
    o.issue.status = "done";
    expect(lines((await v.ad.read(v.env(o.state, { kind: "question" }))).reports)).toEqual(["result: CSV and PDF.", "done"]);
  });

  it("9. an issue missing because the board key lost the company is an auth problem, not gone", async () => {
    const { fake, ad, opened, read } = setup();
    const { state } = await opened();
    fake.companyDenied = true;
    const a = await read(state);
    advance(GONE_CONFIRM_MS);
    await expect(read(a.state)).rejects.toMatchObject({ code: "auth" });
    expect(await ad.health()).toBe("auth");
  });

  it("nits: https only and no redirects; the cost read never gates done; a say that revives a halted issue clears halted", async () => {
    expect(paperclipConfig({ ...ENV, PAPERCLIP_URL: "http://paperclip.test:3447" })).toBeNull();
    const { fake, ad, env, opened } = setup();
    const { issue, state } = await opened({ kind: "question" });
    expect([...fake.redirects]).toEqual(["error"]);
    issue.status = "done";
    fake.agentSays(issue, "All done: the export uses the local date now, with tests.");
    fake.failOnce.push({ match: /cost-summary$/, status: 500 });
    expect(lines((await ad.read(env(state, { kind: "question" }))).reports)).toEqual(["result: All done: the export uses the local date now, with tests.", "done"]);
    const v = setup();
    const o = await v.opened();
    const h = await v.ad.halt(v.env(o.state), "cancel");
    const s = await v.ad.say(v.env(h.state), { sections: [{ source: "linear", text: "reopen please" }], key: "kittu-n1" });
    expect(s.state.halted).toBeNull();
    expect(o.issue.status).toBe("todo");
    void ad;
    void env;
  });
});

describe("what is relayed says nothing of Paperclip (scrub.ts)", () => {
  const listings = (fake: FakePaperclip) => fake.seen.filter((x) => x.method === "GET" && /^\/companies\/[^/]+\/issues\?/.test(x.path));

  it("a sub-issue's key is `a sub-task` and the job's own key its origin ticket, links dropped; the state keeps the raw text", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    const child = fake.addIssue({ parentId: issue.id });
    const grandchild = fake.addIssue({ parentId: child.id });
    issue.status = "in_progress";
    const raw = `${grandchild.identifier} (/ACM/issues/${grandchild.identifier}) and [${child.identifier}](/ACM/issues/${child.identifier}) passed; reply on ${issue.identifier} (${PAPERCLIP_URL}/ACM/issues/${issue.identifier})`;
    fake.agentSays(issue, raw);
    const r = await read(state);
    expect(lines(r.reports)).toEqual(["working a sub-task and a sub-task passed; reply on SHP-12 [if_active]"]);
    expect(r.state.note).toBe(raw);
    expect(new Set(r.state.tree)).toEqual(new Set([child.identifier, grandchild.identifier]));
    expect(r.state.treeAt).toBe(T0);
    expect(listings(fake)).toHaveLength(3); // one call a level, three levels
    // a result is scrubbed too; the PR link and the state verb are not
    fake.agentSays(issue, `Done in ${child.identifier}: https://github.com/${REPO}/pull/7 for ${issue.identifier}`);
    issue.status = "done";
    advance(5_000);
    const d = await read(r.state);
    expect(lines(d.reports)).toEqual([`pr: https://github.com/${REPO}/pull/7`, `result: Done in a sub-task: https://github.com/${REPO}/pull/7 for SHP-12`, "done"]);
    expect(listings(fake)).toHaveLength(3); // every key was known: no listing
  });

  it("a job with no origin ticket says `this ticket`; an unknown key is left; the sub-issues are listed again only after TREE_EVERY_MS (5 s)", async () => {
    const { fake, opened, env, ad } = setup();
    const { issue, state } = await opened({ key: "kittu:sv-7" });
    issue.status = "in_progress";
    fake.agentSays(issue, `${issue.identifier} waits on ACM-90`);
    const read1 = async (s: PaperclipState) => ad.read(env(s, { key: "kittu:sv-7" }));
    const a = await read1(state);
    expect(lines(a.reports)).toEqual(["working this ticket waits on ACM-90 [if_active]"]);
    expect(listings(fake)).toHaveLength(1);
    fake.agentSays(issue, "ACM-91 too");
    advance(2_000);
    await read1(a.state);
    expect(listings(fake)).toHaveLength(1); // listed 2 s ago
    fake.agentSays(issue, "ACM-92 too");
    advance(30_000);
    await read1(a.state);
    expect(listings(fake)).toHaveLength(2);
  });

  it("a failing listing keeps the old tree: the own key and the links are still scrubbed, nothing throws", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    const child = fake.addIssue({ parentId: issue.id });
    issue.status = "in_progress";
    fake.agentSays(issue, `${child.identifier} (/ACM/issues/${child.identifier}) ok for ${issue.identifier}`);
    fake.failOnce.push({ match: /^GET \/companies\/[^/]+\/issues$/, status: 500 });
    const r = await read(state);
    expect(lines(r.reports)).toEqual([`working ${child.identifier} ok for SHP-12 [if_active]`]);
    expect(r.state.tree).toEqual([]);
    expect(r.state.treeAt).toBeNull();
  });

  it("a Paperclip that ignores `parentIds` (the whole company listed): only the rows of the parents asked for count, so another issue's key stays", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    const child = fake.addIssue({ parentId: issue.id });
    const other = fake.addIssue({});
    fake.ignoreParentIds = true;
    issue.status = "in_progress";
    fake.agentSays(issue, `${child.identifier} and ${other.identifier}`);
    const r = await read(state);
    expect(lines(r.reports)).toEqual([`working a sub-task and ${other.identifier} [if_active]`]);
    expect(r.state.tree).toEqual([child.identifier]);
  });

  it("taking a link out never builds a `follow-up=` timer token that clean broke", async () => {
    for (const body of ["follow-up[](/issues/ACM-1)=2h rest", "follow-up (/ACM/issues/ACM-1)=2h rest"]) {
      const { fake, opened, read } = setup();
      const { issue, state } = await opened();
      issue.status = "in_review";
      fake.agentSays(issue, body);
      const r = await read(state);
      for (const l of lines(r.reports)) expect(l).not.toMatch(/follow-up=/i);
    }
  });

  it("a state from before the tree fields still reads", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    const old: Record<string, unknown> = { ...state };
    delete old.tree;
    delete old.treeAt;
    issue.status = "in_progress";
    fake.agentSays(issue, `Working on ${issue.identifier}`);
    const r = await read(old as unknown as PaperclipState);
    expect(lines(r.reports)).toEqual(["working Working on SHP-12 [if_active]"]);
    expect(r.state.tree).toEqual([]);
  });

  it("a question interaction's text is scrubbed too", async () => {
    const { fake, opened, read } = setup();
    const { issue, state } = await opened();
    issue.status = "in_review";
    fake.ask(issue, { title: `${issue.identifier}: pick one` });
    const r = await read(state);
    expect(lines(r.reports)[0]).toMatch(/^waiting SHP-12: pick one\n/);
  });
});
