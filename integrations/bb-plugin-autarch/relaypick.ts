// Signed relay picks, step two: what does the signed payload ask for, and is it still true? (bead mk-sla01.16)
//
// The Mac signs one canonical payload. This module trusts nothing in it until the signature has been verified over the
// exact bytes received, then re-checks every claim against live state: the card's current decision, its revision, the
// option on the card, the signing time, and whether the pick id was ever used. It records the pick through the same
// Service.pick path the browser uses, with surface "claude-code", so every reader, wake and Bring back works unchanged.
import { createHash } from "node:crypto";
import { z } from "zod";
import { readStoredAsk } from "./askbody.js";
import { ANSWERS_OPTION_ID, OTHER_OPTION_ID, type Service } from "./service.js";
import { isOwnWordsForm } from "./ownwords.js";
import type { PickRow, RelayClaim, RelayEvidence } from "./store.js";
import { PAYLOAD_MAX_BYTES, RELAY_REASON_MAX, SIGNATURE_MAX_BYTES, verifyRelaySignature, RELAY_IDENTITY, RELAY_NAMESPACE, type VerifyOptions } from "./relaysig.js";

export const SIGNED_AT_MAX_AGE_MS = 10 * 60_000;
export const SIGNED_AT_MAX_SKEW_MS = 60_000;

export type RelayEnvelope = { payload_b64: string; signature_b64: string };
export type RelayOutcome =
  | { ok: true; decision_id: string; option_id: string; pick_id: string; card_key: string; signer_fingerprint: string }
  | { ok: false; status: number; error: string };

export interface RelayDeps {
  svc: Service;
  verify?: VerifyOptions;
  /** Epoch milliseconds; tests move it. */
  now?: () => number;
}

const refuse = (status: number, error: string): RelayOutcome => ({ ok: false, status, error });

/** Strict base64: the standard alphabet, padded, no whitespace. Anything else is refused rather than repaired; a size over the limit is its own refusal. */
type Decoded = { ok: true; bytes: Buffer } | { ok: false; why: "not-base64" | "too-large" };
function decode64(s: unknown, max: number): Decoded {
  if (typeof s !== "string" || s.length === 0) return { ok: false, why: "not-base64" };
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(s)) return { ok: false, why: "not-base64" };
  const b = Buffer.from(s, "base64");
  if (b.length === 0 || b.toString("base64") !== s) return { ok: false, why: "not-base64" };
  return b.length > max ? { ok: false, why: "too-large" } : { ok: true, bytes: b };
}

/** JSON with sorted keys and no whitespace: the one form a signed payload may take. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

/**
 * True when any object in the JSON text repeats a key, or when the text is not well-formed JSON at all (the caller
 * cannot vouch for it). JSON.parse keeps the last duplicate, so a signature could cover a value the reader never sees.
 *
 * Ordinary input: the caller runs it after `JSON.parse` has accepted the text, so the "not well-formed" answer is a
 * defensive fallback. The scanner only moves forward and treats a read past the end of the text as malformed.
 */
