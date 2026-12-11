// Signed relay picks (bead mk-sla01.16): a pick mk signed on their Mac is recorded through the browser's pick path,
// with surface "claude-code", only when the signature, the signing time, the pick id, the revision and the option all hold.
// Throwaway keys and a temp trust file only; the production key, trust file and signing path are never touched.
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Asks } from "../asks.js";
import { Catchup } from "../catchup.js";
import { homeCli } from "../cli.js";
import { buildQueue } from "../queueview.js";
import { waitingNow } from "../waiting.js";
import { buildFeed, renderLine } from "../feed.js";
import { canonicalJson, claimRelayCard, hasDuplicateKeys, relayCardView, relayPick, SIGNED_AT_MAX_AGE_MS, SIGNED_AT_MAX_SKEW_MS } from "../relaypick.js";
import { verifyRelaySignature } from "../relaysig.js";
import { cleanupEnvs, opened, pollN, rig, type Rig } from "./card-rig.js";
import { cleanupKeys, makeSigner, makeTrust, sign, tempDir, type Signer, type Trust } from "./relay-keys.js";

afterEach(() => { cleanupEnvs(); cleanupKeys(); });

const QUESTIONS = [
  { id: "ui", prompt: "Where does it run?", recommendation: "terminal", options: [{ id: "terminal", label: "Terminal" }, { id: "web", label: "Web" }] },
  { id: "pace", prompt: "How does play move?", recommendation: "turns", options: [{ id: "turns", label: "Turn-based" }, { id: "live", label: "Real-time" }] },
];

interface World { r: Rig; s: Signer; t: Trust; deps: () => Parameters<typeof relayPick>[1] }
function world(): World {
  const r = rig(); const s = makeSigner(); const t = makeTrust([s]);
  return { r, s, t, deps: () => ({ svc: r.svc, verify: t.verify, now: () => r.env.clock.t }) };
}
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19) + "Z";

/** What the Mac would send: the live card read first, then a canonical payload signed over exactly its bytes. */
function payloadFor(w: World, key: string, over: Record<string, unknown> = {}) {
  const v = relayCardView(w.r.svc, key);
  if (!v.ok) throw new Error(v.error);
  return {
    v: 1, key, decision_id: v.view.decision_id, option_id: "a", revision: v.view.revision, pick_id: randomUUID(), reason: null, answers: null,
    session_id: "sess-1", host: "mac.local", signed_at: iso(w.r.env.clock.t), ...over,
  };
}
function envelope(w: World, payload: unknown, o: { signer?: Signer; signText?: string; text?: string } = {}) {
  const text = o.text ?? (typeof payload === "string" ? payload : canonicalJson(payload));
  const sig = sign(o.signer ?? w.s, o.signText ?? text);
  return { payload_b64: Buffer.from(text).toString("base64"), signature_b64: sig.toString("base64") };
}
let KEY = "unset"; let REQ = "unset";
const picks = (r: Rig) => r.db.prepare("SELECT COUNT(*) AS n FROM picks").get() as { n: number };
const relays = (r: Rig) => (r.db.prepare("SELECT COUNT(*) AS n FROM relay_picks").get() as { n: number }).n;

async function ready(o: Parameters<Rig["card"]>[0] = {}) {
  const w = world();
  REQ = `req-${randomUUID().slice(0, 8)}`;
  const c = await opened(w.r, { key: REQ, ...o });
  // The Citadel key a Mac names is the card's own task key, which the rig generates.
  KEY = c.t.key;
  return { w, ...c };
}

