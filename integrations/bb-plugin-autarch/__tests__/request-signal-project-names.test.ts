import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { wireHome } from "../server.js";
import { createStoreHandle } from "../store.js";
import { ServeClient } from "../serve.js";
import type { RequestEvent } from "../request-reminder-evidence.js";
import { REQUEST_SIGNAL_TOOL } from "../request-reminder-runtime.js";
import { decision, pickOf } from "./helpers.js";
import { FakeSdk } from "./wakes-helpers.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
const projectId = "proj_fixture";
const start = Date.parse("2026-10-01T00:00:00Z");
const step = 15_000;

// An older card's project name ("Card name") differs from the BB project name shared by the
// predecessor and the live successor, and the provider never records an acceptance.
async function run(check: (t: {
  call: (input: object, threadId?: string, signal?: AbortSignal) => Promise<unknown>; sdk: FakeSdk;
  comment: (at: number, thread?: string) => void; advance: (ms: number) => Promise<void>;
  db: Database.Database; archive: (thread: string) => void;
}) => Promise<void>) {
  vi.useFakeTimers({ now: start });
  vi.stubEnv("AUTARCH_REQUEST_REMINDERS_FROM", new Date(start).toISOString());
  const { bb, harness } = createFakePluginHost({ pluginId: "autarch" });
  const db = new Database(":memory:");
  const handle = createStoreHandle(() => db, {});
  const sdk = new FakeSdk();
  const worker = makeThreadResponse({ id: "thr_owner", projectId, providerId: "codex", title: "Worker" });
  const threads = [worker, { ...worker, id: "thr_successor", title: "Successor" },
    { ...worker, id: "thr_vizier", title: "Masaq' | vizier" }, { ...worker, id: "thr_outside", projectId: "proj_other" },
    { ...worker, id: "thr_archived", archivedAt: "2026-09-30T00:00:00Z" }];
  harness.sdk.stub("threads.get", async ({ threadId }) => threads.find(row => row.id === threadId)! as Awaited<ReturnType<typeof bb.sdk.threads.get>>);
  harness.sdk.stub("threads.list", async () => threads);
  harness.sdk.stub("projects.get", async () => ({ id: projectId, name: "BB project name" }) as Awaited<ReturnType<typeof bb.sdk.projects.get>>);
  let comments: unknown[] = [];
  harness.sdk.stub("plugins.callRpc", async () => ({ comments }));
  const requested: RequestEvent = { type: "client/turn/requested", threadId: "thr_owner", seq: 1, createdAt: start,
    data: { requestId: "request-1", originPluginId: "autarch", wakeRef: "wake:decision_fixture:pick_fixture" } };
  harness.sdk.stub("threads.events.list", async () => [requested] as Awaited<ReturnType<typeof bb.sdk.threads.events.list>>);
  wireHome(bb, handle, { serveAddr: "127.0.0.1:1", serveTokenFile: "/fixture", serveProjectDirs: [], autarchBin: "autarch" },
    { serve: new ServeClient({ addr: "127.0.0.1:1", readToken: () => "" }), sdk });
  const service = harness.runService("home-request-reminders");
  try {
    await vi.advanceTimersByTimeAsync(0);
    const store = handle.store();
    store.setSetting("vizierThreadId", "thr_vizier");
    db.prepare("INSERT INTO cards(task_id,title,state,status) VALUES ('task_fixture','Fixture','open','in_progress')").run();
    store.insertDecision(decision({ id: "decision_fixture", source: "card", task_id: "task_fixture", card_fp: "fixture",
      generation: 1, thread: "thr_owner", project: "Card name",
      body_json: JSON.stringify({ v: 1, kind: "decide", project: "Card name", project_root: "/fixture",
        asker: "thread", thread: "thr_owner", question: "Should this go ahead?", recommendation: "a", options: [
          { id: "a", kind: "instruction", label: "Do it", instruction: "Work the fixture." }, { id: "b", kind: "ruling-only", label: "Wait" },
        ] }) }));
    expect(store.recordPick(pickOf("decision_fixture", { pick_id: "pick_fixture", picked_at: new Date(start).toISOString() }),
      [{ id: "wake_fixture", kind: "wake", op: "wake:decision_fixture:pick_fixture", recipient: "thr_owner" }])).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(step);
    await check({
      call: async (input, threadId = "thr_owner", signal) => JSON.parse(String(await harness.callAgentTool(REQUEST_SIGNAL_TOOL, input,
        { threadId, projectId, ...(signal ? { signal } : {}) }))),
      db,
      archive: thread => { const row = threads.find(entry => entry.id === thread)!; row.archivedAt = "2026-10-01T00:00:00Z"; },
      sdk,
      comment: (at, thread = "thr_owner") => {
        comments = [{ id: "comment_fixture", taskId: "task_fixture", kind: "agent", authorName: "Worker", threadId: thread,
          body: "Done.", createdAt: new Date(at).toISOString() }];
      },
      advance: async ms => { await vi.advanceTimersByTimeAsync(ms); },
    });
  } finally {
    service.controller.abort();
    await service.done;
    await harness.dispose();
    if (db.open) db.close();
  }
}