export function hasDuplicateKeys(text: string): boolean {
  let i = 0;
  const bad = (): never => { throw new SyntaxError("not JSON"); };
  const ws = () => { while (i < text.length && " \t\n\r".includes(text[i]!)) i++; };
  const str = (): string => {
    if (text[i] !== '"') bad();
    const start = i++;
    while (text[i] !== '"') {
      if (i >= text.length) bad(); // unterminated string
      i += text[i] === "\\" ? 2 : 1;
    }
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (): boolean => {
    ws();
    if (i >= text.length) bad();
    const c = text[i];
    if (c === "{") {
      i++; ws();
      const seen = new Set<string>();
      if (text[i] === "}") { i++; return false; }
      for (;;) {
        ws();
        const k = str(); // consumes at least the two quotes, or throws
        if (seen.has(k)) return true;
        seen.add(k);
        ws();
        if (text[i++] !== ":") bad();
        if (value()) return true;
        ws();
        const sep = text[i++];
        if (sep === "}") return false;
        if (sep !== ",") bad(); // also the end of the text
      }
    }
    if (c === "[") {
      i++; ws();
      if (text[i] === "]") { i++; return false; }
      for (;;) {
        if (value()) return true; // consumes at least one character, or throws
        ws();
        const sep = text[i++];
        if (sep === "]") return false;
        if (sep !== ",") bad(); // also the end of the text
      }
    }
    if (c === '"') { str(); return false; }
    const start = i;
    while (i < text.length && !",]} \t\n\r".includes(text[i]!)) i++;
    if (i === start) bad(); // a stray delimiter where a value belongs
    return false;
  };
  try {
    if (value()) return true;
    ws();
    return i !== text.length; // trailing text after the value
  } catch { return true; }
}

/** The relayed reason limit is the signer's (one source: relaysig.ts). Zod's `max` counts code points, so the schema counts UTF-16 code units itself, as the Mac does. */
export { RELAY_REASON_MAX };
/** Printable text only, as the Mac signer requires: no control character other than tab and line feed, no DEL, no lone surrogate. */
const plainReason = (t: string): boolean => {
  if (!t.isWellFormed()) return false;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a) || c === 0x7f) return false;
  }
  return true;
};
// An answer names a question and an option, as the Mac signer requires; a multi-pick ask has at most eight questions.
const answerId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const MAX_ANSWERS = 8;
const word = (max: number) => z.string().min(1).max(max).regex(/^[\x21-\x7e]+$/);
const PayloadSchema = z.object({
  v: z.literal(1),
  key: word(64),
  decision_id: word(128),
  option_id: word(128),
  revision: word(128),
  pick_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  reason: z.string().refine((t) => t.length <= RELAY_REASON_MAX).refine(plainReason).nullable(),
  answers: z.record(answerId, answerId).refine((o) => Object.keys(o).length <= MAX_ANSWERS).nullable(),
  session_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/),
  host: z.string().min(1).max(255).regex(/^[A-Za-z0-9._-]+$/),
  signed_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
}).strict();
export type RelayPayload = z.infer<typeof PayloadSchema>;

interface CardRow { task_id: string; card_key: string; state: string | null }
type DecisionRefusal = { ok: false; status: number; error: string; closedCandidate?: CardRow };

/** The one open decision of a card key, or why there is not exactly one. */
function openDecision(svc: Service, key: string): { ok: true; card: CardRow; d: Record<string, unknown> } | DecisionRefusal {
  const cards = svc.store.db.prepare("SELECT task_id, card_key, state FROM cards WHERE card_key = ? AND deleted_at IS NULL").all(key) as CardRow[];
  if (cards.length === 0) return { ok: false, status: 404, error: `no card ${JSON.stringify(key)}` };
  if (cards.length > 1) return { ok: false, status: 409, error: `card key ${JSON.stringify(key)} is not unique` };
  const card = cards[0]!;
  // The same refusals the browser pick makes, from the one place that decides them. The pick repeats them inside its transaction.
  const refusal = svc.cardRefusal(card.task_id, true);
  if (refusal) {
    const closed = refusal.status === 409 && (card.state === "closed" || card.state === "ruled");
    return { ok: false, ...refusal, ...(closed ? { closedCandidate: card } : {}) };
  }
  const rows = svc.store.db.prepare(
    `SELECT d.* FROM decisions d WHERE d.source = 'card' AND d.kind = 'decide' AND d.task_id = ? AND d.withdrawn_at IS NULL AND d.resolved_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM decisions r WHERE r.supersedes = d.id)
       AND NOT EXISTS (SELECT 1 FROM picks k WHERE k.decision_id = d.id)`,
  ).all(card.task_id) as Record<string, unknown>[];
  if (rows.length === 0) return { ok: false, status: 409, error: `card ${key} has no open decision`, closedCandidate: card };
  if (rows.length > 1) return { ok: false, status: 409, error: `card ${key} has more than one open decision` };
  return { ok: true, card, d: rows[0]! };
}

