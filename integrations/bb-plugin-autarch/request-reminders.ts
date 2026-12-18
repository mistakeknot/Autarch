import { createHash } from "node:crypto";
import { z } from "zod";
import type { Store } from "./store.js";
import { forgetWake, pruneWakes, settleTransfer, type RequestDelivery } from "./request-reminder-evidence.js";
import type { SendResult, WakeSdk } from "./wakes.js";

const PREFIX = "request-reminders:v1:request:";
const END = "request-reminders:v1:request;";
const REPLY_PREFIX = "request-reminders:v1:reply:";
const MINUTE = 60_000;
const CLOCK = { owner: [9, 27], coordinator: [14, 42] } as const;
const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const id = z.string().min(1).max(200).regex(/^[a-zA-Z0-9:_-]+$/);
const opaqueId = z.string().min(1).max(200);
const time = z.number().int().nonnegative();
const sourceSchema = z.object({
  id, ref: id, since: time, recipient: id, project: z.string().min(1).max(200), decision: id, task: id,
  explicitOwner: z.boolean().optional(),
}).strict();
export type ReminderRequestSource = z.infer<typeof sourceSchema>;
const deliverySchema = z.object({ id: opaqueId, at: time }).strict();
const sendSchema = z.object({ key: id, target: id, epoch: time,
  step: z.enum(["transfer", "reminder", "escalation"]),
  result: z.enum(["pending", "unknown", "sent", "queued", "cancelled", "settled"]),
  handle: opaqueId.optional(),
}).strict();
const recordSchema = z.object({
  source: sourceSchema,
  recipient: id,
  ref: id,
  since: time,
  epoch: time,
  transfer: z.object({ from: id, to: id, at: time }).strict().nullable(),
  delivery: deliverySchema.nullable(),
  role: z.enum(["owner", "coordinator"]).nullable(),
  answer: z.object({ actor: id, comment: opaqueId, at: time }).strict().nullable(),
  retired: z.enum(["escalated", "void"]).nullable().default(null),
  sends: z.array(sendSchema),
}).strict();
type RequestRecord = z.infer<typeof recordSchema>;
type Attempt = z.infer<typeof sendSchema>;

export interface RequestRoute {
  project: string;
  role: keyof typeof CLOCK;
  next: string | null;
}

export interface RequestReminderSources {
  now(): number;
  sources(): ReminderRequestSource[];
  /** `transferred` is true once an explicit handoff has moved the request: it then stays eligible while the original
   * wake row is retargeted, and still ends with the ruling, the card or the wake. */
  eligible(source: ReminderRequestSource, transferred: boolean): boolean;
  deliver(thread: string, ref: string, since: number): Promise<RequestDelivery | null>;
  route(thread: string, project: string, explicitOwner?: boolean): Promise<RequestRoute | null>;
  /** Explicit handoff only: the target is live, in the actor's live BB project and not an excluded recipient.
   * Unlike `route`, it never compares the card's project name or enumerates the project. */
  target(actor: string, target: string): Promise<boolean>;
  reply(task: string, comment: string, actor: string, since: number, signal?: AbortSignal): Promise<boolean>;
  enabled(source: ReminderRequestSource): boolean;
  send: WakeSdk["send"];
  removeQueued: WakeSdk["queuedDelete"];
  queuedList?: WakeSdk["queuedList"];
}

/** Uses Home's own durable settings table with private, versioned rows. Every
 * state mutation is serialized by its SQLite transaction. Awaited observations
 * can change a record only if the same ownership epoch is still current.
 */
export class RequestReminders {
  private cursor = PREFIX;
  constructor(private readonly store: Store, private readonly s: RequestReminderSources) {}

  /** A request that an explicit handoff has moved (epoch above zero) is judged without the original wake's recipient. */
  private live(row: RequestRecord): boolean {
    return this.s.eligible(row.source, row.epoch > 0);
  }

  private get(request: string): RequestRecord | null {
    const raw = this.store.setting(PREFIX + request);
    if (raw === undefined) return null;
    const record = recordSchema.parse(JSON.parse(raw));
    if (record.source.id !== request) throw Error("request record identity mismatch");
    return record;
  }

  private put(record: RequestRecord): void {
    const valid = recordSchema.parse(record);
    this.store.setSetting(PREFIX + valid.source.id, JSON.stringify(valid));
    if (valid.delivery || valid.answer || valid.retired) forgetWake(this.store, valid.recipient, valid.ref);
  }

