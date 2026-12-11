// Task 2.5: the card write-back worker (plan 1.3.8): mirror comment, idempotent unlabel, backoff.
import { afterEach, describe, expect, it } from "vitest";
import { commentBody, RECONCILE_BATCH, RECONCILE_REVISIT_MS, TRACKED_TASK_STATUS_PREFIX, type TrackedTaskStatus } from "../cardwrites.js";
import { cleanupEnvs, opened, pollN, rig } from "./card-rig.js";

afterEach(cleanupEnvs);
const writes = (r: any) => r.db.prepare("SELECT kind, state, attempt, last_error FROM card_writes ORDER BY kind").all();
const labels = (r: any, t: any) => r.fake.tasks.find((x: any) => x.id === t.id).labelIds;

describe("card write-back", () => {
  it("a pick inserts the comment and unlabel rows with the pick; a poll runs them", async () => {
    const r = rig();
    const { t, g1 } = await opened(r);
    expect(r.mkPick(g1.id)).toMatchObject({ ok: true });
    expect(writes(r).map((w: any) => [w.kind, w.state])).toEqual([["comment", "pending"], ["unlabel", "pending"]]);
    await r.poll();
    expect(writes(r).map((w: any) => w.state)).toEqual(["done", "done"]);
    expect(labels(r, t)).toEqual([]);
    expect(r.fake.callsOf("createComment")[0]!.input).toMatchObject({ taskId: t.id, notify: false });
    expect(r.fake.comments.at(-1)!.body).toContain("Ruled: Per project (Home, advisory; ruled by: mk)");
  });

  it("a needs-context pick queues the comment and unlabel rows like any other pick", async () => {
    const r = rig();
    const t = r.card({ ask: { options: [{ id: "a", label: "Need info", kind: "needs-context" }, { id: "b", label: "Per day", kind: "instruction", instruction: "Group per day.", reversible: true }] } });
    await r.poll();
    expect(r.mkPick(`card-${t.id}-g1`, "p1", "a")).toMatchObject({ ok: true });
    expect(writes(r).map((w: any) => w.kind)).toEqual(["comment", "unlabel"]);
  });

  it("a home-move block on a card opens no move; the card is still one decision", async () => {
    const r = rig();
    const t = r.card({});
    t.description += "```home-move\n" + JSON.stringify({ schema: "home-move/v1", kind: "pr", pr: { url: "https://github.com/o/r/pull/12" } }) + "\n```\n";
    await r.poll();
    expect(r.gens(t.id)).toHaveLength(1);
    expect(r.svc.store.moves()).toEqual([]);
  });

  it("a pick on an unbound card is refused for the option, and nothing is recorded or queued", async () => {
    const r = rig();
    const { t, g1 } = await opened(r);
    r.db.prepare("UPDATE cards SET root_state = 'unverified' WHERE task_id = ?").run(t.id);
    expect(r.mkPick(g1.id)).toMatchObject({ ok: false, status: 403, error: "Project not bound: add a root to rule this" });
    expect(r.svc.store.pick(g1.id)).toBeUndefined();
    expect(writes(r)).toEqual([]);
  });

  it("ruling a card closes its task when no thread is working on it", async () => {
    const r = rig();
    const { t, g1 } = await opened(r);
    r.mkPick(g1.id);
    await r.poll();
    expect(r.fake.tasks.find((x) => x.id === t.id)!.status).toBe("done");
    const closes = r.fake.callsOf("updateTask").filter((c) => c.input.status === "done").length;
    r.db.prepare("UPDATE card_writes SET state = 'pending' WHERE kind = 'unlabel'").run();
    await r.writer.drain();
    expect(r.fake.callsOf("updateTask").filter((c) => c.input.status === "done").length).toBe(closes);
  });

  it("a task with a working or Tasks-completed thread stays open; a genuinely archived thread closes it", async () => {
    const r = rig({ getThread: async () => ({ archivedAt: null, deletedAt: null }) });
    const { t, g1 } = await opened(r);
    r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
    r.mkPick(g1.id);
    await r.poll();
    expect(r.fake.tasks.find((x) => x.id === t.id)!.status).toBe("in_progress");
    expect(labels(r, t)).toEqual([]);

    // Tasks maps deleted threads to liveStatus "completed", so "completed" alone never proves finished work.
    const r2 = rig({ getThread: async () => ({ archivedAt: null, deletedAt: 1733900000000 }) });
    const o2 = await opened(r2);
    r2.fake.threads.push({ taskId: o2.t.id, threadId: "thr_del", liveStatus: "completed" });
    r2.mkPick(o2.g1.id);
    await r2.poll();
    expect(r2.fake.tasks.find((x) => x.id === o2.t.id)!.status).not.toBe("done");

    // A genuinely archived (undeleted) thread may close when all attachments archive.
    const r3 = rig({ getThread: async () => ({ archivedAt: 1733900000000, deletedAt: null }) });
    const o3 = await opened(r3);
    r3.fake.threads.push({ taskId: o3.t.id, threadId: "thr_arch", liveStatus: "idle" });
    r3.mkPick(o3.g1.id);
    await r3.poll();
    expect(r3.fake.tasks.find((x) => x.id === o3.t.id)!.status).toBe("done");
  });

  it("an unreadable thread list leaves the task open and the write retries", async () => {
    const r = rig();
    const { t, g1 } = await opened(r);
    r.fake.failures.push({ method: "listTaskThreads", nth: 1, error: new Error("tasks is down") });
    r.mkPick(g1.id);
    await r.poll();
    expect(r.fake.tasks.find((x) => x.id === t.id)!.status).not.toBe("done");
    expect(writes(r).find((w: any) => w.kind === "unlabel")).toMatchObject({ state: "pending", attempt: 1 });
    await pollN(r, 3);
    expect(r.fake.tasks.find((x) => x.id === t.id)!.status).toBe("done");
  });

  it("an unlabel queued by a move close leaves the task open; a refused close retries", async () => {
    const r = rig();
    const { t, g1 } = await opened(r);
    r.mkPick(g1.id);
    r.db.prepare("UPDATE card_writes SET payload = ? WHERE kind = 'unlabel'").run(JSON.stringify({ move_closed_by: "home" }));
    await r.poll();
    expect(r.fake.tasks.find((x) => x.id === t.id)!.status).not.toBe("done");
    const r2 = rig();
    const o2 = await opened(r2);
    r2.fake.refuseUpdates = true;
    r2.mkPick(o2.g1.id);
    await r2.poll();
    expect(writes(r2).find((w: any) => w.kind === "unlabel")).toMatchObject({ state: "pending", attempt: 1 });
  });

  it("the comment renders pick.by: a delegated ruling says ruled by: vizier", async () => {
    const r = rig();
    r.enableDelegation();
    const { g1 } = await opened(r);
    r.vizierPick(g1.id);
    await r.poll();
    expect(r.fake.comments.at(-1)!.body).toContain("ruled by: vizier");
    expect(r.fake.comments.at(-1)!.body).toContain("Reason: reversible and routine");
  });

  it("the unlabel keeps other labels and is idempotent; a lost comment response is not posted twice", async () => {
    const r = rig();
    const other = r.fake.addLabel(r.tp.id, "bug");
    const { t, g1 } = await opened(r);
    r.fake.tasks.find((x) => x.id === t.id)!.labelIds.push(other.id);
    r.mkPick(g1.id);
    r.fake.lostResponses.push({ method: "createComment", nth: 1 });
    await r.poll();
    expect(writes(r).find((w: any) => w.kind === "comment")).toMatchObject({ state: "pending", attempt: 1 });
    expect(labels(r, t)).toEqual([other.id]);
    await pollN(r, 2);
    expect(r.fake.comments.filter((c) => c.body.includes("Ruled:"))).toHaveLength(1);
    // run the unlabel again by hand: nothing to remove, no second updateTask
    const before = r.fake.callsOf("updateTask").length;
    r.db.prepare("UPDATE card_writes SET state = 'pending' WHERE kind = 'unlabel'").run();
    await r.writer.drain();
    expect(r.fake.callsOf("updateTask").length).toBe(before);
    expect(labels(r, t)).toEqual([other.id]);
  });

  it("a failing unlabel backs off and blocks neither the wake nor the ruling file", async () => {
    const r = rig();
    const { t, g1 } = await opened(r);
    r.fake.failures.push({ method: "updateTask", nth: 1, error: new Error("tasks is down") });
    r.mkPick(g1.id);
    await r.poll();
    expect(writes(r).find((w: any) => w.kind === "unlabel")).toMatchObject({ state: "pending", attempt: 1, last_error: expect.stringContaining("tasks is down") });
    const obs = r.svc.store.obligationsFor(g1.id);
    expect(obs.find((o) => o.kind === "ruling-file")).toMatchObject({ state: "done" });
    expect(obs.find((o) => o.kind === "wake")).toMatchObject({ state: "pending" });
    await r.poll(); // not yet due
    expect(labels(r, t)).not.toEqual([]);
    await pollN(r, 2);
    expect(labels(r, t)).toEqual([]);
  });

  it("a re-added label never re-queues a ruled card", async () => {
    const r = rig();
    const { t, g1 } = await opened(r);
    r.mkPick(g1.id);
    await pollN(r, 2);
    r.edit(t, { labelIds: [r.label.id] });
    await pollN(r, 3);
    expect(r.gens(t.id)).toHaveLength(1);
    expect(r.cardRow(t.id).state).toBe("ruled");
    expect(r.db.prepare("SELECT COUNT(*) AS n FROM card_writes WHERE kind = 'unlabel'").get()).toEqual({ n: 1 });
  });

  it("the comment body names the write for idempotency", () => {
    expect(commentBody("cw-x", { option_label: "A", by: "mk", generation: 2 })).toBe("Ruled: A (Home, advisory; ruled by: mk) generation 2\n\nhome-write: cw-x");
  });
});

