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

export interface TrackedTaskStatus {
  v: 1;
  task_id: string;
  decision_id: string;
  pick_id: string;
  attempt?: number;
  next_try_at?: string;
  last_error?: string;
}

export interface CardWriterOptions {
  /** Optional thread lookup used to detect archived attached threads when listTaskThreads does not report archive state directly. */
  getThread?: (id: string) => Promise<{ archivedAt: number | null; deletedAt?: number | null } | null>;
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

type AttachedWorkState = "working" | "completed" | "archived" | "indeterminate";

async function evaluateAttachedThreads(
  threads: readonly TaskThread[],
  getThread?: CardWriterOptions["getThread"],
): Promise<AttachedWorkState> {
  if (threads.length === 0) return "indeterminate";

  let completedCount = 0;
  let archivedCount = 0;
  let hasIndeterminate = false;
  for (const t of threads) {
    if (t.liveStatus === "archived" || t.archivedAt != null) {
      archivedCount++;
      continue;
    }
    if (t.liveStatus === "completed") {
      completedCount++;
      continue;
    }
    if (t.threadId && getThread) {
      const row = await getThread(t.threadId);
      if (row && row.archivedAt != null) {
        archivedCount++;
        continue;
      }
    }
    if (t.liveStatus === "starting" || t.liveStatus === "working") {
      return "working";
    }
    // Ordinary idle, failed, unknown, or missing thread state is never proof that work finished.
    hasIndeterminate = true;
  }
  if (hasIndeterminate) return "indeterminate";
  if (archivedCount === threads.length) return "archived";
  if (completedCount + archivedCount === threads.length && completedCount > 0) return "completed";
  return "indeterminate";
}

export class CardWriter {
  private running = false;

  constructor(
    private readonly db: Database.Database,
    private readonly tasks: TasksClient,
    private readonly now: () => string,
    private readonly opts: CardWriterOptions = {},
  ) {}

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

  private cleanTracked(entry: TrackedTaskStatus): TrackedTaskStatus {
    return { v: 1, task_id: entry.task_id, decision_id: entry.decision_id, pick_id: entry.pick_id };
  }

  private saveTracked(entry: TrackedTaskStatus): void {
    this.db
      .prepare("INSERT INTO settings_kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(this.trackedKey(entry.task_id), JSON.stringify(entry));
  }

  private deleteTracked(taskId: string, match?: { decision_id: string; pick_id?: string }): void {
    if (match) {
      const cur = this.readTracked(taskId);
      if (!cur || cur.decision_id !== match.decision_id || (match.pick_id !== undefined && cur.pick_id !== match.pick_id)) return;
    }
    this.db.prepare("DELETE FROM settings_kv WHERE key = ?").run(this.trackedKey(taskId));
  }

  private isCurrentPickedGeneration(taskId: string, decisionId: string): boolean {
    const latest = this.db
      .prepare("SELECT id, withdrawn_at, resolved_at FROM decisions WHERE task_id = ? ORDER BY generation DESC LIMIT 1")
      .get(taskId) as { id: string; withdrawn_at: string | null; resolved_at: string | null } | undefined;
    if (!latest || latest.id !== decisionId || latest.withdrawn_at !== null || latest.resolved_at !== null) return false;
    const card = this.db
      .prepare("SELECT state, deleted_at FROM cards WHERE task_id = ?")
      .get(taskId) as { state: string; deleted_at: string | null } | undefined;
    if (!card || card.deleted_at !== null || card.state === "open" || card.state === "display") return false;
    const pendingRelabel = this.db
      .prepare("SELECT 1 FROM card_writes WHERE task_id = ? AND kind = 'relabel' AND state = 'pending' LIMIT 1")
      .get(taskId);
    if (pendingRelabel) return false;
    return !!this.db.prepare("SELECT 1 FROM picks WHERE decision_id = ?").get(decisionId);
  }

  private canReconcileTracked(entry: TrackedTaskStatus): boolean {
    if (!this.isCurrentPickedGeneration(entry.task_id, entry.decision_id)) return false;
    const pick = this.db.prepare("SELECT pick_id FROM picks WHERE decision_id = ?").get(entry.decision_id) as { pick_id: string } | undefined;
    return pick?.pick_id === entry.pick_id;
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

  /** An unlabel whose generation has been overridden must never run: the override relabels. */
  private skipSuperseded(): void {
    this.db
      .prepare(
        `UPDATE card_writes SET state = 'skipped', last_error = 'superseded by an override', updated_at = @now
         WHERE state = 'pending' AND kind = 'unlabel'
           AND EXISTS (SELECT 1 FROM decisions r WHERE r.supersedes = card_writes.decision_id)`,
      )
      .run({ now: this.now() });
  }

  private due(): WriteRow[] {
    return this.db
      .prepare("SELECT id, task_id, decision_id, kind, payload, attempt FROM card_writes WHERE state = 'pending' AND next_try_at <= ? ORDER BY rowid")
      .all(this.now()) as WriteRow[];
  }

  private blockedByUnlabel(r: WriteRow): boolean {
    return !!this.db.prepare("SELECT 1 FROM card_writes WHERE task_id = ? AND kind = 'unlabel' AND state = 'pending'").get(r.task_id);
  }

  /** Run every due write once, serially. Never throws; a failure is recorded on its row. */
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
    } finally {
      this.running = false;
    }
    return out;
  }

