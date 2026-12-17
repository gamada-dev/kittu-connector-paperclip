// The Paperclip translator (Kittu's docs/edge-coordinator-design.md 4.5, phase 4): what the adapter files and says in Paperclip's words, and how an issue's status and its agents' comments become the
// runner contract's reports. Paperclip's agents keep their own instructions (M's rule: they are not changed for Kittu), so the reports are driven by the issue's status, never by a comment template;
// a comment only supplies the text of a gate or a result and the PR link. Pure: nothing here calls Paperclip or logs text.
import type { ReportBody, Section } from "./contract.ts";

/** A job with a live attempt is read this often; one parked (a gate, a question, done) for SLOW_AFTER_MS is read every SLOW_POLL_MS. */
export const POLL_MS = 30_000;
export const SLOW_POLL_MS = 5 * 60_000;
export const SLOW_AFTER_MS = 3_600_000;
/** No sign of work on the issue's tree (no agent comment, no run time, no status move) for this long while it should be running: the stalled-runner report (the 2 h stall rule the other runner kind has, D22). Paperclip's agents
 * run only while Paperclip is up and the agent's machine is online, so this is a state the task waits in, not a failure. */
export const STALL_MS = 2 * 3_600_000;
/** A job blocked on its own agents, quiet this long (or known to wait on M through a child), has its open blockers walked (at most WALK_MAX issues, breadth first) for a child that waits on M:
 * an agent's pending question there, or a child blocked on a person. Without it, a child's question never reaches M and the job reads as a stalled runner. */
export const WAIT_AFTER_MS = 5 * 60_000;
export const WALK_MAX = 6;

/** The token check with no job read: one cheap call per hour (D21). */
export const CHECK_MS = 3_600_000;
/** The issue tree's cost summary (cost and run time, children included) is read every COST_EVERY reads, and on every read that may report a stall or a done. */
export const COST_EVERY = 10;
/** Comments read per page, and pages per read (the rest on the next read, one second later): */
export const PAGE = 100;
export const PAGES = 3;
/** A missing issue is `gone` only when a second read at least this long after the first still finds it missing (a lone 404 never cancels a task). */
export const GONE_CONFIRM_MS = 2 * 60_000;
/** The statuses Paperclip has; the issue is parked (a person's turn, or over) in these. */
export const STATUSES = ["backlog", "todo", "in_progress", "in_review", "done", "blocked", "cancelled"] as const;
export const PARKED = new Set(["in_review", "blocked", "done", "cancelled"]);
/** The statuses a comment's `resume: true` is taken on (Paperclip's isExplicitResumeCapableStatus); on any other it answers 409. A blocked issue with an open blocker refuses it too. */
export const RESUMABLE = new Set(["done", "cancelled", "blocked", "todo", "in_progress"]);

/** A question's first line in its issue: Paperclip's agents answer in a comment and move the issue to done. */
export const QUESTION_FRAME = "This is a question, not a change request. Answer it in a comment on this issue, then move the issue to done; do not change code, create a branch or open a pull request.";

/** Text going into a state line: control characters out, and the one token a state line parses out of text (`follow-up=`) broken, so text from a comment can never set a timer. */
export const clean = (s: string): string => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/follow-up=/gi, "follow-up =");

/** Paperclip's mention links (`[name](agent://id)`, and the user, project, skill and routine schemes) broken with a zero-width space, so text from Linear, Slack or GitHub cannot wake or route to
 * an agent, or grant a project or skill. Plain `@name` is not a mention in Paperclip. Control characters out. */
export const neutralise = (s: string): string => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/\b(agent|user|project|skill|routine):\/\//gi, "$1:​//");

export const firstLine = (s: string): string => s.trimStart().split("\n", 1)[0].trim();

/** The labels of an older hub's say sections, which carry no `label`: a source with none here (and no label of its own) is skipped. Kittu's channel-plugins change (its
 * docs/channel-plugins-design.md §3.6) sends each section's label instead, with the sources `reply`, `review`, `checks`, `followup` and `merged`; both are read until every hub sends labels. */
