import { expect, it, vi } from "vitest";
import { confirmedRequestDelivery, pruneWakes, rememberWake, type RequestEvent } from "../request-reminder-evidence.js";
import { openStore, tmpDir } from "./helpers.js";

const threadId = "thr_owner";
const ref = "wake:decision:pick";
const request = (data: Partial<RequestEvent["data"]> = {}, recipient = threadId): RequestEvent => ({
  type: "client/turn/requested", threadId: recipient, seq: 1, createdAt: 100,
  data: { requestId: "request-1", originPluginId: "autarch", wakeRef: ref, ...data },
});
const accepted = (id = "request-1", recipient = threadId): RequestEvent => ({
  type: "turn/input/accepted", threadId: recipient, seq: 3, createdAt: 500,
  data: { clientRequestId: id },
});

it("takes the provider acceptance timestamp for the exact recipient and request", () => {
  expect(confirmedRequestDelivery([accepted(), request()], threadId, ref, 100)).toEqual({ at: 500, id: "request-1" });
});

it.each([
  ["dispatch without acceptance", [request()]],
  ["acceptance without dispatch", [accepted()]],
  ["wrong recipient", [request(), accepted("request-1", "thr_other")]],
  ["another request", [request(), accepted("request-2")]],
  ["another plugin", [request({ originPluginId: "tasks" }), accepted()]],
  ["unattributed wake", [request({ originPluginId: undefined }), accepted()]],
  ["merged wake", [request({ inputGroups: [[], []] }), accepted()]],
  ["truncated provenance", [request({ wakeSourcesTruncated: true }), accepted()]],
  ["rejected dispatch", [request(), accepted(), { ...request(), type: "client/turn/rejected", seq: 2 }]],
  ["two independent dispatches of the same operation", [request(), request({ requestId: "request-2" }), accepted(), accepted("request-2")]],
] as const)("refuses %s", (_, events) => {
  expect(confirmedRequestDelivery(events, threadId, ref, 100)).toBeNull();
});

it("uses the first accepted retry when the original was not accepted", () => {
  const retry = { ...request({ requestId: "request-2", retryOfRequestId: "request-1", retryAttempt: 2 }), seq: 2, createdAt: 300 };
  expect(confirmedRequestDelivery([request(), retry, accepted("request-2")], threadId, ref, 100)).toEqual({ at: 500, id: "request-1" });
});

it("does not start a timer before the source operation existed", () => {
  expect(confirmedRequestDelivery([request(), accepted()], threadId, ref, 101)).toBeNull();
});

it("binds a Stock sequence to one thread and operation across a database reopen", () => {
  const tmp = tmpDir();
  const file = tmp.dir + "/home.db";
  let store = openStore(file);
  const sent = { threadId, ref, cause: "card_pick" as const, seq: 1 };
  const root = request({ wakeRef: undefined });
  const read = (e: RequestEvent) => confirmedRequestDelivery([accepted(), e], threadId, ref, 100, store);
  try {
    expect(read(root)).toBeNull();
    rememberWake(store, sent);
    store.close();
    store = openStore(file);
    expect(read(root)).toEqual({ id: "request-1", at: 500 });
    expect(read({ ...root, seq: 2 })).toBeNull();
    expect(confirmedRequestDelivery([root, accepted()], threadId, "another", 100, store)).toBeNull();
    expect(confirmedRequestDelivery([{ ...root, threadId: "other" }, accepted("request-1", "other")],
      "other", ref, 100, store)).toBeNull();
    for (const invalid of [{ originPluginId: "tasks" }, { originPluginId: undefined }, { wakeRef: "other" },
      { wakeCause: "retry" }, { wakeSourcesTruncated: true }, { wakeSources: [{}] }, { inputGroups: [[], []] }]) {
      expect(read(request({ wakeRef: undefined, ...invalid }))).toBeNull();
    }
    const retry = { ...request({ wakeRef: undefined, requestId: "r2", retryOfRequestId: "request-1", retryAttempt: 2 }), seq: 2 };
    const retried = [accepted("r2"), retry];
    expect(confirmedRequestDelivery(retried, threadId, ref, 100, store)).toBeNull();
    expect(confirmedRequestDelivery([...retried, root], threadId, ref, 100, store)).toEqual({ id: "request-1", at: 500 });
    expect(confirmedRequestDelivery([root, { ...root, type: "client/turn/rejected", seq: 2 }, accepted()],
      threadId, ref, 100, store)).toBeNull();
    rememberWake(store, { ...sent, seq: 7 });
    expect(read(root)).toBeNull();
    // Even a conflicted local receipt does not supersede the fork's explicit routing evidence.
    expect(read(request())).toEqual({ id: "request-1", at: 500 });
  } finally { store.close(); tmp.cleanup(); }
});

