// Write-back of a picked card to tasks (plan 1.3.8): a mirror comment and the needs-mk unlabel on a
// pick, and a relabel on an override. Rows live in `card_writes`, never `obligations`, are inserted in
// the pick's own transaction, and are executed here, outside it, through the TasksClient (never a
// spawned process). A failed write backs off and retries; it never blocks the wake or the ruling.
import { isOwnWordsForm } from "./ownwords.js";
import type { CardWriteInput } from "./store.js";
import type { TaskThread, TasksClient } from "./tasks.js";
import type Database from "better-sqlite3";

/** Q2 ruling (mk question 2): Home may remove needs-mk and post a mirror comment after a pick. One switch each. */
export const HOME_UNLABELS_ON_PICK = true;
export const HOME_COMMENTS_ON_PICK = true;
/** Q2 ruling: Home may re-add needs-mk on an override. */
export const HOME_RELABELS_ON_OVERRIDE = true;

const BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 3_600_000;
const MARKER = "home-write:";
/** The label a card carries when Home filed it for a move; only such cards are closed when the move closes. */
export const HOME_MOVE_LABEL = "mk-move";
/** Durable prospective task-status tracking entries in settings_kv, keyed by task id. */
export const TRACKED_TASK_STATUS_PREFIX = "ruled-task-status/v1/task/";
/** Maximum tracked tasks reconciled per drain pass (fair oldest-checked rotation). */
export const RECONCILE_BATCH = 5;
/** Minimum interval between routine reconciliation revisits of a tracked task. */
export const RECONCILE_REVISIT_MS = 60_000;

export interface TrackedTaskStatus {
  v: 1;
  task_id: string;
  decision_id: string;
  pick_id: string;
  /** Distinct attached thread IDs observed on the last check, used to filter thread.archived events. */
  thread_ids?: string[];
  /** Last successful check timestamp (ISO), used for fair oldest-first rotation. */
  last_checked_at?: string;
  attempt?: number;
  next_try_at?: string;
  last_error?: string;
}

export interface CardWriterOptions {
  /** Optional thread lookup used to detect archived or deleted attached threads when listTaskThreads does not report them directly. */
  getThread?: (id: string) => Promise<{ archivedAt: number | null; deletedAt?: number | null } | null>;
  /** Maximum tracked tasks reconciled per pass (defaults to RECONCILE_BATCH). */
  reconcileBatch?: number;
  /** Minimum interval in ms between routine reconciliation revisits (defaults to RECONCILE_REVISIT_MS). */
  reconcileRevisitMs?: number;
}

export interface PickPayload {
  option_id: string;
  option_label: string;
  by: string;
  generation: number | null;
  picked_at: string;
  reason: string | null;
  /** Prospective pick metadata: enables post-pick task status transitions and completion tracking for new picks only. */
  pick_id?: string;
  track_status?: boolean;
  keep_open?: boolean;
  /** A pick mk signed on their Mac and Claude Code relayed; the comment says so. */
  via?: { surface: "claude-code"; session_id: string; host: string; signer_fingerprint: string };
}

/** The rows a pick of a card generation inserts with the pick. The comment renders `by` from the pick. */
export function pickWrites(d: { id: string; task_id: string }, p: PickPayload): CardWriteInput[] {
  const payload = JSON.stringify(p);
  const out: CardWriteInput[] = [];
  if (HOME_COMMENTS_ON_PICK) out.push({ id: `cw-${d.id}-comment`, task_id: d.task_id, kind: "comment", payload });
  if (HOME_UNLABELS_ON_PICK) out.push({ id: `cw-${d.id}-unlabel`, task_id: d.task_id, kind: "unlabel", payload });
  return out;
}

/** The row an override generation inserts, so mk's new question is visible again. */
export function overrideWrites(d: { id: string; task_id: string }, supersedes: string): CardWriteInput[] {
  return HOME_RELABELS_ON_OVERRIDE ? [{ id: `cw-${d.id}-relabel`, task_id: d.task_id, kind: "relabel", payload: JSON.stringify({ supersedes }) }] : [];
}

/** The row a bring-back generation inserts: relabel, and reopen the task if it was closed. */
export function bringBackWrites(d: { id: string; task_id: string }, supersedes: string): CardWriteInput[] {
  return [{ id: `cw-${d.id}-bringback`, task_id: d.task_id, kind: "relabel", payload: JSON.stringify({ supersedes, bringback: true }) }];
}

