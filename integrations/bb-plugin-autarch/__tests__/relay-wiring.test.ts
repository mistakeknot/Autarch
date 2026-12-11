// The relay verbs through wireHome, the way bb runs them (bead mk-sla01.16): registered on the plugin's CLI, safe before the
// store is open, and moving the queue when a pick is recorded. Throwaway keys and a temp trust file only.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalJson, relayCardView } from "../relaypick.js";
import { createStoreHandle } from "../store.js";
import { wireHome, type HomeConfig } from "../server.js";
import { cleanupEnvs, opened, rig, type Rig } from "./card-rig.js";
import { FakeSdk } from "./wakes-helpers.js";
import { cleanupKeys, makeSigner, makeTrust, sign } from "./relay-keys.js";

afterEach(() => { cleanupEnvs(); cleanupKeys(); });

const cfg: HomeConfig = { serveAddr: "127.0.0.1:8110", serveTokenFile: "/nope", serveProjectDirs: [], autarchBin: "autarch" };
const serve = { projects: async () => [], health: async () => ({ build: { commit: "abc" } }), healthy: async () => true };

function fakeBb() {
  const disposers: (() => void)[] = [];
  let cli: { run(argv: string[], ctx: object): unknown } | undefined;
  const bb = {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    onDispose: (fn: () => void) => disposers.push(fn),
    background: { service: () => undefined },
    events: { on: () => undefined },
    agents: { configure: () => undefined },
    cli: { register: (r: typeof cli) => (cli = r) },
    sdk: { threads: {} },
    realtime: { publish: vi.fn() },
  };
  return { bb: bb as never, published: bb.realtime.publish, disposers, run: (argv: string[]) => Promise.resolve(cli!.run(argv, {})) as Promise<{ exitCode: number; stdout?: string; stderr?: string }> };
}

async function readClosure(r: Rig, f: ReturnType<typeof fakeBb>, key: string) {
  const published = f.published.mock.calls.length;
  r.db.pragma("query_only = ON");
  try {
    const result = await f.run(["relay-card", key]);
    expect(result.exitCode).toBe(5);
    expect(result.stderr).toBeTruthy();
    expect(f.published).toHaveBeenCalledTimes(published);
    return JSON.parse(result.stdout ?? "null");
  } finally {
    r.db.pragma("query_only = OFF");
  }
}

