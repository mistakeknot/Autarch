import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { PickTargetPresentation, AsksPanel } from "../ui/asks";
import type { PickActionSummary } from "../pickquery.js";

const delivered: PickActionSummary = {
  decision_id: "delivered", generation: 1, status: "already relayed",
  observation_only: false, ordinary_continuation: false, target: "Frozen target / Project",
  deadline: "2026-01-01T00:02:00Z", deadline_outcome: "met", first_failure: false,
  readback: "bb home pick-action --pick delivered --json",
};

const mixedHistory = [
  { ...delivered, decision_id: "unavailable", status: "data unavailable", target: null, deadline: null, deadline_outcome: "unknown" },
  delivered,
  { ...delivered, decision_id: "uncertain", status: "delivery uncertain", observation_only: true,
    deadline_outcome: "expired", first_failure: true, readback: "bb home pick-action --pick uncertain --json" },
];

function renderPanel(part?: "decide" | "later") {
  return renderToStaticMarkup(<AsksPanel part={part} nowMs={0} onPick={() => {}} onOpen={() => {}} data={{
    owed: [], runbook: [], lane: [], asks: [], undeliverable: [], failures: [], uncertain: [], machineOwners: {}, delegation: { settings: {}, suspended: false },
    pick_actions: mixedHistory,
  }} />);
}

it("shows immutable cross-project title project and exact relay text", () => {
  const html = renderToStaticMarkup(<PickTargetPresentation option={{ id: "a", label: "Blue", kind: "instruction", instruction: "  Use blue.\nExactly.  ", on_pick: { schema: 1, target_thread: "thr_target", reversible: true, subject: { kind: "none" }, ruling: { bead: null, under: [] } } }} evidence={{ target: { schema: 1, thread_id: "thr_target", title: "Palette", project_id: "target", project_name: "Design", archived: false, deleted: false, observed_at: "2026-01-01T00:00:00Z" }, cross_project: true }} />);
  expect(html).toContain("Palette"); expect(html).toContain("Design"); expect(html).toContain("Cross-project");
  expect(html).toContain("  Use blue.\nExactly.  "); expect(html).toContain("No artifact");
});
it("the combined panel shows delivery evidence without diagnostic rows or agent readback", () => {
  const html = renderPanel();
  expect(html).toContain("Nothing needs you.");
  expect(html).toContain('data-pick-action="delivered"');
  expect(html).toContain("already relayed");
  expect(html).toContain('data-pick-action="uncertain"');
  expect(html).toContain("delivery uncertain");
  expect(html).toContain("Observation only");
  expect(html).toContain("Frozen target / Project");
  expect(html).toContain("2026-01-01T00:02:00Z (met)");
  expect(html).toContain("2026-01-01T00:02:00Z (expired)");
  expect(html).toContain("Ruling file failed");
  expect(html).not.toContain('data-pick-action="unavailable"');
  expect(html).not.toContain("data unavailable");
  expect(html).not.toContain("bb home pick-action");
  expect(html).not.toContain("Read the recovery evidence");
  expect(html).not.toContain("Resend");
});

it.each([["decide", "Nothing needs you."], ["later", "Nothing is set aside."]] as const)(
  "the %s panel keeps its empty state with mixed pick history",
  (part, emptyText) => {
    const html = renderPanel(part);
    expect(html).toContain(emptyText);
    expect(html).not.toContain('data-section="pick-history"');
    expect(html).not.toContain("data-pick-action");
    expect(html).not.toContain("bb home pick-action");
  },
);
