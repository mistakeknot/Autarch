import { appendFileSync, chmodSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupEnvs, rig, SHA, type Rig } from "./card-rig.js";
import { TasksClient } from "../tasks.js";
import { Queue } from "../queue.js";
import { parseCard } from "../cards.js";
import { readScriptReceipts, scriptConfirmation } from "../script-receipts.js";
import { archiveView } from "../archive.js";
import { migrate, SchemaTooNewError } from "../migrations.js";

const path = "/opt/handoffs/complete.sh";
const options = [
  { id: "done", label: "Done", kind: "ruling-only" },
  { id: "not-now", label: "Not now", kind: "ruling-only" },
];

function confirmation(r: Rig, ask: Record<string, unknown> = {}, optIn = true, key = "receipt-card") {
  return r.desc({ key, ask: { options, ...ask } }) + [
    "```home-move",
    JSON.stringify({
      schema: "home-move/v1", kind: "script", script: { path, sha256: SHA },
      ...(optIn ? { confirm_receipt: true } : {}),
    }),
    "```", "",
  ].join("\n");
}

// Wire format of report-tell's record_receipt at the producer's reviewed merge.
function pair(at: string, fields: { path?: string; sha256?: string; id?: string; result?: string; bind?: string } = {}) {
  const { path: script = path, sha256 = SHA, id = randomUUID(), result = "ok", bind = "" } = fields;
  return `\nRECEIPT sha256=${sha256} result=${result} len=${script.length} script=${script} END\n` +
    `RECEIPT-META v=1 id=${id} at=${at.replace(".000Z", "Z")} sha256=${sha256} result=${result}${bind} END\n`;
}

function setup(ask: Record<string, unknown> = {}, optIn = true) {
  const r = rig();
  const log = join(r.env.dir, "receipts.log");
  const task = r.card({ key: "receipt-card" });
  r.edit(task, { key: "FIX-1", description: confirmation(r, ask, optIn) });
  const queue = () => new Queue({
    service: r.svc, tasks: new TasksClient(r.fake), receiptLog: log,
  });
  const write = (line: string) => appendFileSync(log, line, { mode: 0o644 });
  const start = async () => {
    const q = queue();
    await q.pollOnce();
    r.advance(1000);
    return q;
  };
  return { r, task, log, queue, write, start };
}

function count(r: Rig, table: string) {
  return r.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).pluck().get();
}

