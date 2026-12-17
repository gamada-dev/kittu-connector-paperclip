// What a Paperclip agent writes goes to Linear and Slack, where Paperclip's own ids mean nothing (and a Paperclip key can look like a ticket of the same prefix). `scrub` takes them out of the text a
// read relays: Paperclip links, the job's own key (its origin ticket instead), and the keys of its sub-issues. Pure: nothing here calls Paperclip or logs text.

export interface ScrubCtx {
  /** The job's own Paperclip key. */
  own: string;
  /** The ticket the job came from (`ABC-182`), or null when it has none (a job started in Kittu). */
  origin: string | null;
  /** The keys of the job's descendant issues. */
  tree: ReadonlySet<string>;
  /** The Paperclip origin (`https://host`), no trailing slash. */
  base: string;
}

/** A key-shaped token: not part of a longer word, a path (`/`), a branch name (`feature/ABC-1-x`, `a_ABC-1`) or a dotted name, and not followed by `-<alnum>`, `/` or `_`. */
const KEY_SRC = "(?<![\\w/.-])[A-Z][A-Z0-9]*-\\d+(?![\\w]|-[A-Za-z0-9]|/)";
/** Inline code spans and fenced blocks: never touched. Other URLs are not touched either. */
const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;
const URL_RE = /(https?:\/\/[^\s<>)\]]+)/;

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The origin ticket of an envelope key (`<kind>:<ref>`): the ref when it is a ticket key (`linear:ABC-182`), else null (`kittu:sv-3`: no origin). */
export const originOf = (envKey: string): string | null => {
  const m = /^[a-z]+:([A-Z][A-Z0-9]*-\d+)$/.exec(envKey);
  return m ? m[1] : null;
};

/** The key-shaped tokens of a text, outside code and URLs. */
export function keysIn(text: string): string[] {
  const out: string[] = [];
  text.split(CODE).forEach((part, n) => {
    if (n % 2) return;
    part.split(URL_RE).forEach((p, k) => {
      if (k % 2) return;
      for (const m of p.matchAll(new RegExp(KEY_SRC, "g"))) out.push(m[0]);
    });
  });
  return out;
}

export function scrub(text: string, ctx: ScrubCtx): string {
  const base = ctx.base ? esc(ctx.base.replace(/\/+$/, "")) : "";
  // a Paperclip UI path (`/<prefix>/issues/<key or uuid>...`, the prefix optional; `/api/issues/123` or `src/issues/x.ts` is not one), or anything under the Paperclip origin
  const issuePath = "/(?:[A-Za-z][A-Za-z0-9]*/)?issues/(?:[A-Z][A-Z0-9]*-\\d+|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?!\\w|\\.\\w)(?:[^\\s)\\]]*[\\w/#=-])?";
  const target = base ? `(?:${base}(?![\\w-]|\\.\\w)(?:/(?:[^\\s)\\]]*[\\w/#=-])?)?|${issuePath})` : issuePath;
  const link = new RegExp(`\\[([^\\]\\n]*)\\]\\(\\s*${target}\\s*\\)`, "g");
  const paren = new RegExp(`[ \\t]*\\(\\s*${target}\\s*\\)`, "g");
  const bare = new RegExp(`(?<![\\w/.:-])${target}`, "g");
  const key = new RegExp(KEY_SRC, "g");
  const swap = (k: string): string => (k === ctx.origin ? k : k === ctx.own ? (ctx.origin && ctx.origin !== k ? ctx.origin : "this ticket") : ctx.tree.has(k) ? "a sub-task" : k);
  // links first (a link's label is text again), then keys, outside code spans and the remaining URLs
  return text
    .split(CODE)
    .map((part, n) => (n % 2 ? part : part.replace(link, "$1").replace(paren, "").replace(bare, "")))
    .join("")
    .split(CODE)
    .map((part, n) => (n % 2 ? part : part.split(URL_RE).map((p, k) => (k % 2 ? p : p.replace(key, swap))).join("")))
    .join("");
}
