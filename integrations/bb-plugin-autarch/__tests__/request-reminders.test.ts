import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "../store.js";
import { rememberWake } from "../request-reminder-evidence.js";
import { RequestReminders, type ReminderRequestSource, type RequestReminderSources } from "../request-reminders.js";
import type { WakeSdk } from "../wakes.js";
import { tmpDir } from "./helpers.js";
import { join } from "node:path";

const minute = 60_000;
const original = 100_000;
const acceptedAt = 200_000;
const owner = "thr_owner";
const successor = "thr_successor";
const coordinator = "thr_coordinator";
const vizier = "thr_vizier";
const project = "proj_project";

const connections: Database.Database[] = [];
afterEach(() => {
  for (const db of connections.splice(0)) if (db.open) db.close();
});

function fixture(initial = owner, file = ":memory:") {
  let db = new Database(file);
  connections.push(db);
  let store = new Store(db);
  const source: ReminderRequestSource = {
    id: "pick-one", ref: "wake:d1:pick-one", since: original, recipient: initial, project,
    decision: "d1", task: "task1",
  };
  const second = { ...source, id: "pick-two", ref: "wake:d2:pick-two", decision: "d2" };
  const routes = {
    [owner]: { project, role: "owner" as const, next: coordinator },
    [successor]: { project, role: "owner" as const, next: coordinator },
    [coordinator]: { project, role: "coordinator" as const, next: vizier },
  };
  const sources = vi.fn(() => [source, second]);
  const deliver = vi.fn(async (thread: string, ref: string, since: number) =>
    thread === initial && ref.startsWith("wake:") && since === original ? { id: ref, at: acceptedAt } : null);
  const send = vi.fn<WakeSdk["send"]>(async () => ({ delivery: "sent" }));
  const removeQueued = vi.fn(async () => {});
  const reply = vi.fn<RequestReminderSources["reply"]>(async (task, comment, actor) => task === source.task && comment === "comment-one" && actor === initial);
  const route = vi.fn<RequestReminderSources["route"]>(async (tid, _project, explicitOwner) => {
    const found = routes[tid as keyof typeof routes];
    return found?.role === "coordinator" && explicitOwner ? { ...found, role: "owner" } : found ?? null;
  });
  const queuedList = vi.fn<WakeSdk["queuedList"]>(async () => []);
  const target = vi.fn<RequestReminderSources["target"]>(async (_actor, to) => to === successor || to === coordinator);
  const eligible = vi.fn<RequestReminderSources["eligible"]>(() => true);
  let now = acceptedAt;
  let enabled = true;
  const create = () => new RequestReminders(store, {
    now: () => now, sources, eligible, deliver,
    route, target, send, removeQueued, queuedList, reply, enabled: () => enabled,
  });
  return { create, source, second, sources, routes, deliver, send, reply, eligible, removeQueued, route, target, queuedList,
    store: () => store,
    time(value: number) { now = value; },
    observationOnly() { enabled = false; },
    restart() {
      db.close();
      db = new Database(file);
      connections.push(db);
      store = new Store(db);
    },
    close() { if (db.open) db.close(); },
  };
}

it.each([
  [owner, 9, 27, coordinator],
  [coordinator, 14, 42, vizier],
] as const)("times reminders and one escalation from delivery for %s", async (target, reminder, escalation, next) => {
  const f = fixture(target);
  f.sources.mockReturnValue([f.source]);
  const runner = f.create();
  f.time(acceptedAt + reminder * minute - 1);
  await runner.tick();
  expect(f.send).not.toHaveBeenCalled();
  f.time(acceptedAt + reminder * minute);
  await runner.tick();
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.send.mock.calls[0]).toEqual([expect.objectContaining({ threadId: target })]);
  f.time(acceptedAt + escalation * minute - 1);
  await f.create().tick();
  expect(f.send).toHaveBeenCalledTimes(1);
  f.time(acceptedAt + escalation * minute);
  await f.create().tick();
  await f.create().tick();
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.send.mock.calls[1]).toEqual([expect.objectContaining({ threadId: next })]);
});