export const SAY_LABELS: Record<string, string> = {
  linear: "Reply from Linear",
  slack: "Reply from Slack",
  review: "Review on GitHub",
  checks: "Checks failed on GitHub",
  followup: "Follow-up timer",
  merged: "Merged on GitHub",
};
export const SAY_MAX = 20_000;
const LABEL_MAX = 100;

/** A section's heading without ` (via Kittu):`: its own label (one line, neutralised, a label-like `(via Kittu)` broken, at most LABEL_MAX), else its source's in SAY_LABELS, else "" (skipped). */
export function sectionLabel(x: Section): string {
  const own = typeof x.label === "string" ? neutralise(x.label).replace(/\s+/g, " ").replace(/\(via kittu\)/gi, "(quoted)").trim().slice(0, LABEL_MAX) : "";
  return own || (Object.hasOwn(SAY_LABELS, x.source) ? SAY_LABELS[x.source] : "");
}

/** The comment a `say` posts: one labelled section each (`<label> (via Kittu):`), each text neutralised and any label-like `(via Kittu)` broken, so text from outside cannot open a section of its
 * own. "" when no section has a label. At most SAY_MAX characters. */
export function sayText(sections: Section[]): string {
  const quote = (t: string): string => neutralise(t).replace(/\(via kittu\)/gi, "(quoted)");
  return sections.filter((x) => sectionLabel(x)).map((x) => `${sectionLabel(x)} (via Kittu):\n${quote(x.text)}`).join("\n\n").slice(0, SAY_MAX);
}

/** The pull request URL of the route's own repository in a comment (D14), case-insensitive, normalised to the route's spelling; the first one. */
export function prUrlOf(content: string, repo: string): string | null {
  const esc = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?<![\\w/.-])https://github\\.com/${esc}/pull/([0-9]{1,9})(?![\\w])`, "i").exec(content);
  return m ? `https://github.com/${repo}/pull/${Number(m[1])}` : null;
}

/** A status note an agent leaves after the work ("Marking done.", "Moving this to review"): one short line that starts with a status word. Never the result while a fuller comment is there. */
export const chatter = (body: string): boolean => {
  const t = body.trim();
  return !t.includes("\n") && t.length <= 120 && /^(marking|marked|moving|moved|closing|closed|setting|set(ting)? (the )?status|status|done|completed?|finished|resolving|resolved)\b/i.test(t);
};

/** What one read saw, for statusReports. */
export interface Seen {
  /** The status read now, and the one recorded before (read, or written by Kittu). */
  status: string;
  was: string | null;
  /** The agents' comments new at this read (bodies), oldest first. */
  fresh: string[];
  /** The newest agent comment known (this read's, else the one kept from before), as text. */
  note: string;
  /** The text of a gate or a result: the newest agent comment since Kittu last spoke that is not a status note (chatter), else `note`. */
  result?: string;
  /** A blocked issue that waits on other agents (an open blocker issue, an unblock owner that is an agent) or on Paperclip itself (an execution blocker, a recovery action), not on a person. */
  agentBlocked: boolean;
  /** Kittu cancelled the issue itself (halt): its `cancelled` is not M's. */
  ownCancel: boolean;
  /** A change job's move to done with no PR known and no earlier unproven gate: the review gate with NO_PR_LINE, not the result (an agent can claim completion with the work uncommitted). */
  unproven?: boolean;
  /** A PR found while the unproven gate waits on the done issue: the result and done now, as on a move. */
  proven?: boolean;
}

/** The unproven gate's last paragraph: Paperclip moved a change job to done, yet no pull request was seen. */
export const NO_PR_LINE = "Paperclip moved this to done, but no pull request was found. Reply with what the agents should do: the issue reopens, and the job ends when they close it again.";