it("requires an exact, unique queued input and refuses a cancelled handle", () => {
  const store = openStore(":memory:");
  const text = "[followthrough transfer-key] Advisory: private transfer";
  const transfer = "reminder-transfer:transfer-key";
  const row = request({ wakeRef: undefined, input: [{ type: "text", text }] });
  const read = (...requests: RequestEvent[]) => confirmedRequestDelivery([...requests, accepted()], threadId, transfer, 100, store);
  try {
    expect(read(row)).toBeNull();
    rememberWake(store, { threadId, ref: transfer, cause: "retry", queue: "q1", text });
    expect(read(row)).toEqual({ id: "request-1", at: 500 });
    expect(JSON.stringify(store.db.prepare("SELECT * FROM settings_kv").all())).not.toContain(text);
    expect(read(request({ ...row.data, input: [{ type: "text", text: text + "!" }] }))).toBeNull();
    expect(read(request({ ...row.data, inputGroups: [[], []] }))).toBeNull();
    expect(read(row, { ...request({ ...row.data, requestId: "r2" }), seq: 2 })).toBeNull();
    store.recordQueueEvent("q1", "cancelled");
    expect(read(row)).toBeNull();
    rememberWake(store, { threadId, ref: transfer, cause: "retry", queue: "q2", text: text + " again" });
    expect(read(row)).toBeNull();
    expect(read(request({ ...row.data, input: text + " again" }))).toEqual({ id: "request-1", at: 500 });
  } finally { store.close(); }
});

it.each(["dispatched", "cancelled"])("retains a delayed handle through %s and expires it one day later", type => {
  const store = openStore(":memory:");
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  const day = 86_400_000;
  const text = "[home-msg wake:decision:pick #1] delayed";
  const count = () => store.db.prepare("SELECT count(*) FROM settings_kv WHERE key GLOB 'wake-receipt:*'").pluck().get();
  const read = () => confirmedRequestDelivery([request({ wakeRef: undefined, input: text }), accepted()], threadId, ref, 100, store);
  try {
    rememberWake(store, { threadId, ref, cause: "card_pick", queue: "q", text });
    clock.mockReturnValue(2 * day);
    pruneWakes(store);
    expect(count()).toBe(1);
    store.recordQueueEvent("q", type, new Date(Date.now()).toISOString());
    clock.mockReturnValue(3 * day - 1);
    pruneWakes(store);
    expect(count()).toBe(1);
    expect(read()).toEqual(type === "cancelled" ? null : { id: "request-1", at: 500 });
    clock.mockReturnValue(3 * day);
    expect(read()).toBeNull();
    pruneWakes(store);
    expect(count()).toBe(0);
  } finally { clock.mockRestore(); store.close(); }
});

it("chooses the newest claimed attempt even when the first response arrives last", () => {
  const store = openStore(":memory:");
  const op = { threadId, ref, cause: "card_pick" as const };
  const older = request({ wakeRef: undefined });
  const newer = { ...request({ wakeRef: undefined, requestId: "resend" }), seq: 2 };
  try {
    rememberWake(store, { ...op, seq: 2, attempt: 2 });
    rememberWake(store, { ...op, seq: 1, attempt: 1 });
    const events = [older, newer, accepted()];
    expect(confirmedRequestDelivery(events, threadId, ref, 100, store)).toBeNull();
    events.push({ ...accepted("resend"), seq: 4, createdAt: 700 });
    expect(confirmedRequestDelivery(events, threadId, ref, 100, store)).toEqual({ id: "resend", at: 700 });
    rememberWake(store, { ...op, seq: 5, attempt: 2 });
    expect(confirmedRequestDelivery(events, threadId, ref, 100, store)).toBeNull();
  } finally { store.close(); }
});

