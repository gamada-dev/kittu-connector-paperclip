// The paperclip adapter (Kittu's docs/edge-coordinator-design.md 4.5, phase 4; section 15 "Phase 4 as built"): a job is an issue in the route's Paperclip project, assigned to the coordinator agent, which
// routes it to the right agent. Paperclip's agents keep their own instructions, so a job is read by its issue's status (translate.ts statusReports): in_review is a review gate, blocked on a person a
// question, done the result, cancelled by M `gone`; the agents' comments give the text and the PR link; Kittu's own comments (its says) are never read as an agent's. An agent's question raised as a
// thread interaction (`ask_user_questions`, pending; Paperclip parks the issue in_review or blocked meanwhile) is the question instead, once, with its options numbered; M's reply answers it
// (POST .../interactions/:id/respond), falling back to the comment when Paperclip no longer takes it. What it remembers of a job is
// its `state`, kept by the hub: the issue, its key, the comment cursor, the status last read or written, the cost and run time read, the newest agent comment, the PR reported, the says' request
// ids, a pause hold, the pending question interaction, and the stall clock. It follows Paperclip's comment rules (routes/issues.js): `resume` only on a resume-capable status, no comment on a done or cancelled issue that should
// stay so (a person's comment reopens it), and its own pause released before it speaks. Paperclip can be down, or the machine an agent runs on offline, so a quiet or unreachable runner is a stalled state the task waits in, never a failure. Nothing here logs a comment, a token or a body.
import { AdapterError, type AdapterModule, type Envelope, type Health, type ReportBody, type RunnerAdapter, type Say } from "./contract.ts";
import { PaperclipClient, paperclipConfig, RunnerError, uuidv5, UUID, type Comment } from "./client.ts";
import { askAnswers, askText, chatter, CHECK_MS, COST_EVERY, GONE_CONFIRM_MS, neutralise, PAGE, PAGES, PARKED, POLL_MS, prUrlOf, QUESTION_FRAME, REPLY_SOURCES, RESUMABLE, sameAnswers, sayText, SLOW_AFTER_MS, SLOW_POLL_MS, STALL_MS, statusReports, type Ask } from "./translate.ts";

export interface PaperclipState {
  issue: string;
  key: string;
  /** The last comment read (Paperclip pages comments after a comment id). */
  cursor: string | null;
  /** The status last read, or the one Kittu wrote (`cancelled`): a status Kittu wrote never reads as the agents'. */
  status: string | null;
  costCents: number;
  /** The issue tree's run time last read: when it grows, the tree's agents are working. */
  runtimeMs: number;
  /** Reads since the cost was last read. */
  reads: number;
  /** When the issue last showed work (an agent's comment, a status move, run time), or the job was opened or said to: the stall clock. */
  lastAt: number;
  /** When the stalled-runner report was made (null: not stalled). The next sign of work reports `working` again. */
  stalledAt: number | null;
  /** When the job parked (a gate, a question, done; or halted): read every SLOW_POLL_MS once parked SLOW_AFTER_MS. A say clears it. */
  parkedAt: number | null;
  /** When a read first found the issue missing (404 "Issue not found"); cleared by a read that finds it. */
  missingAt?: number;
  /** The newest agent comment (text for a gate or a result when the status moves without a new comment), at most NOTE_MAX. */
  note: string;
  /** The text of a gate or a result: the newest agent comment since Kittu last spoke that is not a status note ("Marking done."), at most NOTE_MAX. */
  result: string;
  /** A blocked issue waits on other agents or on Paperclip itself (from the last full read; the core view does not tell). */
  agentBlocked: boolean;
  /** The PR URL reported last, and every one reported (each is reported once). */
  pr: string | null;
  prs: string[];
  /** The clientRequestIds of the last says (Kittu's own comments, never read as an agent's). */
  said: string[];
  /** The pause hold made over the cost cap, released by the next say. */
  hold: string | null;
  /** Kittu halted the issue: `cancel` (its cancelled is Kittu's, not M's) or `over-cap` (paused). */
  halted: "cancel" | "over-cap" | null;
  /** The pending question interaction M's next reply answers (set by a read that finds it pending, cleared by a say or by a read that finds it no longer pending). */
  ask: string | null;
  /** The question interaction last reported (each is reported once). */
  asked: string | null;
  /** A question interaction M already replied to by a comment (a say that could not answer it): Paperclip keeps it pending (a comment does not supersede it), so it no longer keeps the
   * status's gate out. */
  askedOver: string | null;
  /** The question interaction a say of Kittu's is known to have answered: a later say is never taken for that answer's retry. */
  answered: string | null;
}

