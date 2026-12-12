// Generation-specific observation only. This module never invokes reconciliation or delivery.
import { z } from "zod";
import { readAsk } from "./askbody.js";
import { canonicalOnPick } from "./model.js";
import { createHash } from "node:crypto";
import { ledgerId } from "./ledger.js";
import { isOwnWordsForm } from "./ownwords.js";
import { hasAcceptedPickEvidence, LIVE_DELIVERY_AVAILABLE, PICK_POLICY_VERSION, type PickEvaluation } from "./pickhandler.js";
import { pickFactSheet, pickFactsJson, type PickDelivery, type PickFacts } from "./pickfacts.js";
import type { Store, PickActionRow, PickHandlerControlRow, PickRow } from "./store.js";
import { PickActionQuerySchema, type PickActionQuery, type PickActionUnavailableReason } from "./pickquery.js";
export type { PickActionQuery } from "./pickquery.js";
const object = z.record(z.string(), z.unknown());
const jsonObject = (raw: string) => object.parse(JSON.parse(raw));
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const check = z.object({ result: z.enum(["pass", "fail", "unknown", "not-applicable"]), reasons: z.array(z.string()) });
const observedEvidence = z.object({
  comments: z.object({ result: z.enum(["pass", "fail", "unknown"]), reason: z.string(), observed_at: z.string(), cutoff: z.string().nullable(),
    comments: z.array(z.object({ id: z.string(), created_at: z.string() })), owner_words: z.array(z.object({ id: z.string(), text: z.string() })).optional(), limitations: z.array(z.string()) }).optional(),
  head: z.object({ result: z.enum(["pass", "fail", "unknown", "not-applicable"]), reason: z.string(), observed_at: z.string(), head: z.string().nullable(), state: z.string().nullable() }).nullable().optional(),
});
const evaluationSchema: z.ZodType<PickEvaluation> = z.object({
  policy_version: z.number().int(), decision_id: z.string(), pick_id: z.string(), generation: z.number().nullable(),
  selected_option: z.string(), recommended_option: z.string().nullable(),
  checks: z.object({ recommendation: check, "no-extra-words": check, reversible: check, "subject-head": check }),
  exclusions: z.array(z.object({ code: z.string() })), cell: z.enum(["instruction:none", "instruction:github-pr", "ruling-only:none", "ruling-only:github-pr"]).nullable(),
  outcome: z.enum(["automatic", "fallback"]), activation: z.object({ mode: z.enum(["off", "shadow", "live"]), permitted: z.literal(false), reason: z.string() }),
  evidence_times: z.object({ evaluated_at: z.string(), comments_observed_at: z.string().nullable(), head_observed_at: z.string().nullable(), target_observed_at: z.string().nullable() }),
  limitations: z.array(z.string()),
  evidence: observedEvidence.optional(),
}).passthrough();

