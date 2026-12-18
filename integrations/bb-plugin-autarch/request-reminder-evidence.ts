import { createHash } from "node:crypto";
import { z } from "zod";
import type { Store } from "./store.js";
import type { WakeCause } from "./wake-attribution.js";

type WakeInput = string | readonly { type: string; text?: string }[];

// SDK sends use parts. The adapter and older history readers can supply a string.
// Images may accompany the single framed text. Never concatenate separate texts.
function wakeDigest(input: WakeInput | undefined): string | undefined {
  if (typeof input === "string") return input ? hash(input) : undefined;
  if (!Array.isArray(input)) return;
  const texts = input.filter(part => part?.type === "text");
  const text = texts.length === 1 ? texts[0].text : undefined;
  return typeof text === "string" && text ? hash(text) : undefined;
}

/** The request and provider-acceptance rows exposed by the BB thread events API. */
export interface RequestEvent {
  type: string;
  threadId: string;
  seq: number;
  createdAt: number;
  data: {
    requestId?: string | undefined;
    clientRequestId?: string;
    originPluginId?: string | undefined;
    wakeRef?: string;
    wakeCause?: string;
    input?: WakeInput | undefined;
    retryOfRequestId?: string;
    retryAttempt?: number;
    inputGroups?: readonly unknown[];
    wakeSources?: readonly unknown[];
    wakeSourcesTruncated?: boolean;
  };
}

export interface RequestDelivery {
  id: string;
  at: number;
}

export type WakeReceipt = { threadId: string; ref: string; cause: WakeCause; attempt?: number } &
  ({ seq: number } | { queue: string; text: WakeInput });

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const PREFIX = "wake-receipt:v2:";
const TTL_MS = 24 * 60 * 60 * 1000;
const receiptPrefix = (thread: string, ref: string) => PREFIX + hash(JSON.stringify(["autarch", thread, ref])) + ":";
const common = { cause: z.string().min(1), expires: z.number().int().positive(), attempt: z.number().int().positive().optional() };
const receiptSchema = z.union([
  z.strictObject({ ...common, seq: z.number().int().positive() }),
  z.strictObject({ ...common, queue: z.string().min(1), digest: z.string().regex(/^[a-f0-9]{64}$/),
    pending: z.boolean().optional() }),
]);
type Stored = z.infer<typeof receiptSchema>;

// The host can hold a queue entry indefinitely. Start its expiry clock at
// dispatch or cancellation. Never treat a queue event as provider acceptance.
function expiresAt(store: Store, row: Stored): number {
  if (!("queue" in row) || !row.pending) return row.expires;
  const terminal = store.queueEvent(row.queue);
  return terminal ? Date.parse(terminal.at) + TTL_MS : Infinity;
}

/** Transfer queue notifications bypass WakeLoop. A handle leaving the list
 * starts the cleanup window, without asserting that the message was delivered. */
export function settleTransfer(store: Store, thread: string, ref: string, handle: string): void {
  const key = receiptPrefix(thread, ref) + hash("queue:" + handle);
  store.db.prepare(`UPDATE settings_kv SET value = json_set(value, '$.pending', json('false'), '$.expires', ?)
    WHERE key = ? AND CASE WHEN json_valid(value) THEN json_extract(value, '$.pending') = 1 ELSE 0 END`)
    .run(Date.now() + TTL_MS, key);
}

/** The request record owns delivery once accepted. */
export function forgetWake(store: Store, thread: string, ref: string): void {
  store.db.prepare("DELETE FROM settings_kv WHERE key GLOB ?").run(receiptPrefix(thread, ref) + "*");
}

export function pruneWakes(store: Store): void {
  const now = Date.now();
  const rows = store.db.prepare(`SELECT key, value FROM settings_kv WHERE key GLOB ?
    AND CASE WHEN json_valid(value) THEN COALESCE(json_extract(value, '$.expires'), 0) <= ? ELSE 1 END`)
    .all(PREFIX + "*", now) as { key: string; value: string }[];
  const remove = store.db.prepare("DELETE FROM settings_kv WHERE key = ? AND value = ?");
  for (const { key, value } of rows) {
    let row: Stored | undefined;
    try { row = receiptSchema.parse(JSON.parse(value)); } catch { /* corrupt */ }
    if (!row || !(expiresAt(store, row) > now)) remove.run(key, value);
  }
}

/** One key per host send. Recording the same response twice does not extend
 * its lifetime. A later attempt cannot permanently poison its operation. */
export function rememberWake(store: Store, receipt: WakeReceipt): void {
  const id = "seq" in receipt ? "seq:" + receipt.seq : "queue:" + receipt.queue;
  const key = receiptPrefix(receipt.threadId, receipt.ref) + hash(id);
  const pending = receipt.ref.startsWith("wake:") || receipt.ref.startsWith("reminder-transfer:");
  const value = receiptSchema.parse({ cause: receipt.cause, attempt: receipt.attempt, expires: Date.now() + TTL_MS,
    ...("seq" in receipt ? { seq: receipt.seq } : { queue: receipt.queue, digest: wakeDigest(receipt.text), pending }) });
  pruneWakes(store);
  store.db.prepare("INSERT INTO settings_kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING")
    .run(key, JSON.stringify(value));
}

/** A missing local receipt after host success must never trigger a resend. */
export function recordWakeReceipt(store: Store | null, receipt: WakeReceipt, warn: (msg: string) => void): void {
  if (!store) return warn("Home wake receipt skipped: store not ready");
  try { rememberWake(store, receipt); }
  catch { warn("Home wake receipt unavailable for reminder attribution"); }
}