describe("closed relay-card reports through wireHome", () => {
  async function fixture() {
    const r = rig();
    const { t, g1 } = await opened(r);
    const f = fakeBb();
    const handle = createStoreHandle(() => r.db, {});
    const { handlers } = wireHome(f.bb, handle, cfg, { serve, sdk: new FakeSdk() });
    return {
      r, t, g1, f, handlers,
      dispose: () => { f.disposers.forEach((d) => d()); handle.dispose(); },
      identity: { key: t.key, decision_id: g1.id, revision: g1.revision, generation: 1 },
    };
  }

  it("publishes a successful claim and shows it in Home's asks and queue", async () => {
    const { g1, f, t, handlers, dispose } = await fixture();
    try {
      const args = ["relay-claim", t.key, "--decision", g1.id, "--revision", g1.revision, "--session"];
      const claimed = await f.run([...args, "session-a"]);
      expect(claimed.exitCode, claimed.stderr).toBe(0);
      const claim = JSON.parse(claimed.stdout!);
      expect(claim).toMatchObject({ decision_id: g1.id, revision: g1.revision, session_id: "session-a" });
      expect((await handlers.listAsks(null)).owed[0]).toMatchObject({ ask: { claim }, held: null });
      expect((await handlers.queue({})).rows[0]).toMatchObject({ ask: { claim }, held: null });
      const busy = await f.run([...args, "session-b"]);
      expect(busy.exitCode).toBe(5);
      expect(JSON.parse(busy.stdout!)).toEqual(claim);
      expect(f.published.mock.calls).toEqual([["home-queue-changed", {}]]);
    } finally { dispose(); }
  });

  it("reports the recorded Home option even when the caller pinned a different option", async () => {
    const { r, t, g1, f, dispose, identity } = await fixture();
    try {
      const live = await f.run(["relay-card", t.key]);
      expect(live.exitCode).toBe(0);
      const pinned = { ...identity, option_id: "a" };
      expect(JSON.parse(live.stdout!)).toMatchObject({ ...identity, pick_id: null });
      r.advance(1234);
      expect(r.mkPick(g1.id, "picked-at-home", "b")).toMatchObject({ ok: true });
      const report = await readClosure(r, f, t.key);
      expect(report).toEqual({
        ...identity, pick_id: "picked-at-home", channel: "home", closed_at: r.env.now(),
        option_id: "b", option_label: "Per day", replacement_key: null,
      });
      expect(report).not.toMatchObject(pinned);
      expect(report).toMatchObject({ ...pinned, option_id: "b" });
    } finally { dispose(); }
  });

  it("reports a virtual answer's recorded label", async () => {
    const { r, t, g1, f, dispose, identity } = await fixture();
    try {
      expect(await r.validatedMkPick(g1.id, "own-words", "other", "A different suggestion")).toMatchObject({ ok: true });
      expect(await readClosure(r, f, t.key)).toMatchObject({
        ...identity, channel: "home", option_id: "other", option_label: "Other (mk's own answer)",
      });
    } finally { dispose(); }
  });

  it("reports a vizier home rule from the recorded actor and surface", async () => {
    const { r, t, g1, f, dispose, identity } = await fixture();
    try {
      r.enableDelegation();
      expect(r.vizierPick(g1.id)).toMatchObject({ ok: true });
      expect(await readClosure(r, f, t.key)).toEqual({
        ...identity, pick_id: `rule:${g1.id}`, channel: "vizier-rule", closed_at: r.env.now(),
        option_id: "a", option_label: "Per project", replacement_key: null,
      });
    } finally { dispose(); }
  });

  it("reports withdrawal using the decision's withdrawal time", async () => {
    const { r, t, f, dispose, identity } = await fixture();
    try {
      r.advance(1234);
      r.svc.cardGone(t.id, "closed", "done");
      const at = r.env.now();
      r.advance(1234);
      expect(await readClosure(r, f, t.key)).toEqual({
        ...identity, pick_id: null, channel: "withdrawn", closed_at: at, option_id: null, option_label: null, replacement_key: null,
      });
    } finally { dispose(); }
  });

  it.each([true, false])("reports supersession with a recorded replacement key when present (%s)", async (hasKey) => {
    const { r, t, g1, f, dispose, identity } = await fixture();
    try {
      r.advance(1234);
      const { t: replacement, g1: next } = await opened(r);
      // The stored cross-card lineage is the evidence. The replacement's label and title are irrelevant.
      r.db.prepare("UPDATE decisions SET supersedes = ? WHERE id = ?").run(g1.id, next.id);
      if (!hasKey) r.db.prepare("UPDATE cards SET card_key = NULL WHERE task_id = ?").run(replacement.id);
      expect(await readClosure(r, f, t.key)).toEqual({
        ...identity, pick_id: null, channel: "superseded", closed_at: next.filed_at, option_id: null, option_label: null,
        replacement_key: hasKey ? replacement.key : null,
      });
    } finally { dispose(); }
  });

  it("keeps missing closure evidence null even when an earlier generation has a pick", async () => {
    const { r, t, g1, f, dispose } = await fixture();
    try {
      expect(r.mkPick(g1.id)).toMatchObject({ ok: true });
      expect(r.dele.bringBack(t.id, g1.id, "thr_a", {}, undefined, "unknown")).toMatchObject({ ok: true });
      const live = await f.run(["relay-card", t.key]);
      expect(live.exitCode).toBe(0);
      const g2 = r.gens(t.id)[1];
      expect(JSON.parse(live.stdout!)).toMatchObject({ decision_id: g2.id, revision: g2.revision, generation: 2, pick_id: null });
      r.db.prepare("UPDATE cards SET state = 'closed' WHERE task_id = ?").run(t.id);
      expect(await readClosure(r, f, t.key)).toEqual({
        key: t.key, decision_id: g2.id, revision: g2.revision, generation: 2, pick_id: null, channel: null, closed_at: null,
        option_id: null, option_label: null, replacement_key: null,
      });
    } finally { dispose(); }
  });

  it("reports a legacy pick without inventing signed-relay evidence", async () => {
    const { r, t, g1, f, dispose, identity } = await fixture();
    try {
      expect(r.svc.store.recordPick({
        decision_id: g1.id, revision: g1.revision, pick_id: "legacy", option_id: "b", by: "mk", surface: "cli",
      })).toMatchObject({ ok: true });
      expect(await readClosure(r, f, t.key)).toEqual({
        ...identity, pick_id: "legacy", channel: null, closed_at: r.env.now(), option_id: "b", option_label: "Per day", replacement_key: null,
      });
    } finally { dispose(); }
  });
});