/** The statuses Paperclip parks an issue in while a question interaction waits (in_review: "governed response waiting"): the issue's interactions are read there. */
const ASK_STATUSES = new Set(["in_review", "blocked"]);

const NOTE_MAX = 4000;
const SAID_MAX = 20;
const PRS_MAX = 10;
const STALL_LINE = "blocked Paperclip has not worked on this issue for 2 hours: Paperclip may be down, or the agent's machine may be offline. It goes on by itself when the agents are back.";

const stateOf = (j: Envelope): PaperclipState | null => {
  const s = j.state as Partial<PaperclipState> | null;
  if (!s || typeof s.issue !== "string" || !UUID.test(s.issue)) return null;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    issue: s.issue, key: String(s.key ?? ""), cursor: typeof s.cursor === "string" && UUID.test(s.cursor) ? s.cursor : null, status: typeof s.status === "string" ? s.status : null,
    costCents: num(s.costCents), runtimeMs: num(s.runtimeMs), reads: num(s.reads), lastAt: num(s.lastAt), stalledAt: typeof s.stalledAt === "number" ? s.stalledAt : null,
    parkedAt: typeof s.parkedAt === "number" ? s.parkedAt : null, ...(typeof s.missingAt === "number" ? { missingAt: s.missingAt } : {}), note: typeof s.note === "string" ? s.note.slice(0, NOTE_MAX) : "",
    result: typeof s.result === "string" ? s.result.slice(0, NOTE_MAX) : "", agentBlocked: s.agentBlocked === true,
    pr: typeof s.pr === "string" ? s.pr : null, prs: [...new Set([...(Array.isArray(s.prs) ? s.prs.map(String) : []), ...(typeof s.pr === "string" ? [s.pr] : [])])].slice(-PRS_MAX), said: Array.isArray(s.said) ? s.said.map(String).slice(-SAID_MAX) : [], hold: typeof s.hold === "string" ? s.hold : null,
    halted: s.halted === "cancel" || s.halted === "over-cap" ? s.halted : null,
    ask: typeof s.ask === "string" && UUID.test(s.ask) ? s.ask : null, asked: typeof s.asked === "string" && UUID.test(s.asked) ? s.asked : null,
    askedOver: typeof s.askedOver === "string" && UUID.test(s.askedOver) ? s.askedOver : null, answered: typeof s.answered === "string" && UUID.test(s.answered) ? s.answered : null,
  };
};

/** A RunnerError as the runner contract's error: `auth` (the token was refused) or the HTTP status, retryable as the client said. */
const asAdapterError = (e: unknown): AdapterError => (e instanceof RunnerError ? new AdapterError(e.auth ? "auth" : e.status ? `http-${e.status}` : "network", e.retryable) : e instanceof AdapterError ? e : new AdapterError("internal", true));

/** The task's state after these reports, as far as they tell: parked (waiting, a gate, blocked, done), working, or unknown (no state line). */
const parkedBy = (reports: ReportBody[]): boolean | undefined => {
  const last = [...reports].reverse().find((r) => r.kind === "state");
  return last && last.kind === "state" ? /^(waiting|review|blocked|done)\b/.test(last.line) : undefined;
};

export class PaperclipAdapter implements RunnerAdapter {
  readonly kind = "paperclip";
  private c: PaperclipClient;
  private now: () => number;
  /** When the token was last known good (a call answered); null until the first job call. The hourly check runs only once a job was seen. */
  private checkedAt: number | null = null;
  private failing: { since: number; auth: boolean } | null = null;

  constructor(c: PaperclipClient, now: () => number = Date.now) {
    this.c = c;
    this.now = now;
  }

  private ok(): void {
    this.failing = null;
    this.checkedAt = this.now();
  }
  private failed(e: unknown): void {
    const auth = e instanceof RunnerError && e.auth;
    this.failing = { since: this.failing?.since ?? this.now(), auth: auth || (this.failing?.auth ?? false) };
    this.checkedAt ??= this.now();
  }

  /** Every call of a command: a failure is counted for health() when it is retryable (a refusal of one command is that command's error, not an outage). */
  private async cmd<T>(f: () => Promise<T>): Promise<T> {
    try {
      const out = await f();
      this.ok();
      return out;
    } catch (e) {
      if (!(e instanceof RunnerError) || e.retryable) this.failed(e);
      throw asAdapterError(e);
    }
  }

