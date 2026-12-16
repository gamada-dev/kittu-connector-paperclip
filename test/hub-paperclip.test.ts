// The runner contract with the Paperclip adapter (Kittu's docs/edge-coordinator-design.md 4.5, phase 4): the hub in-process on node:sqlite (world.ts), a connector (src/core.ts) loading this adapter
// and reaching the hub through handle(), and a fake Paperclip server. A task's whole life through the contract: the open and its idempotency, the status-driven states, the PR link, a reply's say, a question interaction answered,
// done, a cancel either side, a deleted issue, the cost cap and its retry, a pause (a Stop in Kittu) and its continue, the stalled runner, a connector without the token. The clock is faked (Date only).
// A host suite (world.ts): Kittu's connector suite runs it with this repo installed at connector/plugins/paperclip/; this repo's own vitest and tsc leave it out.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, makeHub, rows, seedConfig } from "../../../../hub/test/fakes";
import { linearApi, mockFetch } from "../../../../hub/test/helpers";
import { FakeGitHub } from "../../../../hub/test/fake-github";
import { COST_EVERY, GONE_CONFIRM_MS, STALL_MS } from "../translate.ts";
import { DEV_LEAD, FakePaperclip, type FakeIssue, KITTU_AGENT, PAPERCLIP_TOKEN, PROJECT } from "./fake.ts";
import { attach, connectorLine, paperclipRoute } from "./world.ts";

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const REPO = "acme/shop";
const PR = `https://github.com/${REPO}/pull/42`;

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  vi.spyOn(console, "log").mockImplementation((s: string) => void logs.push(String(s)));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

