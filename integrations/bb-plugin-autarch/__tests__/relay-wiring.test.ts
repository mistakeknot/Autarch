// The relay verbs through wireHome, the way bb runs them (bead mk-sla01.16): registered on the plugin's CLI, safe before the
// store is open, and moving the queue when a pick is recorded. Throwaway keys and a temp trust file only.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalJson, relayCardView } from "../relaypick.js";
import { createStoreHandle } from "../store.js";
import { wireHome, type HomeConfig } from "../server.js";
import { cleanupEnvs, opened, rig } from "./card-rig.js";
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

      // The same signed request again is a replay (exit 5): no second pick and no second publish.
      const again = await f.run(["relay-pick", "--request", request]);
      expect(again.exitCode).toBe(5);
      expect(f.published).toHaveBeenCalledTimes(1);
    } finally { f.disposers.forEach((d) => d()); handle.dispose(); }
  });
});