describe("a signed relay pick", () => {
  it("records the pick as surface claude-code with the signer, session, host and pick id as evidence", async () => {
    const { w, g1 } = await ready();
    const p = payloadFor(w, KEY, { reason: "relayed from the Mac" });
    const out = await relayPick(envelope(w, p), w.deps());
    expect(out).toMatchObject({ ok: true, decision_id: g1.id, option_id: "a", pick_id: p.pick_id, card_key: KEY, signer_fingerprint: w.s.fingerprint });
    const pick = w.r.svc.store.pickByPickId(p.pick_id)!;
    expect(pick).toMatchObject({ decision_id: g1.id, option_id: "a", by: "mk", surface: "claude-code", reason: "relayed from the Mac" });
    const row = w.r.db.prepare("SELECT * FROM relay_picks WHERE pick_id = ?").get(p.pick_id) as Record<string, string>;
    expect(row).toMatchObject({ decision_id: g1.id, card_key: KEY, signer_fingerprint: w.s.fingerprint, signer_identity: "mk-clavain", namespace: "citadel-pick", session_id: "sess-1", host: "mac.local", signed_at: p.signed_at, trust_path: w.t.path });
    expect(row.payload_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(row.trust_sha256).toMatch(/^[0-9a-f]{64}$/);
    // The bytes that were verified are the bytes kept, so the signature can be checked again later.
    expect(Buffer.from(row.payload_b64!, "base64").toString()).toBe(canonicalJson(p));
  });

  it("reads back as claude-code in the ruling comment and in the catch-up feed, and mk stays the picker", async () => {
    const { w, t } = await ready();
    const p = payloadFor(w, KEY);
    expect(await relayPick(envelope(w, p), w.deps())).toMatchObject({ ok: true });
    await pollN(w.r, 6);
    const text = w.r.fake.comments.map((c) => c.body).join("\n");
    expect(text).toContain("via Claude Code");
    expect(text).toContain("session sess-1 on mac.local");
    expect(text).toContain(w.s.fingerprint);
    expect(w.r.svc.store.db.prepare("SELECT surface FROM picks WHERE pick_id = ?").get(p.pick_id)).toMatchObject({ surface: "cli" });
    const feed = buildFeed(w.r.db, "Autarch", "thr_a", Date.parse(w.r.env.now()));
    const lines = [...feed.own, ...feed.project];
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.map(renderLine).join("\n")).toContain("[via Claude Code]");
    expect(t.id).toBeTruthy();
  });

  it("leaves the browser pick unchanged: surface home, no relay row, no attribution", async () => {
    const { w, g1 } = await ready();
    expect(w.r.mkPick(g1.id, "browser-pick")).toMatchObject({ ok: true });
    expect(w.r.svc.store.pickByPickId("browser-pick")).toMatchObject({ surface: "home", by: "mk" });
    expect(relays(w.r)).toBe(0);
    await pollN(w.r, 6);
    expect(w.r.fake.comments.map((c) => c.body).join("\n")).not.toContain("via Claude Code");
    const feed = buildFeed(w.r.db, "Autarch", "thr_a", Date.parse(w.r.env.now()));
    expect([...feed.own, ...feed.project].map(renderLine).join("\n")).not.toContain("via Claude Code");
  });

  it("refuses a browser-path pick that claims claude-code without evidence, and a relay row on a browser pick", async () => {
    const { w, g1 } = await ready();
    const d = w.r.svc.store.decision(g1.id) as { revision: string };
    expect(() => w.r.svc.pick(g1.id, "a", d.revision, "no-evidence", "mk", "claude-code" as never)).toThrow();
    expect(picks(w.r).n).toBe(0);
  });

  it("records a multi-answer pick with every question answered", async () => {
    const { w, g1 } = await ready({ ask: { questions: QUESTIONS, options: [] } });
    const p = payloadFor(w, KEY, { option_id: "answers", answers: { ui: "web", pace: "turns" } });
    expect(await relayPick(envelope(w, p), w.deps())).toMatchObject({ ok: true, option_id: "answers" });
    const pick = w.r.svc.store.pickByPickId(p.pick_id)!;
    expect(pick.surface).toBe("claude-code");
    expect(pick.reason).toContain("Web");
    expect(pick.reason).toContain("Turn-based");
    expect(w.r.svc.store.decision(g1.id)).toBeTruthy();
  });
  it("refuses a multi-pick with a missing, extra or unknown answer, and answers on an ordinary card", async () => {
    const { w } = await ready({ ask: { questions: QUESTIONS, options: [] } });
    for (const answers of [null, { ui: "web" }, { ui: "web", pace: "nope" }, { ui: "web", pace: "turns", extra: "x" }]) {
      const out = await relayPick(envelope(w, payloadFor(w, KEY, { option_id: "answers", answers })), w.deps());
      expect(out).toMatchObject({ ok: false, status: 400 });
    }
    expect(picks(w.r).n).toBe(0);
    const o = await ready({});
    // a second world, ordinary card: answers are refused
    expect(await relayPick(envelope(o.w, payloadFor(o.w, KEY, { answers: { ui: "web" } })), o.w.deps())).toMatchObject({ ok: false, status: 400 });
  });

  it("lets Bring back reopen a relayed pick as the next generation, which can be relayed again", async () => {
    const { w, t, g1 } = await ready();
    const p = payloadFor(w, KEY);
    expect(await relayPick(envelope(w, p), w.deps())).toMatchObject({ ok: true });
    await pollN(w.r, 5);
    w.r.edit(t, { status: "done" });
    await pollN(w.r, 3);
    expect(w.r.cardRow(t.id).state).toBe("ruled");
    const back = w.r.dele.bringBack(t.id, g1.id, "thr_a", {}, undefined, "unknown");
    if (!back.ok) throw new Error(back.error);
    await pollN(w.r, 5);
    // The old pick id and the old decision are dead; the fresh generation takes a fresh signed pick.
    // Re-signed with a fresh time, since the polling above ran the clock past the ten minute window.
    expect(await relayPick(envelope(w, { ...p, signed_at: iso(w.r.env.clock.t) }), w.deps())).toMatchObject({ ok: false, status: 409 });
    const stale = payloadFor(w, KEY, { decision_id: g1.id });
    expect(await relayPick(envelope(w, stale), w.deps())).toMatchObject({ ok: false, status: 409 });
    const fresh = payloadFor(w, KEY, { option_id: "b" });
    expect(fresh.decision_id).toBe(back.decision_id);
    expect(await relayPick(envelope(w, fresh), w.deps())).toMatchObject({ ok: true, decision_id: back.decision_id, option_id: "b" });
    expect(relays(w.r)).toBe(2);
  });

  describe("refusals", () => {
    const expectNothing = (w: World) => { expect(picks(w.r).n).toBe(0); expect(relays(w.r)).toBe(0); };

    it("a forged signature (signed over different bytes)", async () => {
      const { w } = await ready();
      const p = payloadFor(w, KEY);
      const out = await relayPick(envelope(w, p, { signText: canonicalJson({ ...p, option_id: "b" }) }), w.deps());
      expect(out).toMatchObject({ ok: false, status: 403 });
      expectNothing(w);
    });
    it("a key that is not in the signers file", async () => {
      const { w } = await ready();
      const out = await relayPick(envelope(w, payloadFor(w, KEY), { signer: makeSigner() }), w.deps());
      expect(out).toMatchObject({ ok: false, status: 403 });
      expectNothing(w);
    });
    it("a signers file owned by someone other than the trusted user", async () => {
      const { w } = await ready();
      const deps = { ...w.deps(), verify: { ...w.t.verify, trustedUid: process.getuid!() + 1 } };
      expect(await relayPick(envelope(w, payloadFor(w, KEY)), deps)).toMatchObject({ ok: false, status: 500, error: expect.stringContaining("trust file refused") });
      expectNothing(w);
    });
    it("a group-writable signers file", async () => {
      const { w } = await ready();
      chmodSync(w.t.path, 0o664);
      expect(await relayPick(envelope(w, payloadFor(w, KEY)), w.deps())).toMatchObject({ ok: false, status: 500, error: expect.stringContaining("writable") });
      expectNothing(w);
    });
    it("a replayed pick id: one pick, one relay row, however it is retried", async () => {
      const { w } = await ready();
      const e = envelope(w, payloadFor(w, KEY));
      expect(await relayPick(e, w.deps())).toMatchObject({ ok: true });
      expect(await relayPick(e, w.deps())).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("replay") });
      expect(picks(w.r).n).toBe(1);
      expect(relays(w.r)).toBe(1);
    });
    it("a pick id first seen in a browser pick", async () => {
      const { w, g1 } = await ready();
      const id = randomUUID();
      const env = envelope(w, payloadFor(w, KEY, { pick_id: id }));
      expect(w.r.mkPick(g1.id, id)).toMatchObject({ ok: true });
      expect(await relayPick(env, w.deps())).toMatchObject({ ok: false, status: 409 });
      expect(relays(w.r)).toBe(0);
    });
    it("a refused attempt leaves the pick id free for a corrected pick", async () => {
      const { w } = await ready();
      const id = randomUUID();
      expect(await relayPick(envelope(w, payloadFor(w, KEY, { pick_id: id, option_id: "zzz" })), w.deps())).toMatchObject({ ok: false, status: 400 });
      expect(await relayPick(envelope(w, payloadFor(w, KEY, { pick_id: id })), w.deps())).toMatchObject({ ok: true });
    });
    it("a signing time more than ten minutes old, and one just inside the window", async () => {
      const { w } = await ready();
      const now = w.r.env.clock.t;
      expect(await relayPick(envelope(w, payloadFor(w, KEY, { signed_at: iso(now - SIGNED_AT_MAX_AGE_MS - 2000) })), w.deps())).toMatchObject({ ok: false, status: 403, error: expect.stringContaining("10 minutes") });
      expectNothing(w);
      expect(await relayPick(envelope(w, payloadFor(w, KEY, { signed_at: iso(now - SIGNED_AT_MAX_AGE_MS + 5000) })), w.deps())).toMatchObject({ ok: true });
    });
    it("a signing time in the future, beyond the 60 second skew", async () => {
      const { w } = await ready();
      const now = w.r.env.clock.t;
      expect(await relayPick(envelope(w, payloadFor(w, KEY, { signed_at: iso(now + SIGNED_AT_MAX_SKEW_MS + 3000) })), w.deps())).toMatchObject({ ok: false, status: 403, error: expect.stringContaining("future") });
      expectNothing(w);
      expect(await relayPick(envelope(w, payloadFor(w, KEY, { signed_at: iso(now + SIGNED_AT_MAX_SKEW_MS - 5000) })), w.deps())).toMatchObject({ ok: true });
    });
    it("a stale revision: the card changed after the Mac read it", async () => {
      const { w, t } = await ready();
      const p = payloadFor(w, KEY);
      w.r.edit(t, { description: w.r.desc({ key: REQ, question: "A different question now?" }) });
      await pollN(w.r, 4);
      expect(await relayPick(envelope(w, p), w.deps())).toMatchObject({ ok: false, status: 409 });
      expectNothing(w);
      expect(await relayPick(envelope(w, { ...p, pick_id: randomUUID(), revision: "0".repeat(16) }), w.deps())).toMatchObject({ ok: false, status: 409 });
    });
    it("the right revision of another decision", async () => {
      const { w } = await ready();
      expect(await relayPick(envelope(w, payloadFor(w, KEY, { decision_id: "dec-other" })), w.deps())).toMatchObject({ ok: false, status: 409 });
      expectNothing(w);
    });
    it("an unknown card key, and a key with no open decision", async () => {
      const { w, g1 } = await ready();
      const p = payloadFor(w, KEY);
      expect(await relayPick(envelope(w, { ...p, key: "no-such-key" }), w.deps())).toMatchObject({ ok: false, status: 404 });
      expect(w.r.mkPick(g1.id, "browser-first")).toMatchObject({ ok: true });
      expect(await relayPick(envelope(w, p), w.deps())).toMatchObject({ ok: false, status: 409 });
      expect(relays(w.r)).toBe(0);
    });
    it("an option that is not on the card, and own-words or virtual options", async () => {
      const { w } = await ready();
      for (const option_id of ["zzz", "other", "mk-own-words", "answers", "A"]) {
        const out = await relayPick(envelope(w, payloadFor(w, KEY, { option_id, reason: "my own words" })), w.deps());
        expect(out, option_id).toMatchObject({ ok: false, status: 400 });
      }
      expectNothing(w);
    });
    it("a payload that is not in canonical form, repeats a key, adds a field or breaks a field rule", async () => {
      const { w } = await ready();
      const p = payloadFor(w, KEY);
      const canon = canonicalJson(p);
      const cases: Record<string, string> = {
        spaced: canon.replace(/,/g, ", "),
        reordered: JSON.stringify(p),
        duplicate: canon.replace('"v":1', '"v":1,"v":1'),
        extra: canonicalJson({ ...p, extra: 1 }),
        "pick id not v4": canonicalJson({ ...p, pick_id: "11111111-1111-1111-1111-111111111111" }),
        "bad session": canonicalJson({ ...p, session_id: "a b;rm -rf" }),
        "bad host": canonicalJson({ ...p, host: "a/b" }),
        "local time": canonicalJson({ ...p, signed_at: "2026-09-26T14:03:00+00:00" }),
        "wrong version": canonicalJson({ ...p, v: 2 }),
        "not json": "{nope",
        array: "[]",
      };
      for (const [name, text] of Object.entries(cases)) {
        expect(await relayPick(envelope(w, text), w.deps()), name).toMatchObject({ ok: false, status: 400 });
      }
      expectNothing(w);
    });
    it("a request that is not a base64 envelope, or is oversize", async () => {
      const { w } = await ready();
      const { PAYLOAD_MAX_BYTES } = await import("../relaysig.js");
      const over = "a".repeat(Math.ceil((PAYLOAD_MAX_BYTES + 1) / 3) * 4 + 4);
      for (const bad of [null, {}, { payload_b64: "x", signature_b64: "y" }, { payload_b64: 1, signature_b64: 2 }, { payload_b64: over, signature_b64: "AAAA" }, "text"]) {
        expect(await relayPick(bad, w.deps()), JSON.stringify(bad).slice(0, 30)).toMatchObject({ ok: false, status: 400 });
      }
      expectNothing(w);
    });
    it("names what is wrong with a request: not base64 versus too large", async () => {
      const { w } = await ready();
      const { PAYLOAD_MAX_BYTES } = await import("../relaysig.js");
      const over = "a".repeat(Math.ceil((PAYLOAD_MAX_BYTES + 1) / 3) * 4 + 4);
      const notB64 = await relayPick({ payload_b64: "not base64!", signature_b64: "AAAA" }, w.deps());
      expect(notB64).toMatchObject({ ok: false, status: 400 });
      expect((notB64 as { error: string }).error).toMatch(/must be base64/);
      const tooBig = await relayPick({ payload_b64: over, signature_b64: "AAAA" }, w.deps());
      expect(tooBig).toMatchObject({ ok: false, status: 400 });
      expect((tooBig as { error: string }).error).toMatch(/larger than the .*byte limit/);
      expect((tooBig as { error: string }).error).not.toMatch(/must be base64/);
      expectNothing(w);
    });
    it("an unavailable verifier changes nothing and is reported as a server fault", async () => {
      const { w } = await ready();
      const deps = { ...w.deps(), verify: { ...w.t.verify, sshKeygen: "/nonexistent/ssh-keygen" } };
      expect(await relayPick(envelope(w, payloadFor(w, KEY)), deps)).toMatchObject({ ok: false, status: 500 });
      expectNothing(w);
    });
  });

  describe("concurrency and partial failure", () => {
    it("records exactly one pick when the same signed request arrives five times at once", async () => {
      const { w } = await ready();
      const e = envelope(w, payloadFor(w, KEY));
      const outs = await Promise.all(Array.from({ length: 5 }, () => relayPick(e, w.deps())));
      expect(outs.filter((o) => o.ok)).toHaveLength(1);
      expect(outs.filter((o) => !o.ok).every((o) => !o.ok && o.status === 409)).toBe(true);
      expect(picks(w.r).n).toBe(1);
      expect(relays(w.r)).toBe(1);
    });
    it("records exactly one pick when five different signed picks race for one decision", async () => {
      const { w } = await ready();
      const outs = await Promise.all(Array.from({ length: 5 }, (_, i) => relayPick(envelope(w, payloadFor(w, KEY, { option_id: i % 2 ? "a" : "b" })), w.deps())));
      expect(outs.filter((o) => o.ok)).toHaveLength(1);
      expect(picks(w.r).n).toBe(1);
      expect(relays(w.r)).toBe(1);
    });
    it("a relayed pick racing a browser pick leaves one winner and no orphan evidence", async () => {
      const { w, g1 } = await ready();
      const e = envelope(w, payloadFor(w, KEY));
      const [a, b] = await Promise.all([relayPick(e, w.deps()), Promise.resolve(w.r.mkPick(g1.id, "browser-race"))]);
      expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
      expect(picks(w.r).n).toBe(1);
      expect(relays(w.r)).toBe(a.ok ? 1 : 0);
    });
    it("a failure while recording the evidence rolls the pick back, frees the pick id and a retry then succeeds", async () => {
      const { w } = await ready();
      const p = payloadFor(w, KEY);
      w.r.db.exec("CREATE TEMP TRIGGER fail_relay BEFORE INSERT ON relay_picks BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      const first = await relayPick(envelope(w, p), w.deps()).then((o) => o, (e) => ({ ok: false as const, status: 500, error: String(e) }));
      expect(first.ok).toBe(false);
      expect(picks(w.r).n).toBe(0);
      expect(relays(w.r)).toBe(0);
      expect(w.r.svc.store.pickByPickId(p.pick_id)).toBeUndefined();
      w.r.db.exec("DROP TRIGGER fail_relay");
      expect(await relayPick(envelope(w, p), w.deps())).toMatchObject({ ok: true });
      expect(picks(w.r).n).toBe(1);
      expect(relays(w.r)).toBe(1);
    });
    it("survives a restart: the recorded pick and its evidence read back, and the pick id stays used", async () => {
      const { w } = await ready();
      const e = envelope(w, payloadFor(w, KEY));
      expect(await relayPick(e, w.deps())).toMatchObject({ ok: true });
      w.r.restart();
      expect(await relayPick(e, w.deps())).toMatchObject({ ok: false, status: 409 });
      expect(relays(w.r)).toBe(1);
    });
  });

  it("evidence rows cannot be edited or deleted once written", async () => {
    const { w } = await ready();
    const p = payloadFor(w, KEY);
    await relayPick(envelope(w, p), w.deps());
    expect(() => w.r.db.prepare("UPDATE relay_picks SET host = 'x'").run()).toThrow();
    expect(() => w.r.db.prepare("DELETE FROM relay_picks").run()).toThrow();
  });
});