export interface PickReadSources {
  store: Store; now: () => string;
  ledger: (decision: string) => PickFacts["ledger"];
  imageCount: (op: string) => number;
  mode: "off" | "shadow";
}
export type PickActionView = ReturnType<typeof readPickAction>;
export function readPickAction(sources: PickReadSources, input: PickActionQuery, onUnavailableReason?: (reason: PickActionUnavailableReason) => void) {
  const query = PickActionQuerySchema.safeParse(input);
  if (!query.success) return { ok: false as const, kind: "invalid-query" as const, status: 400, error: "pick_id, card_key, or decision_id with generation required", ordinary_continuation: false };
  let ordinary = false;
  let view: ReturnType<typeof readSnapshot>;
  try { view = sources.store.db.transaction(() => readSnapshot(sources, query.data, value => { ordinary = value; })).deferred(); }
  catch (error) { view = unavailable(`stored action evidence could not be read: ${error instanceof Error ? error.message : "unknown error"}`, ordinary); }
  if (view.kind === "unavailable") {
    // History needs the classification while CLI and RPC retain their readback payloads.
    const { unavailableReason, ...readback } = view;
    if (unavailableReason) onUnavailableReason?.(unavailableReason);
    return readback;
  }
  return view;
}
function unavailable(error: string, ordinary_continuation = false, unavailableReason?: PickActionUnavailableReason) {
  return { ok: false as const, kind: "unavailable" as const, status: 503, error, ordinary_continuation, unavailableReason };
}
function resolveDecision(store: Store, query: Exclude<PickActionQuery, { pick_id: string }>) {
  const db = store.db;
  let taskId: string;
  if ("card_key" in query) {
    const cards = db.prepare("SELECT task_id FROM cards WHERE card_key = ? LIMIT 2").all(query.card_key) as { task_id: string }[];
    if (cards.length !== 1) return undefined;
    taskId = cards[0]!.task_id;
  } else {
    const original = store.decision(query.decision_id);
    if (original && query.generation !== "latest") return original;
    if (original) {
      if (original.source !== "card" || typeof original.task_id !== "string") return undefined;
      taskId = original.task_id;
    } else {
      // Card decision rows carry a generation suffix. The unsuffixed identity
      // names the card, while a stored decision ID pins an exact numeric lookup.
      if (!query.decision_id.startsWith("card-")) return undefined;
      taskId = query.decision_id.slice("card-".length);
    }
    if (query.generation !== "latest") {
      return db.prepare("SELECT * FROM decisions WHERE task_id = ? AND source = 'card' AND generation = ?")
        .get(taskId, query.generation) as ReturnType<Store["decision"]>;
    }
  }
  // Resolve the generation before looking up its pick, including when it has no pick yet.
  return db.prepare("SELECT * FROM decisions WHERE task_id = ? AND source = 'card' AND generation > 0 ORDER BY generation DESC LIMIT 1")
    .get(taskId) as ReturnType<Store["decision"]>;
}
/** Read IDs recorded at commit. Older signed picks also retain the accepted payload. Labels and notes are ambiguous. */
function recordedAnswers(store: Store, pick: PickRow): Record<string, string> | "unavailable" {
  let raw: string | undefined;
  if (pick.surface === "claude-code") {
    const relay = store.db.prepare("SELECT payload_b64, payload_sha256 FROM relay_picks WHERE decision_id = ? AND pick_id = ?")
      .get(pick.decision_id, pick.pick_id) as { payload_b64: string; payload_sha256: string } | undefined;
    if (!relay) return "unavailable";
    raw = Buffer.from(relay.payload_b64, "base64").toString("utf8");
    if (sha(raw) !== relay.payload_sha256) return "unavailable";
  } else {
    const event = store.db.prepare("SELECT detail_json FROM events WHERE decision_id = ? AND type = 'picked'")
      .get(pick.decision_id) as { detail_json: string } | undefined;
    raw = event?.detail_json;
  }
  if (!raw) return "unavailable";
  try {
    const detail = JSON.parse(raw);
    if (detail?.pick_id !== pick.pick_id || detail.option_id !== pick.option_id) return "unavailable";
    if (pick.surface === "claude-code" && (detail.decision_id !== pick.decision_id || detail.revision !== pick.revision)) return "unavailable";
    const ids = z.record(z.string(), z.string()).safeParse(detail.answers);
    return ids.success ? ids.data : "unavailable";
  } catch { return "unavailable"; }
}

