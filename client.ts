// The Paperclip REST client of the paperclip adapter (Kittu's docs/edge-coordinator-design.md 4.5, phase 4): a job is an issue in the route's Paperclip project of the configured company, assigned to the
// coordinator agent (PAPERCLIP_ASSIGNEE_AGENT_ID). REST under /api with a board API key as the Bearer token. The calls: issue create (with an idempotency key), issue read, comments after a cursor,
// the issue tree's cost summary, a comment post (with a client request id), the active pause holds, a tree hold (pause or cancel), a hold read and its release, the status set to cancelled, an
// issue's question interactions (`ask_user_questions`) and an answer to one, and the company (the token check, and the proof a missing issue is gone), and an issue's newest agent comment (where a blocked job's child waits on M). It never deletes, never writes an agent, a project, a secret or a key, and the only status it writes is `cancelled`. The token goes
// only as the Authorization header to PAPERCLIP_URL (https, no redirect followed); it is never logged and never in an error (a RunnerError carries only a status). Untrusted text in is returned as
// data; the translator (translate.ts) and the hub decide what it means. Runtime-free (fetch only).
// Paperclip can be unreachable (Paperclip or the network down): then every call waits out its timeout. After a network failure the client fails every call fast for BREAK_MS, so one tick's other jobs do not each wait 15 s (the
// hub counts a connector that has not synced for 150 s as offline).
import { PAGE, type Ask, type AskAnswer, type AskQuestion } from "./translate.ts";

/** A setting that is set and is not a template placeholder. */
const ok = (v: unknown): v is string => typeof v === "string" && v !== "" && !v.startsWith("REPLACE");
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A task id the hub made (`sv-12`): the only value that goes into an idempotency key. The title carries no task id (the owner's rule: no `[sv-N]` prefix on a runner's issue). */
export const TASK = /^sv-[0-9]{1,9}$/;
const TIMEOUT_MS = 15_000;
export const BREAK_MS = 20_000;

/** A failed call. `retryable`: a network error, 5xx, 429 or 401 (the command is tried again); `auth`: the token was refused (401). */
export class RunnerError extends Error {
  readonly retryable: boolean;
  readonly auth: boolean;
  readonly status: number;
  constructor(status: number, retryable: boolean, auth = status === 401) {
    super("runner");
    this.status = status;
    this.retryable = retryable;
    this.auth = auth;
  }
}

export interface PaperclipConfig {
  url: string;
  token: string;
  company: string;
  assignee: string;
}

/** The adapter's settings from the machine's env file (env.tpl), or null when one is missing (a placeholder counts as missing). The project is per route. */
export function paperclipConfig(env: Record<string, string | undefined>): PaperclipConfig | null {
  const { PAPERCLIP_URL: url, PAPERCLIP_TOKEN: token, PAPERCLIP_COMPANY_ID: company, PAPERCLIP_ASSIGNEE_AGENT_ID: assignee } = env;
  if (!ok(url) || !ok(token) || !ok(company) || !ok(assignee) || !/^https:\/\/[^\s/]+\/?$/.test(url) || !UUID.test(company) || !UUID.test(assignee)) return null;
  return { url: url.replace(/\/+$/, ""), token, company, assignee };
}

type Json = Record<string, unknown>;
export const obj = (v: unknown): Json => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {});
export const str = (v: unknown): string => (typeof v === "string" ? v : "");
const uuid = (v: unknown): string => {
  if (typeof v !== "string" || !UUID.test(v)) throw new RunnerError(502, false); // an id from Paperclip reaches a path only as a UUID
  return v;
};
/** Paperclip's 404 for an issue that does not exist (or is not visible): `{"error":"Issue not found"}`. Any other 404 (a route an older Paperclip lacks, a proxy) is not proof the issue is gone. */
export const issueGone = (r: { status: number; json: unknown }): boolean => r.status === 404 && /^issue not found\b/i.test(str(obj(r.json).error));

export interface Issue {
  id: string;
  key: string;
  status: string;
  url: string;
  /** The issue waits on other agents (an open blocker issue, an unblock owner that is an agent) or on Paperclip itself (an execution blocker, a recovery action), as far as the read tells: those
   * are in the full view only. */
  agentBlocked: boolean;
  /** The URLs of its pull request work products (the core view has them). */
  prs: string[];
  /** The ids of its open blocker issues (the full view only; [] in the core view). */
  blockers: string[];
}
export interface Comment {
  id: string;
  agent: boolean;
  clientRequestId: string;
  body: string;
}