const reply = { action: "reply", request: "pick_fixture", comment: "comment_fixture" };
const listed = [expect.objectContaining({ request: "pick_fixture", accepted: false })];

it("links a deliberate task reply for a request that has no acceptance and a differently named card project", async () => {
  await run(async ({ call, sdk, comment, advance }) => {
    expect(await call({ action: "list" })).toMatchObject({ ok: true, requests: listed });
    comment(start - 1);
    expect(await call(reply)).toMatchObject({ ok: false });
    comment(start + step);
    expect(await call(reply, "thr_successor")).toMatchObject({ ok: false });
    comment(start + step, "thr_successor");
    expect(await call(reply)).toMatchObject({ ok: false });
    comment(start + step);
    expect(await call(reply)).toEqual({ ok: true });
    expect(await call(reply)).toEqual({ ok: true });
    await advance(60 * 60_000);
    expect(sdk.sent).toHaveLength(0);
  });
});

it("hands off the same request explicitly while the timer stays silent, and refuses excluded targets", async () => {
  await run(async ({ call, sdk, advance }) => {
    await advance(60 * 60_000);
    expect(sdk.sent).toHaveLength(0);
    const transfer = (to: string, thread?: string) => call({ action: "transfer", request: "pick_fixture", to }, thread);
    for (const to of ["thr_vizier", "thr_outside", "thr_archived", "thr_owner"]) expect(await transfer(to)).toMatchObject({ ok: false });
    expect(await transfer("thr_successor", "thr_successor")).toMatchObject({ ok: false });
    expect(sdk.sent).toHaveLength(0);
    expect(await transfer("thr_successor")).toEqual({ ok: true });
    expect(sdk.sent.map(send => send.threadId)).toEqual(["thr_successor"]);
    expect(await call({ action: "list" }, "thr_successor")).toMatchObject({ ok: true, requests: listed });
    expect(await call({ action: "list" })).toMatchObject({ ok: true, requests: [] });
    await advance(60 * 60_000);
    expect(sdk.sent).toHaveLength(1);
  });
});

it("keeps a transferred request with its successor when the first thread is archived and its wake is retargeted", async () => {
  await run(async ({ call, sdk, comment, db, archive }) => {
    expect(await call({ action: "transfer", request: "pick_fixture", to: "thr_successor" })).toEqual({ ok: true });
    // The wake loop rerouted the original wake to the vizier once the first thread was archived.
    archive("thr_owner");
    expect(db.prepare("UPDATE obligations SET recipient = 'thr_vizier' WHERE id = 'wake_fixture' AND recipient = 'thr_owner'").run().changes).toBe(1);
    expect(await call({ action: "list" }, "thr_successor")).toMatchObject({ ok: true, requests: listed });
    comment(start + step, "thr_successor");
    expect(await call(reply, "thr_successor")).toEqual({ ok: true });
    expect(sdk.sent.map(send => send.threadId)).toEqual(["thr_successor"]);
  });
});

it("still ends a transferred request with its card, and an untransferred one when its wake is retargeted", async () => {
  await run(async ({ call, db }) => {
    expect(await call({ action: "transfer", request: "pick_fixture", to: "thr_successor" })).toEqual({ ok: true });
    db.prepare("UPDATE obligations SET recipient = 'thr_vizier' WHERE id = 'wake_fixture'").run();
    expect(await call({ action: "list" }, "thr_successor")).toMatchObject({ requests: listed });
    db.prepare("UPDATE cards SET status = 'canceled' WHERE task_id = 'task_fixture'").run();
    expect(await call({ action: "list" }, "thr_successor")).toMatchObject({ requests: [] });
  });
  await run(async ({ call, db }) => {
    db.prepare("UPDATE obligations SET recipient = 'thr_vizier' WHERE id = 'wake_fixture'").run();
    expect(await call({ action: "list" })).toMatchObject({ requests: [] });
  });
  await run(async ({ call, db }) => {
    expect(await call({ action: "transfer", request: "pick_fixture", to: "thr_successor" })).toEqual({ ok: true });
    db.prepare("UPDATE obligations SET voided_at = '2026-10-01T00:00:00Z' WHERE id = 'wake_fixture'").run();
    expect(await call({ action: "list" }, "thr_successor")).toMatchObject({ requests: [] });
  });
});

it("repeats a committed handoff after the successor is archived, and changes nothing when the host cancels", async () => {
  await run(async ({ call, sdk, comment, archive }) => {
    const host = new AbortController();
    host.abort();
    expect(await call({ action: "transfer", request: "pick_fixture", to: "thr_successor" }, "thr_owner", host.signal)).toMatchObject({ ok: false });
    comment(start + step);
    expect(await call(reply, "thr_owner", host.signal)).toMatchObject({ ok: false });
    expect(await call({ action: "list" })).toMatchObject({ requests: listed });
    expect(sdk.sent).toHaveLength(0);
    expect(await call({ action: "transfer", request: "pick_fixture", to: "thr_successor" })).toEqual({ ok: true });
    archive("thr_successor");
    expect(await call({ action: "transfer", request: "pick_fixture", to: "thr_successor" })).toEqual({ ok: true });
    expect(sdk.sent).toHaveLength(1);
  });
});
