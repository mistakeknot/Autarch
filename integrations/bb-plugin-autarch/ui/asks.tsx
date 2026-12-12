// The Asks view: what is stalled, what mk must decide, the runbook, and what is merely waiting.

import { SecretSection } from "./secret.js";
import type { SecretMetadata } from "../secret.js";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { ActionButton, RecommendedMark, buttonClass } from "./buttons.js";
import { openTarget } from "./cujgelopen.js";
import { cardOptionSelection, type CardPreselect } from "./cardlink.js";
import type { CujgelLink } from "../cujgel.js";
import { CONFIRM_LABEL, ConfirmTap } from "./confirmtap.js";
import { CardConversation } from "./conversation.js";
import { clickStarted, paintDone } from "./clicktiming.js";
import { splitCommands, type CommandRole } from "./commandtext.js";
import { CommandBlock } from "./copy.js";
import { glance, GlanceBlock } from "./glance.js";
import { GH_REF_SRC, refNodes, URL_SRC } from "./links.js";
import { DocLink } from "./docreader.js";
import { HoldEndLine } from "./holdendline.js";
import type { HoldEnd } from "../holdend.js";
import type { Question } from "../model.js";
import type { RelayClaim } from "../store.js";
import { freeOwnWordsId } from "../ownwords.js";
import { MultiPick } from "./multipick.js";
import { UnreadableCard, unreadableLabel } from "./unreadable.js";
import { neighborAfterRemoval } from "./nextcard.js";
import { OtherBox, otherHelpText, type OtherImage, type OtherOutcome } from "./other.js";
import { EvidenceBlock } from "./evidence.js";
import type { Evidence } from "../evidence.js";
import type { MergeGroup } from "../group.js";
import { orderedGroups } from "./mergegroups.js";

/** What a pick hands back to the card: not ok means the card stays open and shows the error. */
export type PickOutcome = { ok: boolean; error?: string };
export type OnPick = (decisionId: string, optionId: string, revision: string, reason?: string, images?: OtherImage[], answers?: Record<string, string>) => void | Promise<PickOutcome | void>;

