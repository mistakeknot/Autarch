// The wake loop [A-15] [B-4] [C-8] [F-1] [F-4] [G-1]: delivers the message obligations
// (wakes, notices) into bb threads, exactly one message per row, and reconciles every
// attempt whose outcome is not known. A failure never returns a row to pending unless the
// request provably never reached the server; everything else is an unknown outcome that is
// reconciled against the recipient's queued rows and accepted turn events, and otherwise
// left `uncertain` until mk picks Resend.
import { rerouteError, type ReportReroute, type RerouteDiagnostic } from "./wake-target.js";
import type { AttemptRow, ObligationRow, ObligationState } from "./store.js";
import type { Service } from "./service.js";
import { THREAD_EVENT_PAGE_CAP, threadEventLimit } from "./hostLimits.js";
import { claimPickReceipt, reconcilePickReceipts } from "./pickcapture.js";
import { hasAcceptedPickEvidence } from "./pickhandler.js";
import type { WakeAttribution } from "./wake-attribution.js";
import type { WakeReceipt } from "./request-reminder-evidence.js";

export type SendResult = { delivery: "sent"; messageId?: string } | { delivery: "queued"; queuedMessageId: string };
export interface QueuedRow {
  id: string;
  text: string;
}
export interface AcceptedEvent {
  id: string;
  text: string;
  createdAt?: number;
  /** Only for a single Stock request from this plugin on the requested thread. */
  stockSequence?: number;
}
export type QueuedRowState = "queued" | "dispatched" | "cancelled" | "unknown";

/** The slice of bb.sdk.threads the loop touches. Any method may throw when the host lacks it. */
export interface WakeSdk {
  send(a: { threadId: string; input: string; mode: "queue-if-active"; images?: readonly string[] } & Partial<WakeAttribution>, attempt?: number): Promise<SendResult>;
  recordReceipt?(receipt: WakeReceipt): void;
  queuedState(threadId: string, id: string): Promise<QueuedRowState>;
  queuedList(threadId: string): Promise<QueuedRow[]>;
  queuedDelete(threadId: string, id: string): Promise<void>;
  acceptedEvents(threadId: string): Promise<AcceptedEvent[]>;
}

/** The exact text of one attempt's message: marker plus the snapshotted payload. */
export function framed(op: string, n: number, payload: string): string {
  return `[home-msg ${op} #${n}] ${payload}`;
}

export type QueueEvent = { type: "dispatched" | "cancelled"; id: string; threadId?: string; text?: string };
export const RECONCILE_MS = 60_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 3_600_000;
const MAX_HOPS = 3;
const PROTECTED_KINDS: ReadonlySet<string> = new Set(["pick-relay", "pick-receipt"]);

// (e) Step 0: the SDK documents no error shapes for threads.send. Only these are treated as
// proof that the request never reached the server; everything else is an unknown outcome.
const PRE_ACCEPTANCE_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
const GONE_CODES = new Set(["thread_archived", "thread_deleted", "thread_not_found"]);