it("bounds a queued transfer after its handle leaves the queue without a wake-loop notification", async () => {
  const f = fixture(), day = 24 * 60 * minute;
  f.sources.mockReturnValue([f.source]);
  f.deliver.mockResolvedValue(null);
  const runner = f.create();
  const clock = vi.spyOn(Date, "now").mockReturnValue(original);
  const count = () => f.store().db.prepare("SELECT count(*) FROM settings_kv WHERE key GLOB 'wake-receipt:*'").pluck().get();
  f.queuedList.mockResolvedValue([{ id: "transfer-handle", text: "transfer" }]);
  f.send.mockImplementation(async args => {
    rememberWake(f.store(), { threadId: successor, ref: args.wakeRef!, cause: "retry", queue: "transfer-handle", text: args.input });
    return { delivery: "queued", queuedMessageId: "transfer-handle" };
  });
  try {
    await runner.tick();
    expect(await runner.transfer(f.source.id, owner, successor)).toBe(true);
    clock.mockReturnValue(original + 2 * day);
    await runner.tick();
    expect(count()).toBe(1);
    f.queuedList.mockResolvedValue([]);
    await runner.tick();
    expect(count()).toBe(1);
    clock.mockReturnValue(original + 3 * day);
    await runner.tick();
    expect(count()).toBe(0);
    expect(f.send).toHaveBeenCalledTimes(1);
  } finally { clock.mockRestore(); }
});

it.each(["reply", "transfer", "void", "expiry"])("prunes a receipt on %s without waiting for another send", async action => {
  const f = fixture();
  f.sources.mockReturnValue([f.source]);
  f.deliver.mockResolvedValue(null);
  const runner = f.create();
  const clock = vi.spyOn(Date, "now").mockReturnValue(original);
  const count = () => f.store().db.prepare("SELECT count(*) FROM settings_kv WHERE key GLOB 'wake-receipt:*'").pluck().get();
  try {
    rememberWake(f.store(), { threadId: owner, ref: f.source.ref, cause: "card_pick", seq: 1 });
    await runner.tick();
    expect(count()).toBe(1);
    if (action === "reply") expect(await runner.answer(f.source.id, owner, "comment-one")).toBe(true);
    if (action === "transfer") expect(await runner.transfer(f.source.id, owner, successor)).toBe(true);
    if (action === "void") f.eligible.mockReturnValue(false);
    if (action === "expiry") clock.mockReturnValue(original + 24 * 60 * minute);
    await runner.tick();
    expect(count()).toBe(0);
  } finally { clock.mockRestore(); }
});

it("records a reply from the recipient and leaves a separate request on the same task open", async () => {
  const f = fixture();
  const runner = f.create();
  await runner.tick();
  expect(await runner.answer(f.source.id, successor, "comment-one")).toBe(false);
  expect(await runner.answer(f.source.id, owner, "comment-one")).toBe(true);
  expect(await runner.answer(f.second.id, owner, "comment-one")).toBe(false);
  f.time(acceptedAt + 9 * minute);
  await f.create().tick();
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.send.mock.calls[0]).toEqual([expect.objectContaining({ input: expect.stringContaining(f.second.id) })]);
});

it("collects delivery and replies while sends are disabled", async () => {
  const f = fixture();
  f.observationOnly();
  f.time(acceptedAt + 60 * minute);
  const runner = f.create();
  await runner.tick();
  expect(await runner.answer(f.source.id, owner, "comment-one")).toBe(true);
  expect(f.send).not.toHaveBeenCalled();
});

it("holds a transfer until the actual successor accepts the new delivery", async () => {
  const f = fixture();
  f.sources.mockReturnValue([f.source]);
  const runner = f.create();
  await runner.tick();
  expect(await runner.transfer(f.source.id, successor, vizier)).toBe(false);
  expect(await runner.transfer(f.source.id, owner, successor)).toBe(true);
  expect(f.send).toHaveBeenCalledTimes(1);
  f.time(acceptedAt + 40 * minute);
  await f.create().tick();
  expect(f.send).toHaveBeenCalledTimes(1);
  const handoffAt = acceptedAt + 40 * minute;
  f.deliver.mockImplementation(async (thread, ref) => thread === successor && ref.startsWith("reminder-transfer:")
    ? { id: "transfer-request", at: handoffAt } : null);
  f.time(handoffAt + 9 * minute - 1);
  await f.create().tick();
  expect(f.send).toHaveBeenCalledTimes(1);
  f.time(handoffAt + 9 * minute);
  await f.create().tick();
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.send.mock.calls[1]).toEqual([expect.objectContaining({ threadId: successor })]);
});

it("never replays a reminder whose send result is unknown", async () => {
  const storage = tmpDir();
  const f = fixture(owner, join(storage.dir, "reminders.db"));
  try {
    f.sources.mockReturnValue([f.source]);
    f.send.mockRejectedValueOnce(new Error("lost response"));
    f.time(acceptedAt + 9 * minute);
    await f.create().tick();
    f.restart();
    await f.create().tick();
    expect(f.send).toHaveBeenCalledTimes(1);
  } finally { f.close(); storage.cleanup(); }
});