/** Turns a send into an outcome the card can show: a thrown error or a non-ok result is a failure. */
export async function pickOutcome(send: Promise<{ ok?: boolean; status?: number; error?: string }>): Promise<PickOutcome> {
  try {
    const r = await send;
    if (r?.ok === true) return { ok: true };
    return { ok: false, error: r?.error ?? (r?.status === 409 ? "this ask changed; reread and pick again" : `pick failed${r?.status ? ` (${r.status})` : ""}`) };
  } catch (e) {
    return { ok: false, error: `pick not sent: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** The asks without one card: what the screen shows the moment its pick went through, before the refetch confirms it. */
export function withoutPicked(a: AsksData | null, decisionId: string): AsksData | null {
  return a ? { ...a, owed: a.owed.filter((o) => o.id !== decisionId) } : a;
}

/** The asks with one card set aside for later (on) or moved back (off), as the screen shows it before the refetch confirms. */
export function withLater(a: AsksData | null, taskId: string, on: boolean, at: string = new Date().toISOString()): AsksData | null {
  return a ? { ...a, owed: a.owed.map((o) => (o.task_id === taskId ? { ...o, later: on ? { at, by: "mk" } : null } : o)) } : a;
}

/** Turns a Later / Move back send into an outcome: a thrown error or a not-ok result is a failure. */
export async function laterOutcome(send: Promise<unknown>): Promise<PickOutcome> {
  try {
    const r = (await send) as { ok?: boolean; status?: number; error?: string } | null;
    if (r?.ok === true) return { ok: true };
    return { ok: false, error: r?.error ?? `failed${r?.status ? ` (${r.status})` : ""}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Runs a Later / Move back tap and reports its failure, if any, through `setError`; a handler that returns nothing is taken as done. */
export async function runLater(onLater: OnLater, taskId: string, on: boolean, setError: (error: string | null) => void): Promise<void> {
  setError(null);
  let result: unknown;
  try {
    result = await onLater(taskId, on);
  } catch (e) {
    setError(e instanceof Error ? e.message : String(e));
    return;
  }
  const r = result as { ok?: boolean; error?: string } | null | undefined;
  if (r && typeof r === "object" && r.ok === false) setError(r.error ?? "failed");
}

/** The short inline error under a Later or Move back tap that did not go through. */
export function LaterFailure({ error }: { error: string | null }) {
  if (error === null) return null;
  return <p role="alert" className="mt-2 w-full text-xs font-medium text-[var(--destructive-text,var(--destructive))]" data-later-failure>{`The card did not move: ${error}. Try again.`}</p>;
}

export type ApprovalSpec = { kind: string; target: string; identity: string; ttl?: number };
export type Option = { id: string; label: string; kind: string; reversible?: boolean; instruction?: string; approval?: ApprovalSpec; on_pick?: import("../onpick").OnPick };
type PickPresentation = { target: import("../picktarget").TargetEvidence; cross_project: boolean };
export function PickTargetPresentation({ option, evidence }: { option: Option; evidence?: PickPresentation }) {
  if (!option.on_pick) return null;
  const subject = option.on_pick.subject;
  return <div data-pick-target className="mt-2 text-xs">
    <p>{evidence ? `${evidence.cross_project ? "Cross-project: " : ""}${evidence.target.title} — ${evidence.target.project_name} (${evidence.target.thread_id})` : "Target evidence unavailable"}</p>
    <p>{subject.kind === "none" ? "No artifact. The fourth check means we verify the filed revision when this choice acts on a versioned artifact. If the choice acts on no artifact, there is no revision to compare, so we record ‘not applicable’. That is different from not knowing the revision. An unknown or unreadable revision still stops automatic handling." : `${subject.repo}#${subject.number} at ${subject.head}`}</p>
    <p>Filed relay text (declaration only; automatic handling is not active):</p>
    <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">{option.kind === "instruction" ? option.instruction : option.on_pick.notification}</pre>
  </div>;
}
export type ApprovalRecord = { approval_id: string; decision_id: string; kind: string; target: string; identity: string; minted_at: string; expires_at: string };
export type OwedAsk = {
  cujgel?: CujgelLink;
  secret?: SecretMetadata | null;
  secret_unavailable?: boolean;
  id: string;
  project: string;
  thread: string;
  /** The asking thread's title when bb knows one; the card shows it in place of the id. */
  thread_title?: string | null;
  subject: string;
  /** The tasks key (PROJ-24); absent or null for an ask with no card. */
  key?: string | null;
  asker: string;
  filed_at: string;
  revision: string;
  mentions?: number;
  /** The tasks card behind this ask, when it is a card: the conversation reads its comments. */
  task_id?: string | null;
  /** Set while the vizier holds the card: shown greyed under "On hold", with no pick buttons. */
  held?: { reason: string; by: string; at: string; end?: HoldEnd | null } | null;
  /** Set while mk has set the card aside for later: it stays open and unruled, in the Later group, outside the Waiting count. */
  later?: { at: string; by: string } | null;
  ask: { question: string; claim?: RelayClaim; recommendation?: string; options: Option[]; questions?: Question[]; evidence?: Evidence[]; group?: MergeGroup };
  pick_targets?: Record<string, PickPresentation>;
  /** The stored ask could not be read: `ask` is then empty, and the card is shown marked with nothing to answer. */
  unreadable?: boolean;
};
export type Lane = { id: string; subject: string; thread: string; owner: string | null; detail: string; updated_at: string; label?: string };
export type RunbookGroup = { thread: string; items: { id: string; subject: string; question: string; steps: string[]; filed_at: string }[] };
export type Obl = { id: string; decision_id?: string; kind?: string; recipient?: string; last_error?: string | null; state?: string };
export type Delegation = { settings: { vizierThreadId?: string; projects?: string[]; dailyCap?: number }; suspended: boolean };
export type AsksData = {
  pick_actions?: import("../pickquery.js").PickActionSummary[];
  owed: OwedAsk[];
  runbook: RunbookGroup[];
  lane: Lane[];
  asks: Lane[];
  /** Cards filed but not yet delivered to Decide: listed read-only under Stalled as "Not delivered yet: <subject>". */
  notDelivered?: { id: string; subject: string; reason: string; thread: string }[];
  undeliverable: Obl[];
  failures: Obl[];
  uncertain: Obl[];
  delegation: Delegation;
  approvals?: ApprovalRecord[];
  machineOwners: Record<string, string>;
};

function pickDeliveryLabel(status: string): string {
  switch (status) {
    case "already relayed": return "Delivery confirmed";
    case "delivery uncertain": return "Delivery uncertain";
    case "pending": return "Delivery pending";
    case "manual handling required": return "Manual handling required";
    default: return status;
  }
}

function pickHistoryConflictLabel(reason?: import("../pickquery.js").PickActionUnavailableReason) {
  switch (reason) {
    case "identity-conflict": return "Saved records disagree about which decision this pick belongs to.";
    case "declaration-conflict": return "The saved pick details disagree with the original choice.";
    case "relay-evidence-conflict": return "Saved delivery records disagree for this pick.";
    default: return null;
  }
}

export function PickActionStatus({ status: s }: { status: import("../pickquery.js").PickActionSummary }) {
  return <div data-pick-action={s.decision_id} className="rounded border border-border p-3 text-sm [overflow-wrap:anywhere]">
    {s.target ? <p className="font-medium">{s.target}</p> : null}
    <p>{pickHistoryConflictLabel(s.unavailable_reason) ?? pickDeliveryLabel(s.status)}</p>
    {s.observation_only ? <p>Citadel only observed this pick.</p> : null}
    {s.ordinary_continuation ? <p>The requesting thread can continue with your decision.</p> : null}
    {s.first_failure ? <p>The first attempt to save the ruling failed.</p> : null}
    {s.deadline && s.deadline_outcome === "expired" ? <p>The time allowed for automatic checks ran out.</p> : null}
  </div>;
}

export type ViewItem = { id: string; title: string; detail?: string; thread?: string; /** Read-only item: a file path in its text stays plain text, with no read or open button. */ readOnly?: boolean; /** Set on an undeliverable wake: the Dismiss button's target. */ dismiss?: { decision_id: string; obligation_id: string } };
// operator-action items come first and stay first: Decide, Runbook, then Stalled, then Waiting.
export type Section = { key: "stalled" | "decide" | "runbook" | "waiting"; title: string; items: ViewItem[] };

export function buildAsksView(d: AsksData): Section[] {
  const stalled: ViewItem[] = [
    ...d.undeliverable.map((o) => ({
      id: `undeliverable:${o.id}`,
      title: `Undeliverable ${o.kind ?? "wake"} to ${o.recipient ?? "?"}`,
      detail: o.last_error ?? undefined,
      ...(o.decision_id ? { dismiss: { decision_id: o.decision_id, obligation_id: o.id } } : {}),
    })),
    ...d.uncertain.map((o) => ({ id: `uncertain:${o.id}`, title: `Uncertain ${o.kind ?? "wake"} to ${o.recipient ?? "?"}` })),
    ...d.failures.map((o) => ({ id: `failure:${o.id}`, title: `Ruling file failed for ${o.decision_id ?? o.id}`, detail: o.last_error ?? undefined })),
    ...d.asks.map((a) => ({ id: a.id, title: `${a.label ?? "stalled"}: ${a.subject}`, detail: a.detail, thread: a.thread })),
    // Read-only: no dismiss and no action. The card moves to Decide by itself once it is delivered.
    ...(d.notDelivered ?? []).map((n) => ({ id: n.id, title: `Not delivered yet: ${n.subject}`, detail: n.reason, readOnly: true, ...(n.thread ? { thread: n.thread } : {}) })),
  ];
  const sections: Section[] = [
    { key: "decide", title: "Decide", items: d.owed.map((o) => ({ id: o.id, title: o.subject, thread: o.thread })) },
    { key: "runbook", title: "Runbook", items: d.runbook.flatMap((g) => g.items.map((i) => ({ id: i.id, title: i.subject, detail: i.question, thread: g.thread }))) },
    { key: "stalled", title: "Stalled", items: stalled },
    { key: "waiting", title: "Waiting", items: d.lane.map((l) => ({ id: l.id, title: l.subject, detail: `${l.detail} (owner ${l.owner})`, thread: l.thread })) },
  ];
  return sections.filter((s) => s.items.length > 0);
}

/** How long a recorded approval lasts, said before mk picks. ttl 0 or absent means the 24 h default. */
export function approvalExpiry(ttl: number | undefined): string {
  const s = ttl && ttl > 0 ? ttl : 86_400;
  const text = s > 86_400 && s % 86_400 === 0 ? `${s / 86_400} d` : s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`;
  return `expires ${text} after you pick`;
}

/** "3 h", "4 d": how long an ask has waited. Unknown or future times read as "now". */
export function ageText(filedAt: string, nowMs: number): string {
  const ms = nowMs - Date.parse(filedAt);
  if (!(ms > 0)) return "now";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} d`;
}

/** An ask that has waited this long is probably settled elsewhere or superseded: Home marks it so mk can clear it. */
export const OLD_ASK_MS = 3 * 86_400_000;

/** An ask is old once it has waited more than three days; an unparseable or future time is not old. */
export function isOldAsk(filedAt: string, nowMs: number): boolean {
  return nowMs - Date.parse(filedAt) > OLD_ASK_MS;
}

/** The ask shown in full: the selected one while it is still owed, else the first. */
export function currentAsk<T extends { id: string }>(owed: T[], selected: string | null): T | undefined {
  return owed.find((o) => o.id === selected) ?? owed[0];
}

// Absolute paths and sha256 digests in an ask's text: shown as code, selectable in one click, and allowed to break
// anywhere so a long path never pushes the card wider than its panel. URLs and owner/repo#N are links (new tab).
const REF = new RegExp(`(${URL_SRC}|(?<![\\w/]|@[\\w.-]+:)\\/(?:[\\w.@+-]{1,255}\\/){1,64}[\\w@+-]{1,255}(?:\\.[\\w@+-]{1,255}){0,32}|\\b[0-9a-f]{64}\\b|${GH_REF_SRC})`, "g");

const ROLE_LABEL: Record<CommandRole, string> = { check: "Before it (dry run / check)", step: "Earlier step", final: "Final command", undo: "Undo (only if needed)" };

/** A card's question: prose as paragraphs, each command as a copyable block. The last one is the one to run. */
/** A question longer than this scrolls inside its own box, so eight thousand characters do not push the options off screen. */
export const LONG_QUESTION = 1500;
const LONG_BOX = "max-h-[28rem] overflow-y-auto rounded border border-border p-2";

export function QuestionText({ text }: { text: string }) {
  const parts = splitCommands(text);
  const scroll = text.length > LONG_QUESTION ? ` ${LONG_BOX}` : "";
  const mark = scroll === "" ? {} : { "data-long": "true" };
  if (!parts.some((p) => p.type === "command"))
    return <p className={`mt-2 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]${scroll}`} {...mark}><RefText text={text} /></p>;
  const several = parts.filter((p) => p.type === "command").length > 1;
  return (
    <div className={`mt-2 space-y-3${scroll}`} data-question {...mark}>
      {parts.map((p, i) =>
        p.type === "prose" ? (
          <p key={i} className="m-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]"><RefText text={p.text} /></p>
        ) : (
          <CommandBlock key={i} label={several ? ROLE_LABEL[p.role] : "Command"} command={p.text} primary={p.role === "final"} showFlags={p.role === "final"} />
        ),
      )}
    </div>
  );
}

const SHA_ONLY = /^[0-9a-f]{64}$/;
/** A digest belongs to a path only when it sits this close to it, in the text between them. */
const PAIR_GAP = 40;

/**
 * Pairs each sha256 with a path. Candidates are the path just before it and the path just after it (nothing else
 * referenced between), each within PAIR_GAP characters and not across a blank line. A candidate on the same line wins
 * over one on another line; otherwise the one before wins. So "a.md sha1; b.md sha2" and
 * "a.md\nsha256: sha1\nb.md\nsha256: sha2" give each document its own digest, "a.md\n\nsha2  b.md" gives b.md the
 * digest, and a digest with no such neighbour is used for none: no check is better than a check against the wrong
 * document.
 */
export function pairDigests(parts: readonly string[]): Map<number, string> {
  const out = new Map<number, string>();
  const isPath = (i: number) => i >= 0 && i < parts.length && i % 2 === 1 && parts[i].startsWith("/");
  const usable = (path: number, between: string) => isPath(path) && !out.has(path) && between.length <= PAIR_GAP && !/\n\s*\n/.test(between);
  parts.forEach((p, i) => {
    if (i % 2 !== 1 || !SHA_ONLY.test(p)) return;
    const before = usable(i - 2, parts[i - 1] ?? "") ? i - 2 : -1;
    const after = usable(i + 2, parts[i + 1] ?? "") ? i + 2 : -1;
    const sameLine = (between: string) => !between.includes("\n");
    const pick = before >= 0 && (after < 0 || sameLine(parts[i - 1]) || !sameLine(parts[i + 1])) ? before : after;
    if (pick >= 0) out.set(pick, p);
  });
  return out;
}

/** `docLinks` false leaves a path as plain text: no read or open button beside it (the phone's read-only lists). */
export function RefText({ text, docLinks = true }: { text: string; docLinks?: boolean }) {
  const parts = text.split(REF);
  const digests = pairDigests(parts);
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 0) return part;
        const link = refNodes(part, String(i));
        if (link !== null) return <Fragment key={i}>{link}</Fragment>;
        return (
          <Fragment key={i}>
            <code className={`select-all rounded bg-muted px-1 font-mono text-xs ${SHA_ONLY.test(part) ? "inline-block max-w-full overflow-x-auto whitespace-nowrap align-bottom" : "[overflow-wrap:anywhere]"}`} data-ref>
              {part}
            </code>
            {docLinks && part.startsWith("/") ? <DocLink path={part} sha256={digests.get(i)} /> : null}
          </Fragment>
        );
      })}
    </>
  );
}

