import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { wireHome } from "../server.js";
import { createStoreHandle } from "../store.js";
import { ServeClient } from "../serve.js";
import { REQUEST_SIGNAL_TOOL } from "../request-reminder-runtime.js";
import type { ThreadsLike } from "../wakes.js";
import { decision, pickOf, tmpDir } from "./helpers.js";
import { FakeSdk } from "./wakes-helpers.js";
import { recordWakeReceipt } from "../request-reminder-evidence.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
type WireEvent = { id: string; threadId: string; type: string; seq: number; createdAt: number; data: object };

// Model the two wire contracts at the SDK boundary. The real wake loop and
// request service share a real Home store. No host side deduplication.
it.each(["stock sent", "stock queued", "fork sent", "fork queued", "stock delayed queued",
  "stock lost sent", "stock lost queued", "stock resend"])(
  "%s starts the clock at provider acceptance and emits one wake and one reminder across restarts",
  async mode => {
    const start = Date.parse("2026-10-01T00:00:00Z");
    const threadId = "thr_owner", projectId = "proj_fixture", ref = "wake:decision_fixture:pick_fixture";
    vi.useFakeTimers({ now: start });
    vi.stubEnv("AUTARCH_REQUEST_REMINDERS_FROM", new Date(start).toISOString());
    const { bb, harness } = createFakePluginHost({ pluginId: "autarch" });
    const db = new Database(":memory:");
    const handle = createStoreHandle(() => db, {});
    const owner = makeThreadResponse({ id: threadId, projectId, providerId: "codex", title: "Worker" });
    harness.sdk.stub("threads.get", async () => owner);
    harness.sdk.stub("threads.list", async () => [owner]);
    harness.sdk.stub("projects.get", async () => ({ id: projectId, name: "Autarch" }) as Awaited<ReturnType<typeof bb.sdk.projects.get>>);
    const sends: Parameters<ThreadsLike["send"]>[0][] = [];
    const events: WireEvent[] = [];
    const resend = mode === "stock resend";
    const queued = mode.endsWith("queued") || resend;
    const fork = mode.startsWith("fork");
    function dispatch(args: typeof sends[number]) {
      const seq = events.length + 1;
      const { wakeRef, wakeCause, input } = args;
      events.push({ id: "e" + seq, threadId, type: "client/turn/requested", seq, createdAt: Date.now(),
        data: { input, requestId: "r" + seq, originPluginId: "autarch",
          ...(fork ? { wakeRef, wakeCause, wakeSources: [{ wakeRef, wakeCause }] } : {}) } });
      return seq;
    }
    let inQueue = queued;
    harness.sdk.stub("threads.send", async raw => {
      const args = raw as typeof sends[number];
      sends.push(args);
      if (sends.length === 1 && mode.includes("lost")) {
        if (!queued) dispatch(args);
        throw new Error("lost response");
      }
      return (inQueue ? { ok: true, delivery: "queued", queuedMessage: { id: "q1", content: args.input } }
        : { ok: true, delivery: "sent", messageSequence: dispatch(args) }) as Awaited<ReturnType<typeof bb.sdk.threads.send>>;
    });
    harness.sdk.stub("threads.queuedMessages.list", async () =>
      (inQueue ? [{ id: "q1", content: sends[0]?.input }] : []) as Awaited<ReturnType<typeof bb.sdk.threads.queuedMessages.list>>);
    harness.sdk.stub("threads.events.list", async ({ types }) =>
      events.filter(e => !types || (types as readonly string[]).includes(e.type)).reverse() as Awaited<ReturnType<typeof bb.sdk.threads.events.list>>);
    wireHome(bb, handle, { serveAddr: "127.0.0.1:1", serveTokenFile: "/fixture", serveProjectDirs: [], autarchBin: "autarch" },
      { serve: new ServeClient({ addr: "127.0.0.1:1", readToken: () => "" }) });
    const run = harness.runService("home-request-reminders");
    let wakes = harness.runService("home-wakes");
    const receipts = () => db.prepare("SELECT value FROM settings_kv WHERE key GLOB 'wake-receipt:*'").pluck().all() as string[];
    const accepted = async () => JSON.parse(String(await harness.callAgentTool(REQUEST_SIGNAL_TOOL,
      { action: "list" }, { threadId, projectId }))).requests[0].accepted;
    try {
      await vi.advanceTimersByTimeAsync(0);
      const store = handle.store();
      db.prepare("INSERT INTO cards(task_id,title,state,status) VALUES ('task_fixture','Fixture','open','in_progress')").run();
      store.insertDecision(decision({ id: "decision_fixture", source: "card", task_id: "task_fixture", card_fp: "fixture",
        generation: 1, thread: threadId, project: "Autarch",
        body_json: JSON.stringify({ v: 1, kind: "decide", project: "Autarch", project_root: "/fixture",
          asker: "thread", thread: threadId, question: "Proceed?", recommendation: "a", options: [
            { id: "a", kind: "instruction", label: "Do it", instruction: "Work the fixture." },
            { id: "b", kind: "ruling-only", label: "Wait" },
          ] }) }));
      expect(store.recordPick(pickOf("decision_fixture", { pick_id: "pick_fixture", picked_at: new Date(start).toISOString() }),
        [{ id: "wake_fixture", kind: "wake", op: ref, recipient: threadId, payload: "Work the fixture." }])).toMatchObject({ ok: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sends).toHaveLength(1);
      expect(sends[0]).toMatchObject({ threadId, wakeRef: ref, wakeCause: "card_pick" });
      if (!mode.includes("lost")) expect(receipts()).toHaveLength(1);
      const input = sends[0]!.input[0]!;
      if (input.type !== "text") throw Error("expected a framed text part");
      wakes.controller.abort();
      await wakes.done;
      if (mode.includes("delayed")) vi.setSystemTime(Date.now() + 26 * 3_600_000);
      wakes = harness.runService("home-wakes");
      await vi.advanceTimersByTimeAsync(0);
      expect(sends).toHaveLength(1);
      expect(receipts()).toHaveLength(1);
      expect(JSON.parse(receipts()[0]!)).toMatchObject(queued
        ? { queue: "q1", digest: createHash("sha256").update(input.text).digest("hex") }
        : { seq: 1 });
      expect(receipts()[0]).not.toContain(input.text);
      if (queued) {
        if (mode.includes("delayed")) {
          await vi.advanceTimersByTimeAsync(30_000);
          expect(receipts()).toHaveLength(1);
          store.recordQueueEvent("q1", "dispatched", new Date().toISOString());
        }
        inQueue = false;
        if (resend) {
          await vi.advanceTimersByTimeAsync(60_000);
          expect(store.obligation("wake_fixture")?.state).toBe("uncertain");
          expect(store.resend("wake_fixture", 1, "click")).toEqual({ ok: true, replay: false });
          expect(store.resend("wake_fixture", 1, "click")).toEqual({ ok: true, replay: true });
          await vi.advanceTimersByTimeAsync(60_000);
          expect(sends).toHaveLength(2);
          expect(sends[1]!.input[0]).toMatchObject({ text: expect.stringContaining("#2]") });
        } else dispatch(sends[0]!);
      }
      const wakeCount = resend ? 2 : 1;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await accepted()).toBe(false);
      events.push({ id: "e2", threadId, type: "turn/input/accepted", seq: 2, createdAt: Date.now(), data: { clientRequestId: "r1" } });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await accepted()).toBe(true);
      expect(receipts()).toEqual([]);
      await vi.advanceTimersByTimeAsync(9 * 60_000 - 15_001);
      expect(sends).toHaveLength(wakeCount);
      await vi.advanceTimersByTimeAsync(1);
      expect(sends[wakeCount]).toMatchObject({ threadId, wakeCause: "retry", wakeRef: expect.stringMatching(/^request-reminder:/) });
      expect(receipts()).toEqual([]);
      run.controller.abort();
      await run.done;
      const again = harness.runService("home-request-reminders");
      try {
        await vi.advanceTimersByTimeAsync(90_000);
        expect(sends).toHaveLength(wakeCount + 1);
      } finally { again.controller.abort(); await again.done; }
    } finally {
      run.controller.abort();
      wakes.controller.abort();
      await Promise.all([run.done, wakes.done]);
      await harness.dispose();
      if (db.open) db.close();
    }
  },
);

