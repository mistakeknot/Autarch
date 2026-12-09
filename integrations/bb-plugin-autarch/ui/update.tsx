import { useCallback, useState } from "react";
import { ActionButton } from "./buttons.js";
import { QUALIFICATION_REF_ERROR, validQualificationRef } from "../updateprov.js";

export type UpdateInfoView = {
  status: { installed: string; latest: string; count: number; subjects: string[]; checked_at: string } | null;
  result: { sha: string; ok: boolean; finished_at: string; message: string } | null;
  /** The stored request without its reference: only whether one was given. */
  request: { sha: string; clicked_at: string; has_qualification_ref?: boolean } | null;
  available: boolean;
  pending: boolean;
  /** Server time (ISO); ages are measured against it. */
  now: string;
  interval_ms: number;
  /** The runner holds its lock: it is checking or installing right now. */
  busy: boolean;
  log_path: string;
  unit: string;
};

/** A request this many check intervals old with no result for it looks stuck. */
export const STUCK_AFTER_INTERVALS = 2;

/** How long the on-demand trigger should take to start the runner; past this with no result yet,
 * the periodic check (the slow fallback) is the one still covering the request. */
export const TRIGGER_GRACE_MS = 60_000;

/** How often the panel re-reads the update state: slowly at rest, quickly while a request is out so Installing and the age show. */
export const UPDATE_POLL_IDLE_MS = 300_000;
export const UPDATE_POLL_PENDING_MS = 15_000;
export const updatePollMs = (info: UpdateInfoView | null) => (info?.pending ? UPDATE_POLL_PENDING_MS : UPDATE_POLL_IDLE_MS);

const age = (ms: number) => {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return `${h} h ${min % 60} min ago`;
};
const span = (ms: number) => {
  const min = Math.round(ms / 60_000);
  return min >= 1 && min * 60_000 === ms ? `${min} minute${min === 1 ? "" : "s"}` : `${Math.round(ms / 1000)} seconds`;
};
const utc = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

export type PendingNote = { kind: "installing" | "waiting" | "stuck"; text: string };

/** What to say about a request the runner has not finished: installing now, just triggered, due by
 * a fallback time, or stuck. The trigger starts the runner right away; the periodic check only
 * matters as a backstop if that trigger did not fire. */
export function pendingNote(info: UpdateInfoView): PendingNote {
  if (info.busy) return { kind: "installing", text: "Installing… the runner is working on this now. This page updates when it finishes." };
  const at = info.request ? Date.parse(info.request.clicked_at) : NaN;
  const now = Date.parse(info.now);
  if (Number.isNaN(at) || Number.isNaN(now)) {
    return { kind: "waiting", text: `Requested. It should start within moments; otherwise the periodic check every ${span(info.interval_ms)} will catch it.` };
  }
  const old = now - at;
  if (old > STUCK_AFTER_INTERVALS * info.interval_ms) {
    return { kind: "stuck", text: `Requested ${age(old)} and the runner has not reported a result. It looks stuck. Look in ${info.log_path} and run: systemctl --user status ${info.unit}` };
  }
  if (old < TRIGGER_GRACE_MS) {
    return { kind: "waiting", text: `Requested ${age(old)}. It should start within moments.` };
  }
  return { kind: "waiting", text: `Requested ${age(old)}. It has not started yet; the periodic check every ${span(info.interval_ms)} will still catch it, so it should start by ${utc(at + info.interval_ms)}.` };
}

const short = (sha: string) => sha.slice(0, 7);

/**
 * Next to Settings: "Update available (N commits)" opens the commit list and a button that records a
 * request for the latest commit. Home runs nothing; a runner outside the plugin does the install.
 * Nothing renders when there is no update, no waiting request and no result worth showing.
 */
/** The menu's summary line, or null when there is nothing to show (the caller then leaves out the row). */
export function updateLabel(info: UpdateInfoView | null): { label: string; state: "pending" | "failed" | "available" } | null {
  if (!info || !info.status) return null;
  const { status, result } = info;
  const failed = result !== null && !result.ok && result.sha === status.latest;
  if (info.pending) return { label: `${info.busy ? "Installing update" : "Update requested"} (${short(info.request?.sha ?? status.latest)})${info.busy ? "…" : ""}`, state: "pending" };
  if (failed) return { label: "Update failed", state: "failed" };
  if (info.available) return { label: `Update available (${status.count} commit${status.count === 1 ? "" : "s"})`, state: "available" };
  return null;
}

function PendingText({ note }: { note: PendingNote }) {
  return (
    <p className={`mt-2 ${note.kind === "stuck" ? "font-medium text-[var(--destructive-text,var(--destructive))]" : "text-muted-foreground"}`} data-update-pending data-update-pending-kind={note.kind}>
      {note.text}
    </p>
  );
}

// A single-line field deletes or rewrites line breaks while text is inserted, before onChange runs, so the value it then reports
// can be a different, valid reference (pasting "REF\n" reports "REF"). A reference never contains a line break, so the complete
// text that would result is invalid; the insertion is refused whole and nothing the browser altered is ever read.
const LINE_BREAK = /[\r\n]/;
const REF_REFUSED = "That text has a line break, so it was not added. Paste the reference on one line.";