function errInfo(err: unknown): { code: string; status: number; message: string } {
  const e = (err ?? {}) as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown; cause?: { code?: unknown } };
  const code = typeof e.code === "string" ? e.code : typeof e.cause?.code === "string" ? e.cause.code : "";
  const status = Number(e.status ?? e.statusCode ?? 0) || 0;
  return { code, status, message: typeof e.message === "string" ? e.message : String(err) };
}
export function isGone(err: unknown): boolean {
  const i = errInfo(err);
  return GONE_CODES.has(i.code) || /thread (is )?(archived|deleted)/i.test(i.message);
}
export function isPreAcceptance(err: unknown): boolean {
  const i = errInfo(err);
  return PRE_ACCEPTANCE_CODES.has(i.code) || (i.status >= 400 && i.status < 500 && i.status !== 408 && i.status !== 429 ? true : false);
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

export class WakeLoop {
  private running: Promise<void> | null = null;
  private again = false;
  private readonly inflight = new Set<string>();
  private readonly reconciling = new Map<string, Promise<void>>();

  constructor(
    readonly svc: Service,
    readonly sdk: WakeSdk,
    /**
     * Where a wake to an archived or deleted thread goes instead: the live title-successor, else the vizier, else
     * null (nowhere, so the row stalls). Called only after the host said the thread is gone.
     */
    private readonly resolveRecipient?: (gone: string, report?: ReportReroute) => Promise<string | null>,
  ) {}

  private get store() {
    return this.svc.store;
  }
  private get db() {
    return this.store.db;
  }

  // ---- drains ------------------------------------------------------------------

  /** One drain at a time; a call during a drain schedules exactly one more. */
  drain(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const run = (async () => {
      try {
        do {
          this.again = false;
          await this.pass();
        } while (this.again);
      } finally {
        this.running = null;
      }
    })();
    this.running = run;
    return run;
  }
  nudge(): Promise<void> {
    return this.drain();
  }

  private async pass(): Promise<void> {
    // Overdue or invalidated pick-handler actions settle before this pass can claim any send.
    this.svc.expirePickEvaluations();
    // No await before the snapshot when there is nothing to reconcile: a row filed while a
    // send is in flight belongs to the next drain.
    const cands = this.candidates();
    if (cands.length) await this.reconcileRows(cands);
    reconcilePickReceipts(this.store, this.svc.time());
    await this.rerouteStranded();
    // Rows never attempted go before a manual Resend (stable, so id order holds within each).
    // Home's information-only notices to one thread leave as one digest per window; a notice with images goes alone.
    const due = this.store.dueMessagesBatched((r) => !!r.op && this.svc.imagesFor(r.op).state !== "none");
    for (const row of [...due.filter((r) => r.resend_permit !== 1), ...due.filter((r) => r.resend_permit === 1)]) {
      // Protected handler kinds have no generic claim: only the guarded handler claim can take them.
      const c = row.kind === "pick-receipt" ? claimPickReceipt(this.store, row.id, row.attempt, this.svc.time())
        : PROTECTED_KINDS.has(row.kind) ? await this.svc.claimPickSend(row) : this.store.claim(row.id, row.attempt);
      if (!c.ok) continue;
      await this.sendOne(row, c.attempt);
    }
  }

  /**
   * Point a message row whose recipient is gone at the live title-successor, else the vizier (the resolver's
   * answer). Every try is recorded as an event on the decision, so the card shows where the answer went or that
   * no route was found. Returns true when the row now names another thread.
   */
  private async reroute(row: ObligationRow, gone: string): Promise<boolean> {
    let next: string | null = null;
    let diagnostic: RerouteDiagnostic = { reason: this.resolveRecipient ? "no-target" : "resolver-unavailable" };
    if (this.resolveRecipient) {
      try {
        next = await this.resolveRecipient(gone, detail => { diagnostic = detail; });
      } catch (err) {
        next = null;
        diagnostic = { reason: "resolver-error", error: rerouteError(err) };
      }
    }
    const moved = !!next && next !== gone && this.store.retarget(row.id, gone, next);
    if (next && !moved) {
      // Diagnose the refused write from the fresh row; do not change the retarget predicates or retry it.
      const current = this.store.obligation(row.id);
      diagnostic = { reason: next === gone ? "same-thread"
        : !current ? "obligation-missing"
        : current?.allow_reroute === 0 ? "reroute-not-allowed"
        : current?.state === "done" || current?.state === "dismissed" ? "row-closed" : "retarget-race" };
    }
    this.store.recordEvent(moved ? "rerouted" : "reroute-failed", row.decision_id,
      { obligation: row.id, from: gone, to: moved ? next : null, ...(!moved ? diagnostic : {}) });
    return moved;
  }

  /**
   * Rows that went undeliverable because their thread was archived or gone get one reroute try, so an answer
   * stranded before this existed (or by a path that did not reroute) still reaches a live thread.
   */
  private async rerouteStranded(): Promise<void> {
    const rows = this.db
      .prepare(
        `SELECT o.* FROM obligations o WHERE o.state = 'undeliverable' AND o.recipient IS NOT NULL AND o.voided_at IS NULL
           AND o.kind IN ('wake','notice') AND (o.last_error LIKE '%archived%' OR o.last_error LIKE '%thread gone%')
           AND NOT EXISTS (SELECT 1 FROM events e WHERE e.decision_id = o.decision_id AND e.type IN ('rerouted','reroute-failed')
                           AND json_extract(e.detail_json, '$.obligation') = o.id)
         ORDER BY o.rowid`,
      )
      .all() as ObligationRow[];
    for (const row of rows) {
      if (!(await this.reroute(row, row.recipient!))) continue;
      if (this.store.transition(row.id, "undeliverable", "pending", row.attempt, { last_error: "", next_try_at: this.svc.time() }).ok) this.again = true;
    }
  }

  private async sendOne(row: ObligationRow, n: number): Promise<void> {
    const key = `${row.id}#${n}`;
    const threadId = row.recipient ?? "";
    const input = framed(row.op ?? row.id, n, row.payload ?? "");
    // Images come from the server-written index for this obligation, never from the text. The text sent is the
    // same either way; a missing set is logged as an event and the text still goes.
    const imgs = row.op ? this.svc.imagesFor(row.op) : ({ state: "none" } as const);
    if (imgs.state === "missing") this.store.recordEvent("images-missing", null, { op: row.op, recipient: threadId });
    const images = imgs.state === "ok" ? imgs.paths : [];
    this.inflight.add(key);
    let res: SendResult | undefined;
    let failure: unknown;
    let failed = false;
    try {
      const sending = this.sdk.send({ threadId, input, mode: "queue-if-active", ...this.svc.wakeAttribution(row), ...(images.length > 0 ? { images } : {}) }, n);
      if (row.kind === "pick-relay") {
        const action = this.db.prepare("SELECT evaluation_deadline_at FROM pick_actions WHERE relay_op = ? AND decision_id = ?")
          .get(row.op, row.decision_id) as { evaluation_deadline_at: string } | undefined;
        const remaining = action ? Date.parse(action.evaluation_deadline_at) - Date.parse(this.svc.time()) : 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let expired = false;
        // The host call is not cancellable. Its late positive evidence still belongs to this attempt;
        // releasing the caller never grants permission to send a replacement.
        const observed = sending.then(result => {
          if (expired) this.acceptResponse(row, n, result);
          return result;
        });
        try {
          res = await Promise.race([observed, new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => { expired = true; reject(new Error("relay send response deadline; delivery may already have occurred")); }, Math.max(0, Number.isFinite(remaining) ? remaining : 0));
          })]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      } else res = await sending;
    } catch (err) {
      failed = true;
      failure = err;
    } finally {
      this.inflight.delete(key);
    }
    if (!failed && res) {
      this.acceptResponse(row, n, res);
      await this.reconcileRows([row.id]);
      return;
    }
    const message = errInfo(failure).message;
    if (isGone(failure)) {
      this.store.updateAttempt(row.id, n, "not-delivered", { error: message });
      // HTTP 409 "Thread is archived": retry once per hop to the routed successor instead of stalling. A row
      // stalls only when no route resolves (or after MAX_HOPS gone threads in a row).
      if (this.store.attempts(row.id).length <= MAX_HOPS && (await this.reroute(row, threadId))) {
        this.settle(row.id, "retry-now");
        this.again = true;
        return;
      }
      this.settle(row.id, "gone");
    } else if (isPreAcceptance(failure)) {
      this.store.updateAttempt(row.id, n, "not-delivered", { error: message });
      this.settle(row.id, "retry", message, n);
    } else {
      this.store.updateAttempt(row.id, n, "uncertain", { error: message });
      this.settle(row.id);
      await this.reconcileRows([row.id]);
    }
  }

  private acceptResponse(row: ObligationRow, n: number, res: SendResult): void {
    if (res.delivery === "sent") {
      const attempt = this.store.attempts(row.id).find(a => a.n === n);
      if (row.require_message_id === 1 && (!attempt || !hasAcceptedPickEvidence(this.store, row,
        { ...attempt, state: "delivered", evidence: res.messageId ?? null }))) this.store.updateAttempt(row.id, n, "uncertain", { error: "sent without a durable host message id" });
      else this.store.updateAttempt(row.id, n, "delivered", { evidence: res.messageId ?? "sent" });
    } else {
      this.store.updateAttempt(row.id, n, "queued", { handle: res.queuedMessageId });
      this.applyRecordedEvent(row.id, n, res.queuedMessageId);
    }
    this.settle(row.id);
    if (row.kind === "pick-relay") reconcilePickReceipts(this.store, this.svc.time());
  }

  // ---- row state follows its attempts --------------------------------------------

  /**
   * Derive the row's state from its attempts. `hint` says what an all-not-delivered row means:
   * `gone` (removed or thread gone) is undeliverable, `retry` is pending with a delay.
   */
  private settle(id: string, hint: "gone" | "retry" | "retry-now" | "none" = "none", error?: string, attemptN?: number): void {
    const row = this.store.obligation(id);
    if (!row || row.state === "done" || row.state === "dismissed") return;
    const atts = this.store.attempts(id);
    let to: ObligationState | undefined;
    let fields: { last_error?: string; next_try_at?: string } = {};
    if (atts.some((a) => row.require_message_id === 1 ? hasAcceptedPickEvidence(this.store, row, a) : a.state === "delivered")) to = "done";
    else if (atts.some((a) => a.state === "delivered")) to = "uncertain";
    else if (atts.some((a) => a.state === "sending")) to = "sending";
    else if (atts.some((a) => a.state === "queued")) to = "queued";
    else if (atts.some((a) => a.state === "uncertain")) to = "uncertain";
    else if (atts.length > 0) {
      if (row.state === "pending" || row.state === "undeliverable") return;
      if ((hint === "retry" || hint === "retry-now") && !row.voided_at) {
        to = "pending";
        const delay = hint === "retry-now" ? 0 : Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, (attemptN ?? row.attempt) - 1), BACKOFF_MAX_MS);
        fields = { last_error: error ?? "", next_try_at: new Date(Date.parse(this.svc.time()) + delay).toISOString() };
      } else {
        to = "undeliverable";
        // A failure the card shows: the target rotated, was archived, or the send was cancelled.
        const errs = [...atts].reverse().map((a) => a.error).filter((e): e is string => !!e);
        const why = error ?? errs.find((e) => !/^cancel/i.test(e)) ?? errs[0] ?? "";
        fields = { last_error: `${why || "not delivered"} (recipient ${row.recipient ?? "?"})` };
      }
    }
    if (!to || to === row.state) return;
    // A row holding a resend permit stays pending [H-1]; the store refuses uncertain over it.
    if (row.resend_permit === 1 && to !== "done") return;
    this.store.transition(id, row.state, to, row.attempt, fields);
  }

  // ---- events ----------------------------------------------------------------------

  private applyRecordedEvent(id: string, n: number, handle: string): void {
    const ev = this.store.queueEvent(handle);
    if (!ev) return;
    if (ev.type === "dispatched") {
      if (this.store.obligation(id)?.require_message_id === 1) this.store.updateAttempt(id, n, "uncertain");
      else this.store.updateAttempt(id, n, "delivered", { evidence: handle });
    }
    else if (ev.type === "cancelled") this.store.updateAttempt(id, n, "not-delivered", { error: "cancelled" });
  }

  private attemptsByHandle(handle: string): AttemptRow[] {
    return this.db.prepare("SELECT * FROM attempts WHERE handle = ?").all(handle) as AttemptRow[];
  }

  /** message.dispatched / message.cancelled: recorded first, then applied [D-9]. */
  async onQueueEvent(e: QueueEvent): Promise<void> {
    this.store.recordQueueEvent(e.id, e.type);
    for (const a of this.attemptsByHandle(e.id)) {
      if (a.state === "delivered" || a.state === "not-delivered") continue;
      this.applyRecordedEvent(a.obligation_id, a.n, e.id);
      this.settle(a.obligation_id, "gone");
    }
  }

  /** thread.archived / thread.deleted: queued attempts there are not delivered; rows undeliverable. */
  async onThreadGone(threadId: string): Promise<void> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT o.id FROM obligations o JOIN attempts a ON a.obligation_id = o.id
         WHERE o.recipient = ? AND a.state = 'queued'`,
      )
      .all(threadId) as { id: string }[];
    for (const { id } of rows) {
      for (const a of this.store.attempts(id)) if (a.state === "queued") this.store.updateAttempt(id, a.n, "not-delivered", { error: "thread gone" });
      const row = this.store.obligation(id);
      if (row && row.recipient === threadId && this.store.attempts(id).length <= MAX_HOPS && (await this.reroute(row, threadId))) {
        // Reconciliation may have settled the row undeliverable while the resolver was pending; bring it back.
        const cur = this.store.obligation(id);
        if (cur?.state === "undeliverable") this.store.transition(id, "undeliverable", "pending", cur.attempt, { last_error: "", next_try_at: this.svc.time() });
        else this.settle(id, "retry-now");
        void this.drain();
        continue;
      }
      this.settle(id, "gone");
    }
  }

  // ---- resend ------------------------------------------------------------------------

  resend(id: string, attempt: number, clickId: string) {
    return this.store.resend(id, attempt, clickId);
  }

  // ---- reconciliation [D-9] [E-5] [F-4] --------------------------------------------

  private candidates(): string[] {
    return (
      this.db
        .prepare(
          `SELECT DISTINCT o.id FROM obligations o JOIN attempts a ON a.obligation_id = o.id
           WHERE a.state IN ('sending','queued','uncertain') AND o.state <> 'dismissed' ORDER BY o.rowid`,
        )
        .all() as { id: string }[]
    ).map((r) => r.id);
  }

  async reconcile(): Promise<void> {
    await this.reconcileRows(this.candidates());
    reconcilePickReceipts(this.store, this.svc.time());
  }

  private async reconcileRows(ids: string[]): Promise<void> {
    for (const id of ids) {
      try {
        if (!PROTECTED_KINDS.has(this.store.obligation(id)?.kind ?? "")) {
          await this.reconcileRow(id);
          continue;
        }
        // A host history read must not own the drain indefinitely. Keep its late positive
        // evidence, and share the outstanding read across passes instead of starting more.
        let pending = this.reconciling.get(id);
        if (!pending) {
          pending = this.reconcileRow(id).catch(() => {}).finally(() => { this.reconciling.delete(id); });
          this.reconciling.set(id, pending);
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([pending, new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); })]);
        } finally { clearTimeout(timer); }
      } catch {
        /* a failed lookup leaves the attempt as it is; the next pass tries again */
      }
    }
  }

  private async reconcileRow(id: string): Promise<void> {
    const row = this.store.obligation(id);
    if (!row || row.state === "dismissed" || !row.recipient) return;
    const thread = row.recipient;
    for (const a of this.store.attempts(id)) {
      if (a.state !== "sending" && a.state !== "queued" && a.state !== "uncertain") continue;
      if (this.inflight.has(`${id}#${a.n}`)) continue;
      const cur = this.store.obligation(id)!;
      // Fallback preserves possible acceptance instead of voiding its history. It still
      // withdraws permission for a queued relay; cancel through the existing host path,
      // whose dispatch-race readback retains positive accepted-event evidence.
      const invalidatedRelay = cur.kind === "pick-relay" && this.db.prepare(
        "SELECT 1 FROM pick_actions WHERE decision_id = ? AND relay_op = ? AND disposition IN ('fallback','cancelled')",
      ).get(cur.decision_id, cur.op);
      if ((cur.voided_at || invalidatedRelay) && a.handle && a.state === "queued") {
        await this.removeQueued(id, a, thread);
        continue;
      }
      if (a.handle) await this.checkHandle(id, a, thread);
      else await this.searchUnbound(cur, a, thread);
    }
    // A delivered attempt makes the row done and any still-queued attempt is removed.
    const after = this.store.attempts(id);
    if (after.some((a) => row.require_message_id === 1 ? hasAcceptedPickEvidence(this.store, row, a) : a.state === "delivered")) {
      for (const a of after) if (a.state === "queued" && a.handle) await this.removeQueued(id, a, thread);
    }
    this.settle(id, "gone");
  }

  private async lookup(thread: string, handle: string): Promise<QueuedRowState> {
    let st: QueuedRowState = "unknown";
    try {
      st = await this.sdk.queuedState(thread, handle);
    } catch {
      st = "unknown";
    }
    if (st !== "unknown") return st;
    const ev = this.store.queueEvent(handle);
    if (ev) return ev.type === "dispatched" ? "dispatched" : "cancelled";
    try {
      if ((await this.sdk.queuedList(thread)).some((r) => r.id === handle)) return "queued";
    } catch {
      /* unavailable */
    }
    return "unknown";
  }

  private async checkHandle(id: string, a: AttemptRow, thread: string): Promise<void> {
    const st = await this.lookup(thread, a.handle!);
    if (st === "dispatched" && this.store.obligation(id)?.require_message_id !== 1) this.store.updateAttempt(id, a.n, "delivered", { evidence: a.handle });
    else if (st === "cancelled") this.store.updateAttempt(id, a.n, "not-delivered", { error: "cancelled" });
    else if (st === "queued") {
      if (a.state !== "queued") this.store.updateAttempt(id, a.n, "queued");
    } else {
      // The row is gone or unreadable: an accepted event with exactly the framed input is the
      // only other evidence; without it the outcome is unknown.
      const row = this.store.obligation(id)!;
      const want = framed(row.op ?? row.id, a.n, row.payload ?? "");
      try {
        const hits = (await this.sdk.acceptedEvents(thread)).filter((e) => e.text === want && !!e.id);
        if (hits.length === 1) {
          this.recordAcceptedEvent(row, a, hits[0]!);
          return;
        }
      } catch {
        /* unavailable */
      }
      if (a.state !== "uncertain") this.store.updateAttempt(id, a.n, "uncertain");
    }
  }

  private async searchUnbound(row: ObligationRow, a: AttemptRow, thread: string): Promise<void> {
    const want = framed(row.op ?? row.id, a.n, row.payload ?? "");
    let queued: QueuedRow[] | undefined;
    let events: AcceptedEvent[] | undefined;
    try {
      queued = (await this.sdk.queuedList(thread)).filter((r) => r.text === want);
    } catch {
      /* unavailable */
    }
    try {
      events = (await this.sdk.acceptedEvents(thread)).filter((e) => e.text === want && !!e.id);
    } catch {
      /* unavailable */
    }
    const q = queued ?? [];
    const e = events ?? [];
    if (q.length === 1 && e.length === 0) {
      const handle = q[0]!.id;
      this.store.atomically(() => {
        if (this.store.updateAttempt(row.id, a.n, "queued", { handle })) {
          this.backfill(row, a, { queue: handle, text: want });
          this.applyRecordedEvent(row.id, a.n, handle);
        }
      });
    } else if (e.length === 1 && q.length === 0) {
      this.recordAcceptedEvent(row, a, e[0]!);
    } else if (a.state !== "uncertain") {
      this.store.updateAttempt(row.id, a.n, "uncertain");
    }
  }

  private backfill(row: ObligationRow, attempt: AttemptRow, proof: { seq: number } | { queue: string; text: string }): void {
    if (row.kind !== "wake" || !row.recipient || !this.sdk.recordReceipt) return;
    const { wakeRef, wakeCause } = this.svc.wakeAttribution(row);
    if (wakeRef) this.sdk.recordReceipt({ threadId: row.recipient, ref: wakeRef, cause: wakeCause, attempt: attempt.n, ...proof });
  }

  private recordAcceptedEvent(row: ObligationRow, attempt: AttemptRow, event: AcceptedEvent): void {
    this.store.atomically(() => {
      if (!this.store.updateAttempt(row.id, attempt.n, "delivered", { evidence: event.id })) return;
      // A bound handle already has its own receipt. Do not create a second witness.
      if (!attempt.handle && event.stockSequence !== undefined) this.backfill(row, attempt, { seq: event.stockSequence });
      if (row.kind === "pick-relay") {
        this.store.recordEvent("pick-relay-accepted", row.decision_id, {
          obligation: row.id, attempt: attempt.n, event_id: event.id, recipient: row.recipient,
          text: event.text,
        });
      }
    });
  }

  /** Remove a queued attempt's row where the host allows; a lost race is settled by reading it. */
  private async removeQueued(id: string, a: AttemptRow, thread: string): Promise<void> {
    try {
      await this.sdk.queuedDelete(thread, a.handle!);
      this.store.updateAttempt(id, a.n, "not-delivered", { error: "removed" });
      return;
    } catch {
      /* fall through: read what happened to it */
    }
    const st = await this.lookup(thread, a.handle!);
    if (st === "dispatched") await this.checkHandle(id, a, thread);
    else if (st === "cancelled") this.store.updateAttempt(id, a.n, "not-delivered", { error: "cancelled" });
  }

  // ---- lifecycle -------------------------------------------------------------------

  /**
   * Reconcile at start, then drain and reconcile every 60 s until aborted. An already
   * aborted signal runs only the startup reconciliation.
   */
  async start(signal: AbortSignal, wait: (ms: number) => Promise<void> = (ms) => sleep(ms, signal)): Promise<void> {
    await this.reconcile();
    if (signal.aborted) return;
    await this.drain();
    while (!signal.aborted) {
      await wait(RECONCILE_MS);
      if (signal.aborted) break;
      await this.drain();
    }
  }
}