describe("relay-card and relay-pick through wireHome", () => {
  it("is registered, and before the store is open both verbs exit 3 with nothing read or recorded", async () => {
    const f = fakeBb();
    // A store that cannot open yet, and will not retry within the test.
    const handle = createStoreHandle(() => { throw new Error("database is locked"); }, { initialDelayMs: 3_600_000 });
    try {
      wireHome(f.bb, handle, cfg, { serve, sdk: new FakeSdk() });
      expect(handle.ready()).toBe(false);
      const card = await f.run(["relay-card", "ABC-123"]);
      expect(card.exitCode).toBe(3);
      expect(`${card.stderr ?? ""}${card.stdout ?? ""}`).toContain("not ready");
      const pick = await f.run(["relay-pick", "--request", JSON.stringify({ payload_b64: "AAAA", signature_b64: "AAAA" })]);
      expect(pick.exitCode).toBe(3);
      expect(`${pick.stderr ?? ""}${pick.stdout ?? ""}`).toContain("not ready");
      expect(f.published).not.toHaveBeenCalled();
    } finally { f.disposers.forEach((d) => d()); handle.dispose(); }
  });

  it("once the store is open: relay-card reads the live card, a signed pick is recorded, and the queue moves", async () => {
    const r = rig(); const s = makeSigner(); const t = makeTrust([s]);
    const { t: task } = await opened(r);
    const f = fakeBb();
    const handle = createStoreHandle(() => r.db, {});
    try {
      wireHome(f.bb, handle, cfg, { serve, sdk: new FakeSdk(), relayVerify: t.verify });
      expect(handle.ready()).toBe(true);
      const card = await f.run(["relay-card", task.key]);
      expect(card.exitCode).toBe(0);
      const view = JSON.parse(card.stdout!) as { decision_id: string; revision: string };
      const v = relayCardView(r.svc, task.key);
      if (!v.ok) throw new Error(v.error);
      expect(view.decision_id).toBe(v.view.decision_id);

      // A refused request records nothing and does not move the queue.
      const bad = await f.run(["relay-pick", "--request", JSON.stringify({ payload_b64: "not base64!", signature_b64: "AAAA" })]);
      expect(bad.exitCode).toBe(2);
      expect(f.published).not.toHaveBeenCalled();

      const text = canonicalJson({
        v: 1, key: task.key, decision_id: view.decision_id, option_id: "a", revision: view.revision, pick_id: randomUUID(), reason: null, answers: null,
        session_id: "sess-1", host: "mac.local", signed_at: new Date().toISOString().slice(0, 19) + "Z",
      });
      const request = JSON.stringify({ payload_b64: Buffer.from(text).toString("base64"), signature_b64: sign(s, text).toString("base64") });
      const ok = await f.run(["relay-pick", "--request", request]);
      expect(ok.exitCode).toBe(0);
      expect(JSON.parse(ok.stdout!)).toMatchObject({ ok: true, decision_id: view.decision_id, option: "a", key: task.key });
      expect(f.published).toHaveBeenCalledWith("home-queue-changed", {});
      expect(f.published).toHaveBeenCalledTimes(1);
      expect(r.db.prepare("SELECT surface FROM picks WHERE decision_id = ?").get(view.decision_id)).toMatchObject({ surface: "cli" });
      expect((r.db.prepare("SELECT COUNT(*) AS n FROM relay_picks").get() as { n: number }).n).toBe(1);
      expect(await readClosure(r, f, task.key)).toEqual({
        key: task.key, decision_id: view.decision_id, revision: view.revision, generation: 1, pick_id: JSON.parse(text).pick_id,
        channel: "signed-relay", closed_at: r.svc.store.pick(view.decision_id)?.picked_at,
        option_id: "a", option_label: "Per project", replacement_key: null,
      });

      // The same signed request again is a replay (exit 5): no second pick and no second publish.
      const again = await f.run(["relay-pick", "--request", request]);
      expect(again.exitCode).toBe(5);
      expect(f.published).toHaveBeenCalledTimes(1);
    } finally { f.disposers.forEach((d) => d()); handle.dispose(); }
  });
});