function world(o: { configured?: boolean } = {}) {
  const { hub, state, env } = makeHub({ LINEAR_CLIENT_ID__ACME: "cid", LINEAR_CLIENT_SECRET__ACME: "csecret" });
  seedConfig(state, { workspaces: [{ name: "acme", channels: [{ kind: "linear", tenant: "org-acme", pairs: [] }], chat: null }], routes: [paperclipRoute({ name: "shop", team: "SHP", project: PROJECT, repo: REPO })], connectors: [connectorLine(2)], limits: { maxThreads: 3, costCap: 10, proactive: false } });
  const fake = new FakePaperclip();
  const api = linearApi();
  mockFetch(fake.responder, api.responder);
  const dms: string[] = [];
  const lim = { maxThreads: 3, costCap: 10, proactive: false };
  hub.svDeps = { gh: () => new FakeGitHub(), dm: async (t) => void dms.push(t), hubUrl: "https://hub", limits: async () => lim, online: (r) => hub.jobs.online(r), slots: (r) => hub.jobs.poolFree(r) };
  const { tick } = attach({ hub, env, state }, { configured: o.configured });
  const q = <T = Record<string, any>>(sql: string, ...p: unknown[]): T[] => rows(state, sql, ...p) as T[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  const kick = async () => {
    (hub as unknown as { kick: () => void }).kick();
    await flush(state);
  };
  /** The connector's commands and reads, the hub's work, and again. */
  const drive = async () => {
    await tick();
    await hub.configChanged();
    await flush(state);
    await kick();
    await tick();
    await kick();
  };
  const add = (linear = true): string => hub.sv.create({ title: "SHP-12 Fix the export date", text: "The export shows yesterday's date.", criteria: ["the export shows today"] }, { project: "shop", workflow: "feature", ws: "acme", runner: "paperclip" }, Date.now(), linear ? { kind: "linear", ws: "acme", thread: "sess-1", item: "issue-1", ref: "SHP-12" } : undefined);
  const task = (id = "sv-1") => q("SELECT * FROM task WHERE id = ?", id)[0];
  const job = (id = "sv-1") => {
    const j = q<{ ref: string; state: string | null; opener: string | null }>("SELECT * FROM job WHERE task_id = ?", id)[0];
    return { ...j, state: j?.state ? JSON.parse(j.state) : null };
  };
  const cmds = (id = "sv-1") => q<{ verb: string; outcome: string | null }>("SELECT verb, outcome FROM thread_cmd WHERE task_id = ? ORDER BY id", id);
  const issue = (id = "sv-1"): FakeIssue => fake.byTask(id)!;
  const reply = (id: string, text: string, ref: string) => {
    const r = hub.sv.addFeedback(task(id) as never, "slack", ref, text, Date.now());
    (hub as unknown as { kick: () => void }).kick();
    return r;
  };
  const retry = async (id: string, text: string, ref: string) => {
    hub.sv.addFeedback(task(id) as never, "slack", ref, text, Date.now());
    const fx: (() => Promise<void>)[] = [];
    const r = hub.sv.continueHeld(id, text, lim.costCap, Date.now(), fx);
    hub.sv.effects(fx);
    await kick();
    return r;
  };
  /** A task, its issue filed and taken up by the agents: running. */
  const running = async (): Promise<{ id: string; issue: FakeIssue }> => {
    const id = add();
    await drive();
    issue(id).status = "in_progress";
    fake.agentSays(issue(id), "Routing to Dev lead.");
    advance(1000);
    await drive();
    return { id, issue: issue(id) };
  };
  return { hub, state, fake, api, dms, lim, q, drive, add, task, job, cmds, issue, reply, retry, running };
}

describe("open", () => {
  it("files one issue in the route's project for the coordinator, opened with its key; the start is acked and the task is starting", async () => {
    const w = world();
    w.add();
    await w.drive();
    const i = w.issue();
    expect(i).toMatchObject({ title: "SHP-12 Fix the export date", projectId: PROJECT, assigneeAgentId: KITTU_AGENT, status: "todo" });
    expect(i.description).toContain("The export shows yesterday's date.");
    expect(i.description.endsWith("\n\nSource: linear SHP-12\nBranch and commits: use SHP-12 as the only ticket id in their names, never this issue's or a sub-issue's own identifier.")).toBe(true); // the neutral tail: the source and the branch rule, no `Linear:` line
    expect(w.job()).toMatchObject({ ref: i.identifier, opener: "vps", state: expect.objectContaining({ issue: i.id, key: i.identifier }) });
    expect(w.cmds()).toEqual([{ verb: "start", outcome: "acked" }]);
    expect(w.task()).toMatchObject({ phase: "starting", runner: "paperclip" });
    expect(logs.join("\n")).not.toContain(PAPERCLIP_TOKEN);
  });

  it("a create that fails (Paperclip down) is retried, and only one issue exists: the job id is its idempotency key", async () => {
    const w = world();
    w.fake.failOnce.push({ match: /^POST \/companies\/[^/]+\/issues$/, status: 503 });
    w.add();
    await w.drive();
    expect(w.fake.issues.size).toBe(0);
    expect(w.task().phase).not.toBe("blocked");
    advance(31_000);
    await w.drive();
    await w.drive();
    expect(w.fake.issues.size).toBe(1);
    expect(w.cmds()).toEqual([{ verb: "start", outcome: "acked" }]);
    expect(w.fake.seen.filter((s) => s.method === "POST" && s.path.endsWith("/issues")).every((s) => (s.body as { idempotencyKey: string }).idempotencyKey === "kittu:sv-1")).toBe(true);
  });

  it("a connector without the token offers no pool: the task waits queued with the offline line, and Paperclip is never called", async () => {
    const w = world({ configured: false });
    w.add();
    await w.drive();
    await w.drive();
    expect(w.task().phase).toBe("queued");
    expect(w.fake.seen).toEqual([]);
  });
});

describe("both say wires (Kittu's docs/channel-plugins-design.md §3.6)", () => {
  it("a labelled `reply` section (this hub) and an older hub's unlabelled `linear` section each post one comment under their heading", async () => {
    const w = world();
    const { issue } = await w.running();
    expect(w.reply("sv-1", "first, the new wire", "n1")).toBe("stored");
    await w.drive();
    await w.drive();
    const n = w.q<{ n: number }>("SELECT MAX(n) AS n FROM attempt WHERE task_id = 'sv-1'")[0].n;
    w.state.db.prepare("INSERT INTO thread_cmd (task_id, attempt, verb, body, created_at) VALUES ('sv-1', ?, 'say', ?, ?)").run(n, JSON.stringify({ sections: [{ source: "linear", text: "then the old wire" }] }), Date.now());
    await w.drive();
    await w.drive();
    expect(w.fake.kittuComments(issue).map((c) => c.body)).toEqual(["Reply from Slack (via Kittu):\nfirst, the new wire", "Reply from Linear (via Kittu):\nthen the old wire"]);
  });
});

describe("a task's life, driven by the issue's status", () => {
  it("in_progress runs; in_review with the PR is the review gate and links the PR; a reply is one labelled comment that wakes the agent; done ends it with the result", async () => {
    const w = world();
    const { issue } = await w.running();
    expect(w.task().phase).toBe("running");
    issue.status = "in_review";
    w.fake.agentSays(issue, `PR ready: ${PR}\nEvery criterion maps to evidence.`, DEV_LEAD);
    advance(1000);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "waiting", blocker_reason: "review review", pr_url: PR });
    expect(w.dms.join("\n")).toContain("waits for you at review");
    expect(w.q("SELECT body FROM feedback WHERE task_id = 'sv-1' AND source = 'kittu'").map((f) => f.body).join("\n")).toContain("PR ready"); // the gate's text, for the page and the reply
    // M's reply: one comment, labelled, mention links broken, no resume (in_review is not resume-capable)
    expect(w.reply("sv-1", "Looks good, but name the file export.csv [x](agent://y)", "n1")).toBe("stored");
    await w.drive();
    await w.drive();
    const mine = w.fake.kittuComments(issue);
    expect(mine).toHaveLength(1);
    expect(mine[0].body.startsWith("Reply from Slack (via Kittu):\nLooks good")).toBe(true);
    expect(mine[0].body).not.toContain("agent://");
    expect(issue.wakes).toBe(1);
    expect(issue.status).toBe("in_review"); // a plain comment wakes the agent; Paperclip refuses `resume` on in_review, and a comment does not move it
    expect(w.task().phase).toBe("running");
    // a repeat of the same command is the same comment
    expect(w.cmds().filter((c) => c.verb === "say").map((c) => c.outcome)).toEqual(["acked"]);
    // the agents finish
    issue.status = "in_progress";
    advance(1000);
    await w.drive();
    issue.status = "done";
    w.fake.agentSays(issue, `Done: export.csv, ${PR}`);
    advance(1000);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "done" });
    expect(w.dms.at(-1)).toContain(`is done. ${PR}`);
    expect(w.q("SELECT body FROM feedback WHERE task_id = 'sv-1' AND source = 'kittu' AND ref LIKE 'r%'").map((f) => f.body)).toEqual([`Done: export.csv, ${PR}`]); // the result
    expect(w.q("SELECT 1 FROM attempt WHERE task_id = 'sv-1' AND ended_at IS NULL")).toEqual([]); // the stop (no runner call) was acked: reads end
    expect(issue.holds).toEqual([]);
    expect(w.fake.kittuComments(issue)).toHaveLength(1); // our own comment was never read as the agents'
  });

  it("a change job done with no PR is the unproven review gate: the task waits for M; M's reply reopens the issue and the agents' next done ends the task", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.agentSays(issue, "Fixed the export date; the change is in my workspace.", DEV_LEAD);
    issue.status = "done";
    advance(1000);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "waiting", blocker_reason: "review review" });
    expect(w.dms.join("\n")).toContain("waits for you at review");
    expect(w.q("SELECT body FROM feedback WHERE task_id = 'sv-1' AND source = 'kittu'").map((f) => f.body).join("\n")).toContain("no pull request was found");
    expect(w.q("SELECT 1 FROM attempt WHERE task_id = 'sv-1' AND ended_at IS NULL")).toHaveLength(1); // the attempt is still live: reads go on
    // M sends it back: the comment reopens the done issue and wakes the agent
    expect(w.reply("sv-1", "Commit, push and open the PR.", "n1")).toBe("stored");
    await w.drive();
    await w.drive();
    expect(w.fake.kittuComments(issue)).toHaveLength(1);
    expect(issue.wakes).toBe(1);
    expect(issue.status).not.toBe("done");
    expect(w.task().phase).toBe("running");
    // the agents close it again with the PR: the task is done
    issue.status = "done";
    w.fake.agentSays(issue, `Done: ${PR}`, DEV_LEAD);
    advance(1000);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "done", pr_url: PR });
    expect(w.q("SELECT 1 FROM attempt WHERE task_id = 'sv-1' AND ended_at IS NULL")).toEqual([]);
  });

  it("blocked with the coordinator's question is a waiting question; blocked on a child issue is not", async () => {
    const w = world();
    const { issue } = await w.running();
    issue.status = "blocked";
    issue.blockedBy = [{ id: "00000000-0000-4000-8000-0000000000aa", identifier: "ACM-9", status: "in_progress" }];
    w.fake.agentSays(issue, "Waiting on ACM-9.");
    advance(1000);
    await w.drive();
    expect(w.task().phase).toBe("running");
    issue.blockedBy = [];
    issue.unblockDescriptor = { owner: "board", action: "answer" };
    w.fake.agentSays(issue, "Which date format: ISO or local?");
    advance(1000);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "waiting", blocker_reason: "waiting" });
    expect(w.dms.join("\n")).toContain("waits for you at a question");
    expect(w.q("SELECT body FROM feedback WHERE task_id = 'sv-1' AND source = 'kittu'").map((f) => f.body).join("\n")).toContain("Which date format");
  });

  it("a question interaction (in_review, no comment) is a waiting question with its options; M's reply answers it in Paperclip, no comment", async () => {
    const w = world();
    const { issue } = await w.running();
    const ask = w.fake.ask(issue);
    issue.status = "in_review"; // Paperclip's "governed response waiting"
    advance(1000);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "waiting", blocker_reason: "waiting" });
    expect(w.dms.join("\n")).toContain("waits for you at a question");
    const text = w.q("SELECT body FROM feedback WHERE task_id = 'sv-1' AND source = 'kittu'").map((f) => f.body).join("\n");
    expect(text).toContain("How should SHP-166 proceed?");
    expect(text).toContain("1. Close as already done (recommended)");
    // a quiet read at the question reports nothing more
    advance(1000);
    await w.drive();
    expect(w.q("SELECT body FROM feedback WHERE task_id = 'sv-1' AND source = 'kittu'").map((f) => f.body).join("\n")).toBe(text);
    expect(w.reply("sv-1", "2", "n1")).toBe("stored");
    await w.drive();
    await w.drive();
    expect(ask).toMatchObject({ status: "answered", result: { answers: [{ questionId: "scope", optionIds: ["heading"] }] } });
    expect(w.fake.kittuComments(issue)).toEqual([]);
    expect(issue.wakes).toBe(1);
    expect(w.task().phase).toBe("running");
    expect(w.cmds().filter((c) => c.verb === "say").map((c) => c.outcome)).toEqual(["acked"]);
  });
});