/** Wording only: an irreversible option whose label says it throws something away or turns something down. */
const DESTRUCTIVE = /\b(abort|cancel|delete|discard|reject|drop|revert|wipe|destroy|remove|decline)\b/i;
export function isDestructiveOption(o: { label: string; reversible?: boolean }): boolean {
  return o.reversible !== true && DESTRUCTIVE.test(o.label);
}

export const UNBOUND_EXPLANATION = "This card's project is not bound to a Citadel project, so Citadel cannot record a ruling here. Bind the project, or use Ask / note to talk to the owner.";

/** Which asks can take a note from the Other box: the callback gets the decision id and mk's trimmed text. */
export type OnNote = (decisionId: string, text: string, images?: OtherImage[]) => Promise<OtherOutcome | void> | void;

/** Sets a card aside (on) or moves it back (off), by its task id. A thrown error or not-ok result is shown by the caller. */
export type OnLater = (taskId: string, on: boolean) => void | Promise<unknown>;

/** What a card calls its asking thread: the title when there is one, else the id. */
export const threadName = (a: { thread: string; thread_title?: string | null }): string => a.thread_title?.trim() || a.thread;

export function CujgelOpen({ link, pluginId }: { link: CujgelLink; pluginId?: string | null }) {
  const target = openTarget(link, pluginId);
  return <span className="mt-2 flex flex-wrap items-center gap-2" data-cujgel-open={target.status}>
    {target.status === "available"
      ? <a className={buttonClass("quiet")} href={target.href}>Open comparison in Cujgel</a>
      : <><ActionButton tone="quiet" disabled>Open comparison in Cujgel</ActionButton><span className="text-xs text-muted-foreground">Cujgel is not available yet; answer here.</span></>}
  </span>;
}