function readSnapshot(s: PickReadSources, query: PickActionQuery, routing: (ordinary: boolean) => void) {
  const { store } = s;
  const db = store.db;
  const originalPick = "pick_id" in query ? store.pickByPickId(query.pick_id) : undefined;
  const d = "pick_id" in query
    ? originalPick && store.decision(originalPick.decision_id)
    : resolveDecision(store, query);
  if (!d || typeof d.id !== "string" || ("generation" in query && query.generation !== "latest" && d.generation !== query.generation)) {
    return unavailable("original pick/generation unavailable");
  }
  const pick = originalPick ?? store.pick(d.id);
  if (!pick) return unavailable("original pick/generation unavailable");
  const action = db.prepare("SELECT * FROM pick_actions WHERE pick_id = ? AND decision_id = ?").get(pick.pick_id, pick.decision_id) as PickActionRow | undefined;
  const work = store.obligationsFor(pick.decision_id);
  // The ordinary wake is inserted in the pick transaction. Its declared operation is evidence of routing,
  // independent of today's mode, labels, closure or latest generation.
  const protectedWork = work.some(o => o.kind === "pick-relay" || o.kind === "pick-receipt");
  const ordinary = work.some(o => o.kind === "wake" && o.op === `wake:${pick.decision_id}:${pick.pick_id}`)
    && !protectedWork && action?.capture_mode !== "live";
  // Use the same conservative proof for explicit failures and thrown read/parse failures.
  routing(ordinary);
  const failed = (error: string, reason?: PickActionUnavailableReason) => unavailable(error, ordinary, reason);
  const ask = typeof d.body_json === "string" ? readAsk(d.body_json, {}, d.source) : null;
  if (!ask) return failed("immutable ask unavailable");
  if (!action) {
    if (protectedWork) return failed("protected routing without captured action", "relay-evidence-conflict");
    if (!ask.options?.some(o => o.on_pick)) {
      const multi = pick.option_id === "answers" && ask.questions?.length && !ask.options?.some(o => o.id === "answers");
      return { ok: true as const, kind: "no-action" as const, ordinary_continuation: true,
        pick_id: pick.pick_id, decision_id: pick.decision_id, generation: d.generation ?? null,
        option_id: pick.option_id, revision: pick.revision, surface: pick.surface, reason: pick.reason,
        ...(multi ? { answers: recordedAnswers(store, pick) } : {}) };
    }
    return failed("participating capture unavailable; collection is not a successful shadow sample", "capture-absent");
  }
  if (action.generation !== d.generation || action.revision !== pick.revision || action.card_fp !== d.card_fp) return failed("immutable identity conflict", "identity-conflict");
  const events = (db.prepare("SELECT seq, at, type, detail_json FROM events WHERE decision_id = ? ORDER BY seq").all(pick.decision_id) as { seq: number; at: string; type: string; detail_json: string }[])
    .map(e => ({ ...e, detail: jsonObject(e.detail_json) }));
  const selected = ask.options?.find(o => o.id === pick.option_id);
  const declaration = selected?.on_pick ?? null;
  if (action.declaration_json !== (declaration ? canonicalOnPick(declaration) : null)
    || (action.declaration_json !== null && sha(action.declaration_json) !== action.declaration_sha256)
    || (action.relay_text !== null && sha(action.relay_text) !== action.relay_sha256)) return failed("immutable declaration/text conflict", "declaration-conflict");
  let evaluation: PickEvaluation | null = null;
  if (action.evaluation_json !== null) {
    evaluation = evaluationSchema.parse(JSON.parse(action.evaluation_json));
    if (evaluation.pick_id !== pick.pick_id || evaluation.decision_id !== pick.decision_id) return failed("evaluation identity conflict", "identity-conflict");
  }
  const initialEvaluation = evaluation;
  let fallbackReason: string | null = null;
  let fallbackEvidenceValid = action.disposition !== "fallback";
  if (action.disposition === "fallback") {
    const fallback = events.filter(e => e.type === "pick-fallback").at(-1);
    const fresh = evaluationSchema.safeParse(fallback?.detail.evaluation);
    const boundFallback = !!fallback
      && fallback.detail.pick_id === action.pick_id && fallback.detail.generation === action.generation
      && fallback.detail.policy_version === action.policy_version
      && typeof fallback.detail.at === "string"
      && Date.parse(fallback.detail.at) >= Date.parse(action.captured_at)
      && Date.parse(fallback.detail.at) <= Date.parse(s.now());
    const freshValid = boundFallback && fresh.success
      && fresh.data.pick_id === action.pick_id && fresh.data.decision_id === action.decision_id
      && fresh.data.generation === action.generation && fresh.data.policy_version === action.policy_version
      && fresh.data.selected_option === pick.option_id
      && (fallback.detail.reason !== "before-send-evaluation" || (fresh.data.outcome === "fallback" && fresh.data.evidence?.comments !== undefined))
      && Date.parse(fresh.data.evidence_times.evaluated_at) >= Date.parse(action.evaluated_at ?? action.captured_at)
      && Date.parse(fresh.data.evidence_times.evaluated_at) <= Date.parse(String(fallback.detail.at));
    // These terminal guards can fire without a full assessment. They release manual
    // judgment only; current attempt evidence below must still prove no send.
    const recordedGuard = boundFallback && fallback.detail.evaluation === null
      && ["evaluation-timeout", "mode-epoch-changed", "generation-invalid", "home-note-fence", "ruling-file-failure"].includes(String(fallback.detail.reason));
    fallbackEvidenceValid = freshValid || recordedGuard;
    fallbackReason = boundFallback && typeof fallback.detail.reason === "string" ? fallback.detail.reason : null;
    // Missing or invalid fresh evidence must never resurrect the initial passing checks.
    evaluation = freshValid && fresh.success ? fresh.data : null;
  }
  const operations = [action.ruling_op, action.relay_op, action.fallback_op, action.receipt_op].map(op => ({ op,
    rows: work.filter(o => op !== null && o.op === op).map(row => ({ row, attempts: store.attempts(row.id).map(a => ({ ...a, queue_event: a.handle ? store.queueEvent(a.handle) ?? null : null })) })),
  }));
  const relay = operations[1]!.rows;
  const attempts = relay.flatMap(r => r.attempts);
  const accepted = relay.flatMap(r => r.attempts.filter(a => hasAcceptedPickEvidence(store, r.row, a)))[0];
  let delivery: PickDelivery = "unknown";
  if (relay.length > 1 || relay.some(r => r.row.kind !== "pick-relay" || r.row.recipient !== action.target_thread)) return failed("relay operation conflict", "relay-evidence-conflict");
  if (accepted) delivery = "confirmed";
  else if (attempts.some(a => a.state === "uncertain" || a.state === "delivered") || relay.some(r => r.row.state === "uncertain" || r.row.state === "done" || r.row.attempt !== r.attempts.length)) delivery = "uncertain";
  else if (attempts.some(a => a.state === "queued") || relay.some(r => r.row.state === "queued")) delivery = "queued";
  else if (attempts.some(a => a.state === "sending") || relay.some(r => r.row.state === "sending")) delivery = "pending";
  else if (relay.length || action.capture_mode !== "live" || action.disposition === "fallback" || action.disposition === "cancelled") delivery = "none-confirmed";
  else if (action.disposition === "pending" || action.disposition === "automatic") delivery = "not-attempted";
  const observation = action.capture_mode !== "live";
  const ordinaryContinuation = fallbackEvidenceValid && (observation || action.disposition === "fallback" || action.disposition === "cancelled") && delivery === "none-confirmed";
  const status = delivery === "confirmed" ? "already relayed" : ["uncertain", "unknown"].includes(delivery) ? "delivery uncertain" : ordinaryContinuation ? "manual handling required" : "pending";
  const words: PickFacts["owner_words"][number][] = pick.reason === null || pick.reason === "" ? [] : [{
    kind: pick.option_id === "other" || isOwnWordsForm(pick.option_id) ? "own-words" : pick.option_id === "answers" ? "answers" : "ordinary-reason", text: pick.reason,
  }];
  const notes = events.filter(e => e.type === "home-note-reserved").map(e => {
    const note = z.object({ note_id: z.string(), body: z.string() }).parse(e.detail);
    const prefix = "mk's note (Home, advisory; plain text):\n";
    const suffix = `\n\nhome-note: ${note.note_id}`;
    const framed = note.body.startsWith(prefix) && note.body.endsWith(suffix);
    const text = framed ? note.body.slice(prefix.length, -suffix.length) : note.body;
    words.push({ kind: "note", id: note.note_id, text });
    return { ...note, text, framing: framed ? "decoded" : "unknown" };
  });
  const comments = new Map<string, string>();
  let head = evaluation?.evidence?.head;
  for (const evidence of [initialEvaluation?.evidence, ...events.filter(e => e.type === "pick-evidence-observed").map(e => e.detail.evidence), evaluation?.evidence]) {
    if (evidence === undefined) continue;
    const ev = observedEvidence.parse(evidence);
    for (const w of ev.comments?.owner_words ?? []) comments.set(w.id, w.text);
    if (ev.head) head = ev.head;
  }
  for (const [id, text] of comments) words.push({ kind: "comment", id, text });
  const ruling = operations[0]!.rows[0]?.row;
  const failure = events.find(e => e.type === "pick-ruling-file-failure");
  const control = db.prepare("SELECT * FROM pick_handler_control WHERE id = 1").get() as PickHandlerControlRow | undefined;
  if (!control) return failed("handler control unavailable");
  const parsedControl = { ...control, enabled_cells: z.array(z.string()).parse(JSON.parse(control.enabled_cells_json)),
    owner_enablement: control.owner_enablement_json === null ? null : jsonObject(control.owner_enablement_json),
    reviewed_scope: control.reviewed_scope_json === null ? null : JSON.parse(control.reviewed_scope_json) as unknown };
  const targetSnapshot = events.find(e => e.type === "on-pick-targets")?.detail;
  const askerProject = targetSnapshot?.asker ? z.object({ project_id: z.string() }).parse(targetSnapshot.asker).project_id : null;
  const imageOp = `wake:${pick.decision_id}:${pick.pick_id}`;
  const images = s.imageCount(imageOp);
  const facts: PickFacts = {
    observation_only: observation, handler_status: status, fallback_reason: fallbackReason,
    initial_evaluation: action.disposition === "fallback" ? initialEvaluation : null,
    card_key: (db.prepare("SELECT card_key FROM cards WHERE task_id = ?").get(action.task_id) as { card_key: string | null } | undefined)?.card_key ?? null,
    card_title: null, question: ask.question, pick_id: pick.pick_id, decision_id: pick.decision_id, generation: action.generation,
    selected_option: pick.option_id, recommended_option: ask.recommendation || null, declaration, evaluation,
    target: action.target_thread === null || action.target_title === null || action.target_project_id === null || action.target_project_name === null ? null : { thread_id: action.target_thread, title: action.target_title, project_id: action.target_project_id, project_name: action.target_project_name },
    asker_project_id: askerProject, head: declaration?.subject.kind === "github-pr" ? { filed: declaration.subject.head, current: head?.head ?? null, state: head?.state ?? null } : null,
    ruling_id: ledgerId(pick.pick_id), ledger: s.ledger(pick.decision_id),
    ruling_file: { state: ruling?.state === "done" ? "written" : ruling?.attempt ? "failed" : ruling?.state === "pending" ? "pending" : "unknown", first_failure_at: failure?.at ?? null, failed_before: !!failure || (ruling?.attempt ?? 0) > 0 },
    deadline: { at: action.evaluation_deadline_at, outcome: action.evaluated_at && Date.parse(action.evaluated_at) < Date.parse(action.evaluation_deadline_at) ? "met" : Date.parse(s.now()) >= Date.parse(action.evaluation_deadline_at) ? "expired" : "pending" },
    delivery, host_message_id: accepted?.evidence ?? null, owner_words: words, images: images > 0 ? { count: images, op: imageOp } : null,
  };
  return { ok: true as const, kind: "action" as const, facts: pickFactsJson(facts), text: pickFactSheet(facts).text,
    snapshot: action, pick, ask, notes, target_evidence: targetSnapshot ?? null,
    blocks: db.prepare("SELECT ref FROM decision_blocks WHERE decision_id = ? ORDER BY ref").all(action.blocks_decision_id),
    observation_only: observation, ordinary_continuation: ordinaryContinuation, handler_status: status,
    current_control: parsedControl, configured_mode: s.mode, live_delivery_available: LIVE_DELIVERY_AVAILABLE,
    policy_version: PICK_POLICY_VERSION, live_unavailable_reason: "mk-6re1k and live enablement prerequisites remain outstanding",
    operations, events, event_history_complete: true, host_history_complete: false,
    image_contract: { op: imageOp, count: images > 0 ? images : null, absence_proves_no_images: false, transport: "ordinary-wake-images" },
    mode_evidence: { capture: { mode: action.capture_mode, epoch: action.capture_epoch }, current: { mode: control.mode, epoch: control.epoch, enabled_cells: parsedControl.enabled_cells },
      send: null, send_evidence: "consult recorded attempts/events; current control is not historical send evidence" },
    ruling_first_failure: { observed: !!failure || (ruling?.attempt ?? 0) > 0, at: failure?.at ?? null },
    optional_metadata_unavailable: ["card_title"],
  };
}