describe("relay-card and relay-pick on the home CLI", () => {
  async function cliWorld() {
    const x = await ready();
    const { w } = x;
    const cli = homeCli({
      svc: w.r.svc, asks: new Asks(w.r.svc), catchup: new Catchup(w.r.svc, w.r.dele),
      rule: (id, option, reason, ctx) => w.r.dele.rule(id, option, reason, ctx), isVizier: () => false,
      relayPick: (env) => relayPick(env, w.deps()),
    });
    return { ...x, run: (argv: string[]) => Promise.resolve(cli.run(argv, {})) };
  }
  async function claimWorld() {
    const x = await cliWorld();
    const claim = (session = "asker", decision = x.g1.id, revision = x.g1.revision) =>
      x.run(["relay-claim", x.t.key, "--session", session, "--decision", decision, "--revision", revision]);
    const stored = () => x.w.r.svc.store.setting(`relay-claim:${x.t.id}`);
    const queued = () => buildQueue(x.w.r.svc, new Asks(x.w.r.svc)).rows[0]?.ask?.claim;
    return { ...x, claim, stored, queued };
  }
  it("holds the SQLite write lock from the eligibility check until the session claim is committed", async () => {
    const { w, g1, t, claim } = await claimWorld();
    const second = w.r.env.open();
    second.store.db.pragma("busy_timeout = 0");
    const compete = () => claimRelayCard(second, t.key, g1.id, g1.revision, "competitor");
    const checkCard = w.r.svc.cardRefusal.bind(w.r.svc);
    const competed = vi.spyOn(w.r.svc, "cardRefusal").mockImplementationOnce((...args) => {
      expect(compete).toThrow(/database is locked/);
      return checkCard(...args);
    });
    try {
      expect((await claim()).exitCode).toBe(0);
      expect(competed).toHaveBeenCalledOnce();
      expect(compete()).toMatchObject({ ok: false, status: 409, claim: { session_id: "asker" } });
    } finally { competed.mockRestore(); second.store.db.close(); }
  });
  it("keeps ordinary readback available when the historical answer evidence is unreadable", async () => {
    const { w, g1 } = await ready({ ask: { questions: QUESTIONS, options: [] } });
    expect(w.r.svc.store.recordPick({ decision_id: g1.id, pick_id: "old", revision: g1.revision,
      option_id: "answers", by: "mk", surface: "home", reason: "ui: Web; pace: Turn-based" })).toMatchObject({ ok: true });
    w.r.db.prepare("UPDATE events SET detail_json = '{' WHERE type = 'picked' AND decision_id = ?").run(g1.id);
    expect(w.r.svc.readPickAction({ pick_id: "old" })).toMatchObject({
      ok: true, kind: "no-action", pick_id: "old", answers: "unavailable",
    });
  });
  it("renews only the claiming session and rejects a competitor until the exact expiry", async () => {
    const { w, claim, queued, stored } = await claimWorld();
    const start = w.r.env.clock.t;
    const first = await claim();
    expect(first.exitCode, first.stderr).toBe(0);
    expect(queued()?.expires_at).toBe(new Date(start + 600_000).toISOString());
    w.r.advance(60_000);
    expect((await claim()).exitCode).toBe(0);
    const renewed = queued();
    expect(renewed?.expires_at).toBe(new Date(start + 660_000).toISOString());
    w.r.advance(599_999);
    const before = stored();
    const other = await claim("other");
    expect(other.exitCode).toBe(5);
    expect(JSON.parse(other.stdout!)).toEqual(renewed);
    expect(stored()).toBe(before);
    w.r.advance(1);
    expect(queued()).toBeUndefined();
    expect((await claim("other")).exitCode).toBe(0);
    expect(queued()?.session_id).toBe("other");
  });
  it("voids a claim on revision change and refuses stale identifiers without changing the stored claim", async () => {
    const { w, t, g1, claim, stored, queued } = await claimWorld();
    expect((await claim()).exitCode).toBe(0);
    const before = stored();
    w.r.edit(t, { description: w.r.desc({ key: REQ, question: "A replacement question?" }) });
    await w.r.poll();
    const next = w.r.gens(t.id)[1];
    expect(next.revision).not.toBe(g1.revision);
    expect(queued()).toBeUndefined();
    expect((await claim()).exitCode).toBe(5);
    expect((await claim("other", next.id, g1.revision)).exitCode).toBe(5);
    expect((await claim("other", g1.id, next.revision)).exitCode).toBe(5);
    expect(stored()).toBe(before);
    expect((await claim("other", next.id, next.revision)).exitCode).toBe(0);
  });
  it.each(["held", "closed"])("refuses a claim on a %s card without writing", async (state) => {
    const { w, t, claim, stored } = await claimWorld();
    if (state === "held") w.r.svc.hold(t.id, "waiting", "vizier", { until: "2099-01-05" });
    else w.r.db.prepare("UPDATE cards SET state = 'closed' WHERE task_id = ?").run(t.id);
    expect((await claim()).exitCode).toBe(5);
    expect(stored()).toBeUndefined();
  });
  it("still counts a claimed card as waiting for a Home answer", async () => {
    const { w, claim, queued } = await claimWorld();
    expect((await claim()).exitCode).toBe(0);
    expect(queued()?.session_id).toBe("asker");
    expect(waitingNow(w.r.svc, w.r.dele, new Catchup(w.r.svc, w.r.dele))).toMatchObject({ total: 1, decide: 1, held: 0 });
  });
  it("keeps the claim on refusal and when the pick transaction rolls back", async () => {
    const { w, g1, claim, stored } = await claimWorld();
    expect((await claim()).exitCode).toBe(0);
    const before = stored();
    expect(w.r.mkPick(g1.id, "invalid", "missing")).toMatchObject({ ok: false, status: 400 });
    expect(stored()).toBe(before);
    w.r.db.exec("CREATE TEMP TRIGGER fail_pick BEFORE INSERT ON events WHEN NEW.type = 'picked' BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
    expect(() => w.r.mkPick(g1.id)).toThrow("test rollback");
    expect(stored()).toBe(before);
    expect(picks(w.r).n).toBe(0);
  });
  it.each(["home", "claude-code"])("clears the claim when %s commits first and keeps that pick after a conflict", async (first) => {
    const { w, g1, claim, stored } = await claimWorld();
    const p = payloadFor(w, KEY);
    const signed = envelope(w, p);
    expect((await claim("another-session")).exitCode).toBe(0);
    expect(stored()).toBeDefined();
    const home = () => w.r.mkPick(g1.id, "browser", "b");
    const relay = () => relayPick(signed, w.deps());
    if (first === "home") {
      expect(home()).toMatchObject({ ok: true });
      expect(await relay()).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("no open decision") });
    } else {
      expect(await relay()).toMatchObject({ ok: true });
      expect(home()).toMatchObject({ ok: false, status: 409, error: "already ruled" });
      expect(await relay()).toMatchObject({ ok: false, status: 409, error: "replay: this pick id was already used" });
    }
    expect(stored()).toBeUndefined();
    expect(picks(w.r).n).toBe(1);
    const pickId = first === "home" ? "browser" : p.pick_id;
    expect(w.r.svc.readPickAction({ pick_id: pickId })).toMatchObject({
      ok: true, kind: "no-action", ordinary_continuation: true, decision_id: g1.id, generation: 1,
      pick_id: pickId, option_id: first === "home" ? "b" : "a", revision: g1.revision, surface: first,
    });
  });
  it("reads the ordinary option, revision, reason and surface by original pick id", async () => {
    const { w, g1, run } = await cliWorld();
    expect(await w.r.validatedMkPick(g1.id, "chosen", "b", "Per day works")).toMatchObject({ ok: true });
    const read = await run(["pick-action", "--pick", "chosen", "--json"]);
    expect(JSON.parse(read.stdout!)).toEqual({
      ok: true, kind: "no-action", ordinary_continuation: true, pick_id: "chosen", decision_id: g1.id,
      generation: 1, option_id: "b", revision: g1.revision, surface: "home", reason: "Per day works",
    });
  });
  it.each(["home", "claude-code", "historical", "historical signed"])("reads structured multi-answer IDs for %s or explicitly reports missing history", async (surface) => {
    const { w, g1 } = await ready({ ask: { questions: QUESTIONS, options: [] } });
    const answers = { ui: "web", pace: "turns" };
    const pickId = randomUUID();
    if (surface === "historical") {
      expect(w.r.svc.store.recordPick({ decision_id: g1.id, pick_id: pickId, revision: g1.revision,
        option_id: "answers", by: "mk", surface: "home", reason: "ui: Web; pace: Turn-based" })).toMatchObject({ ok: true });
    } else if (surface === "home") {
      expect(w.r.svc.pick(g1.id, "answers", g1.revision, pickId, "mk", "home", "my note", undefined, undefined, answers)).toMatchObject({ ok: true });
    } else {
      const p = payloadFor(w, KEY, { pick_id: pickId, option_id: "answers", answers });
      expect(await relayPick(envelope(w, p), w.deps())).toMatchObject({ ok: true });
      if (surface === "historical signed") {
        w.r.db.prepare("UPDATE events SET detail_json = json_remove(detail_json, '$.answers') WHERE type = 'picked' AND decision_id = ?").run(g1.id);
      }
    }
    w.r.restart();
    expect(w.r.svc.readPickAction({ pick_id: pickId })).toMatchObject({
      kind: "no-action", option_id: "answers", answers: surface === "historical" ? "unavailable" : answers,
    });
  });
  it("relay-card prints the live decision, revision and options and grants nothing", async () => {
    const { w, g1, run } = await cliWorld();
    const out = await run(["relay-card", KEY]);
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.stdout!)).toMatchObject({ key: KEY, decision_id: g1.id, options: [{ id: "a" }, { id: "b" }] });
    expect(picks(w.r).n).toBe(0);
    expect((await run(["relay-card", "nope"])).exitCode).toBe(1);
  });
  it("relay-pick records a signed pick, then exits 5 for a replay and 2 for a bad option", async () => {
    const { w, run } = await cliWorld();
    const e = envelope(w, payloadFor(w, KEY));
    const badEnv = envelope(w, payloadFor(w, KEY, { option_id: "zzz" }));
    // A bad option is refused first (exit 2); once the pick is recorded the card is decided, so later attempts are conflicts (exit 5).
    expect((await run(["relay-pick", "--request", JSON.stringify(badEnv)])).exitCode).toBe(2);
    const ok = await run(["relay-pick", "--request", JSON.stringify(e)]);
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout!)).toMatchObject({ ok: true, option: "a", key: KEY, signer: w.s.fingerprint });
    expect((await run(["relay-pick", "--request", JSON.stringify(e)])).exitCode).toBe(5);
    expect((await run(["relay-pick", "--request", JSON.stringify(badEnv)])).exitCode).toBe(5);
    expect((await run(["relay-pick", "--request", "not json"])).exitCode).toBe(2);
    expect(picks(w.r).n).toBe(1);
  });
  it("relay-pick is refused when no relay is wired", async () => {
    const { w } = await ready();
    const cli = homeCli({ svc: w.r.svc, asks: new Asks(w.r.svc), catchup: new Catchup(w.r.svc, w.r.dele), rule: (i, o, rs, c) => w.r.dele.rule(i, o, rs, c), isVizier: () => false });
    expect((await Promise.resolve(cli.run(["relay-pick", "--request", "{}"], {}))).exitCode).toBe(1);
  });
});

