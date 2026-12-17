// A fake Paperclip server for the adapter's tests: the REST endpoints the adapter calls (client.ts), as a fetch responder (hub/test/helpers.ts mockFetch, or a fetch of its own). It keeps issues
// with their comments (ordered by createdAt then id; `after` a comment id, strictly after it; a missing anchor answers [] as Paperclip does), the create idempotency keys (a repeat answers 200
// `deduplicated` with the same issue), the comment clientRequestId (a repeat answers the first comment), tree holds (a pause refuses a board comment with 409 naming the hold until released; a cancel
// sets the tree cancelled; holds are never deduplicated, and listed by status and mode), the tree's cost summary, and can inject failures. A comment posted with the board key is the board user's
// (authorType user); a test writes the agents' comments.
// The comment rules follow Paperclip's routes/issues.js (POST /issues/:id/comments, 2026.1202.0): a repeat clientRequestId answers first; then a pause hold refuses (409 "Task is paused", with
// details.holdId); `resume: true` is refused (409) on a status that is not resume-capable (in_review, backlog) and on a blocked issue with an unresolved blocker; a person's comment (the board's)
// on done, cancelled or blocked (no unresolved blocker) with an assignee moves it to todo even without `resume` (the implicit reopen); a person's comment on an issue with an assignee that is not
// done, cancelled or backlog after that wakes the assignee (counted in `wakes`).
// Question interactions (`ask_user_questions`) follow routes/issues.js POST /issues/:id/interactions/:interactionId/respond and services/issue-thread-interactions.js answerQuestions with
// services/question-interaction-answers.js (2026.1202.0): an unknown interaction 404 "Interaction not found"; one not pending 409 "Interaction has already been resolved"; a done or cancelled issue
// 409; an unknown question or option id, two options on a single select, a required question unanswered, a written answer (`otherText`) on a question with no custom answer, or a written answer
// with a real option on a single select: 422. The free-text option's id (`paperclip_custom_answer`) is dropped before that check, so a written answer goes with it or with no option id. An answer
// saves the result (unique option ids, text trimmed) and, with continuationPolicy wake_assignee, wakes the assignee. A comment never resolves it (supersedeOnUserComment false).
/** One request as a responder sees it (the shape of hub/test/helpers.ts Call). */
export interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

export const PAPERCLIP_URL = "https://paperclip.test:3447";
export const PAPERCLIP_TOKEN = "fake-board-token-for-tests";
export const COMPANY = "11111111-0000-4000-8000-000000000001";
export const KITTU_AGENT = "22222222-0000-4000-8000-000000000002";
export const DEV_LEAD = "33333333-0000-4000-8000-000000000003";
export const BOARD_USER = "user-board-m";
export const PROJECT = "44444444-0000-4000-8000-000000000004";
export const PROJECT2 = "44444444-0000-4000-8000-000000000005";

export interface FakeComment {
  id: string;
  issueId: string;
  authorType: "user" | "agent" | "system" | null;
  authorAgentId: string | null;
  authorUserId: string | null;
  clientRequestId: string | null;
  /** A local-CLI agent's comment, posted under a user's auth: Paperclip derives the agent from its run. */
  derivedAuthorAgentId?: string | null;
  body: string;
  createdAt: string;
  deletedAt: string | null;
}
export interface FakeHold {
  id: string;
  mode: "pause" | "cancel";
  status: "active" | "released";
  reason: string;
}
export interface FakeIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  status: string;
  projectId: string;
  /** The parent issue (the company listing's `parentIds` filter). */
  parentId: string | null;
  assigneeAgentId: string | null;
  comments: FakeComment[];
  costCents: number;
  runtimeMs: number;
  runCount: number;
  unblockDescriptor: { owner: unknown; action: string } | null;
  blockedBy: { id: string; identifier: string; status: string }[];
  holds: FakeHold[];
  /** A person's comment that wakes the assignee (Paperclip's fast response): counted here. */
  wakes: number;
  /** Paperclip's own execution blocker and recovery action (full view only): the system is handling the issue. */
  executionBlocker: unknown;
  activeRecoveryAction: unknown;
  /** The work products (in the core view too): a pull request is `{ type: "pull_request", url }`. */
  workProducts: { id: string; type: string; provider: string; url: string | null; isPrimary: boolean }[];
  /** Thread interactions (the questions an agent asks M, and other kinds). */
  interactions: FakeInteraction[];
}
export interface FakeQuestion {
  id: string;
  prompt: string;
  selectionMode: "single" | "multi";
  required: boolean;
  allowOther: boolean;
  options: { id: string; label: string; description?: string; freeText?: boolean }[];
}
export interface FakeInteraction {
  id: string;
  kind: string;
  status: string;
  continuationPolicy: string;
  title: string;
  summary: string;
  payload: { version: 1; supersedeOnUserComment: boolean; questions: FakeQuestion[]; questionSet?: { schema: string; questions: Record<string, unknown>[] } };
  result: { version: 1; answers: { questionId: string; optionIds: string[]; otherText?: string }[]; summaryMarkdown: string | null } | null;
}

