// The blocks panel (plan 1.4): open card generations across all tasks projects, then the legacy group.
// The server sorts and pins (queueview.ts); this file only renders, and owns the refresh policy.
import { AskCard, type OnNote, type OnPick, type OwedAsk, type RunbookGroup } from "./asks.js";
import { startPoll } from "./poll.js";
import { HoldEndLine } from "./holdendline.js";
import type { HoldEnd } from "../holdend.js";
import { useState } from "react";
import { copyText } from "./copy.js";
import { RootRunSection, type RootRunPanelView } from "./rootrun.js";
import { UnreadableCard } from "./unreadable.js";

export type QueueRowView = {
  cujgel?: OwedAsk["cujgel"];
  secret?: OwedAsk["secret"];
  secret_unavailable?: boolean;
  pick_targets?: OwedAsk["pick_targets"];
  id: string;
  decision_id: string | null;
  task_id: string;
  card_key: string | null;
  tasks_project_id?: string | null;
  binding_state: "suggested" | "confirmed" | "rejected" | null;
  project: string | null;
  title: string;
  refs: { ref: string; counted: boolean }[];
  blocks_count: number;
  created_at: string;
  thread: string | null;
  thread_title?: string | null;
  pinned: boolean;
  ask: OwedAsk["ask"] | null;
  revision: string | null;
  mentions: number;
  display_reason: string | null;
  display_only: boolean;
  overrides_generation: number | null;
  changed_after_ruling: boolean;
  root: { state: string | null; reason: string | null };
  held?: { reason: string; by: string; at: string; end?: HoldEnd | null } | null;
  /** The stored ask could not be read: the row is shown marked, with nothing to answer. */
  unreadable?: boolean;
};
export type LegacyView = {
  count: number;
  owed: { id: string; project: string; thread: string; subject: string; filed_at: string; revision: string; mentions: number; ask: OwedAsk["ask"] }[];
  runbook: RunbookGroup[];
  machine: { lane: { id: string; subject: string; thread: string; owner: string | null; detail: string }[]; asks: { id: string; subject: string; thread: string; detail: string; label?: string }[] };
};
export type BindingView = { tasks_project_id: string; home_project: string; state: "suggested" | "confirmed" | "rejected"; suggested_at: string | null; confirmed_at: string | null };
export type UnboundView = { tasks_project_id: string; cards: number; targets: string[] };
export type QueueView = {
  rows: QueueRowView[];
  legacy: LegacyView;
  bindings: BindingView[];
  unbound?: UnboundView[];
  serve_projects?: string[];
  inactive_projects: string[];
  status?: { health: string; last_error: string | null; last_poll_at: string | null; open_cards: number; routing_worst_case_age_ms: number } | null;
};

/** The Queue shows Asks above Blocking: drop from Blocking what Asks already owes, so one ask is never answerable twice. */
export function withoutOwed(q: QueueView, asks: { owed: { id: string; held?: unknown }[] }): QueueView {
  // A held ask is not owed (it is not in "Needs you now"), so Blocking keeps it, under On hold.
  const ids = new Set(asks.owed.filter((o) => !o.held).map((o) => o.id));
  const owed = q.legacy.owed.filter((o) => !ids.has(o.id));
  return {
    ...q,
    rows: q.rows.filter((r) => r.decision_id === null || !ids.has(r.decision_id)),
    legacy: { ...q.legacy, owed, count: q.legacy.count - (q.legacy.owed.length - owed.length) },
  };
}

/** What the Blocked on others tab lists: the rows left after withoutOwed, plus the legacy asks. The tab count is this number. */
export function blocksCount(q: QueueView): number {
  return q.rows.length + q.legacy.count;
}

/** A human age such as "3 d" or "5 min", from an ISO time and a clock. */
export function ageText(createdAt: string, nowMs: number): string {
  const t = Date.parse(createdAt);
  if (Number.isNaN(t)) return "unknown age";
  const s = Math.max(0, Math.floor((nowMs - t) / 1000));
  if (s >= 86_400) return `${Math.floor(s / 86_400)} d`;
  if (s >= 3600) return `${Math.floor(s / 3600)} h`;
  if (s >= 60) return `${Math.floor(s / 60)} min`;
  return `${s} s`;
}

/** A card whose project has no verified root cannot be ruled from Home: it goes to the Unbound projects group. */
export function isUnbound(row: QueueRowView): boolean {
  return row.root.state !== "verified";
}

/** Split the rows into the pinned group ("this thread") and the rest, preserving server order. */
export function groupRows(rows: QueueRowView[]): { pinned: QueueRowView[]; rest: QueueRowView[] } {
  return { pinned: rows.filter((r) => r.pinned), rest: rows.filter((r) => !r.pinned) };
}