describe("cancel, either side", () => {
  it("a cancel from Kittu is a tree hold `cancel` and no comment; Kittu's own cancelled never reads as gone", async () => {
    const w = world();
    const { id, issue } = await w.running();
    expect(w.hub.cancelTask(id)).toEqual({ ok: true });
    await w.drive();
    expect(issue.status).toBe("cancelled");
    expect(issue.holds.map((h) => h.mode)).toEqual(["cancel"]);
    expect(w.fake.kittuComments(issue)).toEqual([]);
    expect(w.task().phase).toBe("cancelled");
    expect(w.cmds().map((c) => [c.verb, c.outcome])).toContainEqual(["stop", "acked"]);
  });

  it("cancelled in Paperclip by M: gone, and the task is cancelled with no stop sent", async () => {
    const w = world();
    const { issue } = await w.running();
    issue.status = "cancelled";
    advance(1000);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "cancelled", blocker_reason: "cancelled in the runner" });
    expect(issue.holds).toEqual([]);
  });

  it("deleted in Paperclip: cancelled only after two reads 2 min apart get 404", async () => {
    const w = world();
    const { issue } = await w.running();
    w.fake.issues.delete(issue.id);
    advance(MIN);
    await w.drive();
    expect(w.task().phase).toBe("running");
    advance(GONE_CONFIRM_MS);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "cancelled", blocker_reason: "cancelled in the runner" });
  });
});