/** The state reports of one read, from the issue's status (the agents' instructions are not Kittu's, so no comment template is read):
 * - todo, in_progress, backlog, or blocked on other agents or on Paperclip itself: `working` with the newest comment's first line, when the status moved there or an agent spoke (`if_active`: only
 *   while the task is starting or running);
 * - in_review: the review gate with the result text, when the status moved there or an agent spoke while it is there;
 * - blocked on a person: a question (`waiting`) with the newest comment, likewise;
 * - done: the result text, then `done`, once on the move; a change job's first done with no PR known (`unproven`) is the review gate with NO_PR_LINE instead, so the job stays open for M; a PR found while that gate waits (`proven`) is the result and done then;
 * - cancelled, not by Kittu: `gone`, once on the move (the hub cancels the task).
 * The gate and the question apply whatever the task's phase (as the other runner kind's template lines do): one reached while the task waits at an earlier gate, or is blocked, is not dropped. */
export function statusReports(s: Seen): ReportBody[] {
  const moved = (s.was !== null && s.status !== s.was) || s.proven === true;
  const spoke = s.fresh.length > 0;
  const note = clean(s.note.trim());
  const result = clean((s.result ?? s.note).trim());
  const line = clean(firstLine(s.note)).slice(0, 300);
  if (s.status === "done" && moved && s.unproven) return [{ kind: "state", line: `review review ${[result.slice(0, 3800), NO_PR_LINE].filter(Boolean).join("\n\n")}` }];
  if (s.status === "done") return moved ? [{ kind: "result", text: result.slice(0, 20_000) || "Moved to done in Paperclip." }, { kind: "state", line: "done" }] : [];
  if (s.status === "cancelled") return moved && !s.ownCancel ? [{ kind: "gone" }] : [];
  if (!moved && !spoke) return [];
  if (s.status === "in_review") return [{ kind: "state", line: `review review ${result.slice(0, 4000)}`.trim() }];
  if (s.status === "blocked" && !s.agentBlocked) return [{ kind: "state", line: `waiting ${note.slice(0, 4000)}`.trim() }];
  return [{ kind: "state", line: `working ${line}`.trim(), if_active: true }];
}

/** A child issue blocked on M: the question with its newest agent comment. Neither its key nor its page goes out: they are Paperclip's, and mean nothing to M. */
export const waitLine = (body: string): string => `waiting A sub-task needs you:\n${clean(body.trim()).slice(0, 4000)}`.trim();

/** An agent's question to M, raised as a Paperclip thread interaction of kind `ask_user_questions` (not a comment): Paperclip moves the issue to in_review (or blocked) while it waits. */
export interface AskOption {
  id: string;
  label: string;
  description: string;
  recommended: boolean;
  /** The option that takes a written answer (`paperclip_custom_answer`, `paperclip_text_answer`): never numbered. */
  freeText: boolean;
}
export interface AskQuestion {
  id: string;
  prompt: string;
  multi: boolean;
  required: boolean;
  options: AskOption[];
  /** How a written answer goes: the free-text option's id, "" (no such option, but a custom answer is allowed: no option id), or null (options only). */
  custom: string | null;
  customLabel: string;
}
export interface AskAnswer {
  questionId: string;
  optionIds: string[];
  otherText?: string;
}
export interface Ask {
  id: string;
  /** `pending` until answered (or superseded, cancelled, expired). */
  status: string;
  title: string;
  summary: string;
  questions: AskQuestion[];
  /** The answers saved (an answered interaction), else null. */
  answers: AskAnswer[] | null;
  /** The summary saved with the answer (null when none). */
  summaryMarkdown: string | null;
}

/** The say sections that are M's reply (an answer to a question): `reply`, or an older hub's `linear` and `slack`; a say with any other section (a review, checks, a merge, a timer) is a comment. */
export const REPLY_SOURCES = new Set(["reply", "linear", "slack"]);