  private durable<T>(write: () => T): T {
    // FULL protects a pre-send claim even across a host power loss. Switch
    // only for this synchronous transaction on Home's shared connection.
    const db = this.store.db;
    const synchronous = db.pragma("synchronous", { simple: true }) as number;
    db.pragma("synchronous = FULL");
    try { return db.transaction(write).immediate(); }
    finally { db.pragma(`synchronous = ${synchronous}`); }
  }

  private rows(): { key: string; value: string }[] {
    // SQL first skips complete rows. A malformed value is passed to the
    // per-row read boundary so it cannot abort this query or the next record.
    const rows = this.store.db.prepare(
      `SELECT key, value FROM settings_kv WHERE key > ? AND key < ?
        AND CASE WHEN json_valid(value) THEN (
          (json_extract(value, '$.answer') IS NULL AND json_extract(value, '$.retired') IS NULL)
          OR EXISTS (SELECT 1 FROM json_each(settings_kv.value, '$.sends') AS a
            WHERE CASE WHEN a.type = 'object' THEN
              json_extract(a.value, '$.result') = 'queued'
              OR (json_extract(a.value, '$.result') IN ('unknown', 'pending')
                AND (json_extract(settings_kv.value, '$.answer') IS NOT NULL
                  OR json_extract(settings_kv.value, '$.retired') = 'void'
                  OR json_extract(a.value, '$.epoch') <> json_extract(settings_kv.value, '$.epoch')))
            ELSE 0 END))
        ELSE 1 END
        ORDER BY key LIMIT 100`,
    ).all(this.cursor, END) as { key: string; value: string }[];
    this.cursor = rows.length === 100 ? rows[rows.length - 1]!.key : PREFIX;
    return rows;
  }

  list(actor: string): { request: string; decision: string; task: string; accepted: boolean }[] {
    const rows = this.store.db.prepare(
      `SELECT key, value FROM settings_kv WHERE key > ? AND key < ?
        AND CASE WHEN json_valid(value) THEN
          (json_extract(value, '$.recipient') = ? AND json_extract(value, '$.answer') IS NULL
            AND json_extract(value, '$.retired') IS NOT 'void')
        ELSE 0 END
        ORDER BY key LIMIT 100`,
    ).all(PREFIX, END, actor) as { key: string; value: string }[];
    return rows.flatMap(({ key, value }) => {
      const parsed = recordSchema.safeParse(JSON.parse(value));
      return parsed.success && key === PREFIX + parsed.data.source.id ? [parsed.data] : [];
    })
      .filter(row => this.live(row))
      .map(row => ({ request: row.source.id, decision: row.source.decision, task: row.source.task, accepted: row.delivery !== null }));
  }

  async answer(request: string, actor: string, comment: string, signal?: AbortSignal): Promise<boolean> {
    if (!opaqueId.safeParse(comment).success) return false;
    const row = await this.actorRequest(request, actor);
    if (!row || row.recipient !== actor || row.retired === "void" || !this.live(row)) return false;
    if (row.answer) return row.answer.actor === actor && row.answer.comment === comment;
    // A deliberate task reply needs no delivery receipt. Without one, the
    // assignment start bounds the evidence; a known receipt keeps its stricter cutoff.
    if (signal?.aborted || !await this.s.reply(row.source.task, comment, actor, row.delivery?.at ?? row.since, signal)) return false;
    const recorded = this.durable(() => {
      const fresh = this.get(request);
      if (!fresh || fresh.recipient !== actor || fresh.retired === "void" || !this.live(fresh)) return false;
      // A repeat that lost the race to an identical answer succeeds, whatever else was observed meanwhile.
      if (fresh.answer) return fresh.answer.actor === actor && fresh.answer.comment === comment;
      // A receipt that appeared during the await could make the comment older than the acceptance cutoff.
      if (signal?.aborted || fresh.epoch !== row.epoch || fresh.delivery?.at !== row.delivery?.at) return false;
      if (this.store.setting(REPLY_PREFIX + comment) !== undefined) return false;
      this.store.setSetting(REPLY_PREFIX + comment, request);
      this.put({ ...fresh, answer: { actor, comment, at: this.s.now() } });
      return true;
    });
    if (recorded) await this.cancelQueues(request);
    return recorded;
  }