  private project(j: Envelope): string {
    const p = j.target.project ?? "";
    if (!UUID.test(p)) throw new AdapterError("bad-target", false); // checkTarget checked the route's pairs; checked again before a call
    return p;
  }

  /** File the job's issue, or keep the one its state names when Paperclip still has it (the idempotency key lasts 7 days; the state's issue does not expire). */
  async open(j: Envelope): Promise<{ ref: string; url?: string; state: PaperclipState }> {
    const project = this.project(j);
    const prev = stateOf(j);
    return this.cmd(async () => {
      const known = prev ? await this.c.get(prev.issue) : null;
      if (prev && known) return { ref: known.key || prev.key, url: known.url, state: { ...prev, key: known.key || prev.key, lastAt: this.now() } };
      const text = j.kind === "question" ? `${QUESTION_FRAME}\n\n${j.text}` : j.text;
      const description = `${neutralise(text)}${j.tail.length ? `\n\n${j.tail.map(neutralise).join("\n")}` : ""}`;
      const i = await this.c.open({ task: j.job, project, title: neutralise(j.title), description });
      const state: PaperclipState = { issue: i.id, key: i.key, cursor: null, status: i.status, costCents: 0, runtimeMs: 0, reads: 0, lastAt: this.now(), stalledAt: null, parkedAt: null, note: "", result: "", agentBlocked: false, pr: null, prs: [], said: [], hold: null, halted: null, ask: null, asked: null, askedOver: null, answered: null };
      return { ref: i.key || i.id, url: i.url, state };
    });
  }

  /** One comment with the say's sections; its clientRequestId is the say key's UUID v5, so a repeat answers the first comment. Kittu's pause hold (over the cost cap) is released first: Paperclip
   * refuses a board comment on a paused tree; a pause it still names is released too when it is Kittu's (a retried stop), never when M made it (`paused`). `resume` only on a status Paperclip takes
   * it on (a person's comment wakes the assignee anyway, and reopens a done or blocked issue for a follow-up round). A merge notice is not posted to a done or cancelled issue: it would reopen it and
   * wake the agent for nothing. A say ends Kittu's halt (the issue runs again). While a question interaction waits (`ask`), M's reply (a say of reply sections only: REPLY_SOURCES) answers it instead
   * (`respond`: an option by its number, id or label, else the written answer); one Paperclip no longer takes (answered elsewhere, superseded, the issue closed) or a reply that fits none of its
   * answers goes as the comment. A retried say finds its own answer saved and posts nothing more. */
  async say(j: Envelope, s: Say): Promise<{ state: PaperclipState }> {
    const st = stateOf(j);
    if (!st) throw new AdapterError("no-issue", false);
    const text = sayText(s.sections);
    if (!text) throw new AdapterError("empty-say", false);
    const merged = s.sections.some((x) => x.source === "merged");
    const crid = await uuidv5(`kittu:${j.job}:${s.key}`);
    const resume = !merged && RESUMABLE.has(st.status ?? "");
    const labelled = s.sections.filter((x) => sayText([x]));
    // the interaction to answer: the pending one; else the one last reported, unless a say is known to have answered it (an answer applied whose reply was lost, then a read saw it answered)
    const target = st.ask ?? (st.asked && st.asked !== st.answered ? st.asked : null);
    const reply = target && labelled.every((x) => REPLY_SOURCES.has(x.source)) ? labelled.map((x) => x.text.trim()).filter(Boolean).join("\n\n") : "";
    const out = await this.cmd(async (): Promise<"ok" | "gone" | "skip" | "paused" | "answered"> => {
      if (merged) {
        const i = await this.c.get(st.issue);
        if (i === null) return "gone";
        if (i.status === "done" || i.status === "cancelled") return "skip";
      }
      if (st.hold) await this.c.release(st.issue, st.hold);
      if (target && reply && (await this.answer(st.issue, target, reply, text))) return "answered";
      let r = await this.c.say(st.issue, text, crid, resume);
      if (typeof r === "object") {
        if (!/\bkittu\b/i.test(await this.c.holdReason(r.root, r.paused))) return "paused";
        await this.c.release(r.root, r.paused);
        r = await this.c.say(st.issue, text, crid, resume);
        if (typeof r === "object") throw new RunnerError(409, true); // another pause still: tried again later
      }
      return r;
    });
    if (out === "skip") return { state: st };
    if (out === "paused") throw new AdapterError("paused", false);
    // a merge notice goes to a job nobody reads any more (its task is over), so no read reports `gone`: a gone issue is final for it. Any other say waits for the read's `gone`
    if (out === "gone") throw new AdapterError(merged ? "gone" : "http-404", !merged);
    const said = out === "answered" ? st.said : [...st.said.filter((x) => x !== crid), crid].slice(-SAID_MAX);
    const asks = out === "answered" ? { answered: target, askedOver: st.askedOver } : { answered: st.answered, askedOver: st.ask ?? st.askedOver };
    return { state: { ...st, said, hold: null, halted: null, result: "", lastAt: this.now(), stalledAt: null, parkedAt: null, ask: null, ...asks } };
  }

