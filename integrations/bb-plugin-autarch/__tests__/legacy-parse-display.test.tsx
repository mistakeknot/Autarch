// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Asks } from "../asks.js";
import { Queue } from "../queue.js";
import { buildQueue } from "../queueview.js";
import { TasksClient } from "../tasks.js";
import { BlocksPanel, blocksCount, type QueueView } from "../ui/blocks.js";
import { ask, makeEnv, OPTIONS } from "./service-helpers.js";
import { FakeTasks } from "./tasks-fake.js";

vi.mock("@get-bb/plugin-sdk/app", () => ({ ThreadChat: () => null }));

it("shows historical missing-Request cards in a quiet disclosure beside current cards and Legacy asks", async () => {
  const env = makeEnv();
  env.clock.t = Date.parse("2026-12-01T12:00:00Z");
  const svc = env.open();
  try {
    const tasks = new FakeTasks();
    const project = tasks.addProject("Autarch");
    const label = tasks.addLabel(project.id, "needs-mk");
    const oldDate = "2026-09-30T23:59:59.999-07:00";
    const launchDate = "2026-10-01T00:00:00.000-07:00";
    const body = (root: string) => [
      "```home-ask",
      JSON.stringify({ schema: "home-ask/v2", project: "Autarch", project_root: root, question: "Which order?", options: OPTIONS }),
      "```",
    ].join("\n");
    const card = (title: string, createdAt: string, description: string, labelled = true) => {
      const task = tasks.addTask(project.id, { title, createdAt, description, labelIds: labelled ? [label.id] : [] });
      tasks.addComment(task.id, { threadId: "thr_owner", createdAt });
      return task;
    };
    const root = env.roots.Autarch!;
    const noRequest = `Fixture prose\n\n${body(root)}`;
    const first = card("September 28 card", "2026-09-28T12:00:00Z", "Historical prose");
    const second = card("September 30 card", oldDate, noRequest);
    card("Unlabelled historical card", oldDate, noRequest, false);
    const recent = card("Current missing Request", launchDate, noRequest);
    const badRequest = card("Older invalid Request", oldDate, `Request: malformed\n\n${body(root)}`);
    const wrongRoot = card("Current unverified root", launchDate, `Request: wrong-root sha256:0123456789abcdef\n\n${body(env.dir)}`);
    const ordinary = card("Ordinary actionable card", launchDate, `Request: ordinary sha256:fedcba9876543210\n\n${body(root)}`);
    const edited = card("Older card filed in Home", oldDate, `Request: edited sha256:1234567890abcdef\n\n${body(root)}`);
    expect(await svc.file(ask(env, { subject: "Task-less pre-card ask" }), {})).toMatchObject({ ok: true });

    const poller = new Queue({ service: svc, tasks: new TasksClient(tasks) });
    expect(await poller.pollOnce()).toMatchObject({ ok: true });
    expect(buildQueue(svc, new Asks(svc)).rows.find((row) => row.task_id === edited.id)).toMatchObject({ display_only: false });
    edited.description = noRequest;
    edited.updatedAt = "2026-12-01T12:00:00Z";
    expect(await poller.pollOnce()).toMatchObject({ ok: true });
    const data = buildQueue(svc, new Asks(svc)) as QueueView;
    expect(blocksCount(data)).toBe(8);

    const panel = document.createElement("div");
    panel.innerHTML = renderToStaticMarkup(
      <BlocksPanel data={data} nowMs={env.clock.t} onPick={vi.fn()} onOpen={vi.fn()} />,
    );
    const group = panel.querySelector<HTMLDetailsElement>('details[data-section="legacy-parse-failures"]')!;
    expect(group).not.toBeNull();
    const summary = group.querySelector("summary")!;
    expect(summary.textContent).toBe("Legacy, not a Home ask (2)");
    expect(group.open).toBe(false);
    summary.click();
    expect(group.open).toBe(true);
    expect(group.querySelectorAll("[data-row]")).toHaveLength(2);
    for (const task of [first, second]) {
      const matchingRows = panel.querySelectorAll(`[data-row="card:${task.id}"]`);
      expect(matchingRows).toHaveLength(1);
      expect(group.contains(matchingRows[0]!)).toBe(true);
      expect(matchingRows[0]!.textContent).toContain(task.key);
      expect(matchingRows[0]!.textContent).toContain(task.title);
    }
    expect(group.textContent).not.toMatch(/missing Request|re-file|restore|in Tasks to fix|edit/i);
    expect(group.querySelector('[role="alert"], [role="note"], [class*="error"], [class*="destructive"], button, a, [data-display-only]')).toBeNull();
    expect(panel.textContent).not.toContain("Unlabelled historical card");

    const displayRow = (id: string) => panel.querySelector(`[data-row="card:${id}"] [data-display-only]`)!;
    expect(displayRow(recent.id).textContent).toContain("Request line missing: re-file the ask or restore the Request line");
    expect(displayRow(edited.id).textContent).toContain("Request line missing: re-file the ask or restore the Request line");
    expect(displayRow(badRequest.id).textContent).toContain("invalid Request line");
    expect(displayRow(wrongRoot.id).textContent).toContain("project_root does not match the root serve resolves for this project");
    expect(panel.querySelector(`[data-row="card-${ordinary.id}-g1"] [data-option="day"]`)).not.toBeNull();
    expect(panel.querySelector('[data-section="legacy"]')?.textContent).toContain("Legacy asks (1)");
    expect(panel.querySelector('[data-section="legacy"]')?.textContent).toContain("task-less pre-card ask");
  } finally {
    svc.store.close();
    env.cleanup();
  }
});