/** How many of a thread's newest accepted turns `acceptedEvents` looks through. */
const ACCEPTED_EVENTS_REACH = 500;

// ---- the real SDK --------------------------------------------------------------------

type Part = { type?: string; text?: string };
const textOf = (parts: unknown): string =>
  Array.isArray(parts) ? (parts as Part[]).filter((p) => p?.type === "text").map((p) => p.text ?? "").join("") : "";

/** The slice of bb.sdk.threads the adapter uses. */
export interface ThreadsLike {
  send(a: { threadId: string; input: readonly ({ type: "text"; text: string } | { type: "localImage"; path: string })[]; mode?: string } & Partial<WakeAttribution>): Promise<unknown>;
  queuedMessages: {
    list(a: { threadId: string }): Promise<unknown>;
    delete(a: { threadId: string; queuedMessageId: string }): Promise<unknown>;
  };
  events: { list(a: { threadId: string; types?: readonly string[]; limit?: string; order?: "asc" | "desc"; beforeSeq?: string }): Promise<unknown> };
}

/**
 * bb.sdk.threads as a WakeSdk. Step 0 found no read-one-queued-row call, so a row's state is
 * `queued` when the thread's list holds it and `unknown` otherwise; the loop settles unknown
 * from recorded queue events and accepted turn events.
 */
