import { afterEach, expect, it } from "vitest";
import { readStoredAsk } from "../askbody.js";
import { cleanupEnvs, opened, rig } from "./card-rig.js";

afterEach(cleanupEnvs);

it("retains the exact original, edited and reverted titles across a restart", async () => {
  const r = rig();
  const original = "  Cafe\u0301 — Original  ";
  const edited = "EDITED — Café   with spaces";
  const firstFiledAt = r.env.now();
  const { t, g1 } = await opened(r, { key: "title-history", title: original });

  // The fixture drives the Tasks poller and checks the evidence on disk before readback.
  const filed = r.svc.store.events().find(e => e.type === "filed" && e.decision_id === g1.id);
  expect(JSON.parse(filed!.detail_json)).toMatchObject({ display_title: original });

  r.advance(60_000);
  const editedFiledAt = r.env.now();
  r.edit(t, { title: edited });
  await r.poll();
  r.db.close();
  r.restart();

  r.advance(60_000);
  const revertedFiledAt = r.env.now();
  r.edit(t, { title: original });
  await r.poll();
  const expected = [original, edited, original].map((display_title, i) => ({
    id: `card-${t.id}-g${i + 1}`,
    task_id: t.id,
    generation: i + 1,
    supersedes: i === 0 ? null : `card-${t.id}-g${i}`,
    filed_at: [firstFiledAt, editedFiledAt, revertedFiledAt][i],
    subject: "",
    display_title,
  }));
  expect(r.svc.store.cardTitleHistory(t.id)).toEqual(expected);
  const [first, second, third] = r.gens(t.id);
  expect(first.card_fp).not.toEqual(second.card_fp);
  expect(first.card_fp).toEqual(third.card_fp);

  r.db.close();
  r.restart();
  expect(r.svc.store.cardTitleHistory(t.id)).toEqual(expected);
  r.advance(60_000);
  await r.poll();
  expect(r.svc.store.cardTitleHistory(t.id)).toEqual(expected);
  expect(r.db.prepare("SELECT task_id, registered_at FROM card_requests WHERE request_key = ?").get("title-history"))
    .toEqual({ task_id: t.id, registered_at: firstFiledAt });
});

it("keeps explicit ask subjects separate from display titles", async () => {
  const r = rig();
  const { t } = await opened(r, { key: "explicit", title: "Original title", ask: { subject: "  Explicit SUBJECT  " } });
  r.edit(t, { title: "Edited title" });
  await r.poll();
  expect(r.svc.store.cardTitleHistory(t.id).map(g => [g.subject, g.display_title])).toEqual([
    ["explicit subject", null], ["explicit subject", null],
  ]);
  expect(r.gens(t.id).map(g => readStoredAsk(g.body_json, "card")?.subject)).toEqual([
    "explicit subject", "explicit subject",
  ]);
});

it("keeps legacy history unknown even when the current Tasks title is known", async () => {
  const r = rig();
  const { t, g1 } = await opened(r, { title: "Legacy original" });
  // Reproduce the old event format while keeping all existing generation evidence intact.
  r.db.prepare("UPDATE events SET detail_json = json_remove(detail_json, '$.display_title') WHERE decision_id = ? AND type = 'filed'")
    .run(g1.id);
  r.db.close();
  r.restart();
  await r.poll();
  expect(r.cardRow(t.id).title).toBe("Legacy original");
  const legacy = r.svc.store.cardTitleHistory(t.id);
  expect(legacy).toEqual([expect.objectContaining({ id: g1.id, filed_at: g1.filed_at, subject: "", display_title: null })]);

  r.advance(60_000);
  r.edit(t, { title: "First recorded title" });
  await r.poll();
  expect(r.svc.store.cardTitleHistory(t.id)).toEqual([
    legacy[0], expect.objectContaining({ generation: 2, supersedes: g1.id, display_title: "First recorded title" }),
  ]);
});