export function UpdateMenu({ info, onRequest, error }: { info: UpdateInfoView | null; onRequest: (sha: string, ref?: string) => void; error?: string | null }) {
  // The typed reference belongs to one target commit. It is dropped on submit (so a failed request never shows it again) and
  // whenever the target changes (so it can never ride along on a newer commit). `refused` marks a refused insertion: the field
  // may still hold earlier text, which must not be submitted until the person edits the field.
  const target = info?.status?.latest ?? "";
  const [entry, setEntry] = useState({ target, value: "", refused: false });
  if (entry.target !== target) setEntry({ target, value: "", refused: false });
  const ref = entry.target === target ? entry.value : "";
  const refused = entry.target === target && entry.refused;
  const refuse = useCallback((text: string | null | undefined, e: { preventDefault(): void }) => {
    // An event that carries no text (an empty paste, Backspace with the caret at zero) changes nothing, so it says nothing
    // about the refusal either way; a real edit reaches onChange, which clears it.
    if (text == null || text === "") return;
    if (!LINE_BREAK.test(text)) {
      // Inserting text without a line break is the person trying again. Text identical to the selection leaves the value
      // unchanged, so onChange never fires; the refusal has to clear here or it would outlive the retry.
      setEntry((c) => (c.refused ? { ...c, refused: false } : c));
      return;
    }
    e.preventDefault();
    setEntry((c) => (c.refused ? c : { ...c, refused: true }));
  }, []);
  // beforeinput is the one place that sees every insertion (paste, drop, menu paste) before the browser edits the value.
  const watchInput = useCallback((el: HTMLInputElement | null) => {
    if (el === null) return undefined;
    const on = (e: Event) => { const i = e as InputEvent; refuse(i.data ?? i.dataTransfer?.getData("text/plain"), i); };
    el.addEventListener("beforeinput", on);
    return () => el.removeEventListener("beforeinput", on);
  }, [refuse]);
  const head = updateLabel(info);
  if (!info || !info.status || head === null) return null;
  const { status, result } = info;
  const failed = head.state === "failed";
  const label = head.label;
  const refBad = refused || (ref !== "" && !validQualificationRef(ref));
  return (
    <details data-update-menu data-update-state={head.state}>
      <summary className="cursor-pointer text-sm font-medium" data-update-label>{label}</summary>
      <div className="mt-1 max-w-xl rounded-lg border border-border bg-card p-3 text-xs shadow">
        <p>{`Installed ${short(status.installed)}, latest ${short(status.latest)}, checked ${status.checked_at}.`}</p>
        {status.subjects.length > 0 ? (
          <ul className="mt-2 max-h-48 list-disc overflow-auto pl-4" data-update-commits>
            {status.subjects.map((s, n) => <li key={n}>{s}</li>)}
          </ul>
        ) : null}
        {result !== null ? <p className="mt-2" data-update-result data-ok={result.ok ? "true" : "false"}>{`Last update ${short(result.sha)} ${result.ok ? "succeeded" : "failed"} at ${result.finished_at}: ${result.message}`}</p> : null}
        {error ? <p role="alert" className="mt-2 font-medium text-[var(--destructive-text,var(--destructive))]" data-update-error>{error}</p> : null}
        {info.pending ? (
          <>
            <PendingText note={pendingNote(info)} />
            {info.request?.has_qualification_ref ? <p className="mt-1 text-muted-foreground" data-update-ref-present>A qualification reference was included with this request.</p> : null}
          </>
        ) : info.available ? (
          <div className="mt-2">
            <label className="mb-2 block">
              <span className="text-muted-foreground">Migration qualification reference (optional)</span>
              <input
                type="text"
                value={ref}
                autoComplete="off"
                spellCheck={false}
                ref={watchInput}
                onPaste={(e) => refuse(e.clipboardData.getData("text/plain"), e)}
                onChange={(e) => setEntry({ target, value: e.target.value, refused: false })}
                aria-invalid={refBad}
                className="mt-1 block w-full rounded border border-input bg-transparent px-2 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-update-ref
              />
            </label>
            {refBad ? <p role="alert" className="mb-2 font-medium text-[var(--destructive-text,var(--destructive))]" data-update-ref-error>{refused ? REF_REFUSED : QUALIFICATION_REF_ERROR}</p> : null}
            <ActionButton tone="recommended" disabled={refBad} onClick={() => { onRequest(status.latest, ref === "" ? undefined : ref); setEntry({ target, value: "", refused: false }); }} data-update-request>{`${failed ? "Retry update to" : "Request update to"} ${short(status.latest)}`}</ActionButton>
            <p className="mt-1 text-muted-foreground">The runner checks this commit is on main, backs up the data, installs, and rolls back if it fails.</p>
          </div>
        ) : null}
      </div>
    </details>
  );
}