export interface RelayCardView {
  key: string;
  decision_id: string;
  revision: string;
  generation: number;
  pick_id: null;
  question: string;
  options: { id: string; label: string }[];
  questions: { id: string; prompt: string; options: { id: string; label: string }[]; recommendation?: string }[];
}

interface RelayCardClosure {
  key: string;
  decision_id: string | null;
  revision: string | null;
  generation: number | null;
  pick_id: string | null;
  channel: "home" | "signed-relay" | "vizier-rule" | "withdrawn" | "superseded" | null;
  closed_at: string | null;
  option_id: string | null;
  option_label: string | null;
  replacement_key: string | null;
}

function pickChannel(pick: PickRow): RelayCardClosure["channel"] {
  if (pick.by === "vizier" && pick.surface === "cli") return "vizier-rule";
  if (pick.by === "mk" && pick.surface === "claude-code") return "signed-relay";
  if (pick.by === "mk" && pick.surface === "home") return "home";
  return null;
}

function recordedOptionLabel(svc: Service, pick: PickRow): string | null {
  // The pick's card write contains the label captured at pick time, including virtual answers.
  const row = svc.store.db.prepare("SELECT payload FROM card_writes WHERE id = ? AND decision_id = ? AND kind = 'comment'")
    .get(`cw-${pick.decision_id}-comment`, pick.decision_id) as { payload: string | null } | undefined;
  if (!row?.payload) return null;
  try {
    const data = JSON.parse(row.payload) as { option_id?: unknown; option_label?: unknown } | null;
    return data?.option_id === pick.option_id && typeof data.option_label === "string" ? data.option_label : null;
  } catch { return null; }
}

function cardClosure(svc: Service, card: CardRow): RelayCardClosure | undefined {
  // Never use a pick from a previous generation to answer for this decision.
  const current = svc.currentGeneration(card.task_id);
  const d = current?.source === "card" && current.kind === "decide" ? current : undefined;
  const pick = d && svc.store.pick(d.id);
  const report: RelayCardClosure = {
    key: card.card_key, decision_id: d?.id ?? null, revision: d?.revision ?? null,
    generation: typeof d?.generation === "number" ? d.generation : null, pick_id: pick?.pick_id ?? null,
    channel: null, closed_at: d?.resolved_at ?? null, option_id: null, option_label: null, replacement_key: null,
  };
  if (d) {
    const replacement = svc.store.db.prepare(`SELECT r.filed_at, c.card_key FROM decisions r
      LEFT JOIN cards c ON c.task_id = r.task_id WHERE r.supersedes = ?`).get(d.id) as
      { filed_at: string; card_key: string | null } | undefined;
    if (replacement) return { ...report, channel: "superseded", closed_at: replacement.filed_at, replacement_key: replacement.card_key };
    if (d.withdrawn_at) return { ...report, channel: "withdrawn", closed_at: d.withdrawn_at };
    if (pick) {
      const ask = d.revision === pick.revision ? readStoredAsk(d.body_json, "card") : null;
      return {
        ...report, revision: pick.revision, channel: pickChannel(pick), closed_at: pick.picked_at, option_id: pick.option_id,
        option_label: recordedOptionLabel(svc, pick) ?? ask?.options?.find((o) => o.id === pick.option_id)?.label ?? null,
      };
    }
  }
  if (report.closed_at || card.state === "closed" || card.state === "ruled") return report;
}

type RelayCardResult = { ok: true; view: RelayCardView } | { ok: false; status: number; error: string; closure?: RelayCardClosure };

type ClaimResult = { ok: true; claim: RelayClaim } | { ok: false; status: number; error: string; claim?: RelayClaim };