/** A UUID v5 (RFC 9562) of `name` in Kittu's namespace: the comment's clientRequestId for a say key, the same on every attempt. WebCrypto SHA-1. */
const NS = "8d1f6c2e-5b7a-4c3e-9f10-6b6974747521";
export async function uuidv5(name: string, ns = NS): Promise<string> {
  const nsBytes = new Uint8Array(ns.replace(/-/g, "").match(/../g)!.map((h) => parseInt(h, 16)));
  const data = new Uint8Array([...nsBytes, ...new TextEncoder().encode(name)]);
  const h = new Uint8Array(await crypto.subtle.digest("SHA-1", data)).slice(0, 16);
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A comment refused because the tree is paused (409 "Task is paused"): the hold Paperclip names. */
export interface Paused {
  paused: string;
  root: string;
}

export class PaperclipClient {
  readonly c: PaperclipConfig;
  private fetchFn: typeof fetch | undefined;
  private now: () => number;
  /** Until when every call fails fast (a network failure was seen). */
  private brokenUntil = -Infinity;

  constructor(c: PaperclipConfig, fetchFn?: typeof fetch, now: () => number = Date.now) {
    this.c = c;
    this.fetchFn = fetchFn;
    this.now = now;
  }

  /** One API call. A network error, 5xx, 429 and 401 are retryable (an outage is not a failure of the task); the other statuses are returned. A redirect is a network error. */
  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    if (this.now() < this.brokenUntil) throw new RunnerError(0, true); // unreachable a moment ago: not tried again yet
    let res: Response;
    try {
      res = await (this.fetchFn ?? fetch)(`${this.c.url}/api${path}`, {
        method,
        headers: { authorization: `Bearer ${this.c.token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      this.brokenUntil = this.now() + BREAK_MS;
      throw new RunnerError(0, true);
    }
    const json = await res.json().catch(() => null);
    if (res.status === 401 || res.status === 429 || res.status >= 500) throw new RunnerError(res.status, true);
    return { status: res.status, json };
  }

  /** A call whose 2xx answer is wanted; any other status throws, non-retryable. */
  private async need(method: string, path: string, body?: unknown): Promise<unknown> {
    const r = await this.call(method, path, body);
    if (r.status < 200 || r.status >= 300) throw new RunnerError(r.status, false);
    return r.json;
  }

  /** The issue's page in Paperclip's UI: /<company prefix>/issues/<identifier>. */
  private page(key: string): string {
    const prefix = /^([A-Za-z][A-Za-z0-9]*)-[0-9]+$/.exec(key)?.[1];
    return prefix ? `${this.c.url}/${prefix}/issues/${key}` : this.c.url;
  }

  private issue(j: unknown): Issue {
    const i = obj(j);
    const key = str(i.identifier);
    const status = str(i.status) || "todo";
    const owner = obj(obj(i.unblockDescriptor).owner);
    const blockers = Array.isArray(i.blockedBy) ? i.blockedBy.map(obj) : [];
    const system = (v: unknown): boolean => typeof v === "object" && v !== null; // Paperclip's own execution blocker or recovery action: the system is on it, not a person
    const open = blockers.filter((b) => !["done", "cancelled"].includes(str(b.status)));
    const agentBlocked = UUID.test(str(owner.agentId)) || open.length > 0 || system(i.executionBlocker) || system(i.activeRecoveryAction);
    const prs = (Array.isArray(i.workProducts) ? i.workProducts.map(obj) : []).filter((w) => str(w.type) === "pull_request" && str(w.url)).map((w) => str(w.url));
    return { id: uuid(i.id), key, status, url: this.page(key), agentBlocked, prs, blockers: open.map((b) => str(b.id)).filter((x) => UUID.test(x)) };
  }

  /** File the job's issue: the job id is the idempotency key (`kittu:<job>`), so a repeat within Paperclip's retention (7 days) answers the same issue (200, `deduplicated`). Assigning it to the
   * coordinator agent wakes it. */
  async open(x: { task: string; project: string; title: string; description: string }): Promise<Issue> {
    if (!TASK.test(x.task) || !UUID.test(x.project)) throw new RunnerError(400, false);
    const j = await this.need("POST", `/companies/${this.c.company}/issues`, {
      title: x.title.replace(/\s+/g, " ").trim().slice(0, 200),
      description: x.description.slice(0, 40_000),
      projectId: x.project,
      assigneeAgentId: this.c.assignee,
      status: "todo",
      idempotencyKey: `kittu:${x.task}`,
    });
    return this.issue(j);
  }

  /** The issue (its core view, or the full one with its blockers when `full`); null = gone (404 "Issue not found"). */
  async get(id: string, full = false): Promise<Issue | null> {
    const r = await this.call("GET", `/issues/${uuid(id)}${full ? "" : "?view=core"}`);
    if (issueGone(r)) return null;
    if (r.status === 404) throw new RunnerError(404, true); // not the issue's own 404: not proof it is gone
    if (r.status < 200 || r.status >= 300) throw new RunnerError(r.status, false);
    return this.issue(r.json);
  }

  /** The comments after `after` (a comment id; null: from the first), oldest first, at most PAGE; the server may include `after` itself as the first row (2026.1202.0 does), the caller drops it. */
  async comments(id: string, after: string | null): Promise<Comment[]> {
    return this.commentList(await this.need("GET", `/issues/${uuid(id)}/comments?order=asc&limit=${PAGE}${after ? `&after=${uuid(after)}` : ""}`));
  }

  /** The issue's newest agent comment among its last few, or null. */
  async latest(id: string): Promise<Comment | null> {
    const list = this.commentList(await this.need("GET", `/issues/${uuid(id)}/comments?order=desc&limit=5`));
    return list.find((c) => c.agent && c.body.trim()) ?? null;
  }

  /** Whether a comment with this clientRequestId is among the issue's last 20 (a retried say looking for where its first attempt landed). An issue Paperclip no longer shows (any non-retryable
   * answer) has none; a retryable failure throws, so the say is tried again rather than posted elsewhere. */
  async said(id: string, clientRequestId: string): Promise<boolean> {
    try {
      return this.commentList(await this.need("GET", `/issues/${uuid(id)}/comments?order=desc&limit=20`)).some((c) => c.clientRequestId === clientRequestId);
    } catch (e) {
      if (e instanceof RunnerError && !e.retryable) return false;
      throw e;
    }
  }

  private commentList(list: unknown): Comment[] {
    return (Array.isArray(list) ? list : Array.isArray(obj(list).comments) ? (obj(list).comments as unknown[]) : []).map(obj).filter((c) => UUID.test(str(c.id))).map((c) => ({
      id: str(c.id),
      // an agent's comment; a row from before author types has only its agent id; a local-CLI agent posts under a user, its agent derived from its run. A deleted comment's body is not text
      // anyone said now
      agent: !c.deletedAt && (str(c.authorType) === "agent" || UUID.test(str(c.derivedAuthorAgentId)) || (!str(c.authorType) && UUID.test(str(c.authorAgentId)))),
      clientRequestId: str(c.clientRequestId),
      body: str(c.body),
    }));
  }

  /** The identifiers of the issue's descendants (children, then theirs: at most 3 levels and `max` issues), as Paperclip lists them by parent (`parentIds`, 100 a call). Throws on a failed call. */
  async descendants(root: string, max = 200): Promise<string[]> {
    const out: string[] = [];
    let level = [uuid(root)];
    for (let depth = 0; depth < 3 && level.length && out.length < max; depth++) {
      const next: string[] = [];
      for (let k = 0; k < level.length && out.length < max; k += 100) {
        const rows = await this.need("GET", `/companies/${this.c.company}/issues?view=index&limit=${max}&parentIds=${level.slice(k, k + 100).join(",")}`);
        const asked = level.slice(k, k + 100);
        // only rows of the parents asked for: a Paperclip that ignores `parentIds` answers the whole company
        for (const r of (Array.isArray(rows) ? rows : []).map(obj).filter((r) => asked.includes(str(r.parentId)))) {
          if (UUID.test(str(r.id)) && out.length < max) next.push(str(r.id));
          if (str(r.identifier) && out.length < max) out.push(str(r.identifier));
        }
      }
      level = next;
    }
    return out;
  }

  /** The issue tree's cost (cents; 0 under a subscription) and run time (ms, children included: it grows while any run of the tree runs). */
  async cost(id: string): Promise<{ cents: number; runtimeMs: number; runs: number }> {
    const s = obj(await this.need("GET", `/issues/${uuid(id)}/cost-summary`));
    const n = (v: unknown): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
    return { cents: n(s.costCents), runtimeMs: n(s.runtimeMs), runs: n(s.runCount) };
  }

  /** A comment as the board key's user. `clientRequestId` makes a repeat answer the first comment (before any other check). A person's comment wakes the assignee, and reopens a done, cancelled or
   * blocked issue (with no open blocker) by itself; `resume` asks for that explicitly, and Paperclip takes it only on a resume-capable status: refused (409), the comment is sent once more without
   * it. A paused tree refuses the comment: the hold it names. */
  async say(id: string, body: string, clientRequestId: string, resume: boolean): Promise<"ok" | "gone" | Paused> {
    let r = await this.call("POST", `/issues/${uuid(id)}/comments`, { body, clientRequestId, ...(resume ? { resume: true } : {}) });
    const why = (): string => str(obj(r.json).error);
    if (resume && r.status === 409 && /not resumable|unresolved blockers|restore flow/i.test(why())) r = await this.call("POST", `/issues/${uuid(id)}/comments`, { body, clientRequestId });
    if (issueGone(r)) return "gone";
    if (r.status === 404) throw new RunnerError(404, true);
    if (r.status === 409 && /^task is paused\b/i.test(why())) {
      const d = obj(obj(r.json).details);
      if (UUID.test(str(d.holdId))) return { paused: str(d.holdId), root: UUID.test(str(d.rootIssueId)) ? str(d.rootIssueId) : id };
    }
    if (r.status < 200 || r.status >= 300) throw new RunnerError(r.status, false);
    return "ok";
  }

  /** The active pause holds rooted at the issue (ids, oldest first). An older Paperclip without tree holds answers none. */
  async pauses(id: string): Promise<string[]> {
    const r = await this.call("GET", `/issues/${uuid(id)}/tree-holds?status=active&mode=pause`);
    if (r.status < 200 || r.status >= 300) return [];
    return (Array.isArray(r.json) ? r.json.map(obj) : []).filter((h) => str(h.status) === "active" && str(h.mode) === "pause" && UUID.test(str(h.id))).map((h) => str(h.id));
  }

  /** A hold's reason ("" when it cannot be read). */
  async holdReason(root: string, hold: string): Promise<string> {
    const r = await this.call("GET", `/issues/${uuid(root)}/tree-holds/${uuid(hold)}`);
    return r.status >= 200 && r.status < 300 ? str(obj(r.json).reason) : "";
  }

  /** A tree hold on the issue (`pause`: its runs and its children's are stopped, comments wait for the release; `cancel`: the tree's runs are stopped and its statuses set cancelled). The hold's
   * id; null = the issue is gone. A refusal (an older Paperclip without tree holds: 404 not the issue's, 400, 422) throws non-retryable. */
  async hold(id: string, mode: "pause" | "cancel", reason: string): Promise<string | null> {
    const r = await this.call("POST", `/issues/${uuid(id)}/tree-holds`, { mode, reason });
    if (issueGone(r) || (r.status === 404 && /^root issue not found\b/i.test(str(obj(r.json).error)))) return null;
    if (r.status < 200 || r.status >= 300) throw new RunnerError(r.status, false);
    const j = obj(r.json);
    return str(obj(j.hold).id) || str(j.id) || "";
  }

  /** Release a pause hold (`id`: the hold's root issue). One already released or gone is not an error. */
  async release(id: string, hold: string): Promise<void> {
    if (!UUID.test(hold)) return;
    const r = await this.call("POST", `/issues/${uuid(id)}/tree-holds/${hold}/release`, { reason: "Kittu: the cost cap was raised" });
    if (r.status !== 404 && r.status !== 409 && r.status !== 422 && (r.status < 200 || r.status >= 300)) throw new RunnerError(r.status, false);
  }

  /** The issue's status set to cancelled (the fallback when a tree hold is refused). A gone issue is not an error. */
  async cancel(id: string): Promise<void> {
    const r = await this.call("PATCH", `/issues/${uuid(id)}`, { status: "cancelled" });
    if (issueGone(r)) return;
    if (r.status < 200 || r.status >= 300) throw new RunnerError(r.status, r.status === 404);
  }

  /** The issue's question interactions (`ask_user_questions`, any status; the other kinds are left out), in Paperclip's order; null when this Paperclip has no interactions route (a 404 not the
   * issue's). The options are the storage form's (`payload.questions`: their ids are what an answer names), the recommended mark from the canonical form (`payload.questionSet`). */
  async asks(id: string): Promise<Ask[] | null> {
    const r = await this.call("GET", `/issues/${uuid(id)}/interactions`);
    if (r.status === 404 && !issueGone(r)) return null;
    if (r.status < 200 || r.status >= 300) throw new RunnerError(r.status, r.status === 404);
    const list = Array.isArray(r.json) ? r.json : Array.isArray(obj(r.json).interactions) ? (obj(r.json).interactions as unknown[]) : [];
    return list.map(obj).filter((x) => str(x.kind) === "ask_user_questions" && UUID.test(str(x.id))).map((x) => {
      const payload = obj(x.payload);
      const set = Array.isArray(obj(payload.questionSet).questions) ? (obj(payload.questionSet).questions as unknown[]).map(obj) : [];
      const questions = (Array.isArray(payload.questions) ? payload.questions.map(obj) : []).filter((q) => str(q.id)).map((q): AskQuestion => {
        const canon = set.find((c) => str(c.id) === str(q.id)) ?? {};
        const recommended = new Set((Array.isArray(canon.options) ? canon.options.map(obj) : []).filter((o) => o.recommended === true).map((o) => str(o.id)));
        const options = (Array.isArray(q.options) ? q.options.map(obj) : []).filter((o) => str(o.id)).map((o) => ({ id: str(o.id), label: str(o.label), description: str(o.description), recommended: recommended.has(str(o.id)), freeText: o.freeText === true }));
        const free = options.find((o) => o.freeText);
        // a written answer: the free-text option's id with otherText (the server drops that id before it checks the canonical form); with no such option, an empty optionIds
        const custom = free ? free.id : q.allowOther === true || obj(canon.customAnswer).enabled === true || str(canon.answerMode) === "text" ? "" : null;
        return { id: str(q.id), prompt: str(q.prompt), multi: str(q.selectionMode) === "multi", required: q.required !== false, options, custom, customLabel: free?.label ?? str(obj(canon.customAnswer).label) };
      });
      const result = obj(x.result);
      const answers = Array.isArray(result.answers)
        ? result.answers.map(obj).map((a): AskAnswer => ({ questionId: str(a.questionId), optionIds: Array.isArray(a.optionIds) ? a.optionIds.map(String) : [], ...(str(a.otherText) ? { otherText: str(a.otherText) } : {}) }))
        : null;
      return { id: str(x.id), status: str(x.status), title: str(x.title), summary: str(x.summary), questions, answers, summaryMarkdown: typeof result.summaryMarkdown === "string" ? result.summaryMarkdown : null };
    });
  }

  /** Answer a question interaction (as the board key's user). `refused`: Paperclip would not take it (404 interaction or issue not found, 409 already resolved, superseded or the issue
   * closed, 400/422 an answer it does not accept, 403 an interaction addressed to someone else or a chat another user owns); the caller posts a comment instead. */
  async respond(id: string, interaction: string, answers: AskAnswer[], summaryMarkdown: string): Promise<"ok" | "refused"> {
    const r = await this.call("POST", `/issues/${uuid(id)}/interactions/${uuid(interaction)}/respond`, { answers, summaryMarkdown: summaryMarkdown.slice(0, 20_000) });
    if (r.status >= 200 && r.status < 300) return "ok";
    if ([400, 403, 404, 409, 422].includes(r.status)) return "refused"; // 403: the interaction is addressed to another person, or a chat another user owns
    throw new RunnerError(r.status, false);
  }

  /** The token check: the configured company, read. A 403 or 404 there is the board key's access to the company gone: an auth problem (every issue then reads as missing). */
  async check(): Promise<void> {
    const r = await this.call("GET", `/companies/${this.c.company}`);
    if (r.status === 403 || r.status === 404) throw new RunnerError(r.status, true, true);
    if (r.status < 200 || r.status >= 300) throw new RunnerError(r.status, false);
  }
}