  async transfer(request: string, actor: string, target: string, signal?: AbortSignal): Promise<boolean> {
    // The handoff discards any delivery receipt, so it needs no route or delivery observation of its own.
    this.collect();
    const row = this.get(request);
    if (!row || row.answer || row.retired === "void" || !this.live(row)) return false;
    const repeat = (r: RequestRecord) => r.recipient === target && r.transfer?.from === actor && r.transfer.to === target;
    if (repeat(row)) return true;
    // The assigned recipient may hand off before any delivery receipt exists; the successor's clock still starts at its own delivery.
    if (row.recipient !== actor || actor === target || !await this.s.target(actor, target)) return false;
    if (signal?.aborted) return false;
    const claimed = this.durable(() => {
      const fresh = this.get(request);
      if (!fresh || fresh.answer || fresh.retired === "void" || !this.live(fresh)) return null;
      // An identical handoff that committed during the await is a repeat: succeed without a second message.
      if (repeat(fresh)) return { replay: true } as const;
      if (signal?.aborted || fresh.epoch !== row.epoch || fresh.recipient !== actor) return null;
      const epoch = fresh.epoch + 1;
      const key = digest([request, epoch, "transfer"]);
      const ref = `reminder-transfer:${key}`;
      const since = this.s.now();
      const attempt: Attempt = { key, target, epoch, step: "transfer", result: "pending" };
      forgetWake(this.store, fresh.recipient, fresh.ref);
      this.put({ ...fresh, recipient: target, transfer: { from: actor, to: target, at: since },
        epoch, ref, since, role: null, delivery: null, retired: null, sends: [...fresh.sends, attempt] });
      return { replay: false, attempt, ref } as const;
    });
    if (!claimed) return false;
    if (claimed.replay) return true;
    await this.dispatch(request, claimed.attempt, claimed.ref,
      `Home request ${request} for decision ${row.source.decision} was transferred to you by ${actor}. Read the original Home ruling. Link your reply to this request with the Home request signal tool.`);
    return true;
  }

  private async cancelQueues(request: string): Promise<void> {
    const row = this.get(request);
    if (!row) return;
    const ended = row.answer !== null || row.retired === "void" || !this.live(row);
    for (const attempt of row.sends) {
      if (!["pending", "unknown", "queued"].includes(attempt.result)) continue;
      const stale = ended || attempt.epoch !== row.epoch;
      try {
        const known = attempt.handle;
        if (stale && known) {
          try { await this.s.removeQueued(attempt.target, known); }
          catch {
            const rows = await this.s.queuedList?.(attempt.target);
            if (rows?.every(entry => entry.id !== known)) this.finish(request, attempt.key, "settled");
            continue;
          }
        } else if (stale && this.s.queuedList) {
          // A response can be lost after the host enqueues the message.
          const prefix = `[followthrough ${attempt.key}] Advisory:`;
          const rows = (await this.s.queuedList(attempt.target)).filter(entry => entry.text.startsWith(prefix));
          if (rows.length !== 1) continue;
          await this.s.removeQueued(attempt.target, rows[0]!.id);
        } else {
          if (known && (await this.s.queuedList?.(attempt.target))?.every(entry => entry.id !== known)) {
            this.finish(request, attempt.key, "settled");
          }
          continue;
        }
      } catch { continue; }
      this.finish(request, attempt.key, "cancelled");
    }
  }

  private finish(request: string, key: string, result: Attempt["result"], handle?: string): void {
    this.store.db.transaction(() => {
      const row = this.get(request);
      if (!row) return;
      const active = row.sends.find(a => a.key === key);
      if (!active || active.result !== "pending" && !(
        ["queued", "unknown"].includes(active.result) && ["cancelled", "settled"].includes(result)
      )) return;
      Object.assign(active, { result }, handle === undefined ? {} : { handle });
      this.put(row);
      // A reminder or escalation is terminal for its send key. Only a transfer
      // needs to retain its receipt until the new recipient's acceptance.
      if (active.step !== "transfer") forgetWake(this.store, active.target, `request-reminder:${active.key}`);
      else if (result === "settled" && active.handle) {
        settleTransfer(this.store, active.target, `reminder-transfer:${active.key}`, active.handle);
      }
    }).immediate();
  }

  private async dispatch(request: string, attempt: Attempt, ref: string, payload: string): Promise<void> {
    let result: SendResult | null = null;
    try {
      result = await this.s.send({ threadId: attempt.target, mode: "queue-if-active", wakeCause: "retry", wakeRef: ref,
        // Reuse the reminder marker already excluded by the ordinary Home queue observer.
        input: `[followthrough ${attempt.key}] Advisory: ${payload}` });
    } catch { /* The remote outcome is unknown. The claim fences any replay. */ }
    this.finish(request, attempt.key, result?.delivery ?? "unknown",
      result?.delivery === "queued" ? result.queuedMessageId : undefined);
    await this.cancelQueues(request);
  }

