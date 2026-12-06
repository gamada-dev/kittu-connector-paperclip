// The adapter on a real hub (the contract suite, hub-paperclip.test.ts): an in-process hub (node:sqlite, hub/test/fakes.ts) and a connector (src/core.ts) that loads this adapter, signs its calls
// with a key made for the test and reaches the hub through handle() (hub/src/index.ts), as the VPS connector reaches it over HTTPS. The Paperclip calls go to the global fetch, which the suite
// mocks with FakePaperclip (fake.ts). A host suite: it runs only when this repo is installed at connector/plugins/paperclip/ in a Kittu checkout (Kittu's connector suite runs it), since it imports
// Kittu's hub (../../../../hub) and connector core (../../../src); excluded from this repo's own vitest and tsc.
import { handle } from "../../../../hub/src/index";
import type { Env } from "../../../../hub/src/env";
import type { JobHub } from "../../../../hub/src/hub";
import type { Connector as ConnectorLine, Route } from "../../../../hub/src/rules";
import { flush, type FakeState } from "../../../../hub/test/fakes";
import { Connector } from "../../../src/core.ts";
import { keygen, loadKey } from "../../../src/sign.ts";
import mod from "../index.ts";
import { COMPANY, KITTU_AGENT, PAPERCLIP_TOKEN, PAPERCLIP_URL } from "./fake.ts";

export const CONNECTOR = "vps";
const KEY = await keygen();
const KEY_OBJECT: CryptoKey = await loadKey(KEY.privatePem);

/** The `connector vps ed25519:... pools=paperclip slots=N` line. */
export const connectorLine = (slots = 2): ConnectorLine => ({ name: CONNECTOR, key: KEY.publicKey, pools: ["paperclip"], slots });

/** A `route NAME=TEAM paperclip OWNER/REPO project=P` line. */
export const paperclipRoute = (r: { name: string; team: string; project: string; repo: string; workspace?: string }): Route => ({
  name: r.name, workspace: r.workspace ?? "acme", team: r.team, kind: "paperclip", pool: "paperclip", repo: r.repo, target: [["project", r.project]], required: [],
});

/** A connector with this adapter on `hub` (`configured` false: no token, so the kind is not offered). `tick()` is one pass of its loop with every held job read now, then the hub's pending work. */
export function attach(w: { hub: JobHub; env: Env; state: FakeState }, o: { configured?: boolean; slots?: number } = {}) {
  const ad = o.configured === false ? null : mod.create({ PAPERCLIP_URL, PAPERCLIP_TOKEN, PAPERCLIP_COMPANY_ID: COMPANY, PAPERCLIP_ASSIGNEE_AGENT_ID: KITTU_AGENT });
  const hubFetch = (async (input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init), w.env, { waitUntil: w.state.scheduler.waitUntil }, w.hub)) as typeof fetch;
  const make = () => new Connector({
    name: CONNECTOR, hub: "https://hub.test", key: KEY_OBJECT, adapters: ad ? new Map([["paperclip", ad]]) : new Map(), pools: ad ? ["paperclip"] : [], slots: o.slots ?? 2, fetch: hubFetch,
    log: (x) => void (process.env.CONN_LOG && process.stderr.write(`CONN ${JSON.stringify(x)}\n`)),
  });
  let conn = make();
  const tick = async (force = true): Promise<void> => {
    if (force) for (const h of conn.held.values()) h.due = 0;
    await conn.tick();
    await flush(w.state);
  };
  return { conn: () => conn, tick };
}