export function claimRelayCard(svc: Service, key: string, decision: string, revision: string, session: string): ClaimResult {
  if (!svc.ready()) return { ok: false, status: 503, error: "home is not ready" };
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(session)) return { ok: false, status: 400, error: "invalid session id" };
  return svc.store.atomically((): ClaimResult => {
    const found = openDecision(svc, key);
    if (!found.ok) return found;
    const { card, d } = found;
    if (card.state !== "open" || d.id !== decision || d.revision !== revision || svc.currentGeneration(card.task_id)?.id !== decision) {
      return { ok: false, status: 409, error: "the card or its revision changed; read it again" };
    }
    const now = svc.time();
    const existing = svc.store.relayClaim(card.task_id, decision, revision, now);
    if (existing && existing.session_id !== session) return { ok: false, status: 409, error: "another session is asking this card", claim: existing };
    const claim = { decision_id: decision, revision, session_id: session, expires_at: new Date(Date.parse(now) + 10 * 60_000).toISOString() };
    svc.store.setSetting(`relay-claim:${card.task_id}`, JSON.stringify(claim));
    return { ok: true, claim };
  });
}

/** Read the live signing view or recorded closure in a single read snapshot. */
export function relayCardView(svc: Service, key: string): RelayCardResult {
  if (!svc.ready()) return { ok: false, status: 503, error: "home is not ready" };
  return svc.store.db.transaction(() => readRelayCard(svc, key))();
}

function readRelayCard(svc: Service, key: string): RelayCardResult {
  const found = openDecision(svc, key);
  if (!found.ok) {
    const { status, error, closedCandidate } = found;
    const closure = closedCandidate && cardClosure(svc, closedCandidate);
    return { ok: false, status, error, ...(closure ? { closure } : {}) };
  }
  const ask = readStoredAsk(String(found.d.body_json), "card");
  if (!ask) return { ok: false, status: 409, error: `card ${key} has an unreadable ask` };
  return {
    ok: true,
    view: {
      key,
      decision_id: String(found.d.id),
      revision: String(found.d.revision),
      generation: Number(found.d.generation), pick_id: null,
      question: ask.question,
      options: (ask.options ?? []).flatMap((o) => (o.id === undefined ? [] : [{ id: o.id, label: o.label }])),
      questions: (ask.questions ?? []).map((q) => ({
        id: q.id, prompt: q.prompt, options: q.options.map((o) => ({ id: o.id, label: o.label })),
        ...(q.recommendation !== undefined ? { recommendation: q.recommendation } : {}),
      })),
    },
  };
}