it("cancels a queued reminder if the answer arrives before the send response", async () => {
  const f = fixture();
  f.sources.mockReturnValue([f.source]);
  let finishSend!: (result: Awaited<ReturnType<WakeSdk["send"]>>) => void;
  let startSend!: () => void;
  const enqueued = new Promise<Awaited<ReturnType<WakeSdk["send"]>>>(resolve => { finishSend = resolve; });
  const started = new Promise<void>(resolve => { startSend = resolve; });
  f.send.mockImplementationOnce(async () => { startSend(); return enqueued; });
  f.time(acceptedAt + 9 * minute);
  const running = f.create().tick();
  await started;
  expect(await f.create().answer(f.source.id, owner, "comment-one")).toBe(true);
  finishSend({ delivery: "queued", queuedMessageId: "queue-one" });
  await running;
  expect(f.removeQueued).toHaveBeenCalledWith(owner, "queue-one");
  f.time(acceptedAt + 27 * minute);
  await f.create().tick();
  expect(f.send).toHaveBeenCalledTimes(1);
});

it("uses coordinator timing after an explicitly assigned owner transfers", async () => {
  const f = fixture();
  f.sources.mockReturnValue([{ ...f.source, explicitOwner: true }]);
  const runner = f.create();
  await runner.tick();
  expect(await runner.transfer(f.source.id, owner, coordinator)).toBe(true);
  const acceptedHandoff = acceptedAt + minute;
  f.deliver.mockResolvedValue({ id: "request-2", at: acceptedHandoff });
  f.time(acceptedHandoff + 9 * minute);
  await runner.tick();
  expect(f.send).toHaveBeenCalledTimes(1);
  f.time(acceptedHandoff + 14 * minute);
  await runner.tick();
  expect(f.send).toHaveBeenCalledTimes(2);
  f.time(acceptedHandoff + 27 * minute);
  await runner.tick();
  expect(f.send).toHaveBeenCalledTimes(2);
  f.time(acceptedHandoff + 42 * minute);
  await runner.tick();
  expect(f.send.mock.calls.at(-1)?.[0].threadId).toBe(vizier);
});

it("isolates malformed records while still visiting unrelated requests", async () => {
  const f = fixture();
  f.sources.mockReturnValue([f.source]);
  f.store().setSetting("request-reminders:v1:request:000-invalid", "{broken");
  f.store().setSetting("request-reminders:v1:request:001-invalid", JSON.stringify({ sends: ["invalid"] }));
  f.time(acceptedAt + 9 * minute);
  await expect(f.create().tick()).resolves.toBe(false);
  expect(f.send).toHaveBeenCalledTimes(1);
});

it("accepts an opaque Tasks comment ID with punctuation without corrupting storage", async () => {
  const f = fixture();
  f.reply.mockResolvedValue(true);
  const runner = f.create();
  await runner.tick();
  await expect(runner.answer(f.source.id, owner, "comment.1")).resolves.toBe(true);
  f.time(acceptedAt + 9 * minute);
  await expect(runner.tick()).resolves.toBe(true);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.send.mock.calls[0]?.[0].input).toContain(f.second.id);
});

it("stops polling after claiming the final step, across service restarts", async () => {
  const f = fixture();
  f.sources.mockReturnValue([f.source]);
  f.time(acceptedAt + 27 * minute);
  await f.create().tick();
  expect(f.send).toHaveBeenCalledTimes(1);
  f.route.mockClear();
  await f.create().tick();
  expect(f.route).not.toHaveBeenCalled();
});

it("cancels a uniquely marked queue entry after a lost send response", async () => {
  const f = fixture();
  f.sources.mockReturnValue([f.source]);
  f.send.mockRejectedValueOnce(new Error("lost response"));
  f.time(acceptedAt + 9 * minute);
  await f.create().tick();
  f.queuedList.mockResolvedValue([{ id: "queue-found", text: f.send.mock.calls[0]![0].input }]);
  expect(await f.create().answer(f.source.id, owner, "comment-one")).toBe(true);
  expect(f.removeQueued).toHaveBeenCalledWith(owner, "queue-found");
});

