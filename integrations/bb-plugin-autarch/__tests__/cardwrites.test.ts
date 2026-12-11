// Task 2.5: the card write-back worker (plan 1.3.8): mirror comment, idempotent unlabel, backoff.
import { afterEach, describe, expect, it } from "vitest";
import { commentBody, TRACKED_TASK_STATUS_PREFIX, type TrackedTaskStatus } from "../cardwrites.js";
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

  it("a task with a working thread stays open; a completed thread does not hold it", async () => {
    const r = rig();
    const { t, g1 } = await opened(r);
    r.fake.threads.push({ taskId: t.id, liveStatus: "working" });
    r.mkPick(g1.id);
    await r.poll();
    expect(r.fake.tasks.find((x) => x.id === t.id)!.status).not.toBe("done");
    expect(labels(r, t)).toEqual([]);
    const r2 = rig();
    const o2 = await opened(r2);
    r2.fake.threads.push({ taskId: o2.t.id, liveStatus: "completed" });
    r2.mkPick(o2.g1.id);
    await r2.poll();
    expect(r2.fake.tasks.find((x) => x.id === o2.t.id)!.status).toBe("done");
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

  it("moves future picks with a working or starting thread to in_progress with minimal tracked state", async () => {
    for (const liveStatus of ["working", "starting"] as const) {
      const r = rig({ getThread: async () => ({ archivedAt: null, deletedAt: null }) });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus });
      expect(r.mkPick(g1.id, `p-${liveStatus}`, "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("in_progress");
      const entry = trackedOf(r, t.id);
      expect(entry).toEqual({ v: 1, task_id: t.id, decision_id: g1.id, pick_id: `p-${liveStatus}` });
    }
  });

  it("closes immediately to done when no work remains (no threads, all completed, or all archived even with stale working)", async () => {
    // No attached threads
    {
      const r = rig();
      const { t, g1 } = await opened(r);
      expect(r.mkPick(g1.id, "p-empty", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("done");
      expect(trackedOf(r, t.id)).toBeNull();
    }
    // All completed
    {
      const r = rig({ getThread: async () => ({ archivedAt: null, deletedAt: null }) });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "completed" });
      expect(r.mkPick(g1.id, "p-done", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("done");
      expect(trackedOf(r, t.id)).toBeNull();
    }
    // All archived via thread lookup, even when listTaskThreads reports stale working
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

  it("does not equate idle or failed with completion; closes tracked card on final completion", async () => {
    const r = rig({ getThread: async () => ({ archivedAt: null, deletedAt: null }) });
    const { t, g1 } = await opened(r);
    r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
    expect(r.mkPick(g1.id, "p1", "a")).toMatchObject({ ok: true });
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");

    // Ordinary idle after a turn can precede more work
    r.fake.threads[0]!.liveStatus = "idle";
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");
    expect(trackedOf(r, t.id)).not.toBeNull();

    // Ordinary failure after a turn can precede retry/more work
    r.fake.threads[0]!.liveStatus = "failed";
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");
    expect(trackedOf(r, t.id)).not.toBeNull();

    // Resumes working, then reaches final completion
    r.fake.threads[0]!.liveStatus = "working";
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");

    r.fake.threads[0]!.liveStatus = "completed";
    await r.poll();
    expect(statusOf(r, t.id)).toBe("done");
    expect(trackedOf(r, t.id)).toBeNull();
  });

  it("recovers tracked cards when all attached threads are archived (missed archive event, even with stale liveStatus)", async () => {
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
      await r.poll();
      expect(statusOf(r, t.id)).toBe("done");
      expect(trackedOf(r, t.id)).toBeNull();
    }

    // Live thread.archived path via queue.drainWriter()
    let archived = false;
    const r = rig({ getThread: async () => ({ archivedAt: archived ? 1733900000000 : null, deletedAt: null }) });
    const { t, g1 } = await opened(r);
    r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
    expect(r.mkPick(g1.id, "p-drain", "a")).toMatchObject({ ok: true });
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");
    archived = true;
    await r.q.drainWriter();
    expect(statusOf(r, t.id)).toBe("done");
    expect(trackedOf(r, t.id)).toBeNull();
  });

  it("preserves explicit keep_open at top level and on the picked option", async () => {
    // Top-level keep_open: stays open with no threads, and stays in_progress after working thread completes
    {
      const r = rig();
      const { t, g1 } = await opened(r, { ask: { keep_open: true } });
      expect(r.mkPick(g1.id, "p-top-empty", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("todo");
      expect(trackedOf(r, t.id)).toBeNull();
    }
    {
      const r = rig({ getThread: async () => ({ archivedAt: null, deletedAt: null }) });
      const { t, g1 } = await opened(r, { ask: { keep_open: true } });
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.mkPick(g1.id, "p-top-work", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("in_progress");
      expect(trackedOf(r, t.id)).toBeNull();
      r.fake.threads[0]!.liveStatus = "completed";
      await r.poll();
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

  it("preserves multiple-thread and handoff continuity until all attached threads complete or archive", async () => {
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
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");

    // thr_b goes idle briefly: must not close
    r.fake.threads[1]!.liveStatus = "idle";
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");

    // thr_b completes while thr_a is archived: all attached threads finished -> close
    r.fake.threads[1]!.liveStatus = "completed";
    await r.poll();
    expect(statusOf(r, t.id)).toBe("done");
    expect(trackedOf(r, t.id)).toBeNull();
  });

  it("drops tracked state on generation supersession and guards against reopening during awaited operations", async () => {
    // Supersession via bring-back while tracked
    {
      const r = rig({ getThread: async () => ({ archivedAt: null, deletedAt: null }) });
      const { t, g1 } = await opened(r);
      r.fake.threads.push({ taskId: t.id, threadId: "thr_a", liveStatus: "working" });
      expect(r.mkPick(g1.id, "p-g1", "a")).toMatchObject({ ok: true });
      await r.poll();
      expect(statusOf(r, t.id)).toBe("in_progress");
      expect(trackedOf(r, t.id)?.decision_id).toBe(g1.id);

      expect(r.dele.bringBack(t.id, g1.id, "thr_a", {}, undefined, "unknown")).toMatchObject({ ok: true });
      r.fake.threads[0]!.liveStatus = "completed";
      await r.poll();
      expect(statusOf(r, t.id)).not.toBe("done");
      expect(trackedOf(r, t.id)).toBeNull();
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
      const r0 = r;
      r0.db.prepare("INSERT OR REPLACE INTO settings_kv(key, value) VALUES (?, ?)").run(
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

    // Transient failure records backoff
    archived = true;
    failGetThread = true;
    await r.poll();
    expect(statusOf(r, t.id)).toBe("in_progress");
    const backedOff = trackedOf(r, t.id);
    expect(backedOff?.attempt).toBe(1);
    expect(backedOff?.last_error).toContain("thread lookup unavailable");

    // Restart over the same SQLite DB; recover once backoff elapses
    r.restart();
    failGetThread = false;
    await r.poll(); // still inside backoff window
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
});