afterEach(cleanupEnvs);
describe("Home receipt reconciliation", () => {
  it("completes the confirming click and leaves other work and authority records alone, through restart", async () => {
    const { r, task, log, write, start, queue } = setup();
    const unrelated = r.card();
    const q = await start();
    const original = r.gens(task.id)[0];
    const other = r.gens(unrelated.id)[0];
    const taskBefore = { ...task };
    write(pair(r.env.now(), { bind: " card=FIX-1 gen=1" }));
    expect(await readScriptReceipts(log)).toMatchObject([{ at: r.env.now(), path, sha256: SHA, binding: { key: "FIX-1", generation: 1 } }]);
    expect(count(r, "script_receipt_confirmations")).toBe(1);
    expect(await q.pollOnce()).toEqual({ changed: true, ok: true });
    expect(r.gens(task.id)[0].resolved_at).toBe(r.env.now());
    expect(r.cardRow(task.id).state).toBe("closed");
    expect(archiveView(r.db, {}).rows).toMatchObject([{
      receipt_confirmed: true, option_id: null, no_pick: true, decided_at: r.env.now(),
    }]);
    expect(r.svc.isOwed(original.id)).toBe(false);
    expect(r.svc.isOwed(other.id)).toBe(true);
    expect(r.gens(unrelated.id)[0]).toEqual(other);
    for (const table of ["picks", "approvals", "obligations", "card_writes"]) expect(count(r, table)).toBe(0);
    expect(task).toEqual(taskBefore);
    r.restart();
    await queue().pollOnce();
    expect(r.cardRow(task.id).state).toBe("closed");
    expect(count(r, "script_receipt_confirmations WHERE receipt_id IS NOT NULL")).toBe(1);
    expect(() => migrate(r.db, { codeVersion: 8 })).toThrow(SchemaTooNewError);
    r.db.prepare("UPDATE cards SET state = 'open' WHERE task_id = ?").run(task.id);
    expect(r.cardRow(task.id).state).toBe("closed");
  });

  it.each([
    ["legacy", (p: string) => p.slice(0, p.indexOf("RECEIPT-META"))],
    ["malformed ID", (p: string) => p.replace(/id=\S+/, "id=bad")],
    ["unknown version", (p: string) => p.replace(" v=1 ", " v=2 ")],
    ["non-adjacent", (p: string) => p.replace("\nRECEIPT-META", "\n\nRECEIPT-META")],
    ["partial append", (p: string) => p.slice(0, -1)],
    ["length mismatch", (p: string) => p.replace(/len=\d+/, "len=1")],
    ["digest mismatch between records", (p: string) => p.replace(SHA, "b".repeat(64))],
    ["result mismatch between records", (p: string) => p.replace("result=ok", "result=failed")],
    ["failed", (p: string) => p.replaceAll("result=ok", "result=failed")],
    ["binding missing generation", (p: string) => p.replace(/ END\n$/, " card=FIX-1 END\n")],
    ["binding missing card", (p: string) => p.replace(/ END\n$/, " gen=1 END\n")],
    ["wrong card", (p: string) => p.replace(/ END\n$/, " card=FIX-2 gen=1 END\n")],
    ["wrong generation", (p: string) => p.replace(/ END\n$/, " card=FIX-1 gen=2 END\n")],
    ["impossible date", (p: string) => p.replace("-09-26T", "-09-31T")],
    ["tied runs", (p: string, at: string) => p + pair(at)],
    ["duplicate ID", (p: string) => p + p],
  ])("leaves %s evidence open", async (_case, mutate) => {
    const { r, task, write, start } = setup();
    const q = await start();
    write(mutate(pair(r.env.now()), r.env.now()));
    await q.pollOnce();
    expect(r.svc.isOwed(r.gens(task.id)[0].id)).toBe(true);
  });

  it.each([
    { path: "/opt/handoffs/other.sh" },
    { sha256: "b".repeat(64) },
    { offset: -1000 },
    { offset: -2000 },
    { offset: 1000 },
  ])("refuses a different artifact or a time outside the current generation window (%j)", async ({ offset, ...fields }) => {
    const { r, task, write, start } = setup();
    const q = await start();
    write(pair(new Date(r.env.clock.t + (offset ?? 0)).toISOString(), fields));
    await q.pollOnce();
    expect(r.svc.isOwed(r.gens(task.id)[0].id)).toBe(true);
  });

  it("requires an explicit binding when more than one pending card matches", async () => {
    const { r, task, write, start } = setup();
    const other = r.card({ key: "receipt-card-2" });
    r.edit(other, { key: "FIX-2", description: confirmation(r, {}, true, "receipt-card-2") });
    const q = await start();
    write(pair(r.env.now()));
    await q.pollOnce();
    expect(r.svc.isOwed(r.gens(task.id)[0].id)).toBe(true);
    expect(r.svc.isOwed(r.gens(other.id)[0].id)).toBe(true);
    r.advance(1000);
    expect(r.mkPick(r.gens(other.id)[0].id, "manual", "done")).toMatchObject({ ok: true });
    await q.pollOnce();
    expect(r.svc.isOwed(r.gens(task.id)[0].id)).toBe(true);
  });

  it("uses an unbound success when the artifact identifies one generation", async () => {
    const { r, task, write, start } = setup();
    const q = await start();
    write(pair(r.env.now()));
    await q.pollOnce();
    expect(r.gens(task.id)[0].resolved_at).toBe(r.env.now());
    r.edit(task, { title: "Edited after completion" });
    await q.pollOnce();
    expect(r.gens(task.id)).toHaveLength(1);
    expect(r.cardRow(task.id).state).toBe("closed");
    expect(count(r, "events WHERE type = 'script-confirmation-edited-after-completion'")).toBe(1);
  });

  it("skips a task edited after the poll's initial listing", async () => {
    const { r, task, write, start } = setup();
    const q = await start();
    write(pair(r.env.now()));
    r.fake.rawOutput.set("getTask", () => {
      r.edit(task, { title: "Edit arrived during receipt validation" });
      return { task };
    });
    await q.pollOnce();
    expect(r.svc.isOwed(r.gens(task.id)[0].id)).toBe(true);
    expect(count(r, "script_receipt_confirmations WHERE receipt_id IS NOT NULL")).toBe(0);
  });

  it("keeps a fresh generation open for an older generation's receipt", async () => {
    const { r, task, write, start } = setup();
    const q = await start();
    write(pair(r.env.now(), { bind: " card=FIX-1 gen=1" }));
    r.advance(1000);
    r.edit(task, { title: "Updated before poll" });
    await q.pollOnce();
    const [g1, g2] = r.gens(task.id);
    expect(g1.resolved_at).toBeNull();
    expect(r.svc.isOwed(g2.id)).toBe(true);
    r.advance(1000);
    write(pair(r.env.now(), { bind: " card=FIX-1 gen=2" }));
    await q.pollOnce();
    expect(r.gens(task.id)[1].resolved_at).toBe(r.env.now());
  });

  it("consumes a receipt only once across competing SQLite connections and a replay", async () => {
    const { r, task, log, write, start } = setup();
    const q = await start();
    const other = r.env.open();
    const q2 = new Queue({ service: other, tasks: new TasksClient(r.fake), receiptLog: log });
    const id = randomUUID();
    write(pair(r.env.now(), { id, bind: " card=FIX-1 gen=1" }));
    try {
      await Promise.all([q.pollOnce(), q2.pollOnce()]);
      expect(r.gens(task.id)[0].resolved_at).toBe(r.env.now());
      expect(count(r, "events WHERE type = 'script-confirmation-completed'")).toBe(1);
      const replayTarget = r.card({ key: "receipt-card-2" });
      r.edit(replayTarget, { key: "FIX-2", description: confirmation(r, {}, true, "receipt-card-2") });
      r.advance(1000);
      await q.pollOnce();
      r.advance(1000);
      // Simulate replacement of the log and a replay of the used ID with new metadata.
      writeFileSync(log, pair(r.env.now(), { id, bind: " card=FIX-2 gen=1" }));
      await q2.pollOnce();
      expect(r.svc.isOwed(r.gens(replayTarget.id)[0].id)).toBe(true);
      expect(count(r, "script_receipt_confirmations WHERE receipt_id IS NOT NULL")).toBe(1);
    } finally {
      other.store.close();
    }
  });

  it("retries after a transaction fails between consumption and closure", async () => {
    const { r, task, write, start, queue } = setup();
    const q = await start();
    write(pair(r.env.now()));
    r.db.exec(`CREATE TEMP TRIGGER fail_completion BEFORE UPDATE OF resolved_at ON decisions
      BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END`);
    expect(await q.pollOnce()).toMatchObject({ ok: false });
    expect(count(r, "script_receipt_confirmations WHERE receipt_id IS NOT NULL")).toBe(0);
    expect(r.svc.isOwed(r.gens(task.id)[0].id)).toBe(true);
    r.restart();
    await queue().pollOnce();
    expect(r.gens(task.id)[0].resolved_at).toBe(r.env.now());
  });

  it("keeps bare legacy moves and instruction-bearing choices manual", async () => {
    for (const [ask, optIn] of [
      [{}, false],
      [{ options: [{ id: "done", label: "Done", kind: "instruction", instruction: "Execute the script", reversible: true }, options[1]] }, true],
    ] as const) {
      const { r, task, write, start } = setup(ask, optIn);
      const q = await start();
      write(pair(r.env.now()));
      await q.pollOnce();
      const g = r.gens(task.id)[0];
      expect(r.svc.isOwed(g.id)).toBe(true);
      expect(r.mkPick(g.id, "human-pick", "not-now")).toMatchObject({ ok: true });
    }
  });

  it("does not read a receipt through a symlink", async () => {
    const { r, task, log, start } = setup();
    const q = await start();
    const source = join(r.env.dir, "another.log");
    writeFileSync(source, pair(r.env.now()), { mode: 0o644 });
    symlinkSync(source, log);
    await q.pollOnce();
    expect(r.svc.isOwed(r.gens(task.id)[0].id)).toBe(true);
  });

  it("refuses symlinked directories and logs writable by other accounts", async () => {
    const { r, log, write, start } = setup();
    await start();
    write(pair(r.env.now()));
    chmodSync(log, 0o664);
    expect(await readScriptReceipts(log)).toEqual([]);
    chmodSync(log, 0o644);
    const dir = join(r.env.dir, "real");
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "receipts.log"), pair(r.env.now()), { mode: 0o644 });
    const link = join(r.env.dir, "linked");
    symlinkSync(dir, link);
    expect(await readScriptReceipts(join(link, "receipts.log"))).toEqual([]);
  });

  it.each([
    ["top-level keep_open: true", { keep_open: true }],
    ["top-level keep_open: false", { keep_open: false }],
    ["done option keep_open: true", { options: [{ ...options[0], keep_open: true }, options[1]] }],
    ["not-now option keep_open: true", { options: [options[0], { ...options[1], keep_open: true }] }],
  ])("confirms eligible script receipts with explicit %s while preserving normal validation", async (_label, ask) => {
    const { r, task, write, start } = setup(ask);
    const q = await start();
    const taskBefore = { ...task };
    expect(count(r, "script_receipt_confirmations")).toBe(1);

    // Normal validation still rejects mismatched/failed receipts
    write(pair(r.env.now(), { sha256: "b".repeat(64), bind: " card=FIX-1 gen=1" }));
    write(pair(r.env.now(), { result: "failed", bind: " card=FIX-1 gen=2" }));
    await q.pollOnce();
    expect(r.svc.isOwed(r.gens(task.id)[0].id)).toBe(true);

    // A valid bound success completes the confirmation and leaves Tasks untouched
    write(pair(r.env.now(), { bind: " card=FIX-1 gen=1" }));
    expect(await q.pollOnce()).toEqual({ changed: true, ok: true });
    expect(r.gens(task.id)[0].resolved_at).toBe(r.env.now());
    expect(r.cardRow(task.id).state).toBe("closed");
    expect(archiveView(r.db, {}).rows).toMatchObject([{
      receipt_confirmed: true, option_id: null, no_pick: true, decided_at: r.env.now(),
    }]);
    for (const table of ["picks", "approvals", "obligations", "card_writes"]) expect(count(r, table)).toBe(0);
    expect(task).toEqual(taskBefore);
  });

  it("rejects malformed keep_open and non-plain option shapes for script receipt confirmation", async () => {
    // Non-boolean top-level keep_open fails card parsing and direct scriptConfirmation check
    {
      const { r, task, write, start } = setup({ keep_open: "yes" });
      const q = await start();
      expect(r.gens(task.id)).toHaveLength(0);
      expect(r.cardRow(task.id).state).toBe("display");
      expect(count(r, "script_receipt_confirmations")).toBe(0);
      write(pair(r.env.now(), { bind: " card=FIX-1 gen=1" }));
      await q.pollOnce();
      expect(count(r, "script_receipt_confirmations")).toBe(0);

      const valid = parseCard(confirmation(r, {}));
      expect(scriptConfirmation({ ...valid, ask: { ...valid.ask, keep_open: "yes" } })).toBeNull();
    }

    // Disallowed option fields or non-boolean option keep_open stay manual (not receipt-eligible)
    const badOptionSets: Record<string, unknown>[][] = [
      [{ ...options[0], keep_open: null }, options[1]!],
      [{ ...options[0], reversible: true }, options[1]!],
      [{ ...options[0], reversible: false }, options[1]!],
      [{ ...options[0], keep_open: true, reversible: true }, options[1]!],
      [{ ...options[0], approval: { kind: "merge", target: "o/r#1", identity: "abc" } }, options[1]!],
    ];
    for (const badOptions of badOptionSets) {
      const { r, task, write, start } = setup({ options: badOptions });
      const q = await start();
      expect(r.gens(task.id)).toHaveLength(1);
      expect(count(r, "script_receipt_confirmations")).toBe(0);
      write(pair(r.env.now(), { bind: " card=FIX-1 gen=1" }));
      await q.pollOnce();
      expect(r.svc.isOwed(r.gens(task.id)[0].id)).toBe(true);
    }
  });
});