type Pick = OnPick;

function RootSection({ root }: { root: QueueRowView["root"] }) {
  if (root.state === null && root.reason === null) return null;
  const ok = root.state === "verified";
  return (
    <p className="mt-1 text-xs" data-root={ok ? "verified" : "unverified"}>
      {ok ? "root run: verified" : `root unverified${root.reason ? `: ${root.reason}` : ""}`}
    </p>
  );
}

/** The optional root-run lookup: views by task id, and a loader. Absent in tests that do not need it. */
export type OnBind = (b: { tasks_project_id: string; state: "confirmed"; home_project: string }) => void;

/** Fail open: a card whose tracker project is not confirmed to a Home project still shows, flagged. */
function BindingFlag({ row, onBind }: { row: QueueRowView; onBind?: OnBind }) {
  if (row.binding_state === "confirmed" || row.binding_state === "rejected") return null;
  const why = row.binding_state === "suggested" ? "project not bound (name match only suggested)" : "project not bound";
  const can = onBind && row.tasks_project_id && row.project;
  return (
    <p className="mt-1 text-xs" role="note" data-binding-flag={row.binding_state ?? "unbound"}>
      {why}
      {can ? (
        <button type="button" className="ml-2 underline" data-bind="true" onClick={() => onBind({ tasks_project_id: row.tasks_project_id!, state: "confirmed", home_project: row.project! })}>
          {`Bind to ${row.project}`}
        </button>
      ) : null}
    </p>
  );
}

export type RootRunHooks = { views: Record<string, RootRunPanelView | { error: string }>; load: (taskId: string) => void };

function RootRunControl({ taskId, hooks }: { taskId: string; hooks: RootRunHooks }) {
  const v = hooks.views[taskId];
  if (v === undefined) return <button type="button" className="mt-1 text-xs underline" data-rootrun-load="true" onClick={() => hooks.load(taskId)}>Check root run</button>;
  if ("error" in v) return <p className="mt-1 text-xs" data-rootrun="error">{`Root run unavailable: ${v.error}`}</p>;
  return <RootRunCopy view={v} />;
}

/** The root-run section with its Copy buttons wired: they were drawn only when a handler was passed, and none was. */
function RootRunCopy({ view }: { view: RootRunPanelView }) {
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  return (
    <>
      <RootRunSection view={view} onCopy={(text) => void copyText(text).then((ok) => setCopied(ok ? "ok" : "failed"))} />
      {copied === null ? null : copied === "ok"
        ? <p role="status" className="mt-1 text-xs text-muted-foreground" data-rootrun-copied>Copied.</p>
        : <p role="alert" className="mt-1 text-xs font-medium text-[var(--destructive-text,var(--destructive))]" data-rootrun-copied="failed">Copy failed: select the command above and copy it.</p>}
    </>
  );
}