  /** Reconcile prospective post-pick tracked tasks: keep in_progress while working, close on final completion or all-archived recovery. */
  private async reconcileTrackedTasks(out: { done: number; failed: number }): Promise<void> {
    const rows = this.db
      .prepare("SELECT key, value FROM settings_kv WHERE key LIKE ? ORDER BY key")
      .all(`${TRACKED_TASK_STATUS_PREFIX}%`) as { key: string; value: string }[];
    const nowIso = this.now();
    for (const row of rows) {
      let entry: TrackedTaskStatus;
      try {
        entry = JSON.parse(row.value) as TrackedTaskStatus;
      } catch {
        continue;
      }
      if (!entry || entry.v !== 1 || typeof entry.task_id !== "string" || typeof entry.decision_id !== "string") continue;
      if (entry.next_try_at && entry.next_try_at > nowIso) continue;
      if (!this.canReconcileTracked(entry)) {
        this.deleteTracked(entry.task_id, entry);
        continue;
      }
      try {
        const st = await this.tasks.taskState(entry.task_id);
        if (!this.canReconcileTracked(entry)) {
          this.deleteTracked(entry.task_id, entry);
          continue;
        }
        if (st.state === "deleted" || st.task.status === "done" || st.task.status === "canceled") {
          this.deleteTracked(entry.task_id, entry);
          continue;
        }
        if (st.state === "labelled") {
          // Live ask is present on the task; preserve it and never close.
          if (entry.attempt || entry.last_error || entry.next_try_at) this.saveTracked(this.cleanTracked(entry));
          continue;
        }
        const threads = await this.tasks.listTaskThreads(entry.task_id);
        const work = await evaluateAttachedThreads(threads, this.opts.getThread);
        if (!this.canReconcileTracked(entry)) {
          this.deleteTracked(entry.task_id, entry);
          continue;
        }
        if (work === "working") {
          if (st.task.status !== "in_progress") await this.tasks.setStatus(entry.task_id, "in_progress");
          if (!this.canReconcileTracked(entry)) {
            this.deleteTracked(entry.task_id, entry);
            continue;
          }
          if (entry.attempt || entry.last_error || entry.next_try_at) this.saveTracked(this.cleanTracked(entry));
          continue;
        }
        if (work === "completed" || work === "archived") {
          await this.tasks.setStatus(entry.task_id, "done");
          this.deleteTracked(entry.task_id, entry);
          out.done++;
          continue;
        }
        // Indeterminate (idle, failed, unknown, or detached): do not close; clear any prior transient error.
        if (entry.attempt || entry.last_error || entry.next_try_at) this.saveTracked(this.cleanTracked(entry));
      } catch (e) {
        if (!this.canReconcileTracked(entry)) {
          this.deleteTracked(entry.task_id, entry);
          continue;
        }
        const attempt = entry.attempt ?? 0;
        const delay = Math.min(BACKOFF_MS * 2 ** Math.min(attempt, 20), MAX_BACKOFF_MS);
        this.saveTracked({
          ...this.cleanTracked(entry),
          attempt: attempt + 1,
          last_error: message(e),
          next_try_at: new Date(Date.parse(this.now()) + delay).toISOString(),
        });
        out.failed++;
      }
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
      if (byPick && rawPayload.track_status === true && !this.isCurrentPickedGeneration(r.task_id, r.decision_id)) {
        this.db.transaction(() => {
          this.deleteTracked(r.task_id, { decision_id: r.decision_id });
          this.settle(r.id, "skipped", "superseded by a newer generation");
        }).immediate();
        return;
      }
      if (st.state === "labelled") {
        const ids = await this.tasks.needsMkLabelIds(st.task.projectId, { fresh: true });
        if (byPick && rawPayload.track_status === true && !this.isCurrentPickedGeneration(r.task_id, r.decision_id)) {
          this.db.transaction(() => {
            this.deleteTracked(r.task_id, { decision_id: r.decision_id });
            this.settle(r.id, "skipped", "superseded by a newer generation");
          }).immediate();
          return;
        }
        await this.tasks.setLabels(r.task_id, st.task.labelIds.filter((l) => !ids.includes(l)));
      }
      this.db.prepare("UPDATE cards SET home_unlabelled_at = COALESCE(home_unlabelled_at, ?) WHERE task_id = ?").run(this.now(), r.task_id);
      // Prospective picks (track_status: true) move a working task to in_progress and track it until final
      // completion or all-archived recovery, or close it to done immediately when no work remains, unless
      // keep_open is set. Legacy picks (without track_status) keep pre-upgrade behavior (close only when no
      // thread is active, without moving to in_progress or tracking). Non-pick unlabels (move_closed_by) are
      // never completion evidence and leave the task open. A failed read or refused status update throws so the
      // write backs off and retries; a task already closed or deleted is left alone.
      if (byPick && st.state !== "deleted" && st.task.status !== "done" && st.task.status !== "canceled") {
        if (rawPayload.track_status === true) {
          if (this.isCurrentPickedGeneration(r.task_id, r.decision_id)) {
            const threads = await this.tasks.listTaskThreads(r.task_id);
            const keepOpen = rawPayload.keep_open === true;
            const work = threads.length === 0
              ? "completed"
              : await evaluateAttachedThreads(threads, this.opts.getThread);
            if (!this.isCurrentPickedGeneration(r.task_id, r.decision_id)) {
              this.db.transaction(() => {
                this.deleteTracked(r.task_id, { decision_id: r.decision_id });
                this.settle(r.id, "done", null);
              }).immediate();
              return;
            }
            if (work === "working") {
              if (st.task.status !== "in_progress") await this.tasks.setStatus(r.task_id, "in_progress");
              this.db.transaction(() => {
                if (!keepOpen && this.isCurrentPickedGeneration(r.task_id, r.decision_id)) {
                  this.saveTracked({
                    v: 1,
                    task_id: r.task_id,
                    decision_id: r.decision_id,
                    pick_id: rawPayload.pick_id ?? "",
                  });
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
            if (work === "completed" || work === "archived") {
              await this.tasks.setStatus(r.task_id, "done");
              this.db.transaction(() => {
                this.deleteTracked(r.task_id, { decision_id: r.decision_id });
                this.settle(r.id, "done", null);
              }).immediate();
              return;
            }
            // Indeterminate attached thread state (e.g. idle, failed, or unknown): leave open and track until completion or archive.
            this.db.transaction(() => {
              if (this.isCurrentPickedGeneration(r.task_id, r.decision_id)) {
                this.saveTracked({
                  v: 1,
                  task_id: r.task_id,
                  decision_id: r.decision_id,
                  pick_id: rawPayload.pick_id ?? "",
                });
              } else {
                this.deleteTracked(r.task_id, { decision_id: r.decision_id });
              }
              this.settle(r.id, "done", null);
            }).immediate();
            return;
          }
        } else if ((await this.tasks.activeThreadCount(r.task_id)) === 0) {
          await this.tasks.setStatus(r.task_id, "done");
        }
      }
      this.db.transaction(() => {
        if (rawPayload.track_status === true) this.deleteTracked(r.task_id, { decision_id: r.decision_id });
        this.settle(r.id, "done", null);
      }).immediate();
      return;
    }
    // relabel: only while the override is still mk's open question.
    const open = this.db
      .prepare("SELECT 1 FROM decisions d WHERE d.id = ? AND d.withdrawn_at IS NULL AND d.resolved_at IS NULL AND NOT EXISTS (SELECT 1 FROM picks k WHERE k.decision_id = d.id)")
      .get(r.decision_id);
    if (!open || st.state === "deleted") {
      // cardGone kept the card open while this relabel was pending; a deleted task is gone for good and nothing
      // polls it, so close the card here (the override stays pickable; startup's sweep is the backstop).
      if (open) this.db.prepare("UPDATE cards SET state = 'closed', display_reason = 'card closed in tasks' WHERE task_id = ? AND state = 'open'").run(r.task_id);
      return this.settle(r.id, "skipped", open ? "task deleted" : "override no longer open");
    }
    if (st.state === "unlabelled") {
      const ids = await this.tasks.needsMkLabelIds(st.task.projectId, { fresh: true });
      if (ids.length === 0) throw new Error("the tasks project has no needs-mk label");
      await this.tasks.setLabels(r.task_id, [...st.task.labelIds, ids[0]!]);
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