it("still reminds the owner after the deadline when the next responsible agent is unavailable", async () => {
  const f = fixture();
  f.sources.mockReturnValue([f.source]);
  f.route.mockResolvedValueOnce({ project, role: "owner", next: null });
  f.time(acceptedAt + 27 * minute);
  const runner = f.create();
  await runner.tick();
  expect(f.send.mock.calls.map(([message]) => message.threadId)).toEqual([owner]);
  await runner.tick();
  expect(f.send.mock.calls.map(([message]) => message.threadId)).toEqual([owner, coordinator]);
});

describe("explicit actions without a delivery receipt", () => {
  // The card's project name differs from the BB project, so timer routing refuses the request and no receipt is ever stored.
  function unrouted() {
    const f = fixture();
    f.sources.mockReturnValue([f.source]);
    f.route.mockResolvedValue(null);
    f.deliver.mockResolvedValue(null);
    return f;
  }

  it("links a reply from the assignment start without recording an acceptance", async () => {
    const f = unrouted();
    f.reply.mockImplementation(async (task, comment, actor, since) =>
      task === f.source.task && comment === "comment-one" && actor === owner && since === original);
    const runner = f.create();
    await runner.tick();
    expect(runner.list(owner)).toEqual([expect.objectContaining({ request: f.source.id, accepted: false })]);
    expect(await runner.answer(f.source.id, successor, "comment-one")).toBe(false);
    expect(await runner.answer(f.source.id, owner, "comment-one")).toBe(true);
    expect(await runner.answer(f.source.id, owner, "comment-one")).toBe(true);
    expect(await runner.answer(f.source.id, owner, "comment-two")).toBe(false);
    expect(runner.list(owner)).toEqual([]);
    f.time(acceptedAt + 60 * minute);
    await f.create().tick();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("keeps the delivered-at cutoff when a receipt is known", async () => {
    const f = fixture();
    f.sources.mockReturnValue([f.source]);
    await f.create().tick();
    f.reply.mockImplementation(async (_task, _comment, _actor, since) => since === acceptedAt);
    expect(await f.create().answer(f.source.id, owner, "comment-one")).toBe(true);
  });

  it("refuses a reply when the evidence is rejected or a receipt appears during the check", async () => {
    const f = unrouted();
    const runner = f.create();
    await runner.tick();
    f.reply.mockResolvedValueOnce(false);
    expect(await runner.answer(f.source.id, owner, "comment-one")).toBe(false);
    f.route.mockImplementation(async tid => ({ project, role: "owner", next: tid === owner ? coordinator : vizier }));
    f.reply.mockImplementationOnce(async () => {
      f.deliver.mockResolvedValue({ id: f.source.ref, at: acceptedAt });
      await runner.tick();
      return true;
    });
    expect(await runner.answer(f.source.id, owner, "comment-one")).toBe(false);
    expect(runner.list(owner)).toEqual([expect.objectContaining({ accepted: true })]);
  });

  it("transfers before any receipt and starts the successor clock only at its own delivery", async () => {
    const f = unrouted();
    const runner = f.create();
    await runner.tick();
    expect(await runner.transfer(f.source.id, successor, coordinator)).toBe(false);
    expect(await runner.transfer(f.source.id, owner, owner)).toBe(false);
    expect(await runner.transfer(f.source.id, owner, successor)).toBe(true);
    expect(await runner.transfer(f.source.id, owner, successor)).toBe(true);
    expect(f.target).toHaveBeenCalledWith(owner, successor);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0]).toEqual([expect.objectContaining({ threadId: successor, input: expect.stringContaining("transferred to you") })]);
    expect(runner.list(owner)).toEqual([]);
    expect(runner.list(successor)).toEqual([expect.objectContaining({ request: f.source.id, accepted: false })]);
    f.time(acceptedAt + 60 * minute);
    await f.create().tick();
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("refuses a target the explicit-target check excludes", async () => {
    const f = unrouted();
    f.target.mockResolvedValue(false);
    const runner = f.create();
    await runner.tick();
    expect(await runner.transfer(f.source.id, owner, successor)).toBe(false);
    expect(f.send).not.toHaveBeenCalled();
    expect(runner.list(owner)).toHaveLength(1);
  });
});

describe("host cancellation and concurrent explicit actions", () => {
  function unrouted() {
    const f = fixture();
    f.sources.mockReturnValue([f.source]);
    f.route.mockResolvedValue(null);
    f.deliver.mockResolvedValue(null);
    return f;
  }
  const record = (f: ReturnType<typeof fixture>) => JSON.parse(f.store().setting("request-reminders:v1:request:pick-one")!);

  it("records no reply when the host cancels during the evidence check, and passes the signal on", async () => {
    const f = unrouted();
    const runner = f.create();
    await runner.tick();
    const host = new AbortController();
    f.reply.mockImplementationOnce(async () => { host.abort(); return true; });
    expect(await runner.answer(f.source.id, owner, "comment-one", host.signal)).toBe(false);
    expect(f.reply.mock.calls[0]![4]).toBe(host.signal);
    expect(record(f).answer).toBeNull();
    expect(f.store().setting("request-reminders:v1:reply:comment-one")).toBeUndefined();
    expect(await runner.answer(f.source.id, owner, "comment-one")).toBe(true);
  });

  it("changes nothing when the host cancels before or during a transfer check", async () => {
    const f = unrouted();
    const runner = f.create();
    await runner.tick();
    const early = new AbortController();
    early.abort();
    expect(await runner.answer(f.source.id, owner, "comment-one", early.signal)).toBe(false);
    expect(f.reply).not.toHaveBeenCalled();
    const host = new AbortController();
    f.target.mockImplementationOnce(async () => { host.abort(); return true; });
    expect(await runner.transfer(f.source.id, owner, successor, host.signal)).toBe(false);
    expect(record(f)).toMatchObject({ recipient: owner, epoch: 0, transfer: null, sends: [] });
    expect(f.send).not.toHaveBeenCalled();
    expect(await runner.transfer(f.source.id, owner, successor)).toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("treats an identical transfer that commits during the target check as a repeat", async () => {
    const f = unrouted();
    const runner = f.create();
    await runner.tick();
    const results = await Promise.all([
      runner.transfer(f.source.id, owner, successor), runner.transfer(f.source.id, owner, successor),
    ]);
    expect(results).toEqual([true, true]);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(record(f)).toMatchObject({ recipient: successor, epoch: 1 });
    // A different target in the same race still loses.
    const g = unrouted();
    const racing = g.create();
    await racing.tick();
    expect(await Promise.all([racing.transfer(g.source.id, owner, successor), racing.transfer(g.source.id, owner, coordinator)])).toEqual([true, false]);
    expect(g.send).toHaveBeenCalledTimes(1);
  });

  it("keeps an identical overlapping reply idempotent", async () => {
    const f = unrouted();
    const runner = f.create();
    await runner.tick();
    expect(await Promise.all([
      runner.answer(f.source.id, owner, "comment-one"), runner.answer(f.source.id, owner, "comment-one"),
    ])).toEqual([true, true]);
    expect(await runner.answer(f.source.id, owner, "comment-two")).toBe(false);
  });

  it("does not stamp a delivery onto a request answered while the delivery was being observed", async () => {
    const f = fixture();
    f.sources.mockReturnValue([f.source]);
    const runner = f.create();
    f.deliver.mockImplementationOnce(async () => {
      f.route.mockResolvedValueOnce(null); // the overlapping reply observes nothing itself
      expect(await runner.answer(f.source.id, owner, "comment-one")).toBe(true);
      return { id: f.source.ref, at: acceptedAt };
    });
    await runner.tick();
    expect(record(f)).toMatchObject({ delivery: null, role: null, answer: expect.objectContaining({ comment: "comment-one" }) });
  });

  it("judges a transferred request without the original wake's recipient, and refuses a voided one", async () => {
    const f = unrouted();
    const runner = f.create();
    await runner.tick();
    expect(f.eligible).toHaveBeenLastCalledWith(f.source, false);
    expect(await runner.transfer(f.source.id, owner, successor)).toBe(true);
    runner.list(successor);
    expect(f.eligible).toHaveBeenLastCalledWith(f.source, true);
    // The wake loop retargeted the original wake: only a transferred request is still eligible.
    f.eligible.mockImplementation((_source, transferred) => transferred);
    expect(runner.list(successor)).toEqual([expect.objectContaining({ request: f.source.id })]);
    expect(await runner.answer(f.source.id, successor, "comment-one")).toBe(false);
    f.reply.mockResolvedValue(true);
    expect(await runner.answer(f.source.id, successor, "comment-one")).toBe(true);
    // An ineligible tick voids the request for good, even if it later looks eligible again.
    const g = unrouted();
    const timer = g.create();
    await timer.tick();
    g.eligible.mockReturnValue(false);
    await timer.tick();
    expect(record(g).retired).toBe("void");
    g.eligible.mockReturnValue(true);
    expect(timer.list(owner)).toEqual([]);
    expect(await timer.transfer(g.source.id, owner, successor)).toBe(false);
    expect(await timer.answer(g.source.id, owner, "comment-one")).toBe(false);
    expect(g.send).not.toHaveBeenCalled();
  });
});