export function BlocksRow({ row, nowMs, onPick, onOpen, rootRun, onBind, onNote }: { row: QueueRowView; nowMs: number; onPick: Pick; onOpen: (thread: string) => void; rootRun?: RootRunHooks; onBind?: OnBind; onNote?: OnNote }) {
  const meta = [row.card_key, row.project, row.thread ? `owner ${row.thread_title || row.thread}` : "owner unknown", `age ${ageText(row.created_at, nowMs)}`, `blocks ${row.blocks_count}`].filter((x) => x !== null && x !== "").join(" - ");
  // Meta, refs, markers, the binding flag and the root state: shown on every row, and inside the disclosure on a card row.
  const details = (
    <>
      <p className="text-xs text-muted-foreground">{meta}</p>
      {row.refs.length > 0 ? (
        <p className="text-xs" data-refs="true">
          {row.refs.map((r) => (
            <span key={r.ref} className="mr-2" data-counted={r.counted ? "true" : "false"}>{r.ref}</span>
          ))}
        </p>
      ) : null}
      {row.overrides_generation !== null ? <p className="text-xs font-medium" data-marker="override">{`overrides vizier ruling g${row.overrides_generation}`}</p> : null}
      {row.changed_after_ruling ? <p className="text-xs font-medium" data-marker="changed">changed after ruling</p> : null}
      <BindingFlag row={row} {...(onBind ? { onBind } : {})} />
    </>
  );
  const root = (
    <>
      <RootSection root={row.root} />
      {rootRun ? <RootRunControl taskId={row.task_id} hooks={rootRun} /> : null}
    </>
  );
  const className = `rounded-lg border border-border bg-card p-3${row.held ? " opacity-60" : ""}`;
  if (row.unreadable && row.decision_id !== null) {
    // A held card whose body cannot be read still says why it is on hold and when the hold ends.
    return (
      <div className={`${className} space-y-1 [&>[data-unreadable]]:p-0`} data-row={row.id}>
        <UnreadableCard id={row.decision_id} cardKey={row.card_key} />
        {row.held ? <p className="text-xs [overflow-wrap:anywhere]" data-hold-reason>{`On hold: ${row.held.reason}`}</p> : null}
        {row.held ? <HoldEndLine held={row.held} nowMs={nowMs} as="p" className="text-xs [overflow-wrap:anywhere]" /> : null}
      </div>
    );
  }
  if (!row.display_only && !row.held && row.ask !== null && row.decision_id !== null && row.revision !== null) {
    // One line until opened: mk scans these cards and rarely answers one. The line carries the key, the title and short
    // flags for what needs a look (not bound, overrides, changed); everything else sits behind "Open card".
    const flags = [row.binding_state === "confirmed" || row.binding_state === "rejected" ? null : "not bound", row.overrides_generation !== null ? "overrides" : null, row.changed_after_ruling ? "changed" : null].filter((f): f is string => f !== null);
    return (
      <article className={className} data-row={row.id} data-pinned={row.pinned ? "true" : "false"}>
        <details data-row-card>
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-x-2 text-sm sm:min-h-0" data-row-summary>
            {row.card_key ? <span className="shrink-0 select-all font-mono text-xs font-semibold" data-task-key>{row.card_key}</span> : null}
            <span className="min-w-0 grow truncate font-medium">{row.title}</span>
            {flags.length > 0 ? <span className="shrink-0 text-xs font-medium" data-row-flags>{flags.join(", ")}</span> : null}
            <span className="shrink-0 text-xs text-muted-foreground underline">Open card</span>
          </summary>
          <div className="mt-2">
            {details}
            <AskCard
              ask={{ id: row.decision_id, project: row.project ?? "", thread: row.thread ?? "", thread_title: row.thread_title ?? null, subject: row.title, key: row.card_key, asker: "card", filed_at: row.created_at, revision: row.revision, mentions: row.mentions, task_id: row.task_id, ask: row.ask, pick_targets: row.pick_targets, cujgel: row.cujgel, secret: row.secret, secret_unavailable: row.secret_unavailable }}
              onPick={onPick}
              onOpen={onOpen}
              unbound={isUnbound(row)}
              {...(onNote ? { onNote } : {})}
            />
            {root}
          </div>
        </details>
      </article>
    );
  }
  return (
    <article className={className} data-row={row.id} data-pinned={row.pinned ? "true" : "false"}>
      {details}
      {row.display_only ? (
        <div data-display-only="true">
          <h3 className="text-sm font-medium">{row.title}</h3>
          <p className="text-xs" role="note">{`display only: ${row.display_reason ?? "unknown"}`}</p>
          <p className="text-xs text-muted-foreground">
            {row.card_key ? `Open ${row.card_key} in Tasks to fix it. ` : ""}
            {row.thread ? <button type="button" className="underline" onClick={() => onOpen(row.thread!)}>{row.thread_title || row.thread}</button> : null}
          </p>
          {row.held ? <p className="text-xs" data-hold-reason>{`On hold: ${row.held.reason}`}</p> : null}
          {row.held ? <HoldEndLine held={row.held} nowMs={nowMs} as="p" className="text-xs [overflow-wrap:anywhere]" /> : null}
        </div>
      ) : row.held ? (
        <div data-held="true">
          <h3 className="text-sm font-medium">{row.title}</h3>
          <p className="text-xs" data-hold-reason>{`On hold: ${row.held.reason}`}</p>
          <HoldEndLine held={row.held} nowMs={nowMs} as="p" className="text-xs [overflow-wrap:anywhere]" />
        </div>
      ) : null}
      {root}
    </article>
  );
}

export function LegacyGroup({ legacy, onPick, onOpen }: { legacy: LegacyView; onPick: Pick; onOpen: (thread: string) => void }) {
  if (legacy.count === 0) return null;
  return (
    <section data-section="legacy">
      <h2 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">{`Legacy asks (${legacy.count})`}</h2>
      <div className="divide-y divide-border [&>*]:py-3" data-legacy-entries>
        {legacy.owed.map((o) => (
          <AskCard key={o.id} ask={{ ...o, asker: "legacy" }} onPick={onPick} onOpen={onOpen} />
        ))}
        {legacy.runbook.flatMap((g) =>
          g.items.map((i) => (
            <div key={i.id} className="rounded border border-border p-3 text-sm" data-legacy="steps">
              <div>{i.subject}</div>
              <div className="text-xs text-muted-foreground">{i.question}</div>
              <ol className="mt-1 list-decimal pl-5 text-xs">{i.steps.map((s, n) => <li key={n}>{s}</li>)}</ol>
            </div>
          )),
        )}
        {[...legacy.machine.asks, ...legacy.machine.lane].map((m) => (
          <div key={m.id} className="rounded border border-border p-3 text-sm" data-legacy="machine">
            <div>{`${"label" in m && m.label ? `${m.label}: ` : ""}${m.subject}`}</div>
            {m.detail ? <div className="text-xs text-muted-foreground">{m.detail}</div> : null}
          </div>
        ))}
      </div>
    </section>
  );
}