/** The comment body. The marker line makes the post idempotent across a lost response. */
export function commentBody(id: string, payload: Partial<PickPayload>): string {
  const label = payload.option_label ?? payload.option_id ?? "?";
  const gen = payload.generation == null ? "" : ` generation ${payload.generation}`;
  const lines = [`Ruled: ${label} (Home, advisory; ruled by: ${payload.by ?? "mk"}${payload.via ? "; via Claude Code" : ""})${gen}`];
  if (payload.via) lines.push(`Via Claude Code: session ${payload.via.session_id} on ${payload.via.host}; signed by key ${payload.via.signer_fingerprint}`);
  if (payload.by === "vizier" && payload.reason) lines.push(`Reason: ${payload.reason}`);
  if (payload.by === "auto" && payload.reason) lines.push(`Closed automatically, not by mk's click. Evidence: ${payload.reason}`);
  if ((payload.option_id === "other" || isOwnWordsForm(payload.option_id ?? "")) && payload.reason) lines.push("", "mk's answer (plain text):", payload.reason);
  if (payload.option_id === "answers" && payload.reason) lines.push("", "mk's answers (plain text):", payload.reason);
  lines.push("", `${MARKER} ${id}`);
  return lines.join("\n");
}

interface WriteRow {
  id: string;
  task_id: string;
  decision_id: string;
  kind: "comment" | "unlabel" | "relabel";
  payload: string | null;
  attempt: number;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Missing host contract (open item for owner):
// The actual BB host transitions a thread from `working` to `idle` on a normal final reply (or `interrupted` / `error`),
// and the Tasks plugin's `listTaskThreads` maps a deleted thread to `liveStatus: "completed"`. No genuine, task-bound
// completion signal exists in the current host/Tasks RPC API, and agent prose must never be substring-matched.
// Consequently:
// - `starting` / `working` on a live (unarchived, undeleted) attached thread => "working" (move to `in_progress`).
// - All attached threads genuinely archived (`archivedAt != null && deletedAt == null`) => "archived" (archive recovery -> `done`).
// - Everything else (`idle`, `interrupted`, `failed`, `error`, deleted threads, `liveStatus: "completed"` without archival,
//   or an empty/detached thread list during reconciliation) => "indeterminate" (leave open for the owner).
type AttachedWorkState = "working" | "archived" | "indeterminate";

function threadIdsOf(threads: readonly TaskThread[]): string[] {
  const ids = new Set<string>();
  for (const t of threads) {
    if (typeof t.threadId === "string" && t.threadId !== "") ids.add(t.threadId);
  }
  return [...ids].sort();
}

async function evaluateAttachedThreads(
  threads: readonly TaskThread[],
  getThread?: CardWriterOptions["getThread"],
): Promise<AttachedWorkState> {
  if (threads.length === 0) return "indeterminate";

  const seen = new Map<string, { archivedAt: number | null; deletedAt?: number | null } | null>();
  const lookup = async (id: string) => {
    if (seen.has(id)) return seen.get(id)!;
    const row = await getThread!(id);
    seen.set(id, row);
    return row;
  };

  let archivedCount = 0;
  let hasIndeterminate = false;
  for (const t of threads) {
    if (t.threadId && getThread) {
      const row = await lookup(t.threadId);
      // A missing or deleted thread is never successful work or archive recovery.
      if (!row || row.deletedAt != null) {
        hasIndeterminate = true;
        continue;
      }
      if (row.archivedAt != null) {
        archivedCount++;
        continue;
      }
      // Thread is live (unarchived, undeleted): only starting/working proves active work.
      if (t.liveStatus === "starting" || t.liveStatus === "working") {
        return "working";
      }
      // Normal final replies transition working -> idle; interrupted/failed/completed are never proof of task completion.
      hasIndeterminate = true;
      continue;
    }

    if (t.liveStatus === "archived" || t.archivedAt != null) {
      archivedCount++;
      continue;
    }
    if (t.liveStatus === "starting" || t.liveStatus === "working") {
      return "working";
    }
    // Never treat liveStatus === "completed" (which the host maps from deletion), idle, interrupted, or failed as completion.
    hasIndeterminate = true;
  }
  if (!hasIndeterminate && archivedCount === threads.length) return "archived";
  return "indeterminate";
}

export class CardWriter {
  private running = false;
  private readonly pendingArchivedThreads = new Set<string>();
  private readonly reconcileBatch: number;
  private readonly reconcileRevisitMs: number;