export function AskCard(props: { ask: OwedAsk; onPick: OnPick; onOpen: (thread: string) => void; nowMs?: number; onNote?: OnNote; onLater?: OnLater; unbound?: boolean; preselectedOption?: string }) {
  return props.ask.unreadable ? <UnreadableCard id={props.ask.id} cardKey={props.ask.key} /> : <ReadableAskCard {...props} />;
}

function ClaimNotice({ expiresAt }: { expiresAt: string }) {
  const expiry = Date.parse(expiresAt);
  const [visible, setVisible] = useState(() => expiry > Date.now());
  useEffect(() => {
    const timer = setTimeout(() => setVisible(false), Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [expiry]);
  return visible ? <p className="mt-2 text-sm text-muted-foreground">
    Being asked in Claude Code until <time dateTime={expiresAt}>{new Date(expiry).toLocaleTimeString()}</time>. You can still answer here.
  </p> : null;
}

function ReadableAskCard({ ask, onPick, onOpen, nowMs, onNote, onLater, unbound = false, preselectedOption }: { ask: OwedAsk; onPick: OnPick; onOpen: (thread: string) => void; nowMs?: number; onNote?: OnNote; onLater?: OnLater; unbound?: boolean; preselectedOption?: string }) {
  const preselected = cardOptionSelection(unbound ? undefined : preselectedOption, ask).option;
  const suggestionId = useId();
  const suggestionIdentity = JSON.stringify([ask.id, ask.revision, preselected]);
  const [dismissedSuggestion, setDismissedSuggestion] = useState<string | null>(null);
  const suggested = dismissedSuggestion === suggestionIdentity ? null : preselected;
  const secret = ask.secret;
  const allowFreeText = !ask.secret_unavailable && !secret;
  const [failure, setFailure] = useState<string | null>(null);
  const [laterError, setLaterError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const pick = async (optionId: string) => {
    setDismissedSuggestion(suggestionIdentity);
    setFailure(null);
    setPending(optionId);
    try {
      const r = await onPick(ask.id, optionId, ask.revision);
      if (r && r.ok === false) setFailure(r.error ?? "pick failed");
    } finally {
      setPending(null);
    }
  };
  const n = ask.mentions ?? 0;
  const hasRealOther = ask.ask.options.some((o) => o.id === "other");
  const anyInstruction = ask.ask.options.some((o) => o.kind === "instruction" && (o.instruction ?? "").trim() !== "");
  // Link, time and judging criteria stay above the full text; answer effects stay with their buttons.
  const glanceOf = glance(ask);
  return (
    <article className="min-w-0 bg-transparent p-4" data-decision={ask.id}>
      <h3 className="text-sm font-medium [overflow-wrap:anywhere]">
        {ask.key ? <span className="mr-2 select-all rounded bg-muted px-1.5 font-mono text-xs font-semibold" data-task-key>{ask.key}</span> : null}
        <RefText text={ask.subject} />
      </h3>
      <p className="mt-1 text-xs text-muted-foreground">
        {ask.project ? `${ask.project} · ` : ""}
        {nowMs !== undefined ? `waiting ${ageText(ask.filed_at, nowMs)} · ` : ""}
        <button type="button" className="inline-flex min-h-11 items-center underline sm:min-h-0" onClick={() => onOpen(ask.thread)}>{threadName(ask)}</button>
        {n > 0 ? ` - ${`also mentioned in ${n} ${n === 1 ? "thread" : "threads"}`}` : ""}
        {ask.cujgel ? <CujgelOpen link={ask.cujgel} /> : null}
      </p>
      {glanceOf ? <GlanceBlock g={glanceOf} /> : null}
      {ask.ask.claim?.decision_id === ask.id && ask.ask.claim.revision === ask.revision
        ? <ClaimNotice key={ask.ask.claim.expires_at} expiresAt={ask.ask.claim.expires_at} /> : null}
      <QuestionText text={ask.ask.question} />
      {ask.secret_unavailable ? <p className="mt-4 text-xs leading-relaxed text-muted-foreground">Text entry unavailable: could not check this card for a secret request</p> : null}
      {secret ? <SecretSection key={JSON.stringify(secret)} metadata={secret} /> : null}
      <EvidenceBlock items={ask.ask.evidence} />
      {ask.ask.questions && ask.ask.questions.length > 0 ? (
        <MultiPick
          questions={ask.ask.questions}
          disabled={unbound}
          onAnswer={async (answers, note) => {
            setDismissedSuggestion(suggestionIdentity);
            const r = await onPick(ask.id, "answers", ask.revision, note, undefined, answers);
            return r && r.ok === false ? { ok: false, error: r.error ?? "pick failed" } : { ok: true };
          }}
        />
      ) : null}
      {suggested !== null ? <p id={suggestionId} role="status" data-cujgel-suggestion className="mt-3 text-sm text-muted-foreground">Suggested from Cujgel: tap it to answer.</p> : null}
      <ul className="mb-0 mt-3 list-none space-y-2 p-0">
        {ask.ask.options.map((o) => {
          const recommended = ask.ask.recommendation === o.id;
          return (
            <li key={o.id} className="border-b border-border py-3" data-reversible={o.reversible === true ? "true" : "false"}>
              {o.approval ? (
                <p className="mb-1 text-xs" data-approval={o.approval.kind}>
                  {`Records your approval to ${o.approval.kind} ${o.approval.target} at ${o.approval.identity}; ${approvalExpiry(o.approval.ttl)}. This is a record only and does not authorize anything.`}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2 text-sm">
                {unbound ? (
                  <span className="font-medium [overflow-wrap:anywhere]" data-option-label>{o.label}</span>
                ) : (
                  <ConfirmTap needsConfirm={isDestructiveOption(o)} onConfirmed={() => void pick(o.id)} resetKey={preselectedOption === undefined ? `${ask.id}|${ask.revision}` : JSON.stringify([ask.id, ask.revision, preselectedOption])}>
                    {({ armed, onClick, onBlur }) => (
                      <ActionButton tone={isDestructiveOption(o) ? "destructive" : recommended ? "recommended" : "default"} selected={pending === o.id} className={suggested === o.id ? "border-dashed outline outline-1 outline-offset-2 outline-primary" : undefined} data-suggested={suggested === o.id ? "true" : undefined} aria-describedby={suggested === o.id ? suggestionId : undefined} disabled={pending !== null} onClick={onClick} onBlur={onBlur} data-option={o.id} {...(armed ? { "data-confirming": "true", "aria-label": `${CONFIRM_LABEL}: ${o.label}` } : {})}>{armed ? CONFIRM_LABEL : o.label}</ActionButton>
                    )}
                  </ConfirmTap>
                )}
                {recommended ? <RecommendedMark /> : null}
              </div>
              {optionEffect(o, threadName(ask), true) !== "" ? <p className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]" data-effect>{optionEffect(o, threadName(ask), true)}</p> : null}
              <PickTargetPresentation option={o} evidence={ask.pick_targets?.[o.id]} />
            </li>
          );
        })}
      </ul>
      {unbound ? <p role="note" className="mt-2 text-xs font-medium" data-unbound-note>{UNBOUND_EXPLANATION}</p> : null}
      {anyInstruction && !unbound ? (
        <p className="mt-2 text-xs text-muted-foreground">{`Each "Tells ${threadName(ask)}" line shows the whole instruction that is sent.`}</p>
      ) : null}
      {onLater && ask.task_id ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <ActionButton tone="quiet" className="sm:!min-h-11" onClick={() => void runLater(onLater, ask.task_id!, true, setLaterError)} data-later-set={ask.id}>Later</ActionButton>
        </div>
      ) : null}
      <LaterFailure error={laterError} />
      {failure !== null ? <p role="alert" className="mt-2 text-xs font-medium text-[var(--destructive-text,var(--destructive))]" data-pick-failure>{`Your pick did not go through: ${failure}. The ask is still open; try again.`}</p> : null}
      {onNote && allowFreeText && !secret ? (
        <OtherBox
          onNote={(t, im) => onNote(ask.id, t, im)}
          onAnswer={unbound ? undefined : async (t, im) => {
            setDismissedSuggestion(suggestionIdentity);
            // An ask with its own option named "other" keeps it as a normal option; mk's words are recorded under their own id.
            const r = await onPick(ask.id, hasRealOther ? freeOwnWordsId(ask.ask.options) : "other", ask.revision, t, im);
            if (r && r.ok === false) return { ok: false, error: r.error ?? "pick failed" };
            return { ok: true };
          }}
          answerDisabledReason={unbound ? "Not available: this project is not bound." : undefined}
          showHelp={false}
        />
      ) : null}
      <HowThisWorks later={!!onLater && !!ask.task_id} note={onNote && allowFreeText && !secret ? otherHelpText(!unbound) : null} />
      <CardConversation taskId={ask.task_id} />
    </article>
  );
}

export const LATER_HELP = "Later sets this card aside: it stays open, moves below the others and drops out of Waiting on you.";

/** The card's standing help (Later, Ask / note), folded into one disclosure so it does not repeat open on every card. */
function HowThisWorks({ later, note }: { later: boolean; note: string | null }) {
  if (!later && note === null) return null;
  return (
    <details className="mt-2 text-xs text-muted-foreground" data-how>
      <summary className="flex min-h-11 cursor-pointer items-center sm:min-h-0">How this works</summary>
      {later ? <p className="mt-1" data-later-help>{LATER_HELP}</p> : null}
      {note !== null ? <p className="mt-1" data-other-help>{note}</p> : null}
    </details>
  );
}

/** One plain sentence on a card under an option: what picking it does. Empty when there is nothing to add. */
export function optionEffect(o: { kind: string; instruction?: string; reversible?: boolean }, thread: string, full = false): string {
  const text = (o.instruction ?? "").replace(/\s+/g, " ").trim();
  // The default kind says nothing mk needs to know before picking, so it gets no line.
  if (o.kind === "needs-context") return "";
  if (o.kind === "instruction" && text !== "") {
    const first = text.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? text;
    if (full) return `Tells ${thread}: ${text}`;
    const summary = first.length > 140 ? `${first.slice(0, 139).trimEnd()}…` : first;
    return `Tells ${thread}: ${summary}`;
  }
  // A ruling-only pick still wakes the asking thread with the ruling, so no line claims it sends nothing. An option
  // with no instruction text has nothing to preview.
  return "";
}

/** The Decide queue: a short row per ask on the left, the selected ask in full on the right (below when narrow). */
export function DecideQueue({ owed, onPick, onOpen, nowMs, onNote, onLater, onView, preselect, initialSelectedCard = null }: { owed: OwedAsk[]; onPick: OnPick; onOpen: (thread: string) => void; nowMs: number; onNote?: OnNote; onLater?: OnLater; onView?: (decisionId: string | null) => void; preselect?: CardPreselect; initialSelectedCard?: string | null }) {
  owed = orderedGroups(owed);
  const [selected, setSelected] = useState(initialSelectedCard);
  // When the card on screen leaves the list (answered, set aside), show the one that was below it, else the one above
  // (bead mk-c0mka). `seen` is the list and card as of the last render, so the position is that of the list as it was; cards
  // that came or went since do not move it. Adjusted during render, so the new card paints in the same frame as the old one goes.
  const ids = owed.map((o) => o.id);
  const [seen, setSeen] = useState<{ ids: string[]; shown: string | null }>({ ids, shown: null });
  const left = seen.shown !== null && !ids.includes(seen.shown);
  const heir = left ? neighborAfterRemoval(seen.ids, seen.shown!, ids) : selected;
  const current = currentAsk(owed, heir);
  const viewingId = current?.id ?? null;
  if (heir !== selected) setSelected(heir);
  if (seen.shown !== viewingId || seen.ids.length !== ids.length || seen.ids.some((x, i) => x !== ids[i])) setSeen({ ids, shown: viewingId });
  const cardRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  // When the layout wraps (narrow window or narrow panel) the card sits below the whole list; bring it into view on selection.
  const reveal = () => {
    const list = listRef.current;
    const card = cardRef.current;
    // Stacked means the card starts below the list's end; side by side it does not (any window width).
    if (list && card && card.getBoundingClientRect().top >= list.getBoundingClientRect().bottom - 1) card.scrollIntoView({ block: "start" });
  };
  // Tell the plugin which ask is on screen, so `bb home viewing` can answer "which card is mk looking at".
  const lastShown = useRef<string | null>(null);
  useEffect(() => {
    // An option-target open is passive, including the usual viewing marker.
    if (!preselect) onView?.(viewingId);
    paintDone(!preselect);
    const before = lastShown.current;
    lastShown.current = viewingId;
    // The card on screen left and another took its place: bring the new row (and a stacked card) into view at once, with
    // no animation, since this happens every time mk answers.
    if (before !== null && viewingId !== null && before !== viewingId && !ids.includes(before)) {
      listRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
      reveal();
    }
  }, [viewingId, preselect === undefined]); // eslint-disable-line react-hooks/exhaustive-deps
  if (current === undefined) return null;
  // The project line says nothing when every ask is from the same project.
  const showProject = new Set(owed.map((o) => o.project ?? "")).size > 1;
  return (
    <div className="flex flex-wrap items-start gap-2 sm:gap-4">
      <ol ref={listRef} className="m-0 min-w-0 shrink-0 grow basis-64 list-none space-y-1 p-0" data-decide-list>
        {owed.map((o) => {
          const old = isOldAsk(o.filed_at, nowMs);
          const rec = o.ask.options.find((x) => x.id === o.ask.recommendation);
          return (
            <li key={o.id}>
              <button
                data-queue-id={o.id} data-merge-group={o.ask.group?.key} data-group-order={o.ask.group?.order}
                type="button"
                aria-current={o.id === current.id ? "true" : undefined}
                className={`min-h-11 w-full rounded border px-2 py-1.5 text-left ${o.id === current.id ? "border-primary bg-muted" : "border-border"}`}
                onClick={() => {
                  if (o.id !== current.id) clickStarted();
                  setSelected(o.id);
                  reveal();
                }}
              >
                {o.ask.group ? <span className="block text-xs text-muted-foreground">{`Linked merges · ${o.ask.group.key} · step ${o.ask.group.order}`}</span> : null}
                <span className="flex min-w-0 items-baseline gap-1.5 text-sm">
                  {o.key && !o.unreadable ? <span className="shrink-0 select-all font-mono text-xs font-semibold" data-task-key>{o.key}</span> : null}
                  <span className="min-w-0 [overflow-wrap:anywhere] max-sm:line-clamp-3 sm:truncate">{o.unreadable ? unreadableLabel(o.key) : o.subject}</span>
                </span>
                {showProject && o.project ? <span className="block truncate text-xs text-muted-foreground" data-ask-project>{o.project}</span> : null}
                <span data-ask-meta className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {ageText(o.filed_at, nowMs)}
                  {old ? <span className="font-medium" data-old-ask>{" · old: still needed?"}</span> : null}
                  {rec ? ` · rec: ${rec.label}` : ""}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
      <div ref={cardRef} className="min-w-0 grow-[3] basis-[28rem] scroll-mt-2 sm:sticky sm:top-0">
        <AskCard key={current.id} ask={current} onPick={onPick} onOpen={onOpen} nowMs={nowMs} preselectedOption={preselect?.key === current.key ? preselect?.option : undefined} {...(onNote ? { onNote } : {})} {...(onLater ? { onLater } : {})} />
      </div>
    </div>
  );
}

/** "expires in 10 h", "expired": an approval's expiry against a clock. An unparseable time is shown as given. */
export function expiryText(expiresAt: string, nowMs: number): string {
  const ms = Date.parse(expiresAt) - nowMs;
  if (Number.isNaN(ms)) return `expires ${expiresAt}`;
  if (ms <= 0) return "expired";
  return `expires in ${ageText(new Date(nowMs - ms).toISOString(), nowMs)}`;
}

/** Without `onRevoke` the list is read-only: no Revoke button is drawn, so none can do nothing. */
export function ApprovalsList({ approvals, onRevoke, nowMs, bare = false }: { approvals: ApprovalRecord[]; onRevoke?: (approvalId: string) => void; nowMs: number; /** Leave out the heading, for a caller that draws its own (the phone's More waiting row). */ bare?: boolean }) {
  return (
    <section data-section="approvals">
      {bare ? null : <h2 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">Recorded approvals</h2>}
      <p className="mb-2 text-xs text-muted-foreground">Records of what you approved. They do not authorize a merge, deploy or release.</p>
      <ul className="space-y-2">
        {approvals.map((a) => (
          <li key={a.approval_id} className="flex flex-wrap items-center gap-x-2 rounded border border-border p-2 text-sm" data-approval-id={a.approval_id}>
            <span className="min-w-0 [overflow-wrap:anywhere]" title={a.expires_at}>{`${a.kind} ${a.target} at ${a.identity}, ${expiryText(a.expires_at, nowMs)}`}</span>
            {onRevoke ? <ConfirmTap needsConfirm onConfirmed={() => onRevoke(a.approval_id)} resetKey={a.approval_id}>
              {({ armed, onClick, onBlur }) => (
                <button type="button" className={`min-h-11 text-xs underline sm:min-h-0${armed ? " font-medium text-[var(--destructive-text,var(--destructive))]" : ""}`} onClick={onClick} onBlur={onBlur} {...(armed ? { "data-confirming": "true" } : {})}>{armed ? CONFIRM_LABEL : "Revoke"}</button>
              )}
            </ConfirmTap> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** One card in the Later section. It owns the error from a Move back that did not go through. */
function LaterEntry({ o, onPick, onOpen, nowMs, onNote, onLater, preselect }: { o: OwedAsk; onPick: OnPick; onOpen: (thread: string) => void; nowMs: number; onNote?: OnNote; onLater?: OnLater; preselect?: CardPreselect }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-2 rounded border border-border px-2 py-0.5 text-sm" data-later={o.id}>
      <span className="flex min-w-0 grow items-baseline gap-1.5">
        {o.key ? <span className="shrink-0 select-all font-mono text-xs font-semibold" data-task-key>{o.key}</span> : null}
        <span className="min-w-0 [overflow-wrap:anywhere]">{o.subject}</span>
      </span>
      {onLater && o.task_id ? <ActionButton className="sm:!min-h-11" onClick={() => void runLater(onLater, o.task_id!, false, setError)} data-later-clear={o.id}>Move back</ActionButton> : null}
      <details className="shrink-0 open:basis-full" open={preselect?.key === o.key ? true : undefined}>
        <summary className="flex min-h-11 cursor-pointer items-center text-xs text-muted-foreground">Open card</summary>
        <div className="mt-1">
          <AskCard ask={o} onPick={onPick} onOpen={onOpen} nowMs={nowMs} preselectedOption={preselect?.key === o.key ? preselect?.option : undefined} {...(onNote ? { onNote } : {})} />
        </div>
      </details>
      <LaterFailure error={error} />
    </li>
  );
}

/** The tasks that have an owed decision card, wherever it shows (Decide, Later or on hold). */
export function owedTasks(data: AsksData): Set<string> {
  return new Set(data.owed.map((o) => o.task_id).filter((t): t is string => typeof t === "string"));
}

export function AsksPanel({ part, data, onPick, onOpen, onRevoke, onDismiss, onNote, onLater, onView, preselect, initialSelectedCard, hideHeld, emptyText, nowMs = Date.now() }: { /** Which part of the panel shows: the decide list alone, or Later alone. Unset shows both, as a card-key link does. */ part?: "decide" | "later"; hideHeld?: boolean; /** What an empty list says, in place of its own words: the project filter uses it when it emptied the list. */ emptyText?: string; data: AsksData; onPick: OnPick; onOpen: (thread: string) => void; onRevoke?: (approvalId: string) => void; onDismiss?: (decisionId: string, obligationId: string) => void; onNote?: OnNote; onLater?: OnLater; onView?: (decisionId: string | null) => void; preselect?: CardPreselect; initialSelectedCard?: string | null; nowMs?: number }) {
  // In the Queue the held cards show under "Blocked on others"; shown here only on a card-key link.
  const held = hideHeld ? [] : data.owed.filter((o) => o.held);
  // Later cards leave the Decide list for their own group below it; a held card stays held even if it was also set aside.
  const later = data.owed.filter((o) => o.later && !o.held);
  const live = data.owed.some((o) => o.held || o.later) ? { ...data, owed: data.owed.filter((o) => !o.held && !o.later) } : data;
  const onlyLater = part === "later";
  const view = onlyLater ? [] : buildAsksView(live);
  const approvals = onlyLater ? [] : data.approvals ?? [];
  const history = onlyLater ? [] : (data.pick_actions ?? [])
    .filter((s) => s.status !== "data unavailable" || pickHistoryConflictLabel(s.unavailable_reason) !== null).slice(0, 20);
  const empty = view.length === 0 && approvals.length === 0 && held.length === 0 && (part === "decide" || later.length === 0);
  if (onlyLater && later.length === 0) return <p className="p-4 text-sm text-muted-foreground">{emptyText ?? "Nothing is set aside."}</p>;
  if (empty && history.length === 0) return <p className="p-4 text-sm text-muted-foreground">{emptyText ?? "Nothing needs you."}</p>;
  return (
    <div className="space-y-3 p-2 sm:space-y-4 sm:p-3">
      {!onlyLater && empty ? <p className="p-4 text-sm text-muted-foreground">{emptyText ?? "Nothing needs you."}</p> : null}
      {view.map((s) => (
        <section key={s.key} data-section={s.key}>
          {!part || s.key !== "decide" ? <h2 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">{`${s.title} (${s.items.length})`}</h2> : null}
          {s.key === "decide" ? (
            <DecideQueue preselect={preselect} initialSelectedCard={initialSelectedCard} owed={live.owed} onPick={onPick} onOpen={onOpen} nowMs={nowMs} {...(onNote ? { onNote } : {})} {...(onLater ? { onLater } : {})} {...(onView ? { onView } : {})} />
          ) : (
            <div className="space-y-3">
              {s.items.map((i) => (
                <div key={i.id} className="rounded border border-border p-3 text-sm [overflow-wrap:anywhere]">
                  <div><RefText text={i.title} docLinks={i.readOnly !== true} /></div>
                  {i.detail ? <div className="text-xs text-muted-foreground"><RefText text={i.detail} docLinks={i.readOnly !== true} /></div> : null}
                  {s.key === "stalled" && i.dismiss && onDismiss ? (
                    <div className="mt-2">
                      <ActionButton onClick={() => onDismiss(i.dismiss!.decision_id, i.dismiss!.obligation_id)} data-dismiss={i.dismiss.obligation_id}>Dismiss</ActionButton>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </section>
      ))}
      {later.length > 0 && part !== "decide" ? (
        <section data-section="later">
          <h2 className="mb-1 text-xs font-semibold uppercase text-muted-foreground">{`Later (${later.length})`}</h2>
          <p className="mb-1 text-xs text-muted-foreground">
            {`Set aside by you. Still open and not ruled; not in Waiting on you.${buildAsksView(live).length === 0 ? " Nothing else needs you now." : ""}`}
          </p>
          <ul className="m-0 list-none space-y-1 p-0">
            {later.map((o) => (
              <LaterEntry key={o.id} o={o} preselect={preselect} onPick={onPick} onOpen={onOpen} nowMs={nowMs} {...(onNote ? { onNote } : {})} {...(onLater ? { onLater } : {})} />
            ))}
          </ul>
        </section>
      ) : null}
      {held.length > 0 ? (
        <section data-section="on-hold">
          <h2 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">{`On hold (${held.length})`}</h2>
          <ul className="m-0 list-none space-y-2 p-0">
            {held.map((o) => (
              <li key={o.id} className="rounded border border-border p-2 text-sm text-muted-foreground opacity-70" data-held={o.id}>
                <span className="flex min-w-0 items-baseline gap-1.5">
                  {o.key ? <span className="shrink-0 select-all font-mono text-xs font-semibold" data-task-key>{o.key}</span> : null}
                  <span className="min-w-0 truncate">{o.subject}</span>
                </span>
                <span className="block text-xs [overflow-wrap:anywhere]" data-hold-reason>{`On hold: ${o.held!.reason}`}</span>
                <HoldEndLine held={o.held!} nowMs={nowMs} />
                {o.cujgel ? <CujgelOpen link={o.cujgel} /> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {approvals.length > 0 ? <ApprovalsList approvals={approvals} {...(onRevoke ? { onRevoke } : {})} nowMs={nowMs} /> : null}
      {history.length > 0 ? <section data-section="pick-history">
        <h2 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">Recent pick history</h2>
        {history.map(s => <PickActionStatus key={s.decision_id} status={s} />)}
      </section> : null}
    </div>
  );
}

type PickReq = { decision_id: string; option_id: string; revision: string; reason?: string; images?: OtherImage[] };
/** A short identity for a set of images, so a retry with the same images keeps its pick id and a changed set does not. */
export const imagesSig = (im?: readonly OtherImage[]): string => (im ?? []).map((i) => `${i.mime}:${i.data_base64.length}:${fnv1a(i.data_base64)}`).join(",");
/** FNV-1a over every character: a changed image changes the key. Not a security hash; the server holds the real identity. */
function fnv1a(s: string): string {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x85ebca6b) >>> 0;
  }
  return `${a.toString(16)}${b.toString(16)}`;
}
type Result = { ok?: boolean; status?: number; error?: string };

/** One pick_id per (decision, option, revision) until the pick resolves, so a retry cannot double-file. */
export class PickController {
  private ids = new Map<string, string>();
  constructor(private mint: () => string) {}

  async send(rpc: (req: PickReq & { pick_id: string }) => Promise<Result>, req: PickReq, reread: () => void): Promise<Result> {
    const key = `${req.decision_id}|${req.option_id}|${req.revision}|${req.reason ?? ""}|${imagesSig(req.images)}`;
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.mint();
      this.ids.set(key, id);
    }
    const r = await rpc({ ...req, pick_id: id }); // a thrown error keeps the id for the retry
    if (r.ok === true) {
      this.ids.delete(key);
    } else if (r.status === 409) {
      this.ids.delete(key);
      reread();
    }
    return r;
  }
}