export function sdkAdapter(threads: ThreadsLike, record?: (receipt: WakeReceipt) => void): WakeSdk {
  const list = async (threadId: string) => {
    const rows = (await threads.queuedMessages.list({ threadId })) as { id: string; content?: unknown }[];
    return rows.map((r) => ({ id: r.id, text: textOf(r.content) }));
  };
  return {
    recordReceipt: record,
    async send(a, attempt) {
      const attr: Partial<WakeAttribution> = {};
      if (a.wakeCause) attr.wakeCause = a.wakeCause;
      if (a.wakeRef) attr.wakeRef = a.wakeRef;
      const input = [{ type: "text" as const, text: a.input }, ...(a.images ?? []).map(path => ({ type: "localImage" as const, path }))];
      const r = (await threads.send({ threadId: a.threadId, input, mode: a.mode,
        ...attr })) as {
        delivery: "sent" | "queued";
        queuedMessage?: { id: string };
        messageId?: string;
        messageSequence?: number | null;
      };
      // A thread sequence is a routing witness, never a protected pick message ID.
      if (a.wakeRef && a.wakeCause && record) {
        const wake = { threadId: a.threadId, ref: a.wakeRef, cause: a.wakeCause, attempt };
        if (r.delivery === "sent" && typeof r.messageSequence === "number" &&
            Number.isSafeInteger(r.messageSequence) && r.messageSequence > 0) {
          record({ ...wake, seq: r.messageSequence });
        } else if (r.delivery === "queued" && r.queuedMessage?.id) {
          record({ ...wake, queue: r.queuedMessage.id, text: input });
        }
      }
      if (r.delivery === "queued" && r.queuedMessage?.id) return { delivery: "queued", queuedMessageId: r.queuedMessage.id };
      return { delivery: "sent", ...(r.messageId ? { messageId: r.messageId } : {}) };
    },
    async queuedState(threadId, id) {
      return (await list(threadId)).some((r) => r.id === id) ? "queued" : "unknown";
    },
    queuedList: list,
    async queuedDelete(threadId, id) {
      await threads.queuedMessages.delete({ threadId, queuedMessageId: id });
    },
    async acceptedEvents(threadId) {
      // The newest ACCEPTED_EVENTS_REACH accepted turns, newest first, in pages of the host's cap: one call may not ask
      // for more than THREAD_EVENT_PAGE_CAP (the host rejects it), so a larger look-back is several calls.
      const out: AcceptedEvent[] = [];
      let beforeSeq: number | undefined;
      for (let page = 0; page < ACCEPTED_EVENTS_REACH / THREAD_EVENT_PAGE_CAP; page++) {
        const rows = (await threads.events.list({
          threadId,
          types: ["client/turn/requested"],
          limit: threadEventLimit(THREAD_EVENT_PAGE_CAP),
          order: "desc",
          ...(beforeSeq !== undefined ? { beforeSeq: String(beforeSeq) } : {}),
        })) as { id: string; threadId?: string; type?: string; seq?: number; createdAt?: number;
          data?: { input?: unknown; originPluginId?: string; wakeRef?: string; retryOfRequestId?: string } }[];
        for (const r of rows) {
          const input = r.data?.input;
          const stock = r.threadId === threadId && r.type === "client/turn/requested" && r.data?.originPluginId === "autarch"
            && r.data.wakeRef === undefined && r.data.retryOfRequestId === undefined && Number.isSafeInteger(r.seq)
            && Array.isArray(input) && input.filter(p => p?.type === "text").length === 1;
          out.push({ id: r.id, text: textOf(input), ...(r.createdAt === undefined ? {} : { createdAt: r.createdAt }),
            ...(stock ? { stockSequence: r.seq } : {}) });
        }
        const last = rows[rows.length - 1];
        if (rows.length < THREAD_EVENT_PAGE_CAP || typeof last?.seq !== "number") break;
        beforeSeq = last.seq;
      }
      return out;
    },
  };
}