describe("prospective post-pick task status lifecycle", () => {
  const trackedOf = (r: ReturnType<typeof rig>, taskId: string): TrackedTaskStatus | null => {
    const row = r.db.prepare("SELECT value FROM settings_kv WHERE key = ?").get(`${TRACKED_TASK_STATUS_PREFIX}${taskId}`) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as TrackedTaskStatus) : null;
  };
  const statusOf = (r: ReturnType<typeof rig>, taskId: string) => r.fake.tasks.find((x) => x.id === taskId)!.status;

  it("moves future picks with a working or starting thread to in_progress with scheduled tracked state", async () => {
    for (const liveStatus of ["working", "starting"] as const) {
      const r = rig({ getThread: async () => ({ archivedAt: null, deletedAt: null }) });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus });
      expect(r.mkPick(g1.id, `p-${liveStatus}`, "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("in_progress");
      const entry = trackedOf(r, t.id);
      expect(entry).toEqual({
        v: 1,
        task_id: t.id,
        decision_id: g1.id,
        pick_id: `p-${liveStatus}`,
        thread_ids: ["thr_a"],
        last_checked_at: r.env.now(),
        next_try_at: new Date(r.env.clock.t + RECONCILE_REVISIT_MS).toISOString(),
      });
    }
  });

  it("closes immediately to done when no threads are attached or all attached threads are genuinely archived; leaves Tasks completed/deleted open", async () => {
    // No attached threads
    {
      const r = rig();
      const { t, g1 } = await opened(r);
      expect(r.mkPick(g1.id, "p-empty", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("done");
      expect(trackedOf(r, t.id)).toBeNull();
    }
    // Tasks liveStatus "completed" cannot establish finished work (it can come from thread deletion)
    for (const row of [
      { archivedAt: null, deletedAt: null },
      { archivedAt: null, deletedAt: 1733900000000 },
      { archivedAt: 1733900000000, deletedAt: 1733900000000 },
    ]) {
      const r = rig({ getThread: async () => row });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "completed" });
      expect(r.mkPick(g1.id, "p-completed", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("todo");
      expect(trackedOf(r, t.id)).toMatchObject({ v: 1, task_id: t.id, decision_id: g1.id, pick_id: "p-completed", thread_ids: ["thr_a"] });
    }
    // All archived via thread lookup (undeleted), even when listTaskThreads reports stale working
    {
      const r = rig({ getThread: async () => ({ archivedAt: 1733900000000, deletedAt: null }) });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.mkPick(g1.id, "p-stale-arch", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("done");
      expect(trackedOf(r, t.id)).toBeNull();
    }
  });

  it("keeps tracked card open across idle, error, failed, interrupted, and Tasks completed; closes only when all attachments genuinely archive", async () => {
    let threadRow: { archivedAt: number | null; deletedAt: number | null } = { archivedAt: null, deletedAt: null };
    const r = rig({ getThread: async () => threadRow });
    const { t, g1 } = await opened(r);
    r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
    expect(r.mkPick(g1.id, "p1", "a")).toMatchObject({ ok: true });
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");

    // Idle, error, failed, interrupted, and Tasks "completed" on an unarchived thread never prove completion
    for (const liveStatus of ["idle", "error", "failed", "interrupted", "completed"] as const) {
      r.fake.threads[0]!.liveStatus = liveStatus;
      r.advance(RECONCILE_REVISIT_MS);
      await r.poll();
      expect(statusOf(r, t.id)).toBe("in_progress");
      expect(trackedOf(r, t.id)).not.toBeNull();
    }

    // Deleted thread with Tasks "completed" also stays open
    threadRow = { archivedAt: null, deletedAt: 1733900000000 };
    r.fake.threads[0]!.liveStatus = "completed";
    r.advance(RECONCILE_REVISIT_MS);
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");
    expect(trackedOf(r, t.id)).not.toBeNull();

    // Resumes working, then genuinely archives -> closes on revisit
    threadRow = { archivedAt: null, deletedAt: null };
    r.fake.threads[0]!.liveStatus = "working";
    r.advance(RECONCILE_REVISIT_MS);
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");

    threadRow = { archivedAt: 1733900000000, deletedAt: null };
    r.fake.threads[0]!.liveStatus = "idle";
    r.advance(RECONCILE_REVISIT_MS);
    await r.poll();
    expect(statusOf(r, t.id)).toBe("done");
    expect(trackedOf(r, t.id)).toBeNull();
  });

  it("recovers tracked cards when all attached threads are archived (missed archive event and live thread.archived, even with stale liveStatus)", async () => {
    for (const staleStatus of ["idle", "failed", "working"] as const) {
      let archived = false;
      const r = rig({
        getThread: async () => ({ archivedAt: archived ? 1733900000000 : null, deletedAt: null }),
      });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.mkPick(g1.id, `p-${staleStatus}`, "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("in_progress");

      // Thread archives while event was missed; listTaskThreads omits archivedAt and carries stale liveStatus
      archived = true;
      r.fake.threads[0]!.liveStatus = staleStatus;
      await r.poll(); // inside routine revisit window
      expect(statusOf(r, t.id)).toBe("in_progress");
      r.advance(RECONCILE_REVISIT_MS);
      await r.poll();
      expect(statusOf(r, t.id)).toBe("done");
      expect(trackedOf(r, t.id)).toBeNull();
    }

    // Live thread.archived event path bypasses routine revisit spacing via queue.onThreadArchived()
    let archived = false;
    const r = rig({ getThread: async () => ({ archivedAt: archived ? 1733900000000 : null, deletedAt: null }) });
    const { t, g1 } = await opened(r);
    r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
    expect(r.mkPick(g1.id, "p-arch-event", "a")).toMatchObject({ ok: true });
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");
    archived = true;
    await r.q.onThreadArchived("thr_a");
    expect(statusOf(r, t.id)).toBe("done");
    expect(trackedOf(r, t.id)).toBeNull();
  });

  it("preserves explicit keep_open at top level and on the picked option", async () => {
    // Top-level keep_open: stays open with no threads, and stays in_progress even after working thread archives
    {
      const r = rig();
      const { t, g1 } = await opened(r, { ask: { keep_open: true } });
      expect(r.mkPick(g1.id, "p-top-empty", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("todo");
      expect(trackedOf(r, t.id)).toBeNull();
    }
    {
      let archived = false;
      const r = rig({ getThread: async () => ({ archivedAt: archived ? 1733900000000 : null, deletedAt: null }) });
      const { t, g1 } = await opened(r, { ask: { keep_open: true } });
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.mkPick(g1.id, "p-top-work", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("in_progress");
      expect(trackedOf(r, t.id)).toBeNull();
      archived = true;
      r.fake.threads[0]!.liveStatus = "idle";
      r.advance(RECONCILE_REVISIT_MS);
      await r.poll();
      await r.q.onThreadArchived("thr_a");
      expect(statusOf(r, t.id)).toBe("in_progress");
    }
    // Option-level keep_open: picking option a keeps open; picking option b closes normally
    const opts = [
      { id: "a", label: "Keep going", kind: "instruction", instruction: "Continue work.", reversible: true, keep_open: true },
      { id: "b", label: "Wrap up", kind: "instruction", instruction: "Finish now.", reversible: true },
    ];
    {
      const r = rig();
      const { t, g1 } = await opened(r, { ask: { options: opts } });
      expect(r.mkPick(g1.id, "p-opt-keep", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("todo");
      expect(trackedOf(r, t.id)).toBeNull();
    }
    {
      const r = rig();
      const { t, g1 } = await opened(r, { ask: { options: opts } });
      expect(r.mkPick(g1.id, "p-opt-close", "b")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("done");
      expect(trackedOf(r, t.id)).toBeNull();
    }
  });

  it("preserves multiple-thread and handoff continuity until all attached threads genuinely archive", async () => {
    const archivedIds = new Set<string>();
    const r = rig({
      getThread: async (id) => ({ archivedAt: archivedIds.has(id) ? 1733900000000 : null, deletedAt: null }),
    });
    const { t, g1 } = await opened(r);
    r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
    expect(r.mkPick(g1.id, "p-handoff", "a")).toMatchObject({ ok: true });
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");

    // Handoff: thr_b attaches and works while thr_a archives
    r.fake.threads.push({ taskId: t.id, threadId: "thr_b", liveStatus: "working" });
    archivedIds.add("thr_a");
    await r.q.onThreadArchived("thr_a");
    expect(statusOf(r, t.id)).toBe("in_progress");
    expect(trackedOf(r, t.id)?.thread_ids).toEqual(["thr_a", "thr_b"]);

    // thr_b goes idle, error, or Tasks completed without archival: must not close
    for (const liveStatus of ["idle", "error", "completed"] as const) {
      r.fake.threads[1]!.liveStatus = liveStatus;
      r.advance(RECONCILE_REVISIT_MS);
      await r.poll();
      expect(statusOf(r, t.id)).toBe("in_progress");
    }

    // thr_b genuinely archives while thr_a is archived: all attached threads archived -> close
    archivedIds.add("thr_b");
    await r.q.onThreadArchived("thr_b");
    expect(statusOf(r, t.id)).toBe("done");
    expect(trackedOf(r, t.id)).toBeNull();
  });

  it("drops tracked state on generation supersession and guards against reopening during awaited operations", async () => {
    // Supersession via bring-back while tracked (even when the attached thread archives)
    {
      let archived = false;
      const r = rig({ getThread: async () => ({ archivedAt: archived ? 1733900000000 : null, deletedAt: null }) });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.mkPick(g1.id, "p-g1", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("in_progress");
      expect(trackedOf(r, t.id)?.decision_id).toBe(g1.id);

      expect(r.dele.bringBack(t.id, g1.id, "thr_a", {}, undefined, "unknown")).toMatchObject({ ok: true });
      archived = true;
      await r.poll();
      expect(statusOf(r, t.id)).not.toBe("done");
      expect(trackedOf(r, t.id)).toBeNull();
      r.advance(RECONCILE_REVISIT_MS);
      await r.poll();
      expect(statusOf(r, t.id)).not.toBe("done");
    }

    // Reopening during awaited getThread inside reconcileTrackedTasks must not close the reopened card
    {
      let onLookup: (() => void) | null = null;
      const r = rig({
        getThread: async () => {
          onLookup?.();
          return { archivedAt: 1733900000000, deletedAt: null };
        },
      });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "idle" });
      // Seed as tracked while unarchived first
      r.db.prepare("INSERT OR REPLACE INTO settings_kv(key, value) VALUES (?, ?)").run(
        `${TRACKED_TASK_STATUS_PREFIX}${t.id}`,
        JSON.stringify({ v: 1, task_id: t.id, decision_id: g1.id, pick_id: "p-race" }),
      );
      expect(r.mkPick(g1.id, "p-race", "a")).toMatchObject({ ok: true });
      // Settle initial card_writes so only reconcileTrackedTasks runs
      r.db.prepare("UPDATE card_writes SET state = 'done'").run();
      t.labelIds = [];
      t.status = "in_progress";
      onLookup = () => {
        onLookup = null;
        expect(r.dele.bringBack(t.id, g1.id, "thr_a", {}, undefined, "unknown")).toMatchObject({ ok: true });
      };
      await r.writer.drain();
      expect(statusOf(r, t.id)).toBe("in_progress");
      expect(trackedOf(r, t.id)).toBeNull();
    }

    // Reopening during awaited getThread inside initial unlabel run() must not setStatus or save tracked state
    {
      let onLookup: (() => void) | null = null;
      const r = rig({
        getThread: async () => {
          onLookup?.();
          return { archivedAt: null, deletedAt: null };
        },
      });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.mkPick(g1.id, "p-run-race", "a")).toMatchObject({ ok: true });
      onLookup = () => {
        onLookup = null;
        expect(r.dele.bringBack(t.id, g1.id, "thr_a", {}, undefined, "unknown")).toMatchObject({ ok: true });
      };
      await r.writer.drain();
      expect(statusOf(r, t.id)).toBe("todo");
      expect(trackedOf(r, t.id)).toBeNull();
    }
  });

  it("preserves pre-upgrade legacy write behavior when track_status is absent", async () => {
    // Working thread with legacy unlabel payload: leaves todo, does not move to in_progress or track
    {
      const r = rig();
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.mkPick(g1.id, "p-leg-work", "a")).toMatchObject({ ok: true });
      r.db.prepare("UPDATE card_writes SET payload = ? WHERE kind = 'unlabel'").run(JSON.stringify({ option_id: "a", by: "mk" }));
      await r.poll();
      expect(statusOf(r, t.id)).toBe("todo");
      expect(trackedOf(r, t.id)).toBeNull();
    }
    // Idle thread with legacy unlabel payload: closes to done immediately (pre-upgrade activeThreadCount === 0)
    {
      const r = rig();
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "idle" });
      expect(r.mkPick(g1.id, "p-leg-idle", "a")).toMatchObject({ ok: true });
      r.db.prepare("UPDATE card_writes SET payload = ? WHERE kind = 'unlabel'").run(JSON.stringify({ option_id: "a", by: "mk" }));
      await r.poll();
      expect(statusOf(r, t.id)).toBe("done");
      expect(trackedOf(r, t.id)).toBeNull();
    }
  });

  it("retries transient reconciliation errors with backoff and survives process restart", async () => {
    let failGetThread = false;
    let archived = false;
    const r = rig({
      getThread: async () => {
        if (failGetThread) throw new Error("thread lookup unavailable");
        return { archivedAt: archived ? 1733900000000 : null, deletedAt: null };
      },
    });
    const { t, g1 } = await opened(r);
    r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
    expect(r.mkPick(g1.id, "p-restart", "a")).toMatchObject({ ok: true });
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");

    // Transient failure once the revisit window elapses records exponential backoff
    archived = true;
    failGetThread = true;
    r.advance(RECONCILE_REVISIT_MS);
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");
    const backedOff = trackedOf(r, t.id);
    expect(backedOff?.attempt).toBe(1);
    expect(backedOff?.last_error).toContain("thread lookup unavailable");

    // Restart over the same SQLite DB; error backoff holds for both routine drains and archive events
    r.restart();
    failGetThread = false;
    await r.poll(); // still inside backoff window
    expect(statusOf(r, t.id)).toBe("in_progress");
    await r.q.onThreadArchived("thr_a"); // still respects error backoff
    expect(statusOf(r, t.id)).toBe("in_progress");
    await pollN(r, 2);
    expect(statusOf(r, t.id)).toBe("done");
    expect(trackedOf(r, t.id)).toBeNull();
  });

  it("preserves live asks, terminal tasks, and non-pick removals", async () => {
    // Live needs-mk label on a tracked task is preserved and never closed
    {
      const r = rig({ getThread: async () => ({ archivedAt: 1733900000000, deletedAt: null }) });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.mkPick(g1.id, "p-live", "a")).toMatchObject({ ok: true });
      r.db.prepare("UPDATE card_writes SET state = 'done'").run();
      r.db.prepare("INSERT OR REPLACE INTO settings_kv(key, value) VALUES (?, ?)").run(
        `${TRACKED_TASK_STATUS_PREFIX}${t.id}`,
        JSON.stringify({ v: 1, task_id: t.id, decision_id: g1.id, pick_id: "p-live" }),
      );
      await r.writer.drain();
      expect(statusOf(r, t.id)).toBe("todo");
      expect(trackedOf(r, t.id)).not.toBeNull();
    }
    // Terminal task (canceled) drops tracked state without changing status
    {
      const r = rig({ getThread: async () => ({ archivedAt: null, deletedAt: null }) });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.mkPick(g1.id, "p-term", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(trackedOf(r, t.id)).not.toBeNull();
      r.edit(t, { status: "canceled" });
      r.advance(RECONCILE_REVISIT_MS);
      await r.poll();
      expect(statusOf(r, t.id)).toBe("canceled");
      expect(trackedOf(r, t.id)).toBeNull();
    }
    // Non-pick unlabel (move_closed_by) never tracks or closes
    {
      const r = rig();
      const { t, g1 } = await opened(r);
      expect(r.mkPick(g1.id, "p-nonpick", "a")).toMatchObject({ ok: true });
      r.db.prepare("UPDATE card_writes SET payload = ? WHERE kind = 'unlabel'").run(JSON.stringify({ move_closed_by: "home", track_status: true }));
      await r.poll();
      expect(statusOf(r, t.id)).toBe("todo");
      expect(trackedOf(r, t.id)).toBeNull();
    }
  });

  it("handles pick, override, and second pick before relabel drains so the second label and status writes land", async () => {
    // Unlabel + relabel both pending before drain, no attached threads -> second pick unlabels and closes to done
    {
      const r = rig();
      r.enableDelegation();
      const { t, g1 } = await opened(r);
      expect(r.vizierPick(g1.id)).toMatchObject({ ok: true });
      const ovr = r.dele.override(g1.id, {});
      if (!ovr.ok) throw new Error(ovr.error);
      expect(r.mkPick(ovr.decision_id, "p-g2-done", "b")).toMatchObject({ ok: true });
      await r.poll();

      const rows = r.db.prepare("SELECT decision_id, kind, state FROM card_writes ORDER BY rowid").all() as { decision_id: string; kind: string; state: string }[];
      expect(rows.find((w) => w.decision_id === g1.id && w.kind === "unlabel")?.state).toBe("skipped");
      expect(rows.find((w) => w.decision_id === ovr.decision_id && w.kind === "relabel")?.state).toBe("skipped");
      expect(rows.find((w) => w.decision_id === ovr.decision_id && w.kind === "unlabel")?.state).toBe("done");
      expect(rows.find((w) => w.decision_id === ovr.decision_id && w.kind === "comment")?.state).toBe("done");
      expect(labels(r, t)).toEqual([]);
      expect(statusOf(r, t.id)).toBe("done");
      expect(trackedOf(r, t.id)).toBeNull();
    }

    // Unlabel + relabel both pending before drain, live working thread -> second pick unlabels, sets in_progress, tracks g2
    {
      const r = rig({ getThread: async () => ({ archivedAt: null, deletedAt: null }) });
      r.enableDelegation();
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.vizierPick(g1.id)).toMatchObject({ ok: true });
      const ovr = r.dele.override(g1.id, {});
      if (!ovr.ok) throw new Error(ovr.error);
      expect(r.mkPick(ovr.decision_id, "p-g2-work", "b")).toMatchObject({ ok: true });
      await r.poll();

      expect(labels(r, t)).toEqual([]);
      expect(statusOf(r, t.id)).toBe("in_progress");
      expect(trackedOf(r, t.id)).toMatchObject({
        v: 1,
        task_id: t.id,
        decision_id: ovr.decision_id,
        pick_id: "p-g2-work",
        thread_ids: ["thr_a"],
      });
    }

    // First pick drained & tracked g1; override queues relabel; second pick with option-level keep_open arrives before relabel drains
    {
      let archived = false;
      const r = rig({ getThread: async () => ({ archivedAt: archived ? 1733900000000 : null, deletedAt: null }) });
      r.enableDelegation();
      const opts = [
        { id: "a", label: "Per project", kind: "instruction", instruction: "Group per project.", reversible: true },
        { id: "b", label: "Keep open", kind: "instruction", instruction: "Keep working.", reversible: true, keep_open: true },
      ];
      const { t, g1 } = await opened(r, { ask: { options: opts } });
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.vizierPick(g1.id)).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("in_progress");
      expect(trackedOf(r, t.id)?.decision_id).toBe(g1.id);

      const ovr = r.dele.override(g1.id, {});
      if (!ovr.ok) throw new Error(ovr.error);
      expect(r.mkPick(ovr.decision_id, "p-g2-keep", "b")).toMatchObject({ ok: true });
      await r.poll();

      const relabel = r.db.prepare("SELECT state FROM card_writes WHERE decision_id = ? AND kind = 'relabel'").get(ovr.decision_id) as { state: string };
      expect(relabel.state).toBe("skipped");
      expect(labels(r, t)).toEqual([]);
      expect(statusOf(r, t.id)).toBe("in_progress");
      expect(trackedOf(r, t.id)).toBeNull();

      archived = true;
      r.advance(RECONCILE_REVISIT_MS);
      await r.poll();
      await r.q.onThreadArchived("thr_a");
      expect(statusOf(r, t.id)).toBe("in_progress");
    }

    // Second pick arrives mid-flight while relabel is awaiting its fresh label lookup -> relabel skips without re-adding label or reopening
    {
      const r = rig();
      r.enableDelegation();
      const { t, g1 } = await opened(r);
      expect(r.vizierPick(g1.id)).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("done");
      expect(labels(r, t)).toEqual([]);

      const ovr = r.dele.override(g1.id, {});
      if (!ovr.ok) throw new Error(ovr.error);
      let labelReads = 0;
      r.fake.rawOutput.set("listLabels", (real) => {
        labelReads++;
        if (labelReads === 2) {
          expect(r.mkPick(ovr.decision_id, "p-g2-race", "b")).toMatchObject({ ok: true });
        }
        return real;
      });
      await r.writer.drain();
      r.fake.rawOutput.delete("listLabels");
      const relabel = r.db.prepare("SELECT state FROM card_writes WHERE decision_id = ? AND kind = 'relabel'").get(ovr.decision_id) as { state: string };
      expect(relabel.state).toBe("skipped");
      expect(labels(r, t)).toEqual([]);
      expect(statusOf(r, t.id)).toBe("done");
      await r.writer.drain();
      const unlabel = r.db.prepare("SELECT state FROM card_writes WHERE decision_id = ? AND kind = 'unlabel'").get(ovr.decision_id) as { state: string };
      expect(unlabel.state).toBe("done");
      expect(labels(r, t)).toEqual([]);
      expect(statusOf(r, t.id)).toBe("done");
    }
  });

  it("does not write done when needs-mk label is added or terminal status is set during archive lookup", async () => {
    // Path 1: reconcileOneTracked archive lookup immediately before done
    for (const race of ["label", "canceled", "deleted"] as const) {
      let onLookup: (() => void) | null = null;
      let mutated = false;
      const r = rig({
        reconcileRevisitMs: 0,
        getThread: async () => {
          if (onLookup) {
            const fn = onLookup;
            onLookup = null;
            fn();
            return { archivedAt: 1733900000000, deletedAt: null };
          }
          return { archivedAt: null, deletedAt: null };
        },
      });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.mkPick(g1.id, `p-rec-done-${race}`, "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("in_progress");

      const doneCallsBefore = r.fake.callsOf("updateTask").filter((c) => c.input.status === "done").length;
      onLookup = () => {
        mutated = true;
        if (race === "label") r.edit(t, { labelIds: [r.label.id] });
        else if (race === "canceled") r.edit(t, { status: "canceled" });
        else r.fake.tasks = r.fake.tasks.filter((x) => x.id !== t.id);
      };
      await r.writer.drain();

      expect(mutated).toBe(true);
      expect(r.fake.callsOf("updateTask").filter((c) => c.input.status === "done").length).toBe(doneCallsBefore);
      if (race === "label") {
        expect(statusOf(r, t.id)).toBe("in_progress");
        expect(labels(r, t)).toEqual([r.label.id]);
        expect(trackedOf(r, t.id)).not.toBeNull();
      } else if (race === "canceled") {
        expect(statusOf(r, t.id)).toBe("canceled");
        expect(trackedOf(r, t.id)).toBeNull();
      } else {
        expect(r.fake.tasks.find((x) => x.id === t.id)).toBeUndefined();
        expect(trackedOf(r, t.id)).toBeNull();
      }
    }

    // Path 2: initial unlabel run() archive lookup immediately before done
    for (const race of ["label", "canceled", "deleted"] as const) {
      let onLookup: (() => void) | null = null;
      let mutated = false;
      const r = rig({
        getThread: async () => {
          if (onLookup) {
            const fn = onLookup;
            onLookup = null;
            fn();
          }
          return { archivedAt: 1733900000000, deletedAt: null };
        },
      });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "idle" });
      expect(r.mkPick(g1.id, `p-run-done-${race}`, "a")).toMatchObject({ ok: true });

      const doneCallsBefore = r.fake.callsOf("updateTask").filter((c) => c.input.status === "done").length;
      onLookup = () => {
        mutated = true;
        if (race === "label") r.edit(t, { labelIds: [r.label.id] });
        else if (race === "canceled") r.edit(t, { status: "canceled" });
        else r.fake.tasks = r.fake.tasks.filter((x) => x.id !== t.id);
      };
      await r.writer.drain();

      expect(mutated).toBe(true);
      expect(r.fake.callsOf("updateTask").filter((c) => c.input.status === "done").length).toBe(doneCallsBefore);
      expect(trackedOf(r, t.id)).toBeNull();
      if (race === "label") {
        expect(statusOf(r, t.id)).toBe("todo");
        expect(labels(r, t)).toEqual([r.label.id]);
      } else if (race === "canceled") {
        expect(statusOf(r, t.id)).toBe("canceled");
      } else {
        expect(r.fake.tasks.find((x) => x.id === t.id)).toBeUndefined();
      }
    }
  });

  it("does not write in_progress when needs-mk label is added or terminal status is set during archive lookup", async () => {
    // Path 1: initial unlabel run() archive lookup immediately before in_progress
    for (const race of ["label", "canceled", "done", "deleted"] as const) {
      let onLookup: (() => void) | null = null;
      let mutated = false;
      const r = rig({
        getThread: async () => {
          if (onLookup) {
            const fn = onLookup;
            onLookup = null;
            fn();
          }
          return { archivedAt: null, deletedAt: null };
        },
      });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.mkPick(g1.id, `p-run-prog-${race}`, "a")).toMatchObject({ ok: true });

      const progCallsBefore = r.fake.callsOf("updateTask").filter((c) => c.input.status === "in_progress").length;
      onLookup = () => {
        mutated = true;
        if (race === "label") r.edit(t, { labelIds: [r.label.id] });
        else if (race === "canceled" || race === "done") r.edit(t, { status: race });
        else r.fake.tasks = r.fake.tasks.filter((x) => x.id !== t.id);
      };
      await r.writer.drain();

      expect(mutated).toBe(true);
      expect(r.fake.callsOf("updateTask").filter((c) => c.input.status === "in_progress").length).toBe(progCallsBefore);
      expect(trackedOf(r, t.id)).toBeNull();
      if (race === "label") {
        expect(statusOf(r, t.id)).toBe("todo");
        expect(labels(r, t)).toEqual([r.label.id]);
      } else if (race === "canceled" || race === "done") {
        expect(statusOf(r, t.id)).toBe(race);
      } else {
        expect(r.fake.tasks.find((x) => x.id === t.id)).toBeUndefined();
      }
    }

    // Path 2: reconcileOneTracked archive lookup immediately before in_progress (todo -> working)
    for (const race of ["label", "canceled", "done"] as const) {
      let onLookup: (() => void) | null = null;
      let mutated = false;
      const r = rig({
        reconcileRevisitMs: 0,
        getThread: async () => {
          if (onLookup) {
            const fn = onLookup;
            onLookup = null;
            fn();
          }
          return { archivedAt: null, deletedAt: null };
        },
      });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "idle" });
      expect(r.mkPick(g1.id, `p-rec-prog-${race}`, "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("todo");
      expect(trackedOf(r, t.id)).not.toBeNull();

      r.fake.threads[0]!.liveStatus = "working";
      const progCallsBefore = r.fake.callsOf("updateTask").filter((c) => c.input.status === "in_progress").length;
      onLookup = () => {
        mutated = true;
        if (race === "label") r.edit(t, { labelIds: [r.label.id] });
        else r.edit(t, { status: race });
      };
      await r.writer.drain();

      expect(mutated).toBe(true);
      expect(r.fake.callsOf("updateTask").filter((c) => c.input.status === "in_progress").length).toBe(progCallsBefore);
      if (race === "label") {
        expect(statusOf(r, t.id)).toBe("todo");
        expect(labels(r, t)).toEqual([r.label.id]);
        expect(trackedOf(r, t.id)).not.toBeNull();
      } else {
        expect(statusOf(r, t.id)).toBe(race);
        expect(trackedOf(r, t.id)).toBeNull();
      }
    }
  });

  it("bounds recurring RPCs with production defaults, rotates fairly beyond the first batch, and ignores unrelated archive events", async () => {
    const archivedIds = new Set<string>();
    const threadLookups: string[] = [];
    // Genuine production defaults: no reconcileBatch or reconcileRevisitMs overrides
    const r = rig({
      getThread: async (id) => {
        threadLookups.push(id);
        return { archivedAt: archivedIds.has(id) ? 1733900000000 : null, deletedAt: null };
      },
    });

    const total = RECONCILE_BATCH + 3; // 8 tracked tasks (> production default batch of 5)
    const tasks: { id: string; threadId: string }[] = [];
    for (let i = 0; i < total; i++) {
      const { t, g1 } = await opened(r, { key: `fair-${i}` });
      const threadId = `thr_fair_${i}`;
      r.fake.threads.push({ taskId: t.id, threadId, liveStatus: "working" });
      expect(r.mkPick(g1.id, `p-fair-${i}`, "a")).toMatchObject({ ok: true });
      tasks.push({ id: t.id, threadId });
    }
    await r.poll();
    for (const item of tasks) {
      expect(statusOf(r, item.id)).toBe("in_progress");
      expect(trackedOf(r, item.id)).not.toBeNull();
    }

    // Repeated drains within the 60s revisit window do zero remote RPCs
    let callsBefore = r.fake.calls.length;
    let lookupsBefore = threadLookups.length;
    for (const stepMs of [10_000, 20_000, 25_000]) {
      r.advance(stepMs);
      await r.writer.drain();
    }
    expect(r.fake.calls.length).toBe(callsBefore);
    expect(threadLookups.length).toBe(lookupsBefore);

    // Unrelated thread.archived events trigger zero remote reads
    await r.q.onThreadArchived("thr_unrelated");
    await r.q.onThreadArchived("");
    expect(r.fake.calls.length).toBe(callsBefore);
    expect(threadLookups.length).toBe(lookupsBefore);

    // Archive tasks beyond the first batch (indices 6 and 7)
    archivedIds.add(tasks[6]!.threadId);
    archivedIds.add(tasks[7]!.threadId);

    // Advance to the exact 60s revisit boundary: Pass 1 checks only RECONCILE_BATCH (5) tasks
    r.advance(5_000);
    const listBefore1 = r.fake.callsOf("listTaskThreads").length;
    await r.writer.drain();
    const pass1Ids = r.fake.callsOf("listTaskThreads").slice(listBefore1).map((c) => c.input.taskId as string);
    expect(pass1Ids).toHaveLength(RECONCILE_BATCH);
    expect(statusOf(r, tasks[6]!.id)).toBe("in_progress");
    expect(statusOf(r, tasks[7]!.id)).toBe("in_progress");

    // Pass 2 reaches the remaining 3 tasks beyond the first batch and closes the archived ones
    r.advance(1_000);
    const listBefore2 = r.fake.callsOf("listTaskThreads").length;
    await r.writer.drain();
    const pass2Ids = r.fake.callsOf("listTaskThreads").slice(listBefore2).map((c) => c.input.taskId as string);
    expect(pass2Ids).toHaveLength(total - RECONCILE_BATCH);
    expect(new Set([...pass1Ids, ...pass2Ids])).toEqual(new Set(tasks.map((x) => x.id)));
    expect(statusOf(r, tasks[6]!.id)).toBe("done");
    expect(statusOf(r, tasks[7]!.id)).toBe("done");
    expect(trackedOf(r, tasks[6]!.id)).toBeNull();
    expect(trackedOf(r, tasks[7]!.id)).toBeNull();

    // Immediately after both passes, no remaining task is due -> zero remote RPCs
    callsBefore = r.fake.calls.length;
    lookupsBefore = threadLookups.length;
    r.advance(1_000);
    await r.writer.drain();
    expect(r.fake.calls.length).toBe(callsBefore);
    expect(threadLookups.length).toBe(lookupsBefore);

    // Matching onThreadArchived reconciles only the one matching tracked task even inside the revisit window
    archivedIds.add(tasks[5]!.threadId);
    const listBeforeArch = r.fake.callsOf("listTaskThreads").length;
    lookupsBefore = threadLookups.length;
    await r.q.onThreadArchived(tasks[5]!.threadId);
    expect(r.fake.callsOf("listTaskThreads").slice(listBeforeArch).map((c) => c.input.taskId)).toEqual([tasks[5]!.id]);
    expect(threadLookups.slice(lookupsBefore)).toEqual([tasks[5]!.threadId]);
    expect(statusOf(r, tasks[5]!.id)).toBe("done");
    expect(trackedOf(r, tasks[5]!.id)).toBeNull();

    // Fair oldest-checked rotation beats task_id ordering when all remaining tasks become due together:
    // tasks[0..4] were checked at T0+60s; add extra at T0+62s, then refresh tasks[0] at T0+65s so tasks[0]
    // has the smallest task_id but the newest last_checked_at.
    const extra = await opened(r, { key: "fair-extra" });
    r.fake.threads.push({ taskId: extra.t.id, threadId: "thr_fair_extra", liveStatus: "working" });
    expect(r.mkPick(extra.g1.id, "p-fair-extra", "a")).toMatchObject({ ok: true });
    await r.poll(); // extra checked at T0+62s

    r.advance(3_000); // T0+65s
    await r.q.onThreadArchived(tasks[0]!.threadId); // tasks[0] still live/working -> last_checked_at = T0+65s

    r.advance(2 * RECONCILE_REVISIT_MS);
    const rot1Before = r.fake.callsOf("listTaskThreads").length;
    await r.writer.drain();
    const rot1Ids = r.fake.callsOf("listTaskThreads").slice(rot1Before).map((c) => c.input.taskId as string);
    expect(rot1Ids).toHaveLength(RECONCILE_BATCH);
    expect(rot1Ids).toContain(extra.t.id);
    expect(rot1Ids).not.toContain(tasks[0]!.id);

    r.advance(1_000);
    const rot2Before = r.fake.callsOf("listTaskThreads").length;
    await r.writer.drain();
    const rot2Ids = r.fake.callsOf("listTaskThreads").slice(rot2Before).map((c) => c.input.taskId as string);
    expect(rot2Ids).toEqual([tasks[0]!.id]);
  });
});