/** Fresh, read-only ordinary-wake evidence for the reminder adapter. Protected rows
 * never become reminder work; their frozen targets remain owned by their handler.
 */
export function readReminderPick(store: Store, pickId: string): import("./followthrough-reminder.js").ReminderPick | null {
  try {
    return store.db.transaction(() => {
      const pick = store.pickByPickId(pickId);
      if (!pick) return null;
      const snapshot = store.pickEvidenceSnapshot(pick.decision_id);
      if (!snapshot || !snapshot.pick || snapshot.pick.pick_id !== pickId) return null;
      const d = snapshot.decision;
      if (d.generation === null) return null;
      const work = store.obligationsFor(d.id);
      const protectedRows = work.some(o => o.kind === "pick-relay" || o.kind === "pick-receipt");
      const wakes = work.filter(o => o.kind === "wake" && o.op === `wake:${d.id}:${pickId}`);
      const wake = wakes.length === 1 ? wakes[0]! : null;
      const attempts = wake ? store.attempts(wake.id) : [];
      const cancelled = attempts.some(a => a.handle && store.queueEvent(a.handle)?.type === "cancelled");
      const confirmed = attempts.some(a => a.state === "delivered" && !!a.evidence && a.evidence !== "sent" && a.evidence !== a.handle
        || a.handle && store.queueEvent(a.handle)?.type === "dispatched");
      const nondelivery = attempts.length > 0 && attempts.every(a => a.state === "not-delivered");
      const latest = snapshot.generations.at(-1);
      const card = d.task_id ? store.db.prepare("SELECT state FROM cards WHERE task_id = ?").get(d.task_id) as { state: string } | undefined : undefined;
      return {
        pickId, generation: d.generation, revision: pick.revision,
        // The option identifier is the immutable selection, without copying script-bearing labels or instructions.
        option: pick.option_id, owner: d.thread,
        eligible: !!wake && !wake.voided_at && !d.withdrawn_at && !d.resolved_at && !d.superseded_by
          && d.revision === pick.revision && (!latest || latest.decision_id === d.id)
          && (!d.task_id || !!card && !["closed", "cancelled", "archived"].includes(card.state)),
        protected: protectedRows, cancelled,
        delivery: confirmed ? "confirmed" as const : nondelivery ? "none-confirmed" as const : "unknown" as const,
      };
    }).deferred();
  } catch { return null; }
}
