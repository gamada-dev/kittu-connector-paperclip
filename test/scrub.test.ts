// scrub: Paperclip's links and keys out of the text a read relays (scrub.ts). Made-up values only.
import { describe, expect, it } from "vitest";
import { keysIn, originOf, scrub, type ScrubCtx } from "../scrub.ts";

const BASE = "https://paperclip.test:3447";
const ctx = (o: Partial<ScrubCtx> = {}): ScrubCtx => ({ own: "ABC-54", origin: "ABC-182", tree: new Set(["ABC-55", "ABC-56"]), base: BASE, ...o });

describe("scrub", () => {
  it("the job's own key is its origin ticket, or `this ticket` without one", () => {
    expect(scrub('reply "approve" on ABC-54', ctx())).toBe('reply "approve" on ABC-182');
    expect(scrub("ABC-54 is done", ctx({ origin: null }))).toBe("this ticket is done");
    expect(scrub("ABC-54 is done", ctx({ origin: "ABC-54" }))).toBe("ABC-54 is done"); // the origin's own key always stays
    expect(scrub("ABC-182 and ABC-55", ctx({ tree: new Set(["ABC-182", "ABC-55"]) }))).toBe("ABC-182 and a sub-task"); // a sub-issue key equal to the origin's: the origin wins
  });

  it("a path with `issues/` that is not a Paperclip issue page stays", () => {
    for (const s of ["GET /api/issues/123/comments fails", "edited ~/code/issues/list.ts", "see /src/issues/handler.ts", "https://github.com/o/r/issues/5"]) expect(scrub(s, ctx())).toBe(s);
    expect(scrub("see /ABC/issues/0b7c6d1e-1a2b-4c3d-8e9f-001122334455 now", ctx())).toBe("see  now");
  });

  it("a key of the job's sub-issues is `a sub-task`; an unknown key, even of the same prefix, stays (it may be a real tracker key)", () => {
    expect(scrub("The code review in ABC-55 approved it; ABC-178 is unrelated", ctx())).toBe("The code review in a sub-task approved it; ABC-178 is unrelated");
  });

  it("a Paperclip link is internal whatever the prefix: a markdown link keeps its label (scrubbed), a parenthetical path or URL goes with its space, a bare one goes", () => {
    expect(scrub("see [ABC-55](/ABC/issues/ABC-55) now", ctx())).toBe("see a sub-task now");
    expect(scrub("see [the review](/ABC/issues/ABC-55#comment-1) now", ctx())).toBe("see the review now");
    expect(scrub(`see [ABC-54](${BASE}/ABC/issues/ABC-54) now`, ctx())).toBe("see ABC-182 now");
    expect(scrub("The code review in ABC-55 (/ABC/issues/ABC-55) approved it", ctx())).toBe("The code review in a sub-task approved it");
    expect(scrub(`reply "approve" on ABC-54 (${BASE}/ABC/issues/ABC-54)`, ctx())).toBe('reply "approve" on ABC-182');
    expect(scrub(`Open ${BASE}/ABC/issues/ABC-55 to look.`, ctx())).toBe("Open  to look.");
    expect(scrub("Open /ABC/issues/ABC-55.", ctx())).toBe("Open .");
    expect(scrub(`home ${BASE}/`, ctx())).toBe("home ");
  });

  it("leaves a branch, a code span, a fence, a PR number, a commit and other URLs alone", () => {
    const keep = [
      "branch feature/ABC-182-merge-x pushed",
      "branch abc_ABC-55 and ABC-55-x and ABC-55/y",
      "run `ABC-55` or `ABC-54`",
      "```\nABC-54 ABC-55 (/ABC/issues/ABC-55)\n```",
      "PR #166 at b8f62ae4",
      "https://github.com/o/r/pull/166 and https://github.com/o/ABC/issues/ABC-55",
      "see https://tracker.test/browse/ABC-54",
    ];
    for (const t of keep) expect(scrub(t, ctx()), t).toBe(t);
    expect(scrub(`${BASE}.evil.test/ABC/issues/ABC-1 and ABC-54`, ctx())).toBe(`${BASE}.evil.test/ABC/issues/ABC-1 and ABC-182`);
  });

  it("keeps the state line's verb", () => {
    for (const v of ["working", "waiting", "review review", "done", "blocked"]) expect(scrub(`${v} ABC-54 passed ABC-55 (/ABC/issues/ABC-55)`, ctx())).toBe(`${v} ABC-182 passed a sub-task`);
  });

  it("keysIn: key-shaped tokens outside code and URLs; originOf: the ticket of a linear envelope key", () => {
    expect(keysIn("ABC-1 `ABC-2` https://x.test/ABC-3 feature/ABC-4-x (ABC-5).")).toEqual(["ABC-1", "ABC-5"]);
    expect(originOf("linear:ABC-182")).toBe("ABC-182");
    expect(originOf("kittu:sv-12")).toBeNull();
    expect(originOf("slack:C123.456")).toBeNull();
  });
});