  constructor(
    private readonly db: Database.Database,
    private readonly tasks: TasksClient,
    private readonly now: () => string,
    private readonly opts: CardWriterOptions = {},
  ) {
    this.reconcileBatch = Math.max(1, opts.reconcileBatch ?? RECONCILE_BATCH);
    this.reconcileRevisitMs = Math.max(0, opts.reconcileRevisitMs ?? RECONCILE_REVISIT_MS);
  }

  private trackedKey(taskId: string): string {
    return `${TRACKED_TASK_STATUS_PREFIX}${taskId}`;
  }

  private readTracked(taskId: string): TrackedTaskStatus | null {
    const row = this.db.prepare("SELECT value FROM settings_kv WHERE key = ?").get(this.trackedKey(taskId)) as { value: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value) as TrackedTaskStatus;
      return parsed && parsed.v === 1 ? parsed : null;
    } catch {
      return null;
    }
  }

  private cleanTracked(entry: TrackedTaskStatus, threadIds?: string[]): TrackedTaskStatus {
    return {
      v: 1,
      task_id: entry.task_id,
      decision_id: entry.decision_id,
      pick_id: entry.pick_id,
      ...(threadIds && threadIds.length > 0 ? { thread_ids: threadIds } : {}),
    };
  }

  private scheduledTracked(entry: TrackedTaskStatus, threadIds?: string[]): TrackedTaskStatus {
    const nowIso = this.now();
    return {
      ...this.cleanTracked(entry, threadIds),
      last_checked_at: nowIso,
      next_try_at: new Date(Date.parse(nowIso) + this.reconcileRevisitMs).toISOString(),
    };
  }