describe("the cost cap", () => {
  it("over the cap: a pause hold, no comment; once the cap is raised a message releases the hold and is the one comment", async () => {
    const w = world();
    const { id, issue } = await w.running();
    issue.costCents = 1100;
    for (let k = 0; k <= COST_EVERY && w.task().blocker_reason !== "over-cap"; k++) {
      advance(1000);
      await w.drive();
    }
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "blocked", blocker_reason: "over-cap" });
    expect(issue.holds).toEqual([expect.objectContaining({ mode: "pause", status: "active" })]);
    expect(w.fake.kittuComments(issue)).toEqual([]);
    w.lim.costCap = 20;
    expect(await w.retry(id, "go on", "n1")).toBe("queued");
    await w.drive();
    await w.drive();
    expect(issue.holds[0].status).toBe("released");
    const said = w.fake.kittuComments(issue).map((c) => c.body);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("go on");
    expect(["starting", "running"]).toContain(w.task().phase);
  });
});

describe("a pause (a Stop in the session)", () => {
  it("a pause hold and no comment; a merge notice leaves it held; the reply that continues the task releases it and is the one comment", async () => {
    const w = world();
    const { id, issue } = await w.running();
    expect(w.hub.store.transactionSync(() => w.hub.sv.pause(id, Date.now()))).toEqual({ ok: true }); // what ingest does with a stop on a code task
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "blocked", blocker_reason: "stopped" });
    expect(issue.holds).toEqual([expect.objectContaining({ mode: "pause", status: "active", reason: "Paused from Kittu (Stop in Linear)" })]);
    expect(w.job().state).toMatchObject({ halted: "pause", hold: issue.holds[0].id });
    w.hub.store.transactionSync(() => w.hub.sv.queueMerged(id, 42, "The PR was merged.", Date.now())); // a merge notice to the paused task: Paperclip would refuse its comment
    await w.drive();
    expect(issue.holds[0].status).toBe("active");
    expect(w.fake.kittuComments(issue)).toEqual([]);
    expect(await w.retry(id, "go on", "n1")).toBe("queued");
    await w.drive();
    await w.drive();
    expect(issue.holds[0].status).toBe("released");
    const said = w.fake.kittuComments(issue).map((c) => c.body);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("go on");
    expect(["starting", "running"]).toContain(w.task().phase);
  });
});