function stockRequest(e: RequestEvent): boolean {
  const d = e.data;
  return e.type === "client/turn/requested" && d.originPluginId === "autarch"
    && d.wakeRef === undefined && d.wakeCause === undefined
    && d.wakeSources === undefined && d.wakeSourcesTruncated === undefined;
}

const warned = new WeakMap<Store, Set<string>>();
function skipped(store: Store, prefix: string, reason: string, warn?: (message: string) => void): undefined {
  if (!warn) return;
  const seen = warned.get(store) ?? new Set<string>();
  if (seen.has(prefix)) return;
  if (seen.size >= 2048) seen.delete(seen.values().next().value!);
  seen.add(prefix);
  warned.set(store, seen);
  warn(`Home Stock attribution skipped: ${reason} receipt (ref ${prefix.slice(PREFIX.length, PREFIX.length + 12)})`);
}

// Draining a queue does not copy the handle to the event. Match the entire
// framed text of one Autarch send, never a marker, substring or time window.
function stockRoot(events: RequestEvent[], store: Store, prefix: string, warn?: (message: string) => void): RequestEvent | undefined {
  const rows = store.db.prepare("SELECT key, value FROM settings_kv WHERE key GLOB ?").all(prefix + "*") as { key: string; value: string }[];
  const live: { key: string; value: string; row: Stored }[] = [];
  for (const { key, value: raw } of rows) {
    let row: Stored;
    try { row = receiptSchema.parse(JSON.parse(raw)); }
    catch { return skipped(store, prefix, "invalid", warn); }
    if (!(expiresAt(store, row) > Date.now()) || "queue" in row && store.queueEvent(row.queue)?.type === "cancelled") continue;
    live.push({ key, value: raw, row });
  }
  if (!live.length) return skipped(store, prefix, "missing", warn);
  // Use the durable claim number, never response arrival order. Unnumbered
  // conflicts and two handles for one attempt still fail closed.
  if (live.length > 1 && live.some(r => !r.row.attempt)) return skipped(store, prefix, "ambiguous", warn);
  live.sort((a, b) => (b.row.attempt ?? 0) - (a.row.attempt ?? 0));
  const { key, value, row: receipt } = live[0]!;
  if (live.length > 1 && live[1]!.row.attempt === receipt.attempt) return skipped(store, prefix, "ambiguous", warn);
  const matches = events.filter(e => {
    if (!stockRequest(e) || e.data.retryOfRequestId !== undefined) return false;
    if ("seq" in receipt) return e.seq === receipt.seq;
    return wakeDigest(e.data.input) === receipt.digest;
  });
  if (matches.length > 1) return skipped(store, prefix, "ambiguous", warn);
  const match = matches[0];
  if (match && "queue" in receipt && receipt.pending && !store.queueEvent(receipt.queue)) {
    // A restart can miss the terminal notification. Exact dispatch evidence
    // also bounds the lifetime if provider acceptance never follows.
    const expires = Math.max(receipt.expires, match.createdAt + TTL_MS);
    store.db.prepare("UPDATE settings_kv SET value = ? WHERE key = ? AND value = ?")
      .run(JSON.stringify({ ...receipt, pending: false, expires }), key, value);
    if (expires <= Date.now()) return;
  }
  return match;
}

/** An outbound request row is only a routing witness. The clock starts at the
 * provider's acceptance, on the intended recipient's own timeline.
 */
export function confirmedRequestDelivery(
  events: readonly RequestEvent[], recipient: string, ref: string, createdAt: number, store?: Store,
  warn?: (message: string) => void,
): RequestDelivery | null {
  const threadEvents = events.filter(e => e.threadId === recipient && Number.isSafeInteger(e.seq)
    && Number.isSafeInteger(e.createdAt) && e.createdAt >= createdAt);
  const rejected = new Set(threadEvents.filter(e => e.type === "client/turn/rejected").map(e => e.data.requestId));
  const requests = new Map<string, RequestEvent>();
  const native = threadEvents.some(e => e.type === "client/turn/requested" && e.data.originPluginId === "autarch" && e.data.wakeRef === ref);
  const stock = store && !native ? stockRoot(threadEvents, store, receiptPrefix(recipient, ref), warn) : undefined;
  let original: string | undefined;
  for (const e of threadEvents) {
    const d = e.data;
    if (e.type !== "client/turn/requested" || d.originPluginId !== "autarch") continue;
    const stockRetry = stock?.data.requestId && stockRequest(e) && d.retryOfRequestId === stock.data.requestId
      && e.seq > stock.seq && e.createdAt >= stock.createdAt;
    if (d.wakeRef !== ref && e !== stock && !stockRetry) continue;
    if (!d.requestId || requests.has(d.requestId) || (d.inputGroups?.length ?? 0) > 1
        || (d.wakeSources?.length ?? 0) > 1 || d.wakeSourcesTruncated
        || (d.retryOfRequestId === undefined) !== (d.retryAttempt === undefined)
        || d.retryAttempt !== undefined && (!Number.isSafeInteger(d.retryAttempt) || d.retryAttempt < 2)) return null;
    const root = d.retryOfRequestId ?? d.requestId;
    if (!root || original !== undefined && original !== root) return null;
    original = root;
    requests.set(d.requestId, e);
  }
  if (!original) return null;
  let earliest: number | undefined;
  for (const e of threadEvents) {
    const id = e.data.clientRequestId;
    if (e.type !== "turn/input/accepted" || !id || rejected.has(id)) continue;
    const request = requests.get(id);
    if (!request || e.seq <= request.seq || e.createdAt < request.createdAt) continue;
    earliest = Math.min(earliest ?? e.createdAt, e.createdAt);
  }
  return earliest === undefined ? null : { id: original, at: earliest };
}