  private saveTracked(entry: TrackedTaskStatus): void {
    this.db
      .prepare("INSERT INTO settings_kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(this.trackedKey(entry.task_id), JSON.stringify(entry));
  }

  private deleteTracked(taskId: string, match?: { decision_id: string; pick_id?: string }): void {
    if (match) {
      const cur = this.readTracked(taskId);
      if (!cur) return;
      const matches = cur.decision_id === match.decision_id && (match.pick_id === undefined || cur.pick_id === match.pick_id);
      if (!matches && this.canReconcileTracked(cur)) return;
    }
    this.db.prepare("DELETE FROM settings_kv WHERE key = ?").run(this.trackedKey(taskId));
  }

  /**
   * Current-generation identity for a picked card generation. Separated from relabel/pending write checks so a
   * quick second pick before its own override/bring-back relabel drains is still recognized as the current picked
   * generation, while any older generation fails `latest.id !== decisionId` and can never affect a newer ask.
   */
  private isCurrentPickedGeneration(taskId: string, decisionId: string, pickId?: string): boolean {
    const latest = this.db
      .prepare("SELECT id, withdrawn_at, resolved_at FROM decisions WHERE task_id = ? ORDER BY generation DESC LIMIT 1")
      .get(taskId) as { id: string; withdrawn_at: string | null; resolved_at: string | null } | undefined;
    if (!latest || latest.id !== decisionId || latest.withdrawn_at !== null || latest.resolved_at !== null) return false;
    const card = this.db
      .prepare("SELECT state, deleted_at FROM cards WHERE task_id = ?")
      .get(taskId) as { state: string; deleted_at: string | null } | undefined;
    if (!card || card.deleted_at !== null || card.state === "open" || card.state === "display") return false;
    const pick = this.db.prepare("SELECT pick_id FROM picks WHERE decision_id = ?").get(decisionId) as { pick_id: string } | undefined;
    if (!pick) return false;
    return pickId === undefined || pick.pick_id === pickId;
  }

  /** Whether an override or bring-back generation is still the latest, unpicked, open question for its task. */
  private isOpenRelabelGeneration(taskId: string, decisionId: string): boolean {
    const latest = this.db
      .prepare("SELECT id, withdrawn_at, resolved_at FROM decisions WHERE task_id = ? ORDER BY generation DESC LIMIT 1")
      .get(taskId) as { id: string; withdrawn_at: string | null; resolved_at: string | null } | undefined;
    if (!latest || latest.id !== decisionId || latest.withdrawn_at !== null || latest.resolved_at !== null) return false;
    if (this.db.prepare("SELECT 1 FROM decisions WHERE supersedes = ? LIMIT 1").get(decisionId)) return false;
    return !this.db.prepare("SELECT 1 FROM picks WHERE decision_id = ? LIMIT 1").get(decisionId);
  }

  private canReconcileTracked(entry: TrackedTaskStatus): boolean {
    return this.isCurrentPickedGeneration(entry.task_id, entry.decision_id, entry.pick_id);
  }

  /**
   * Re-read actual Tasks label/status after awaited attachment/archival reads, immediately before writing
   * `done` or `in_progress`, and re-verify the picked generation is still current.
   *
   * Remaining narrow race (accepted, host limitation): `tasks.updateTask` has no conditional-update / CAS
   * precondition (such as expected updatedAt, status, or label set). An external edit adding `needs-mk` or
   * transitioning the task to a terminal status between this final `taskState` read and the host applying
   * `updateTask` cannot be prevented without host-side conditional-update support.
   */
  private async guardedSetStatus(
    taskId: string,
    decisionId: string,
    target: "in_progress" | "done",
    pickId?: string,
  ): Promise<"written" | "unchanged" | "live-ask" | "terminal" | "superseded"> {
    if (!this.isCurrentPickedGeneration(taskId, decisionId, pickId)) return "superseded";
    const fresh = await this.tasks.taskState(taskId);
    if (!this.isCurrentPickedGeneration(taskId, decisionId, pickId)) return "superseded";
    if (fresh.state === "deleted" || fresh.task.status === "done" || fresh.task.status === "canceled") {
      return "terminal";
    }
    if (fresh.state === "labelled") {
      return "live-ask";
    }
    if (target === "in_progress" && fresh.task.status === "in_progress") {
      return "unchanged";
    }
    await this.tasks.setStatus(taskId, target);
    return "written";
  }

  private settle(id: string, state: "done" | "skipped", note: string | null): void {
    this.db.prepare("UPDATE card_writes SET state = ?, last_error = ?, updated_at = ? WHERE id = ? AND state = 'pending'").run(state, note, this.now(), id);
  }

  private fail(r: WriteRow, e: unknown): void {
    const delay = Math.min(BACKOFF_MS * 2 ** Math.min(r.attempt, 20), MAX_BACKOFF_MS);
    this.db
      .prepare("UPDATE card_writes SET attempt = attempt + 1, last_error = ?, next_try_at = ?, updated_at = ? WHERE id = ? AND state = 'pending'")
      .run(message(e), new Date(Date.parse(this.now()) + delay).toISOString(), this.now(), r.id);
  }

  /**
   * Settle obsolete pending writes before draining:
   * - An unlabel whose generation has been superseded or followed by a newer generation must never run.
   * - A relabel whose generation is no longer the latest open unpicked ask (e.g. a quick second pick arrived
   *   before the relabel drained) is settled skipped here so it neither blocks nor races the new pick's unlabel.
   */
  private skipSuperseded(): void {
    const now = this.now();
    this.db
      .prepare(
        `UPDATE card_writes SET state = 'skipped', last_error = 'superseded by an override', updated_at = @now
         WHERE state = 'pending' AND kind = 'unlabel'
           AND (
             EXISTS (SELECT 1 FROM decisions r WHERE r.supersedes = card_writes.decision_id)
             OR EXISTS (
               SELECT 1 FROM decisions cur JOIN decisions newer ON newer.task_id = cur.task_id
               WHERE cur.id = card_writes.decision_id AND newer.generation > cur.generation
             )
           )`,
      )
      .run({ now });
    this.db
      .prepare(
        `UPDATE card_writes SET state = 'skipped', last_error = 'override no longer open', updated_at = @now
         WHERE state = 'pending' AND kind = 'relabel'
           AND NOT EXISTS (
             SELECT 1 FROM decisions d
             WHERE d.id = card_writes.decision_id
               AND d.withdrawn_at IS NULL AND d.resolved_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM picks k WHERE k.decision_id = d.id)
               AND NOT EXISTS (SELECT 1 FROM decisions s WHERE s.supersedes = d.id)
               AND d.generation = (SELECT MAX(generation) FROM decisions m WHERE m.task_id = d.task_id)
           )`,
      )
      .run({ now });
  }

  private due(): WriteRow[] {
    return this.db
      .prepare("SELECT id, task_id, decision_id, kind, payload, attempt FROM card_writes WHERE state = 'pending' AND next_try_at <= ? ORDER BY rowid")
      .all(this.now()) as WriteRow[];
  }

  private blockedByUnlabel(r: WriteRow): boolean {
    return !!this.db.prepare("SELECT 1 FROM card_writes WHERE task_id = ? AND kind = 'unlabel' AND state = 'pending'").get(r.task_id);
  }

  private loadTrackedEntries(): TrackedTaskStatus[] {
    const rows = this.db
      .prepare("SELECT key, value FROM settings_kv WHERE key LIKE ? ORDER BY key")
      .all(`${TRACKED_TASK_STATUS_PREFIX}%`) as { key: string; value: string }[];
    const entries: TrackedTaskStatus[] = [];
    for (const row of rows) {
      let entry: TrackedTaskStatus;
      try {
        entry = JSON.parse(row.value) as TrackedTaskStatus;
      } catch {
        continue;
      }
      if (!entry || entry.v !== 1 || typeof entry.task_id !== "string" || typeof entry.decision_id !== "string") continue;
      entries.push(entry);
    }
    return entries;
  }

  private hasTrackedThread(threadId: string): boolean {
    return this.loadTrackedEntries().some((e) => e.thread_ids?.includes(threadId));
  }

  /** Run every due write once, serially, then reconcile a bounded batch of due tracked tasks. Never throws. */
  async drain(): Promise<{ done: number; failed: number }> {
    const out = { done: 0, failed: 0 };
    if (this.running) return out;
    this.running = true;
    try {
      this.skipSuperseded();
      for (const r of this.due()) {
        if (r.kind === "relabel" && this.blockedByUnlabel(r)) continue;
        try {
          await this.run(r);
          out.done++;
        } catch (e) {
          this.fail(r, e);
          out.failed++;
        }
      }
      await this.reconcileTrackedTasks(out);
      await this.flushArchivedThreads(out);
    } finally {
      this.running = false;
    }
    return out;
  }

  /**
   * Handle a live `thread.archived` event. Ignores unrelated threads with zero RPC work; reconciles only
   * tracked tasks known to reference `threadId` (bounded per cycle). Missed events or newly attached handoff
   * threads are still recovered on the bounded periodic revisit.
   */
  async onThreadArchived(threadId: string): Promise<{ done: number; failed: number }> {
    const out = { done: 0, failed: 0 };
    if (!threadId || !this.hasTrackedThread(threadId)) return out;
    if (this.running) {
      this.pendingArchivedThreads.add(threadId);
      return out;
    }
    this.running = true;
    try {
      await this.reconcileTrackedTasks(out, { archivedThreadId: threadId });
      await this.flushArchivedThreads(out);
    } finally {
      this.running = false;
    }
    return out;
  }

  private async flushArchivedThreads(out: { done: number; failed: number }): Promise<void> {
    let remaining = this.reconcileBatch;
    while (remaining > 0 && this.pendingArchivedThreads.size > 0) {
      const [next] = this.pendingArchivedThreads;
      this.pendingArchivedThreads.delete(next!);
      remaining -= await this.reconcileTrackedTasks(out, { archivedThreadId: next!, limit: remaining });
    }
  }

  /**
   * Reconcile a bounded batch of due prospective post-pick tracked tasks using fair oldest-checked rotation.
   * Keeps tasks `in_progress` while live attached threads work, closes on all-archived recovery, and leaves
   * idle/interrupted/deleted/indeterminate tasks open for the owner.
   */
  private async reconcileTrackedTasks(
    out: { done: number; failed: number },
    opts?: { archivedThreadId?: string; limit?: number },
  ): Promise<number> {
    const entries = this.loadTrackedEntries();
    if (entries.length === 0) return 0;

    const nowIso = this.now();
    const archivedThreadId = opts?.archivedThreadId;
    const due: TrackedTaskStatus[] = [];

    for (const entry of entries) {
      if (archivedThreadId !== undefined && !entry.thread_ids?.includes(archivedThreadId)) continue;
      if (!this.canReconcileTracked(entry)) {
        this.deleteTracked(entry.task_id, entry);
        continue;
      }
      if (archivedThreadId !== undefined) {
        // On a matching archive event, bypass routine revisit spacing, but still respect error backoff.
        if (entry.attempt && entry.next_try_at && entry.next_try_at > nowIso) continue;
      } else {
        if (entry.next_try_at && entry.next_try_at > nowIso) continue;
      }
      due.push(entry);
    }
    if (due.length === 0) return 0;

    // Fair rotation: oldest-checked (or never-checked) first, tie-broken deterministically by task_id.
    due.sort((a, b) => {
      const ca = a.last_checked_at ?? "";
      const cb = b.last_checked_at ?? "";
      if (ca !== cb) return ca < cb ? -1 : 1;
      return a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0;
    });

    const limit = Math.max(1, opts?.limit ?? this.reconcileBatch);
    let processed = 0;
    for (const entry of due) {
      if (processed >= limit) break;
      if (!this.canReconcileTracked(entry)) {
        this.deleteTracked(entry.task_id, entry);
        continue;
      }
      processed++;
      await this.reconcileOneTracked(entry, out);
    }
    return processed;
  }

  private async reconcileOneTracked(entry: TrackedTaskStatus, out: { done: number; failed: number }): Promise<void> {
    try {
      const st = await this.tasks.taskState(entry.task_id);
      if (!this.canReconcileTracked(entry)) {
        this.deleteTracked(entry.task_id, entry);
        return;
      }
      if (st.state === "deleted" || st.task.status === "done" || st.task.status === "canceled") {
        this.deleteTracked(entry.task_id, entry);
        return;
      }
      if (st.state === "labelled") {
        // Live ask is present on the task; preserve it and schedule the next bounded revisit.
        this.saveTracked(this.scheduledTracked(entry, entry.thread_ids));
        return;
      }
      const threads = await this.tasks.listTaskThreads(entry.task_id);
      const threadIds = threadIdsOf(threads);
      const work = await evaluateAttachedThreads(threads, this.opts.getThread);
      if (!this.canReconcileTracked(entry)) {
        this.deleteTracked(entry.task_id, entry);
        return;
      }
      if (work === "working") {
        if (st.task.status !== "in_progress") {
          const res = await this.guardedSetStatus(entry.task_id, entry.decision_id, "in_progress", entry.pick_id);
          if (res === "superseded" || res === "terminal") {
            this.deleteTracked(entry.task_id, entry);
            return;
          }
        }
        if (!this.canReconcileTracked(entry)) {
          this.deleteTracked(entry.task_id, entry);
          return;
        }
        this.saveTracked(this.scheduledTracked(entry, threadIds));
        return;
      }
      if (work === "archived") {
        const res = await this.guardedSetStatus(entry.task_id, entry.decision_id, "done", entry.pick_id);
        if (res === "live-ask") {
          if (this.canReconcileTracked(entry)) this.saveTracked(this.scheduledTracked(entry, threadIds));
          else this.deleteTracked(entry.task_id, entry);
          return;
        }
        this.deleteTracked(entry.task_id, entry);
        if (res === "written") out.done++;
        return;
      }
      // Indeterminate (idle, interrupted, failed, deleted, liveStatus: "completed", or detached):
      // leave open for the owner and schedule the next bounded revisit.
      if (!this.canReconcileTracked(entry)) {
        this.deleteTracked(entry.task_id, entry);
        return;
      }
      this.saveTracked(this.scheduledTracked(entry, threadIds));
    } catch (e) {
      if (!this.canReconcileTracked(entry)) {
        this.deleteTracked(entry.task_id, entry);
        return;
      }
      const attempt = entry.attempt ?? 0;
      const delay = Math.min(BACKOFF_MS * 2 ** Math.min(attempt, 20), MAX_BACKOFF_MS);
      this.saveTracked({
        ...this.cleanTracked(entry, entry.thread_ids),
        ...(entry.last_checked_at ? { last_checked_at: entry.last_checked_at } : {}),
        attempt: attempt + 1,
        last_error: message(e),
        next_try_at: new Date(Date.parse(this.now()) + delay).toISOString(),
      });
      out.failed++;
    }
  }

  private async run(r: WriteRow): Promise<void> {
    const payload = JSON.parse(r.payload ?? "{}") as Partial<PickPayload>;
    if (r.kind === "comment") {
      const marker = `${MARKER} ${r.id}`;
      const existing = await this.tasks.listComments(r.task_id);
      if (!existing.some((c) => c.body.includes(marker))) await this.tasks.createComment(r.task_id, commentBody(r.id, payload));
      this.settle(r.id, "done", null);
      return;
    }
    const st = await this.tasks.taskState(r.task_id);
    if (r.kind === "unlabel") {
      const rawPayload = JSON.parse(r.payload ?? "{}") as Partial<PickPayload> & { move_closed_by?: unknown };
      const byPick = !rawPayload.move_closed_by;
      if (byPick && !this.isCurrentPickedGeneration(r.task_id, r.decision_id)) {
        this.db.transaction(() => {
          this.deleteTracked(r.task_id, { decision_id: r.decision_id });
          this.settle(r.id, "skipped", "superseded by a newer generation");
        }).immediate();
        return;
      }
      if (st.state === "labelled") {
        const ids = await this.tasks.needsMkLabelIds(st.task.projectId, { fresh: true });
        if (byPick && !this.isCurrentPickedGeneration(r.task_id, r.decision_id)) {
          this.db.transaction(() => {
            this.deleteTracked(r.task_id, { decision_id: r.decision_id });
            this.settle(r.id, "skipped", "superseded by a newer generation");
          }).immediate();
          return;
        }
        await this.tasks.setLabels(r.task_id, st.task.labelIds.filter((l) => !ids.includes(l)));
      }
      this.db.prepare("UPDATE cards SET home_unlabelled_at = COALESCE(home_unlabelled_at, ?) WHERE task_id = ?").run(this.now(), r.task_id);
      // Prospective picks (track_status: true) move a working task to in_progress and track it for bounded
      // all-archived recovery, or close it to done immediately when no threads are attached or all attached
      // threads are archived, unless keep_open is set. Idle/interrupted/failed/deleted attached threads stay
      // open for the owner because the host exposes no task-bound completion contract. Legacy picks (without
      // track_status) keep pre-upgrade behavior (close only when no thread is active, without moving to
      // in_progress or tracking). Non-pick unlabels (move_closed_by) are never completion evidence and leave
      // the task open. A failed read or refused status update throws so the write backs off and retries; a task
      // already closed or deleted is left alone.
      if (byPick && st.state !== "deleted" && st.task.status !== "done" && st.task.status !== "canceled") {
        if (rawPayload.track_status === true) {
          if (this.isCurrentPickedGeneration(r.task_id, r.decision_id)) {
            const threads = await this.tasks.listTaskThreads(r.task_id);
            const threadIds = threadIdsOf(threads);
            const keepOpen = rawPayload.keep_open === true;
            const work = threads.length === 0
              ? "empty"
              : await evaluateAttachedThreads(threads, this.opts.getThread);
            if (!this.isCurrentPickedGeneration(r.task_id, r.decision_id)) {
              this.db.transaction(() => {
                this.deleteTracked(r.task_id, { decision_id: r.decision_id });
                this.settle(r.id, "done", null);
              }).immediate();
              return;
            }
            if (work === "working") {
              const res = await this.guardedSetStatus(r.task_id, r.decision_id, "in_progress", rawPayload.pick_id || undefined);
              this.db.transaction(() => {
                if ((res === "written" || res === "unchanged") && !keepOpen && this.isCurrentPickedGeneration(r.task_id, r.decision_id)) {
                  this.saveTracked(
                    this.scheduledTracked(
                      { v: 1, task_id: r.task_id, decision_id: r.decision_id, pick_id: rawPayload.pick_id ?? "" },
                      threadIds,
                    ),
                  );
                } else {
                  this.deleteTracked(r.task_id, { decision_id: r.decision_id });
                }
                this.settle(r.id, "done", null);
              }).immediate();
              return;
            }
            if (keepOpen) {
              this.db.transaction(() => {
                this.deleteTracked(r.task_id, { decision_id: r.decision_id });
                this.settle(r.id, "done", null);
              }).immediate();
              return;
            }
            if (work === "empty" || work === "archived") {
              await this.guardedSetStatus(r.task_id, r.decision_id, "done", rawPayload.pick_id || undefined);
              this.db.transaction(() => {
                this.deleteTracked(r.task_id, { decision_id: r.decision_id });
                this.settle(r.id, "done", null);
              }).immediate();
              return;
            }
            // Indeterminate attached thread state (idle, interrupted, failed, deleted, or liveStatus: "completed"):
            // recheck Tasks state and generation before saving bounded tracking; never close automatically.
            const fresh = await this.tasks.taskState(r.task_id);
            this.db.transaction(() => {
              const canTrack =
                this.isCurrentPickedGeneration(r.task_id, r.decision_id) &&
                fresh.state === "unlabelled" &&
                fresh.task.status !== "done" &&
                fresh.task.status !== "canceled";
              if (canTrack) {
                this.saveTracked(
                  this.scheduledTracked(
                    { v: 1, task_id: r.task_id, decision_id: r.decision_id, pick_id: rawPayload.pick_id ?? "" },
                    threadIds,
                  ),
                );
              } else {
                this.deleteTracked(r.task_id, { decision_id: r.decision_id });
              }
              this.settle(r.id, "done", null);
            }).immediate();
            return;
          }
        } else if ((await this.tasks.activeThreadCount(r.task_id)) === 0) {
          await this.guardedSetStatus(r.task_id, r.decision_id, "done");
        }
      }
      this.db.transaction(() => {
        if (rawPayload.track_status === true) this.deleteTracked(r.task_id, { decision_id: r.decision_id });
        this.settle(r.id, "done", null);
      }).immediate();
      return;
    }
    // relabel: only while the override or bring-back is still the latest open question for its task.
    const open = this.isOpenRelabelGeneration(r.task_id, r.decision_id);
    if (!open || st.state === "deleted") {
      // cardGone kept the card open while this relabel was pending; a deleted task is gone for good and nothing
      // polls it, so close the card here (the override stays pickable; startup's sweep is the backstop).
      if (open) this.db.prepare("UPDATE cards SET state = 'closed', display_reason = 'card closed in tasks' WHERE task_id = ? AND state = 'open'").run(r.task_id);
      return this.settle(r.id, "skipped", open ? "task deleted" : "override no longer open");
    }
    if (st.state === "unlabelled") {
      const ids = await this.tasks.needsMkLabelIds(st.task.projectId, { fresh: true });
      if (ids.length === 0) throw new Error("the tasks project has no needs-mk label");
      if (!this.isOpenRelabelGeneration(r.task_id, r.decision_id)) {
        return this.settle(r.id, "skipped", "override no longer open");
      }
      await this.tasks.setLabels(r.task_id, [...st.task.labelIds, ids[0]!]);
    }
    if (!this.isOpenRelabelGeneration(r.task_id, r.decision_id)) {
      return this.settle(r.id, "skipped", "override no longer open");
    }
    // A brought-back or overridden card's task was closed when it was ruled (including the pick's own
    // auto-complete, the "unlabel" branch above, which sets it done); it is open work for mk again. A task a
    // person canceled after that is a deliberate close and stays closed, whatever delayed this write; only a
    // bring-back (which may follow a canceled ruling) also reopens a canceled task. A person who marks the task
    // done in the same window cannot be told from the pick's own completion (accepted, narrow).
    const reopen = st.task.status === "done" || (r.id.endsWith("-bringback") && st.task.status === "canceled");
    if (reopen) await this.tasks.setStatus(r.task_id, "todo");
    // A task left closed leaves nothing to answer: the card stops showing as open (the override stays pickable,
    // and the card reopens if a person reopens the task, ingestInner). Nothing polls a closed task again.
    else if (st.task.status === "canceled")
      this.db.prepare("UPDATE cards SET state = 'closed', display_reason = 'card closed in tasks', status = ? WHERE task_id = ? AND state = 'open'").run(st.task.status, r.task_id);
    this.db.prepare("UPDATE cards SET home_unlabelled_at = NULL WHERE task_id = ?").run(r.task_id);
    this.settle(r.id, "done", null);
  }
}