  /** Answer the question interaction `ask` with M's reply: true when it is answered (now, or by this say's earlier attempt: the answers Paperclip saved are these), false when the reply should go
   * as a comment (the interaction gone or resolved otherwise, the reply fitting none of its answers, Paperclip refusing the answer). */
  private async answer(issue: string, ask: string, reply: string, summary: string): Promise<boolean> {
    const a = (await this.c.asks(issue))?.find((x) => x.id === ask);
    if (!a) return false;
    const answers = askAnswers(a.questions, reply);
    if (!answers) return false;
    if (a.status !== "pending") return a.status === "answered" && ((a.answers !== null && sameAnswers(a.answers, answers)) || (a.summaryMarkdown !== null && a.summaryMarkdown.trim() === summary.slice(0, 20_000).trim()));
    return (await this.c.respond(issue, a.id, answers, summary)) === "ok";
  }

  /** Cancel: a tree hold `cancel` (the issue's runs and its children's stop, their statuses go cancelled), or the status set to cancelled when Paperclip refuses the hold. Over the cost cap: a tree
   * hold `pause` (the next say releases it), or cancelled when refused. The status Kittu writes is recorded, so it never reads as M's cancel. */
  async halt(j: Envelope, why: "cancel" | "over-cap"): Promise<{ state: PaperclipState | null }> {
    const st = stateOf(j);
    if (!st) return { state: null };
    const reason = why === "cancel" ? "Cancelled from Kittu" : "Kittu: over the cost cap";
    const hold = await this.cmd(async () => {
      // a stop sent again (its answer lost) finds the pause it made: no second hold (Paperclip keeps every hold it is asked for)
      if (why === "over-cap") {
        const held = await this.c.pauses(st.issue);
        if (held.length) return { id: held[0], cancelled: false };
      }
      try {
        return { id: await this.c.hold(st.issue, why === "cancel" ? "cancel" : "pause", reason), cancelled: why === "cancel" };
      } catch (e) {
        if (!(e instanceof RunnerError) || e.retryable) throw e;
        await this.c.cancel(st.issue); // no tree holds here (an older Paperclip), or refused: the status alone
        return { id: null, cancelled: true };
      }
    });
    const parkedAt = st.parkedAt ?? this.now();
    if (hold.cancelled) return { state: { ...st, status: "cancelled", halted: "cancel", hold: null, parkedAt } };
    return { state: { ...st, halted: "over-cap", hold: hold.id || null, parkedAt } };
  }