describe("the stalled runner", () => {
  it("2 h with no sign of work blocks the task once with the stall line; the agents back, it runs again", async () => {
    const w = world();
    const { issue } = await w.running();
    advance(STALL_MS - 5 * MIN);
    await w.drive();
    expect(w.task().phase).toBe("running");
    advance(10 * MIN);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "blocked", blocker_reason: expect.stringMatching(/^Paperclip has not worked on this issue for 2 hours/) });
    advance(30 * MIN);
    await w.drive();
    expect(w.dms.filter((d) => /blocked/.test(d))).toHaveLength(1);
    w.fake.agentSays(issue, "Back: the fix is in.", DEV_LEAD);
    advance(1000);
    await w.drive();
    expect(w.task()).toMatchObject({ phase: "running", blocker_reason: null });
  });

  it("Paperclip unreachable (down) for 2 h: the same stall, never a failure", async () => {
    const w = world();
    await w.running();
    w.fake.down = true;
    for (let k = 0; k < 5; k++) {
      advance(30 * MIN);
      await w.drive();
    }
    expect(w.task()).toMatchObject({ phase: "blocked", blocker_reason: expect.stringMatching(/^Paperclip has not worked/) });
    expect(w.q("SELECT 1 FROM attempt WHERE task_id = 'sv-1' AND ended_at IS NULL")).toHaveLength(1); // the attempt lives on
    w.fake.down = false;
    w.fake.agentSays(w.issue(), "Paperclip is back.");
    advance(30_000); // past the client's fail-fast window
    await w.drive();
    expect(w.task().phase).toBe("running");
  });
});