export async function relayPick(env: unknown, deps: RelayDeps): Promise<RelayOutcome> {
  const { svc } = deps;
  if (!svc.ready()) return refuse(503, "home is not ready");
  const e = env as Partial<RelayEnvelope> | null;
  const payloadIn = decode64(e?.payload_b64, PAYLOAD_MAX_BYTES);
  const sigIn = decode64(e?.signature_b64, SIGNATURE_MAX_BYTES);
  if (!payloadIn.ok) return refuse(400, payloadIn.why === "too-large" ? `the signed payload is larger than the ${PAYLOAD_MAX_BYTES}-byte limit` : "the request is not a signed pick: payload_b64 must be base64");
  if (!sigIn.ok) return refuse(400, sigIn.why === "too-large" ? `the signature is larger than the ${SIGNATURE_MAX_BYTES}-byte limit` : "the request is not a signed pick: signature_b64 must be base64");
  const payload = payloadIn.bytes;
  const sig = sigIn.bytes;

  // 1. Whose bytes are these? Nothing below runs on unverified bytes.
  const v = await verifyRelaySignature(payload, sig, deps.verify);
  if (!v.ok) return refuse(v.status, v.error);

  // 2. What do the verified bytes say? One canonical form only.
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(payload); } catch { return refuse(400, "payload is not UTF-8"); }
  // Parse first: the duplicate-key scan below then only ever reads text that is well-formed JSON.
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return refuse(400, "payload is not JSON"); }
  if (hasDuplicateKeys(text)) return refuse(400, "payload repeats a key");
  const parsed = PayloadSchema.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".") || "shape";
    return refuse(400, field === "reason" ? `payload refused: reason must be at most ${RELAY_REASON_MAX} UTF-16 code units of printable text` : `payload refused: ${field}`);
  }
  const p = parsed.data;
  if (canonicalJson(p) !== text) return refuse(400, "payload is not in canonical form");

  // 3. Is it fresh? The window is part of the signed claim, so a captured pick cannot be played later.
  const now = deps.now?.() ?? Date.parse(svc.time());
  const signedAt = Date.parse(p.signed_at);
  if (!Number.isFinite(signedAt) || new Date(signedAt).toISOString().slice(0, 19) + "Z" !== p.signed_at) return refuse(400, "signed_at is not a UTC time");
  if (signedAt - now > SIGNED_AT_MAX_SKEW_MS) return refuse(403, "signed_at is in the future");
  if (now - signedAt > SIGNED_AT_MAX_AGE_MS) return refuse(403, "signed_at is more than 10 minutes old");

  // 4. Has this pick id been used? Only a recorded pick counts: a refused attempt leaves the id free.
  if (svc.store.pickByPickId(p.pick_id)) return refuse(409, "replay: this pick id was already used");

  // 5. Is it still about the live decision?
  const found = openDecision(svc, p.key);
  if (!found.ok) return refuse(found.status, found.error);
  const { d, card } = found;
  const decisionId = String(d.id);
  if (decisionId !== p.decision_id) return refuse(409, "the card now has a different decision; read it again");
  if (String(d.revision) !== p.revision) return refuse(409, "revision differs: the card changed after it was read; read it again");

  // 6. Is the option on the card? Virtual options (own words, steps) are never relayed.
  const ask = readStoredAsk(String(d.body_json), "card");
  if (!ask) return refuse(409, "the card's ask is unreadable");
  if (isOwnWordsForm(p.option_id) || (p.option_id === OTHER_OPTION_ID && !ask.options?.some((o) => o.id === OTHER_OPTION_ID))) return refuse(400, "a relayed pick cannot be an answer in your own words; use the browser");
  const multi = p.option_id === ANSWERS_OPTION_ID && (ask.questions?.length ?? 0) > 0 && !ask.options?.some((o) => o.id === ANSWERS_OPTION_ID);
  if (multi) {
    if (p.answers === null) return refuse(400, "answers are required: one option for every question");
  } else {
    if (!ask.options?.some((o) => o.id === p.option_id)) return refuse(400, `option ${JSON.stringify(p.option_id)} is not on card ${p.key}`);
    if (p.answers !== null) return refuse(400, "answers go only with a multi-pick ask");
  }

  const relay: RelayEvidence = {
    card_key: card.card_key, signer_fingerprint: v.fingerprint, signer_identity: RELAY_IDENTITY, namespace: RELAY_NAMESPACE,
    session_id: p.session_id, host: p.host, signed_at: p.signed_at, verified_at: new Date(now).toISOString(),
    payload_sha256: createHash("sha256").update(payload).digest("hex"),
    payload_b64: payload.toString("base64"), signature_b64: sig.toString("base64"),
    trust_path: v.trust_path, trust_sha256: v.trust_sha256,
  };
  const reason = p.reason === null || p.reason === "" ? undefined : p.reason;
  // `guard` is the on_pick entry guard (undefined for any other card). Card eligibility is not passed in: Service.pick checks it
  // itself, inside the transaction that records the pick.
  const r = await svc.withValidatedPick(decisionId, (guard) =>
    svc.pick(decisionId, p.option_id, p.revision, p.pick_id, "mk", "claude-code", reason, undefined, undefined, p.answers ?? undefined, guard, relay));
  if (!r.ok) return refuse(r.status, r.error);
  // 200 means an identical retry of a pick that is already recorded: for a relay that is a replay, never a second success.
  if (r.status === 200) return refuse(409, "replay: this pick id was already used");
  return { ok: true, decision_id: decisionId, option_id: p.option_id, pick_id: p.pick_id, card_key: card.card_key, signer_fingerprint: v.fingerprint };
}