  /** One read of the issue: its status, the comments after the cursor, now and then the tree's cost and run time; the reports of statusReports, the PR link, the usage, the stall rule. */
  async read(j: Envelope): Promise<{ reports: ReportBody[]; state: PaperclipState; nextMs: number }> {
    const st = stateOf(j);
    if (!st) throw new AdapterError("no-issue", false);
    const now = this.now();
    const lastAt = st.lastAt || now;
    let issue: Awaited<ReturnType<PaperclipClient["get"]>>;
    const fresh: Comment[] = [];
    let cursor = st.cursor;
    let more = false;
    let full = false;
    let cost: { cents: number; runtimeMs: number } | null = null;
    /** The issue's question interactions; undefined: not read (or the read failed), null: this Paperclip has none. */
    let asks: Ask[] | null | undefined;
    try {
      issue = await this.c.get(st.issue);
      if (issue) {
        for (let p = 0; p < PAGES; p++) {
          const raw = await this.c.comments(st.issue, cursor);
          const page = raw.filter((c) => c.id !== cursor); // Paperclip 2026.1202.0 answers `after=<id>` with that comment itself first; an older one does not
          if (page.length) cursor = page[page.length - 1].id;
          fresh.push(...page);
          more = raw.length >= PAGE && p === PAGES - 1;
          if (raw.length < PAGE) break;
        }
        // who a blocked issue waits on: the full view has its blockers, Paperclip's execution blocker and recovery action
        if (issue.status === "blocked" && (issue.status !== st.status || fresh.some((c) => c.agent))) {
          issue = (await this.c.get(st.issue, true)) ?? issue;
          full = true;
        }
        // a question interaction (the agents' question to M, not a comment): read while the issue is parked where Paperclip waits on one, best-effort (an older Paperclip has none)
        if (ASK_STATUSES.has(issue.status))
          asks = await this.c.asks(st.issue).catch(() => undefined);
        const stale = now - lastAt >= STALL_MS;
        // the cost, best-effort: a failed cost read never holds back what the issue says (a done is reported without it)
        if (st.reads + 1 >= COST_EVERY || (stale && st.stalledAt === null) || st.stalledAt !== null || ((issue.status === "done" || issue.status === "cancelled") && st.status !== issue.status))
          cost = await this.c.cost(st.issue).catch(() => null);
      }
      this.ok();
    } catch (e) {
      this.failed(e);
      // Paperclip unreachable (Paperclip down, the network cut) while the task should be running: after STALL_MS with no sign of work, the stalled-runner report, once. Otherwise nothing applies
      // (the job is read again at its next turn) and health() says why
      const ae = asAdapterError(e);
      if (ae.retryable && ae.code !== "auth" && st.stalledAt === null && st.halted === null && !PARKED.has(st.status ?? "") && now - lastAt >= STALL_MS)
        return { reports: [{ kind: "state", line: STALL_LINE, if_active: true }], state: { ...st, lastAt, stalledAt: now }, nextMs: POLL_MS };
      // a job parked over an hour keeps its slow poll (the core would read a failed job again in 30 s)
      if (ae.retryable && st.parkedAt !== null && now - st.parkedAt > SLOW_AFTER_MS) return { reports: [], state: st, nextMs: SLOW_POLL_MS };
      throw ae;
    }
    if (issue === null) {
      // deleted in Paperclip: a cancel, once a second read GONE_CONFIRM_MS later still finds it missing and the company is still readable (Paperclip answers "Issue not found" for an issue the key
      // cannot see: a key that lost the company is an auth problem, not a cancel)
      if (st.missingAt !== undefined && now - st.missingAt >= GONE_CONFIRM_MS) {
        try {
          await this.c.check();
          this.ok();
        } catch (e) {
          this.failed(e);
          throw asAdapterError(e);
        }
        return { reports: [{ kind: "gone" }], state: { ...st, lastAt }, nextMs: POLL_MS };
      }
      const missingAt = st.missingAt ?? now;
      return { reports: [], state: { ...st, lastAt, missingAt }, nextMs: Math.max(1000, missingAt + GONE_CONFIRM_MS - now) };
    }

    // the agents' comments only; Kittu's own (its says, by their clientRequestId) never count, nor a person's or the system's
    const said = new Set(st.said);
    const agentComments = fresh.filter((c) => c.agent && !said.has(c.clientRequestId) && c.body.trim());
    const newest = agentComments.length ? agentComments[agentComments.length - 1].body : "";
    const note = (newest || st.note).slice(0, NOTE_MAX);
    // the gate's or the result's text: the newest comment that is not a status note ("Marking done."), or that carries the PR
    const substantive = agentComments.filter((c) => !chatter(c.body) || prUrlOf(c.body, j.repo));
    const result = (substantive.length ? substantive[substantive.length - 1].body : st.result).slice(0, NOTE_MAX);
    const agentBlocked = issue.status !== "blocked" ? false : full ? issue.agentBlocked : st.agentBlocked || issue.agentBlocked;
    const reports: ReportBody[] = [];
    // the route's PRs, each once: the issue's pull request work products, then the agents' comments (the newest last)
    const prs = [...issue.prs.map((u) => prUrlOf(u, j.repo)), ...agentComments.map((c) => prUrlOf(c.body, j.repo))].filter((u): u is string => !!u);
    const known = new Set(st.prs);
    const newPrs = [...new Set(prs)].filter((u) => !known.has(u));
    for (const url of newPrs) reports.push({ kind: "pr", url });
    const was = st.status;
    const ownCancel = st.halted === "cancel" || was === "cancelled";
    let lines = statusReports({ status: issue.status, was, fresh: agentComments.map((c) => c.body), note: agentComments.length ? newest : st.note, result: result || note, agentBlocked, ownCancel });
    // a pending question interaction is the question (`waiting`, its text, once per interaction) in place of the status's gate; one known pending (its read failed) keeps the gate out too, unless
    // M already replied to it by a comment (it stays pending in Paperclip: a later gate is reported)
    const pending = asks ? [...asks].reverse().find((a) => a.status === "pending" && a.questions.length > 0) : undefined;
    const ask = asks === undefined ? st.ask : (pending?.id ?? null);
    let asked = st.asked;
    if (ASK_STATUSES.has(issue.status) && ask && ask !== st.askedOver) {
      lines = lines.filter((r) => r.kind !== "state");
      if (pending && pending.id !== st.asked) {
        lines.push({ kind: "state", line: `waiting ${askText(pending)}` });
        asked = pending.id;
      }
    }
    reports.push(...lines.filter((r) => r.kind !== "gone"));

    // signs of work: an agent's comment, a status the agents moved, the tree's run time growing
    const grew = cost !== null && cost.runtimeMs > st.runtimeMs;
    const life = agentComments.length > 0 || (was !== null && issue.status !== was) || grew || asked !== st.asked;
    let clock = life ? now : lastAt;
    let stalledAt = st.stalledAt;
    const running = !PARKED.has(issue.status) || (issue.status === "blocked" && agentBlocked);
    if (stalledAt !== null && life) {
      // the agents are back after a stall: the task, blocked by the stall report, moves on with this read's line (a gate, a question), else runs again; none of them `if_active`, since the
      // stall's own block would drop them
      if (st.halted === null) {
        for (const [n, r] of reports.entries()) if (r.kind === "state") reports[n] = { kind: "state", line: r.line };
        if (running && !reports.some((r) => r.kind === "state")) reports.push({ kind: "state", line: "working Paperclip is working on the issue again" });
      }
      stalledAt = null;
    } else if (stalledAt === null && !life && running && st.halted === null && now - lastAt >= STALL_MS) {
      reports.push({ kind: "state", line: STALL_LINE, if_active: true });
      stalledAt = now;
      clock = now;
    }
    const costCents = Math.max(cost?.cents ?? 0, st.costCents);
    if (costCents > st.costCents) reports.push({ kind: "usage", cost: (costCents - st.costCents) / 100 });
    reports.push(...lines.filter((r) => r.kind === "gone")); // last, after what the agents said and the cost

    const by = parkedBy(reports);
    const parkedAt = by === undefined ? st.parkedAt : by ? (st.parkedAt ?? now) : null;
    const state: PaperclipState = {
      ...st, cursor, status: ownCancel && issue.status === "cancelled" ? "cancelled" : issue.status, costCents, runtimeMs: Math.max(cost?.runtimeMs ?? 0, st.runtimeMs), reads: cost ? 0 : st.reads + 1,
      lastAt: clock, stalledAt, parkedAt, note, result, agentBlocked, pr: newPrs.length ? newPrs[newPrs.length - 1] : st.pr, prs: [...st.prs, ...newPrs].slice(-PRS_MAX),
      ask, asked,
    };
    delete state.missingAt;
    const nextMs = more ? 1000 : parkedAt !== null && now - parkedAt > SLOW_AFTER_MS ? SLOW_POLL_MS : POLL_MS;
    return { reports, state, nextMs };
  }

  /** The hourly token check (once a job was seen): the company, read. `auth` = the token was refused; `down` = calls have been failing (the hub counts how long and sends one DM). */
  async health(): Promise<Health> {
    if (this.checkedAt !== null && this.now() - this.checkedAt >= CHECK_MS) {
      try {
        await this.c.check();
        this.ok();
      } catch (e) {
        this.failed(e);
        this.checkedAt = this.now();
      }
    }
    return this.failing === null ? "ok" : this.failing.auth ? "auth" : "down";
  }
}

const mod: AdapterModule = {
  kind: "paperclip",
  secrets: ["PAPERCLIP_TOKEN"],
  checkTarget(t) {
    const errors: string[] = [];
    if (!UUID.test(t.project ?? "")) errors.push("project= must be the Paperclip project id (a UUID)");
    for (const k of Object.keys(t)) if (k !== "project") errors.push(`${k}= is not a paperclip target (the company and the assignee are the connector's settings)`);
    return errors;
  },
  create(env, o = {}) {
    const c = paperclipConfig(env);
    return c ? new PaperclipAdapter(new PaperclipClient(c, o.fetch, o.now), o.now) : null;
  },
};
export default mod;