  private async observe(row: RequestRecord, route: RequestRoute): Promise<void> {
    if (row.delivery) return;
    const delivery = await this.s.deliver(row.recipient, row.ref, row.since);
    if (!delivery || delivery.at < row.since || delivery.at > this.s.now()) return;
    this.durable(() => {
      const fresh = this.get(row.source.id);
      if (fresh && fresh.epoch === row.epoch && !fresh.delivery && !fresh.answer && !fresh.retired && this.live(fresh)) {
        this.put({ ...fresh, delivery, role: route.role });
      }
    });
  }

  private async actorRequest(request: string, actor: string): Promise<RequestRecord | null> {
    this.collect();
    const row = this.get(request);
    if (row?.recipient === actor && !row.delivery && !row.answer && !row.retired && this.live(row)) {
      // Best effort: a missing receipt must not block an explicit action, so a failed or non-matching route is only a missing observation.
      try {
        const route = await this.s.route(actor, row.source.project, actor === row.source.recipient && row.source.explicitOwner);
        if (route?.project === row.source.project) await this.observe(row, route);
      } catch { /* explicit actions fall back to the assignment start */ }
      return this.get(request);
    }
    return row;
  }

  private async advance(row: RequestRecord): Promise<void> {
    const request = row.source.id;
    const eligible = this.live(row);
    if (!eligible && row.retired !== "void") {
      this.durable(() => {
        const fresh = this.get(request);
        if (fresh && !this.live(fresh)) this.put({ ...fresh, retired: "void" });
      });
    }
    await this.cancelQueues(request);
    if (row.answer || row.retired || !eligible) return;
    const route = await this.s.route(row.recipient, row.source.project, row.recipient === row.source.recipient && row.source.explicitOwner);
    if (!route || route.project !== row.source.project) return;
    await this.observe(row, route);
    // Recheck the request under the same lock that writes the durable claim.
    const attempt = this.durable(() => {
      const fresh = this.get(request);
      if (!fresh?.delivery || !fresh.role || fresh.epoch !== row.epoch || fresh.answer || fresh.retired
          || fresh.role !== route.role || !this.s.enabled(fresh.source) || !this.live(fresh)) return null;
      const elapsed = this.s.now() - fresh.delivery.at;
      const [reminder, escalation] = CLOCK[fresh.role];
      const canEscalate = route.next && route.next !== fresh.recipient;
      const step = elapsed >= escalation * MINUTE && canEscalate ? "escalation" : elapsed >= reminder * MINUTE ? "reminder" : null;
      const target = step === "escalation" ? route.next : fresh.recipient;
      if (!step || !target || step === "escalation" && target === fresh.recipient
          || fresh.sends.some(a => a.epoch === fresh.epoch && a.step === step)) return null;
      const claimed: Attempt = { key: digest([request, fresh.epoch, step]), target, epoch: fresh.epoch, step, result: "pending" };
      this.put({ ...fresh, retired: step === "escalation" ? "escalated" : null, sends: [...fresh.sends, claimed] });
      return claimed;
    });
    if (!attempt) return;
    const status = attempt.step === "escalation" ? ` is still unanswered by ${row.recipient}` : " is still awaiting your reply";
    await this.dispatch(request, attempt, `request-reminder:${attempt.key}`,
      `Home request ${request} for decision ${row.source.decision}${status}.`);
  }

  collect(): void {
    this.durable(() => {
      pruneWakes(this.store);
      for (const raw of this.s.sources()) {
        const source = sourceSchema.safeParse(raw);
        if (!source.success) continue;
        const s = source.data;
        if (this.store.setting(PREFIX + s.id) !== undefined || !this.s.eligible(s, false)) continue;
        this.put({ source: s, recipient: s.recipient, ref: s.ref, since: s.since, epoch: 0, transfer: null,
          delivery: null, role: null, answer: null, retired: null, sends: [] });
      }
    });
  }

  async tick(): Promise<boolean> {
    this.collect();
    let complete = true;
    for (const { key, value } of this.rows()) {
      try {
        const row = recordSchema.parse(JSON.parse(value));
        if (key !== PREFIX + row.source.id) throw Error("request record identity mismatch");
        await this.advance(row);
      }
      catch { complete = false; }
    }
    return complete;
  }
}