// The reported pre-Home cards were created through September 30 Pacific time.
const PRE_HOME_END = Date.parse("2026-10-01T00:00:00-07:00");

function isLegacyParseFailure(row: QueueRowView): boolean {
  // A card Home previously opened retains its verified root if it later loses its Request.
  return row.display_only && row.decision_id === null && !row.held && row.root.state === null
    && (row.display_reason === "missing Request line" || row.display_reason === "Request line missing: re-file the ask or restore the Request line")
    && Date.parse(row.created_at) < PRE_HOME_END;
}

export function BlocksPanel({ data, nowMs, thread, onPick, onOpen, rootRun, onBind, onNote }: { data: QueueView; nowMs: number; thread?: string; onPick: Pick; onOpen: (thread: string) => void; rootRun?: RootRunHooks; onBind?: OnBind; onNote?: OnNote }) {
  const legacyParseFailures: QueueRowView[] = [];
  const ordinaryRows: QueueRowView[] = [];
  for (const row of data.rows) {
    (isLegacyParseFailure(row) ? legacyParseFailures : ordinaryRows).push(row);
  }
  const held = ordinaryRows.filter((r) => r.held);
  const unbound = ordinaryRows.filter((r) => !r.held && isUnbound(r));
  const { pinned, rest } = groupRows(ordinaryRows.filter((r) => !r.held && !isUnbound(r)));
  const row = (r: QueueRowView) => <BlocksRow key={r.id} row={r} nowMs={nowMs} onPick={onPick} onOpen={onOpen} {...(rootRun ? { rootRun } : {})} {...(onBind ? { onBind } : {})} {...(onNote ? { onNote } : {})} />;
  if (data.rows.length === 0 && data.legacy.count === 0) return <p className="p-4 text-sm text-muted-foreground">Nothing is blocking.</p>;
  return (
    <div className="space-y-6 p-4" data-panel="blocks">
      {pinned.length > 0 ? (
        <section data-section="this-thread">
          <h2 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">{thread ? "This thread" : "Pinned"}</h2>
          <div className="space-y-3">{pinned.map(row)}</div>
        </section>
      ) : null}
      {rest.length > 0 ? (
        <section data-section="blocking">
          <h2 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">Blocking</h2>
          <div className="space-y-3">{rest.map(row)}</div>
        </section>
      ) : null}
      {unbound.length > 0 ? (
        <section data-section="unbound-projects">
          <h2 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">{`Unbound projects (${unbound.length})`}</h2>
          <p className="mb-2 text-xs text-muted-foreground">These cards belong to a project with no verified root. Citadel shows them but cannot record a ruling on them, so there are no pick buttons. Bind the project, or use Ask / note to talk to the owner.</p>
          <div className="space-y-3">{unbound.map(row)}</div>
        </section>
      ) : null}
      {held.length > 0 ? (
        <section data-section="on-hold">
          <h2 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">{`On hold (${held.length})`}</h2>
          <div className="space-y-3">{held.map(row)}</div>
        </section>
      ) : null}
      {legacyParseFailures.length > 0 ? (
        <details data-section="legacy-parse-failures">
          <summary className="cursor-pointer text-xs font-semibold text-muted-foreground">
            {`Legacy, not a Home ask (${legacyParseFailures.length})`}
          </summary>
          <ul className="mt-2 space-y-1 text-sm">
            {legacyParseFailures.map((r) => (
              <li key={r.id} data-row={r.id}>
                {r.card_key ? <span className="mr-2 select-all font-mono text-xs text-muted-foreground">{r.card_key}</span> : null}
                {r.title}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <LegacyGroup legacy={data.legacy} onPick={onPick} onOpen={onOpen} />
    </div>
  );
}

/**
 * Refresh policy: a refetch on every realtime event and on a fallback interval, so a missed event
 * costs at most one interval. `start` returns the stop function.
 */
export class QueueRefresher {
  constructor(private refetch: () => void, private intervalMs: number) {}
  start(): () => void {
    return startPoll(this.refetch, this.intervalMs);
  }
  onEvent = (): void => this.refetch();
}