// Restart with an independent host, connection and loop while the first RPC is
// unresolved. No in-memory inflight set or host deduplication survives the restart.
it.each(["sent", "queued", "unknown"])("Stock %s does not repeat an in-flight wake after losing its response", async mode => {
  vi.useFakeTimers({ now: Date.parse("2026-10-01T00:00:00Z") });
  const tmp = tmpDir(), threadId = "thr_owner";
  let queued = mode === "queued";
  const sends: Parameters<ThreadsLike["send"]>[0][] = [];
  let lose!: () => void;
  const held = new Promise<void>(resolve => { lose = resolve; });
  function start(first: boolean) {
    const { bb, harness } = createFakePluginHost({ pluginId: "autarch" });
    const db = new Database(tmp.dir + "/home.db");
    const handle = createStoreHandle(() => db, {});
    const store = handle.store();
    harness.sdk.stub("threads.send", async raw => {
      sends.push(raw as typeof sends[number]);
      if (first) await held;
      throw new Error("host acknowledgement lost");
    });
    harness.sdk.stub("threads.queuedMessages.list", async () =>
      (queued && sends.length ? [{ id: "q1", content: sends[0]!.input }] : []) as Awaited<ReturnType<typeof bb.sdk.threads.queuedMessages.list>>);
    harness.sdk.stub("threads.events.list", async () => {
      const rows: WireEvent[] = mode !== "unknown" && !queued && sends.length ? [{ type: "client/turn/requested", seq: 1,
        id: "e1", threadId, createdAt: Date.now(), data: { requestId: "r1", originPluginId: "autarch", input: sends[0]!.input } }] : [];
      return rows as Awaited<ReturnType<typeof bb.sdk.threads.events.list>>;
    });
    wireHome(bb, handle, { serveAddr: "127.0.0.1:1", serveTokenFile: "/fixture", serveProjectDirs: [], autarchBin: "autarch" });
    if (first) {
      store.insertDecision(decision({ id: "decision_restart" }));
      expect(store.recordPick(pickOf("decision_restart", { pick_id: "pick_restart" }), [
        { id: "w", kind: "wake", op: "wake:decision_restart:pick_restart", recipient: threadId, payload: "Fixture" },
      ])).toMatchObject({ ok: true });
    }
    const run = harness.runService("home-wakes");
    return { run, store, async close() {
      run.controller.abort();
      await run.done;
      await harness.dispose();
      if (db.open) db.close();
    } };
  }
  const first = start(true);
  let second: ReturnType<typeof start> | undefined;
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(sends).toHaveLength(1);
    first.run.controller.abort();
    expect(first.store.obligation("w")?.state).toBe("sending");
    second = start(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(second.store.obligation("w")?.state).toBe(queued ? "queued" : mode === "sent" ? "done" : "uncertain");
    const rows = second.store.db.prepare("SELECT value FROM settings_kv WHERE key GLOB 'wake-receipt:*'").pluck().all() as string[];
    expect(rows).toHaveLength(mode === "unknown" ? 0 : 1);
    if (rows.length) expect(JSON.parse(rows[0]!)).toMatchObject(queued ? { queue: "q1" } : { seq: 1 });
    lose();
    await first.run.done;
    queued = false;
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(second.store.obligation("w")?.state).toBe(mode === "unknown" ? "uncertain" : "done");
    expect(second.store.attempts("w")).toHaveLength(1);
    expect(sends).toHaveLength(1);
  } finally {
    lose();
    await first.close();
    await second?.close();
    tmp.cleanup();
  }
});

it("warns about missing storage and an injected SDK without exposing the payload", async () => {
  const warn = vi.fn();
  recordWakeReceipt(null, { threadId: "thr_owner", ref: "wake:op", cause: "card_pick", queue: "q", text: "private" }, warn);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("store not ready"));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
  const { bb, harness } = createFakePluginHost({ pluginId: "autarch" });
  const log = vi.spyOn(bb.log, "warn");
  const db = new Database(":memory:");
  try {
    wireHome(bb, createStoreHandle(() => db, {}), { serveAddr: "127.0.0.1:1", serveTokenFile: "/fixture",
      serveProjectDirs: [], autarchBin: "autarch" }, { sdk: new FakeSdk() });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("injected SDK"));
  } finally {
    log.mockRestore();
    await harness.dispose();
    if (db.open) db.close();
  }
});