describe("review fixes for the relay pick", () => {
  const epoch = new Date("1970-01-01T00:00:00.000Z").toISOString();

  describe("stats", () => {
    it("counts a relayed pick as claude-code, never as cli", async () => {
      const { w } = await ready();
      expect(await relayPick(envelope(w, payloadFor(w, KEY)), w.deps())).toMatchObject({ ok: true });
      expect(w.r.svc.stats(epoch).picks_by_surface).toEqual({ "claude-code": 1 });
    });
    it("still counts a browser pick as home", async () => {
      const { w, g1 } = await ready();
      expect(w.r.mkPick(g1.id, "browser-pick")).toMatchObject({ ok: true });
      expect(w.r.svc.stats(epoch).picks_by_surface).toEqual({ home: 1 });
    });
  });

  describe("a card the Mac may not sign", () => {
    it("a closed card (a canceled override or Bring back) is neither shown nor pickable, and stays closed", async () => {
      const { w } = await ready();
      const p = payloadFor(w, KEY);
      w.r.db.prepare("UPDATE cards SET state = 'closed' WHERE card_key = ?").run(KEY);
      expect(relayCardView(w.r.svc, KEY)).toMatchObject({ ok: false, status: 409 });
      expect(await relayPick(envelope(w, p), w.deps())).toMatchObject({ ok: false, status: 409 });
      expect(picks(w.r).n).toBe(0);
      expect(relays(w.r)).toBe(0);
      expect(w.r.db.prepare("SELECT state FROM cards WHERE card_key = ?").get(KEY)).toMatchObject({ state: "closed" });
    });
    it("a held card is not shown, and a pick signed before the hold is refused", async () => {
      const { w } = await ready();
      const p = payloadFor(w, KEY);
      expect(w.r.svc.hold(KEY, "waiting on the script", "thr_viz", { until: "2099-01-05" })).toMatchObject({ ok: true });
      expect(relayCardView(w.r.svc, KEY)).toMatchObject({ ok: false, status: 409 });
      expect(await relayPick(envelope(w, p), w.deps())).toMatchObject({ ok: false, status: 409 });
      expect(picks(w.r).n).toBe(0);
    });
    it("a card whose project root is not verified is not shown, and a pick on it is refused", async () => {
      const { w } = await ready();
      const p = payloadFor(w, KEY);
      w.r.db.prepare("UPDATE cards SET root_state = 'unverified' WHERE card_key = ?").run(KEY);
      expect(relayCardView(w.r.svc, KEY)).toMatchObject({ ok: false, status: 403 });
      expect(await relayPick(envelope(w, p), w.deps())).toMatchObject({ ok: false, status: 403 });
      expect(picks(w.r).n).toBe(0);
    });
  });

  describe("eligibility is re-checked inside the recording transaction", () => {
    // The card changes after the request was read and checked, in the window before the pick is recorded: the transaction
    // itself must refuse, with nothing recorded and no relay evidence.
    const changes: Record<string, { status: number; change: (w: World) => void }> = {
      held: { status: 409, change: (w) => { expect(w.r.svc.hold(KEY, "waiting on the script", "thr_viz", { until: "2099-01-05" })).toMatchObject({ ok: true }); } },
      closed: { status: 409, change: (w) => { w.r.db.prepare("UPDATE cards SET state = 'closed' WHERE card_key = ?").run(KEY); } },
      deleted: { status: 404, change: (w) => { w.r.db.prepare("UPDATE cards SET deleted_at = ? WHERE card_key = ?").run(w.r.env.now(), KEY); } },
      unbound: { status: 403, change: (w) => { w.r.db.prepare("UPDATE cards SET root_state = 'unbound' WHERE card_key = ?").run(KEY); } },
    };
    for (const [name, { status, change }] of Object.entries(changes)) {
      it(`a card that becomes ${name} between the checks and the transaction is refused, and nothing is recorded`, async () => {
        const { w, g1 } = await ready();
        const e = envelope(w, payloadFor(w, KEY));
        const real = w.r.svc.withValidatedPick.bind(w.r.svc);
        const spy = vi.spyOn(w.r.svc, "withValidatedPick").mockImplementation(((...a: Parameters<typeof real>) => { change(w); return real(...a); }) as typeof real);
        const out = await relayPick(e, w.deps());
        expect(spy).toHaveBeenCalledTimes(1);
        expect(out).toMatchObject({ ok: false, status });
        expect(picks(w.r).n).toBe(0);
        expect(relays(w.r)).toBe(0);
        expect(w.r.svc.store.decision(g1.id)).toMatchObject({ id: g1.id });
        expect(w.r.db.prepare("SELECT state FROM cards WHERE card_key = ?").get(KEY)).not.toMatchObject({ state: "ruled" });
      });
    }
    it("a person's own pick on a closed card still rules it (only a relayed pick needs an open card)", async () => {
      const { w, g1 } = await ready();
      w.r.db.prepare("UPDATE cards SET state = 'closed' WHERE card_key = ?").run(KEY);
      expect(w.r.mkPick(g1.id, "browser-after-close")).toMatchObject({ ok: true });
      expect(picks(w.r).n).toBe(1);
    });
    it("the eligible case still records one pick and one relay row (the check does not refuse a good card)", async () => {
      const { w } = await ready();
      const spy = vi.spyOn(w.r.svc, "withValidatedPick");
      expect(await relayPick(envelope(w, payloadFor(w, KEY)), w.deps())).toMatchObject({ ok: true });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(picks(w.r).n).toBe(1);
      expect(relays(w.r)).toBe(1);
    });
  });

  describe("a card whose option carries an on_pick declaration", () => {
    const declaration = { schema: 1, target_thread: "thr_target", reversible: true, subject: { kind: "none" }, ruling: { bead: null, under: [] } };
    const ask = { options: [{ id: "a", label: "Blue", kind: "instruction", instruction: "Use blue.", reversible: true, on_pick: declaration }, { id: "b", label: "Wait", kind: "ruling-only" }] };
    const evidence = async (id: string) => ({ schema: 1 as const, thread_id: id, title: "Work", project_id: "p", project_name: "Project", archived: false, deleted: false, observed_at: "2026-01-01T00:00:00Z" });
    async function onPickWorld() {
      const r = rig({ svc: { readTargetEvidence: evidence } }); const s = makeSigner(); const t = makeTrust([s]);
      const w: World = { r, s, t, deps: () => ({ svc: r.svc, verify: t.verify, now: () => r.env.clock.t }) };
      r.enableDelegation();
      const c = await opened(r, { ask, blocks: "thread:thr_target" });
      KEY = c.t.key;
      return { w, ...c };
    }
    it("is recorded through the validated entry, as claude-code, with its relay evidence", async () => {
      const { w, g1 } = await onPickWorld();
      const p = payloadFor(w, KEY);
      const out = await relayPick(envelope(w, p), w.deps());
      expect(out).toMatchObject({ ok: true, decision_id: g1.id, option_id: "a" });
      expect(w.r.svc.store.pickByPickId(p.pick_id)).toMatchObject({ by: "mk", surface: "claude-code" });
      expect(relays(w.r)).toBe(1);
    });
    it("is still refused when the card is held in the window before the transaction", async () => {
      const { w } = await onPickWorld();
      const e = envelope(w, payloadFor(w, KEY));
      const real = w.r.svc.withValidatedPick.bind(w.r.svc);
      vi.spyOn(w.r.svc, "withValidatedPick").mockImplementation(((...a: Parameters<typeof real>) => { w.r.svc.hold(KEY, "waiting", "thr_viz", { until: "2099-01-05" }); return real(...a); }) as typeof real);
      expect(await relayPick(e, w.deps())).toMatchObject({ ok: false, status: 409 });
      expect(picks(w.r).n).toBe(0);
      expect(relays(w.r)).toBe(0);
    });
  });

  describe("answers: the Mac signer's shape and a cap", () => {
    it("refuses more answers than a card can ask, and an answer id the Mac would not sign", async () => {
      const { w } = await ready({ ask: { questions: QUESTIONS, options: [] } });
      const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`q${i}`, "x"]));
      for (const answers of [many, { "has space": "web", pace: "turns" }, { ui: "web", pace: "x".repeat(200) }]) {
        expect(await relayPick(envelope(w, payloadFor(w, KEY, { option_id: "answers", answers })), w.deps()), JSON.stringify(answers).slice(0, 40)).toMatchObject({ ok: false, status: 400 });
      }
      expect(picks(w.r).n).toBe(0);
    });
  });

  describe("payload text: parse first, then scan for repeated keys", () => {
    const TRUNCATED = ["[1", '{"a":[1}', "[", "[[[", '{"a":[1,2', '{"a":1', '{"a"', '{"a":', "{", '{"a":"x', '"abc', "[1,", '[1 2]', '{"a" 1}', '{"a":1 "b":2}', "[1}", '{"a":1]'];
    it("the duplicate-key scan still reads ordinary JSON correctly", () => {
      const valid = '{"a":[1,{"b":2},[3,"x"]],"c":{"d":null,"e":true},"f":"g\\"h"}';
      expect(hasDuplicateKeys(valid)).toBe(false);
      expect(hasDuplicateKeys(' { "a" : [ 1 , 2 ] , "b" : { } } ')).toBe(false);
      expect(hasDuplicateKeys("[]")).toBe(false);
      expect(hasDuplicateKeys('{"a":{"k":1},"b":{"k":2}}')).toBe(false);
      expect(hasDuplicateKeys('{"a":1,"a":2}')).toBe(true);
      expect(hasDuplicateKeys('{"a":[{"k":1,"k":2}]}')).toBe(true);
    });
    it("a signed payload that is truncated JSON is refused as not JSON, with nothing recorded", async () => {
      const { w } = await ready();
      for (const t of TRUNCATED) {
        expect(await relayPick(envelope(w, t), w.deps()), t).toMatchObject({ ok: false, status: 400, error: "payload is not JSON" });
      }
      expect(await relayPick(envelope(w, "{nope"), w.deps())).toMatchObject({ ok: false, status: 400, error: "payload is not JSON" });
      expect(await relayPick(envelope(w, canonicalJson(payloadFor(w, KEY)).replace('"v":1', '"v":1,"v":1')), w.deps())).toMatchObject({ ok: false, status: 400, error: "payload repeats a key" });
      expect(picks(w.r).n).toBe(0);
    });
  });

  describe("the verifier reports its own faults as server faults and leaks nothing", () => {
    const fds = () => readdirSync("/proc/self/fd").length;
    it("a temp directory that cannot be made is a 500 verifier fault, and the trust descriptor is closed", async () => {
      const { w } = await ready();
      const e = envelope(w, payloadFor(w, KEY));
      const before = fds();
      const saved = process.env.TMPDIR;
      process.env.TMPDIR = "/nonexistent-relay-tmp";
      try {
        for (let i = 0; i < 3; i++) expect(await relayPick(e, w.deps())).toMatchObject({ ok: false, status: 500 });
      } finally {
        if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
      }
      expect(fds()).toBe(before);
      expect(picks(w.r).n).toBe(0);
    });
    it("an ssh-keygen killed by a signal is a 500 verifier fault, not a bad signature", async () => {
      const { w } = await ready();
      const dir = tempDir("relay-fake-");
      const fake = join(dir, "ssh-keygen");
      writeFileSync(fake, "#!/bin/sh\nkill -9 $$\n", { mode: 0o755 });
      chmodSync(fake, 0o755);
      const text = canonicalJson(payloadFor(w, KEY));
      const r = await verifyRelaySignature(Buffer.from(text), sign(w.s, text), { ...w.t.verify, sshKeygen: fake });
      expect(r).toMatchObject({ ok: false, status: 500, code: "verifier-unavailable" });
    });
    it("a trust path that is a named pipe is refused at once instead of blocking the open", async () => {
      const { w } = await ready();
      rmSync(w.t.path);
      execFileSync("/usr/bin/mkfifo", [w.t.path]);
      const text = canonicalJson(payloadFor(w, KEY));
      expect(await verifyRelaySignature(Buffer.from(text), sign(w.s, text), w.t.verify)).toMatchObject({ ok: false, status: 500, code: "trust-file" });
    });
  });

  describe("the relay-pick command", () => {
    it("reports an unexpected failure as a server fault (exit 3) and not as a crash", async () => {
      const { w } = await ready();
      const cli = homeCli({
        svc: w.r.svc, asks: new Asks(w.r.svc), catchup: new Catchup(w.r.svc, w.r.dele),
        rule: (i, o, rs, c) => w.r.dele.rule(i, o, rs, c), isVizier: () => false,
        relayPick: () => Promise.reject(new Error("database is locked")),
      });
      const out = await Promise.resolve(cli.run(["relay-pick", "--request", JSON.stringify(envelope(w, payloadFor(w, KEY)))], {}));
      expect(out.exitCode).toBe(3);
    });
    it("takes the largest request the payload and signature limits allow", async () => {
      const { RELAY_REQUEST_LIMIT } = await import("../cli.js");
      const { PAYLOAD_MAX_BYTES, SIGNATURE_MAX_BYTES } = await import("../relaysig.js");
      const b64 = (n: number) => Math.ceil(n / 3) * 4;
      const widest = JSON.stringify({ payload_b64: "A".repeat(b64(PAYLOAD_MAX_BYTES)), signature_b64: "A".repeat(b64(SIGNATURE_MAX_BYTES)) });
      expect(Buffer.byteLength(widest)).toBeLessThanOrEqual(RELAY_REQUEST_LIMIT);
    });
    it("takes the Mac signer's whole reason limit, in UTF-16 units, and refuses one unit more", async () => {
      const { RELAY_REASON_MAX } = await import("../relaypick.js");
      expect(RELAY_REASON_MAX).toBe(20000);
      const { w } = await ready();
      const over = await relayPick(envelope(w, payloadFor(w, KEY, { reason: "x".repeat(RELAY_REASON_MAX + 1) })), w.deps());
      expect(over).toMatchObject({ ok: false, status: 400 });
      expect((over as { error: string }).error).toContain("reason");
      expect((over as { error: string }).error).toContain(String(RELAY_REASON_MAX));
      expect(picks(w.r).n).toBe(0);
      // Three UTF-8 bytes a unit is the widest plain text; it still fits the payload limit.
      expect(await relayPick(envelope(w, payloadFor(w, KEY, { reason: "\u3042".repeat(RELAY_REASON_MAX) })), w.deps())).toMatchObject({ ok: true });
    });
    it("counts an astral character as two units: 10000 fit, 10001 do not", async () => {
      const { w } = await ready();
      const over = await relayPick(envelope(w, payloadFor(w, KEY, { reason: "\u{1F600}".repeat(10001) })), w.deps());
      expect(over).toMatchObject({ ok: false, status: 400 });
      expect(picks(w.r).n).toBe(0);
      expect(await relayPick(envelope(w, payloadFor(w, KEY, { reason: "\u{1F600}".repeat(10000) })), w.deps())).toMatchObject({ ok: true });
    });
    it("refuses a reason with control characters or a lone surrogate, as the Mac signer does", async () => {
      const { w } = await ready();
      for (const reason of ["a\u0000b", "a\u0007b", "a\u001bb", "a\u007fb", "a\ud800b", "a\udc00b"]) {
        expect(await relayPick(envelope(w, payloadFor(w, KEY, { reason })), w.deps()), JSON.stringify(reason)).toMatchObject({ ok: false, status: 400 });
      }
      expect(picks(w.r).n).toBe(0);
      // Newlines and tabs are ordinary text in a reason.
      expect(await relayPick(envelope(w, payloadFor(w, KEY, { reason: "line one\n\tline two" })), w.deps())).toMatchObject({ ok: true });
    });
    it("keeps the server, payload and CLI envelope limits derived from the one reason limit", async () => {
      const { RELAY_REASON_MAX } = await import("../relaypick.js");
      const sig = await import("../relaysig.js");
      expect(sig.RELAY_REASON_MAX).toBe(RELAY_REASON_MAX);
      expect(sig.PAYLOAD_MAX_BYTES).toBeGreaterThanOrEqual(3 * RELAY_REASON_MAX);
      // The browser box allows the same number (it counts code points, so it takes at least as many characters).
      const { OTHER_MAX } = await import("../service.js");
      expect(OTHER_MAX).toBe(RELAY_REASON_MAX);
      const { homeMethods } = await import("../contract.js");
      const base = { decision_id: "d", option_id: "o", revision: "r", pick_id: "p" };
      expect(homeMethods.pick.input.safeParse({ ...base, reason: "x".repeat(RELAY_REASON_MAX) }).success).toBe(true);
      expect(homeMethods.pick.input.safeParse({ ...base, reason: "x".repeat(RELAY_REASON_MAX + 1) }).success).toBe(false);
    });
  });

  describe("relay_picks stays append-only", () => {
    it("INSERT OR REPLACE cannot overwrite a recorded row", async () => {
      const { w } = await ready();
      const p = payloadFor(w, KEY);
      await relayPick(envelope(w, p), w.deps());
      expect(() => w.r.db.exec(`INSERT OR REPLACE INTO relay_picks (pick_id, decision_id, card_key, signer_fingerprint, signer_identity, namespace, session_id, host, signed_at, verified_at, payload_sha256, payload_b64, signature_b64, trust_path, trust_sha256)
        SELECT pick_id, decision_id, card_key, signer_fingerprint, signer_identity, namespace, session_id, 'forged', signed_at, verified_at, payload_sha256, payload_b64, signature_b64, trust_path, trust_sha256 FROM relay_picks`)).toThrow();
      expect(w.r.db.prepare("SELECT host FROM relay_picks").get()).toMatchObject({ host: "mac.local" });
      expect(relays(w.r)).toBe(1);
    });
    it("a relay row needs mk's cli pick on the same decision", async () => {
      const { w, g1 } = await ready();
      const insert = (pickId: string) => w.r.db.prepare(`INSERT INTO relay_picks VALUES (?, ?, 'K', 'SHA256:x', 'mk-clavain', 'citadel-pick', 's', 'h', 't', 't', 'x', 'x', 'x', '/p', 'x')`).run(pickId, g1.id);
      expect(w.r.mkPick(g1.id, "browser-pick")).toMatchObject({ ok: true });
      expect(() => insert("browser-pick")).toThrow(); // surface is home, not cli
      expect(() => insert("no-such-pick")).toThrow();
      expect(relays(w.r)).toBe(0);
    });
  });
});