/** The live question (SHP-166): one single-select question, three options (the first recommended) and the custom answer. */
export const SHP166_QUESTIONS: FakeQuestion[] = [{
  id: "scope", prompt: "How should SHP-166 proceed?", selectionMode: "single", required: true, allowOther: true,
  options: [
    { id: "close", label: "Close as already done", description: "No change needed; the sentence already ends with a period." },
    { id: "heading", label: "Add a period to the \"# Shop\" heading", description: "Change the heading instead." },
    { id: "other", label: "Different change", description: "Describe the intended edit below." },
    { id: "paperclip_custom_answer", label: "Describe the intended change", freeText: true },
  ],
}];

let n = 0;
const id = (): string => {
  n++;
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
};
const j = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export class FakePaperclip {
  readonly issues = new Map<string, FakeIssue>();
  /** `company:key` -> issue id. */
  readonly keys = new Map<string, string>();
  /** Every call: method, path (no /api prefix, with the query), JSON body. */
  readonly seen: { method: string; path: string; body: unknown }[] = [];
  /** Failures to inject: the first call whose `METHOD path` matches answers `status` (0: a network error), once. */
  failOnce: { match: RegExp; status: number }[] = [];
  /** Paperclip unreachable (down): every call is a network error. */
  down = false;
  /** `after=<id>` answers that comment itself first (Paperclip 2026.1202.0), not strictly after it. */
  inclusiveAfter = false;
  /** Tree holds unknown (an older Paperclip): POST tree-holds answers 404 "Not found". */
  noHolds = false;
  /** The board key's user cannot see the company (its access was removed): GET /companies/:id answers 403, and every issue route 404 "Issue not found", as Paperclip does. */
  companyDenied = false;
  /** An older Paperclip that ignores `parentIds`: the listing answers every issue of the company. */
  ignoreParentIds = false;
  /** The redirect mode of every fetch made through fetchOf. */
  readonly redirects = new Set<string>();
  private clock = Date.parse("2026-12-04T00:00:00Z");

  addIssue(o: Partial<FakeIssue> = {}): FakeIssue {
    const i: FakeIssue = {
      id: id(), identifier: `ACM-${this.issues.size + 1}`, title: "x", description: "", status: "todo", projectId: PROJECT, parentId: null, assigneeAgentId: KITTU_AGENT, comments: [], costCents: 0, runtimeMs: 0, runCount: 0,
      unblockDescriptor: null, blockedBy: [], holds: [], wakes: 0, executionBlocker: null, activeRecoveryAction: null, workProducts: [], interactions: [], ...o,
    };
    this.issues.set(i.id, i);
    return i;
  }

  /** The issue of a job (filed with the idempotency key `kittu:<task>`). */
  byTask(task: string): FakeIssue | undefined {
    return this.issues.get(this.keys.get(`${COMPANY}:kittu:${task}`) ?? "");
  }

  private comment(i: FakeIssue, c: Partial<FakeComment>): FakeComment {
    this.clock += 1000;
    const row: FakeComment = { id: id(), issueId: i.id, authorType: "agent", authorAgentId: KITTU_AGENT, authorUserId: null, clientRequestId: null, body: "", createdAt: new Date(this.clock).toISOString(), deletedAt: null, ...c };
    i.comments.push(row);
    return row;
  }
  /** An agent's comment (the coordinator by default). */
  agentSays(i: FakeIssue, body: string, agent = KITTU_AGENT): FakeComment {
    return this.comment(i, { authorType: "agent", authorAgentId: agent, body });
  }
  /** A local-CLI agent's comment: posted under a user's auth, its agent derived from its run. */
  cliAgentSays(i: FakeIssue, body: string, agent = DEV_LEAD): FakeComment {
    return this.comment(i, { authorType: "user", authorAgentId: null, authorUserId: "local-board", derivedAuthorAgentId: agent, body });
  }
  /** A person's comment in Paperclip's UI (never a report). */
  userSays(i: FakeIssue, body: string): FakeComment {
    return this.comment(i, { authorType: "user", authorAgentId: null, authorUserId: "someone", body });
  }
  /** An agent's question interaction (SHP-166's by default), pending; its canonical form marks the first option recommended and enables the custom answer when a question allows one. */
  ask(i: FakeIssue, o: Partial<FakeInteraction> & { questions?: FakeQuestion[] } = {}): FakeInteraction {
    const questions = o.questions ?? SHP166_QUESTIONS;
    const questionSet = {
      schema: "paperclip.question_set.v1",
      questions: questions.map((q) => ({
        id: q.id, prompt: q.prompt, required: q.required, answerMode: q.selectionMode === "multi" ? "multi_select" : "single_select",
        options: q.options.filter((x) => !x.freeText).map((x, k) => ({ id: x.id, label: x.label, ...(k === 0 ? { recommended: true } : {}) })),
        ...(q.allowOther ? { customAnswer: { enabled: true, label: q.options.find((x) => x.freeText)?.label ?? "Other" } } : {}),
      })),
    };
    const x: FakeInteraction = {
      id: id(), kind: "ask_user_questions", status: "pending", continuationPolicy: "wake_assignee", title: "SHP-166: first sentence already ends with a period",
      summary: "On main, README.md's first sentence already ends with a period. There's nothing to add. What should happen?", payload: { version: 1, supersedeOnUserComment: false, questions, questionSet }, result: null, ...o,
    };
    i.interactions.push(x);
    return x;
  }
  /** The board key's comments: what Kittu posted. */
  kittuComments(i: FakeIssue): FakeComment[] {
    return i.comments.filter((c) => c.authorType === "user" && c.authorUserId === BOARD_USER);
  }

  responder = (c: Call): Response | undefined => {
    const u = new URL(c.url);
    if (u.origin !== new URL(PAPERCLIP_URL).origin || !u.pathname.startsWith("/api/")) return undefined;
    const path = u.pathname.slice(4);
    const method = c.method;
    let body: Record<string, unknown> | null = null;
    try {
      body = c.body ? (JSON.parse(c.body) as Record<string, unknown>) : null;
    } catch {
      body = null;
    }
    this.seen.push({ method, path: `${path}${u.search}`, body });
    if (this.down) throw new TypeError("fetch failed");
    const f = this.failOnce.findIndex((x) => x.match.test(`${method} ${path}`));
    if (f >= 0) {
      const { status } = this.failOnce.splice(f, 1)[0];
      if (status === 0) throw new TypeError("fetch failed");
      return j({ error: "injected" }, status);
    }
    if (c.headers.get("authorization") !== `Bearer ${PAPERCLIP_TOKEN}`) return j({ error: "Unauthorized" }, 401);
    const q = u.searchParams;
    let m: RegExpExecArray | null;

    if ((m = /^\/companies\/([^/]+)$/.exec(path)) && method === "GET") {
      if (this.companyDenied) return j({ error: "Forbidden" }, 403);
      return m[1] === COMPANY ? j({ id: COMPANY, name: "Acme", issuePrefix: "ACM" }) : j({ error: "Company not found" }, 404);
    }
    if (this.companyDenied && path.startsWith("/issues/")) return j({ error: "Issue not found" }, 404);
    if ((m = /^\/companies\/([^/]+)\/issues$/.exec(path)) && method === "GET") {
      // the listing by parent (`parentIds`, 1 to 100 UUIDs, view index or rows), the only filter the adapter uses
      const parents = (q.get("parentIds") ?? "").split(",").filter(Boolean);
      if (this.ignoreParentIds) return j([...this.issues.values()].map((x) => this.view(x)));
      if (m[1] !== COMPANY || !parents.length || parents.length > 100 || !["index", "rows"].includes(q.get("view") ?? "")) return j({ error: "Validation error" }, 400);
      return j([...this.issues.values()].filter((x) => x.parentId && parents.includes(x.parentId)).map((x) => this.view(x)));
    }
    if ((m = /^\/companies\/([^/]+)\/issues$/.exec(path)) && method === "POST") {
      if (m[1] !== COMPANY) return j({ error: "Forbidden" }, 403);
      const key = typeof body?.idempotencyKey === "string" ? body.idempotencyKey : null;
      const known = key ? this.issues.get(this.keys.get(`${m[1]}:${key}`) ?? "") : undefined;
      if (known) return j({ ...this.view(known), deduplicated: true, deduplicationReason: "idempotency_key" }, 200);
      if (!body?.title && !body?.description) return j({ error: "Provide a title or task description" }, 400);
      const i = this.addIssue({
        title: String(body?.title ?? ""), description: String(body?.description ?? ""), status: String(body?.status ?? "backlog"), projectId: String(body?.projectId ?? ""), assigneeAgentId: (body?.assigneeAgentId as string) ?? null,
      });
      if (key) this.keys.set(`${m[1]}:${key}`, i.id);
      return j(this.view(i), 201);
    }
    if ((m = /^\/issues\/([^/]+)(\/.*)?$/.exec(path))) {
      const i = this.issues.get(m[1]);
      const sub = m[2] ?? "";
      if (sub.startsWith("/tree-holds") && this.noHolds) return j({ error: "Not found" }, 404);
      if (!i) return j({ error: sub.startsWith("/tree-holds") ? "Root issue not found" : "Issue not found" }, 404);
      let s: RegExpExecArray | null;
      if (method === "GET" && sub === "") {
        // a blocker's status is the blocker issue's own when the fake has it
        const blockedBy = i.blockedBy.map((b) => { const x = this.issues.get(b.id); return x ? { ...b, identifier: x.identifier, status: x.status } : b; });
        return j(q.get("view") === "core" ? this.view(i) : { ...this.view(i), blockedBy, blocks: [], executionBlocker: i.executionBlocker, activeRecoveryAction: i.activeRecoveryAction });
      }
      if (method === "PATCH" && sub === "") {
        if (typeof body?.status === "string") i.status = body.status;
        return j(this.view(i));
      }
      if (method === "GET" && sub === "/comments") {
        const all = [...i.comments].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : 1));
        const after = q.get("after");
        let list = all;
        if (after) {
          const k = all.findIndex((x) => x.id === after);
          if (k < 0) return j([]);
          list = all.slice(this.inclusiveAfter ? k : k + 1);
        }
        if (q.get("order") !== "asc") list = [...list].reverse();
        const limit = Number(q.get("limit") ?? 0);
        return j(limit > 0 ? list.slice(0, Math.min(limit, 500)) : list);
      }
      if (method === "POST" && sub === "/comments") {
        const crid = typeof body?.clientRequestId === "string" ? body.clientRequestId : null;
        const dup = crid ? i.comments.find((x) => x.authorUserId === BOARD_USER && x.clientRequestId === crid) : undefined;
        if (dup) return j(dup, 201);
        const pause = i.holds.find((h) => h.mode === "pause" && h.status === "active");
        if (pause) return j({ error: "Task is paused. Resume it before sending a message.", details: { issueId: i.id, holdId: pause.id, rootIssueId: i.id } }, 409);
        const resume = body?.resume === true;
        const unresolved = i.blockedBy.some((b) => b.status !== "done" && b.status !== "cancelled");
        if (resume) {
          if (!["done", "cancelled", "blocked", "todo", "in_progress"].includes(i.status))
            return j({ error: "Issue is not resumable through comment follow-up intent", details: { issueId: i.id, status: i.status } }, 409);
          if (i.status === "blocked" && unresolved) return j({ error: "Issue follow-up blocked by unresolved blockers", details: { issueId: i.id } }, 409);
        }
        const row = this.comment(i, { authorType: "user", authorAgentId: null, authorUserId: BOARD_USER, clientRequestId: crid, body: String(body?.body ?? "") });
        // the explicit resume, or a person's comment on a closed or blocked issue with an assignee (the implicit reopen): to todo
        if ((resume || i.assigneeAgentId) && (["done", "cancelled"].includes(i.status) || (i.status === "blocked" && !unresolved))) i.status = "todo";
        if (i.assigneeAgentId && !["done", "cancelled", "backlog"].includes(i.status)) i.wakes++;
        return j(row, 201);
      }
      if (method === "GET" && sub === "/tree-holds") {
        const st = q.get("status");
        const mode = q.get("mode");
        return j(i.holds.filter((h) => (!st || h.status === st) && (!mode || h.mode === mode)).map((h) => ({ ...h, rootIssueId: i.id, companyId: COMPANY })));
      }
      if (method === "GET" && (s = /^\/tree-holds\/([^/]+)$/.exec(sub))) {
        const h = i.holds.find((x) => x.id === s![1]);
        return h ? j({ ...h, rootIssueId: i.id, companyId: COMPANY }) : j({ error: "Issue tree hold not found" }, 404);
      }
      if (method === "GET" && sub === "/interactions") return j(i.interactions.map((x) => ({ ...x, issueId: i.id, companyId: COMPANY, requestedResolverPolicy: "human_only", createdAt: new Date(this.clock).toISOString() })));
      if (method === "POST" && (s = /^\/interactions\/([^/]+)\/respond$/.exec(sub))) return this.respond(i, s[1], body);
      if (method === "GET" && sub === "/cost-summary") return j({ issueId: i.id, issueCount: 1, includeDescendants: true, costCents: i.costCents, inputTokens: 0, outputTokens: 0, runCount: i.runCount, runtimeMs: i.runtimeMs });
      if (method === "POST" && sub === "/tree-holds") {
        const mode = body?.mode;
        if (mode !== "pause" && mode !== "cancel") return j({ error: "Validation error" }, 400);
        const h: FakeHold = { id: id(), mode, status: "active", reason: String(body?.reason ?? "") };
        i.holds.push(h);
        if (mode === "cancel") i.status = "cancelled";
        return j({ hold: { id: h.id, mode: h.mode, status: h.status }, preview: { totals: {} } }, 201);
      }
      if (method === "POST" && (s = /^\/tree-holds\/([^/]+)\/release$/.exec(sub))) {
        const h = i.holds.find((x) => x.id === s![1]);
        if (!h) return j({ error: "Hold not found" }, 404);
        h.status = "released";
        return j({ ...h });
      }
    }
    return j({ error: `unhandled ${method} ${path}` }, 404);
  };

  private respond(i: FakeIssue, interactionId: string, body: Record<string, unknown> | null): Response {
    const x = i.interactions.find((y) => y.id === interactionId);
    if (!x) return j({ error: "Interaction not found", details: { code: "interaction_not_found" } }, 404);
    if (x.kind !== "ask_user_questions") return j({ error: "Only ask_user_questions interactions can be answered" }, 422);
    if (x.status !== "pending") return j({ error: "Interaction has already been resolved", details: { code: "interaction_already_resolved" } }, 409);
    if (["done", "cancelled"].includes(i.status)) return j({ error: "Interaction is no longer actionable because the issue is closed" }, 409);
    const raw = Array.isArray(body?.answers) ? (body.answers as { questionId: string; optionIds: string[]; otherText?: string | null }[]) : null;
    if (!raw) return j({ error: "Validation error" }, 400);
    const bad = (m: string) => j({ error: m, details: { code: "invalid_question_response" } }, 422);
    const answers: { questionId: string; optionIds: string[]; otherText?: string }[] = [];
    for (const a of raw) {
      const q = x.payload.questions.find((y) => y.id === a.questionId);
      if (!q) return bad(`Unknown questionId: ${a.questionId}`);
      const ids = [...new Set(a.optionIds)];
      if (ids.some((o) => !q.options.some((y) => y.id === o))) return bad(`Unknown optionId for question ${q.id}`);
      if (q.selectionMode === "single" && ids.length > 1) return bad(`Question ${q.id} only allows one answer`);
      const text = (a.otherText ?? "").trim();
      const free = q.options.find((y) => y.freeText)?.id;
      const real = ids.filter((o) => o !== free);
      if (text && !q.allowOther && !free) return bad("custom answers are not enabled for this question");
      if (text && real.length && q.selectionMode === "single") return bad("single-select answers cannot select an option and a custom answer");
      answers.push({ questionId: q.id, optionIds: ids, ...(text ? { otherText: text } : {}) });
    }
    for (const q of x.payload.questions) {
      const a = answers.find((y) => y.questionId === q.id);
      if (q.required && (!a || (!a.optionIds.length && !a.otherText))) return bad(`Question ${q.id} requires an answer`);
    }
    x.status = "answered";
    x.result = { version: 1, answers, summaryMarkdown: typeof body?.summaryMarkdown === "string" ? body.summaryMarkdown : null };
    if (x.continuationPolicy === "wake_assignee" && i.assigneeAgentId) i.wakes++;
    return j({ ...x, issueId: i.id, companyId: COMPANY });
  }

  private view(i: FakeIssue): Record<string, unknown> {
    return {
      id: i.id, companyId: COMPANY, identifier: i.identifier, title: i.title, description: i.description, status: i.status, projectId: i.projectId, parentId: i.parentId, assigneeAgentId: i.assigneeAgentId, unblockDescriptor: i.unblockDescriptor,
      workProducts: i.workProducts.map((w) => ({ ...w, companyId: COMPANY, issueId: i.id, status: "active" })),
    };
  }
}

/** The fake as a fetch of its own (no global mock). */
export const fetchOf = (fake: FakePaperclip): typeof fetch =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    fake.redirects.add(init?.redirect ?? "follow");
    const req = new Request(input, init);
    const c: Call = { url: req.url, method: req.method, headers: req.headers, body: await req.text() };
    return fake.responder(c) ?? new Response("unmocked", { status: 599 });
  }) as typeof fetch;