/** The question's text for a `waiting` line: the title and summary, each question's prompt with its options numbered (the recommended one marked), and how to reply. Neutralised, at most 4000. */
export function askText(a: Ask): string {
  const out = [a.title.trim(), a.summary.trim()].filter(Boolean);
  const many = a.questions.length > 1;
  for (const [k, q] of a.questions.entries()) {
    out.push("", `${many ? `Question ${k + 1}: ` : ""}${q.prompt.trim()}${q.multi ? " (one or more)" : ""}`);
    for (const [n, o] of q.options.filter((x) => !x.freeText).entries())
      out.push(`${n + 1}. ${o.label.trim()}${o.recommended ? " (recommended)" : ""}${o.description.trim() ? `: ${o.description.trim().slice(0, 300)}` : ""}`);
    if (q.custom !== null) out.push(`Or your own answer${q.customLabel.trim() ? ` (${q.customLabel.trim()})` : ""}.`);
  }
  const words = a.questions.some((q) => q.custom !== null) ? ", or your own words" : "";
  out.push("", many ? `Reply with one line per question: an option number or label${words}.` : `Reply with an option number or label${words}.`);
  return clean(neutralise(out.join("\n"))).slice(0, 4000);
}

/** One reply line as the answer to one question: an option number ("2", "2.", "option 2"; several, comma-separated, on a multi-select), an option id or label (case-insensitive), else the
 * written answer when the question takes one (null when it does not). */
function answerOf(q: AskQuestion, raw: string): AskAnswer | null {
  const t = raw.trim();
  if (!t) return null;
  const shown = q.options.filter((o) => !o.freeText);
  const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").replace(/^["'`]+|["'`.!]+$/g, "").trim();
  const nums = /^(?:option\s*)?#?(\d{1,3})[.)]?(?:\s*(?:,|and|&)\s*(?:option\s*)?#?(\d{1,3})[.)]?)*$/i.test(t) ? [...t.matchAll(/\d{1,3}/g)].map((m) => Number(m[0])) : [];
  if (nums.length && (nums.length === 1 || q.multi) && nums.every((n) => n >= 1 && n <= shown.length)) return { questionId: q.id, optionIds: [...new Set(nums.map((n) => shown[n - 1].id))] };
  const hit = shown.find((o) => norm(o.id) === norm(t)) ?? shown.find((o) => norm(o.label) === norm(t));
  if (hit) return { questionId: q.id, optionIds: [hit.id] };
  if (q.custom === null) return null;
  return { questionId: q.id, optionIds: q.custom ? [q.custom] : [], otherText: neutralise(t) };
}

/** M's reply as the answers to an interaction, or null when it cannot answer it (then the reply goes as a comment). One question: the whole reply. Several: one line per question when the
 * reply has exactly that many lines; otherwise the whole reply as the written answer of each question that takes one (null if a required question takes none). */
export function askAnswers(questions: AskQuestion[], reply: string): AskAnswer[] | null {
  if (!questions.length || !reply.trim()) return null;
  if (questions.length === 1) {
    const a = answerOf(questions[0], reply);
    return a ? [a] : null;
  }
  const rows = reply.split("\n").map((l) => l.replace(/^\s*(?:q(?:uestion)?\s*)?\d+\s*[:)]\s+/i, "").trim()).filter(Boolean);
  const out: AskAnswer[] = [];
  for (const [k, q] of questions.entries()) {
    const a = rows.length === questions.length ? answerOf(q, rows[k]) : q.custom === null ? null : answerOf({ ...q, options: [] }, reply);
    if (a) out.push(a);
    else if (q.required) return null;
  }
  return out.length ? out : null;
}

/** The answers Paperclip saved are these (a retried say whose first answer went through): the same options and text per question, as the server normalises them (unique ids, text trimmed). */
export function sameAnswers(saved: AskAnswer[], mine: AskAnswer[]): boolean {
  if (saved.length !== mine.length) return false;
  return mine.every((m) => {
    const s = saved.find((x) => x.questionId === m.questionId);
    return !!s && [...new Set(s.optionIds)].sort().join("\n") === [...new Set(m.optionIds)].sort().join("\n") && (s.otherText ?? "").trim() === (m.otherText ?? "").trim();
  });
}