it("warns once per missing or ambiguous Stock reference and leaves native requests alone", () => {
  const store = openStore(":memory:"), warn = vi.fn();
  const root = request({ wakeRef: undefined, input: "private" });
  const check = (op: string) => confirmedRequestDelivery([root, accepted()], threadId, op, 100, store, warn);
  try {
    confirmedRequestDelivery([request(), accepted()], threadId, ref, 100, store, warn);
    expect(warn).not.toHaveBeenCalled();
    expect(check("missing")).toBeNull();
    expect(check("missing")).toBeNull();
    for (const seq of [1, 2]) rememberWake(store, { threadId, ref, cause: "card_pick", seq });
    expect(check(ref)).toBeNull();
    expect(check(ref)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]![0]).toContain("missing");
    expect(warn.mock.calls[1]![0]).toContain("ambiguous");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
    expect(JSON.stringify(warn.mock.calls)).not.toContain(ref);
  } finally { store.close(); }
});

it("ignores corrupt receipt data, keeping native evidence usable", () => {
  const store = openStore(":memory:");
  try {
    rememberWake(store, { threadId, ref, cause: "card_pick", seq: 1 });
    store.db.prepare("UPDATE settings_kv SET value = '{' WHERE key LIKE 'wake-receipt:%'").run();
    expect(confirmedRequestDelivery([request({ wakeRef: undefined }), accepted()], threadId, ref, 100, store)).toBeNull();
    expect(confirmedRequestDelivery([request(), accepted()], threadId, ref, 100, store)).toEqual({ id: "request-1", at: 500 });
  } finally { store.close(); }
});

it("matches either string or parts in either direction and refuses ambiguous text", () => {
  const store = openStore(":memory:");
  const body = "[home-msg wake:decision:pick #1] Exact bytes\n";
  const parts = [{ type: "text", text: body }, { type: "localImage", path: "image" }];
  try {
    for (const [index, text] of [parts, body].entries()) {
      const op = ref + index;
      rememberWake(store, { threadId, ref: op, queue: "q" + index, text, cause: "card_pick" });
      const read = (input: RequestEvent["data"]["input"]) => confirmedRequestDelivery([
        request({ wakeRef: undefined, input }), accepted(),
      ], threadId, op, 100, store);
      for (const input of [body, parts]) expect(read(input)).toEqual({ id: "request-1", at: 500 });
      expect(read([{ type: "text", text: body }, { type: "text", text: "" }])).toBeNull();
      expect(read(body.trim())).toBeNull();
      expect(read([])).toBeNull();
    }
  } finally { store.close(); }
});

it("keeps per-send receipts idempotent and recovers after expiry without deleting unrelated settings", () => {
  const store = openStore(":memory:");
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  const op = { threadId, ref, cause: "card_pick" as const };
  const count = () => store.db.prepare("SELECT count(*) FROM settings_kv WHERE key GLOB 'wake-receipt:*'").pluck().get();
  const read = () => confirmedRequestDelivery([request({ wakeRef: undefined }), accepted()], threadId, ref, 100, store);
  try {
    store.setSetting("unrelated", "keep");
    rememberWake(store, { ...op, seq: 7 });
    rememberWake(store, { ...op, seq: 7 });
    expect(count()).toBe(1);
    clock.mockReturnValue(200);
    rememberWake(store, { ...op, seq: 1 });
    expect(count()).toBe(2);
    expect(read()).toBeNull();
    clock.mockReturnValue(100 + 86_400_000);
    expect(read()).toEqual({ id: "request-1", at: 500 });
    clock.mockReturnValue(200 + 86_400_000);
    expect(read()).toBeNull();
    rememberWake(store, { ...op, seq: 1 });
    expect(count()).toBe(1);
    expect(read()).toEqual({ id: "request-1", at: 500 });
    expect(store.setting("unrelated")).toBe("keep");
  } finally { clock.mockRestore(); store.close(); }
});
