import { parseSecret, type SecretMetadata } from "./secret.js";
import { parseCujgel, type CujgelLink } from "./cujgel.js";
import { validateOnPickJSON } from "./onpick.js";
import { parseSubjectKey, parseSignals, type SubjectKey, type Signals } from "./card-metadata.js";
// The card convention (v1): how a tasks card's description text carries a Home ask.
//
// Twin of internal/homeask/card.go. Both read the shared vectors in
// __tests__/fixtures/cards/*.json, and the error messages below are part of that
// contract. The parse is strict: any malformed block makes the whole card
// display-only, and the thrown message is the reason shown. A card is untrusted,
// mutable input.

import { validateStopped } from "./stopped.js";
import { createHash } from "node:crypto";
import { canonicalJson, normalizedJson, parseStoredCardAsk, type Ask } from "./model.js";
import { parseMove, type Move } from "./moves.js";
import { validateEvidence } from "./evidence.js";
import { validateGroup } from "./group.js";
import { parseOnPick } from "./onpick.js";

export interface BlockRef {
  ref: string;
  kind: string;
  id: string;
  counted: boolean;
}

export interface RequestLine {
  key: string;
  identity: string;
}

export interface RootRun {
  script: string;
  sha256: string;
  timeout: number;
  set: string;
}

export interface Card {
  cujgel?: CujgelLink;
  /** Exact canonical JSON, including revisions beyond JS integer precision. */
  cujgel_json?: string;
  subject_key?: SubjectKey;
  signals?: Signals;
  question: string;
  blocks: BlockRef[];
  request: RequestLine;
  /** "mycroft" for a threadless card, otherwise "". */
  pull: "" | "mycroft";
  root_run: RootRun | null;
  secret?: SecretMetadata | null;
  /** The optional home-move/v1 block: what mk owes. Never executed; commands are derived from its fields. */
  move: Move | null;
  /** The home-ask/v2 object as written. */
  ask: Record<string, unknown>;
}

const KEY = /^[A-Za-z0-9:_.-]{1,128}$/;
const IDENT = /^[0-9a-f]{16}$/;
const REQUEST = /^Request: (\S+) sha256:(\S+)$/;
const BLOCK_KIND = /^[a-z][a-z0-9_-]{0,31}$/;
const ROOT_SET = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ROOT_SHA = /^[0-9a-f]{64}$/;
const ROOT_TIMEOUT = /^[0-9]{1,6}$/;
const ROOT_LINE = /^([a-z0-9_]+):(.*)$/;

const V2_SCHEMA = "home-ask/v2";
const MAX_ROOT_SCRIPT = 4096;
const MAX_ROOT_TIMEOUT = 3600;
const PLACEHOLDER_THREAD = "thr_placeholder";

const V2_ALLOWED = new Set(["schema", "project", "project_root", "question", "options", "questions", "ask_key", "subject", "recommendation", "pull", "auto_close", "urgency", "stopped", "evidence", "group", "keep_open", "subject_key", "signals", "review_by", "pr_target"]);
const V1_ONLY = new Set(["v", "kind", "thread", "asker", "request_id", "supersedes", "mention_of", "steps", "machine"]);
/** Block-ref kinds that count toward the Blocks count; others are shown but not counted. */
export const COUNTED = new Set(["bead", "thread", "project"]);

const fail = (msg: string): never => {
  throw new Error(msg);
};

/** Parses a card description. Throws (the display-only reason) on any malformed part. */
export function parseCard(description: string): Card {
  const lines = description.replaceAll("\r\n", "\n").split("\n");
  const prose: string[] = [];
  const blocksText: string[] = [];
  const requests: string[] = [];
  const askBodies: string[] = [];
  const rootBodies: string[] = [];
  const moveBodies: string[] = [];
  const secretBodies: string[] = [];
  const cujgelBodies: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("```")) {
      const info = line.slice(3).trim();
      const special = info === "home-ask" || info === "root-run" || info === "home-move" || info === "home-secret" || info === "cujgel/v1";
      const body: string[] = [];
      let closed = false;
      for (i++; i < lines.length; i++) {
        if (lines[i]!.replace(/[ \t]+$/, "") === "```") {
          closed = true;
          break;
        }
        body.push(lines[i]!);
      }
      if (special) {
        if (!closed) fail(`unterminated ${info} block`);
        (info === "cujgel/v1" ? cujgelBodies : info === "home-secret" ? secretBodies : info === "home-ask" ? askBodies : info === "home-move" ? moveBodies : rootBodies).push(body.join("\n"));
        continue;
      }
      // An ordinary code fence is prose, and nothing inside it is a field.
      prose.push(line, ...body);
      if (closed) prose.push("```");
      continue;
    }
    if (line.startsWith("Blocks:")) blocksText.push(line.slice("Blocks:".length));
    else if (line.startsWith("Request:")) requests.push(line);
    else prose.push(line);
  }

  const question = prose.join("\n").trim();
  const blocks = parseBlocks(blocksText);

  if (requests.length === 0) fail("missing Request line");
  if (requests.length > 1) fail("more than one Request line");
  const m = REQUEST.exec(requests[0]!);
  if (!m || !KEY.test(m[1]!) || !IDENT.test(m[2]!)) fail("invalid Request line");
  const request: RequestLine = { key: m![1]!, identity: m![2]! };

  if (askBodies.length === 0) fail("missing home-ask block");
  if (askBodies.length > 1) fail("more than one home-ask block");
  const { ask, pull, subject_key, signals } = parseWireAsk(askBodies[0]!);

  if (rootBodies.length > 1) fail("more than one root-run block");
  const root_run = rootBodies.length === 1 ? parseRootRun(rootBodies[0]!) : null;

  if (moveBodies.length > 1) fail("more than one home-move block");
  const move = moveBodies.length === 1 ? parseMove(moveBodies[0]!) : null;

  if (secretBodies.length > 1) fail("more than one home-secret block");
  const secret = secretBodies.length ? parseSecret(secretBodies[0]!) : null;
  if(cujgelBodies.length>1) fail("more than one cujgel/v1 block");
  if(cujgelBodies.length && secret) fail("cujgel/v1 cannot be combined with home-secret");
  const cujgel=cujgelBodies.length ? parseCujgel(cujgelBodies[0]!,ask.options) : null;
  const card: Card = { ...(cujgel ? {cujgel:cujgel.link,cujgel_json:cujgel.json} : {}), ...(secret ? { secret } : {}), question, blocks, request, pull, root_run, move, ask, ...(subject_key ? { subject_key } : {}), ...(signals ? { signals } : {}) };
  if (subject_key?.type === "script") {
    if (!root_run || root_run.sha256 !== subject_key.script_sha) fail("subject_key script_sha must equal root-run digest");
    if (typeof ask.ask_key !== "string" || !ask.ask_key) fail("script subject_key requires ask_key");
  }
  // The ask must survive the unchanged rev-4 parser, so every v1 rule (approval tokens,
  // option bounds, ...) applies to a card. The thread is a stand-in: routing comes from
  // the card's comments, never from its text.
  const parsed = toV1(card, pull === "" ? PLACEHOLDER_THREAD : "");
  for (const option of parsed.options ?? []) {
    if (option.on_pick) parseOnPick(option.on_pick, option, { source: "card", rootRun: !!root_run, move: !!move, artifact: !!subject_key || !!ask.auto_close });
  }
  return card;
}

function parseBlocks(texts: string[]): BlockRef[] {
  const refs: BlockRef[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    const toks = text.split(/[ \t\n\r\f\v]+/).filter((t) => t !== "");
    if (toks.length === 0) fail("Blocks line has no refs");
    for (const tok of toks) {
      const at = tok.indexOf(":");
      const kind = at < 0 ? "" : tok.slice(0, at);
      const id = at < 0 ? "" : tok.slice(at + 1);
      if (at < 0 || !BLOCK_KIND.test(kind) || !KEY.test(id) || (kind === "thread" && !id.startsWith("thr_"))) fail(`invalid Blocks ref "${tok}"`);
      if (seen.has(tok)) continue;
      seen.add(tok);
      refs.push({ ref: tok, kind, id, counted: COUNTED.has(kind) });
    }
  }
  return refs;
}

function parseWireAsk(body: string): { ask: Record<string, unknown>; pull: "" | "mycroft";  subject_key?: SubjectKey; signals?: Signals } {
  let v: unknown;
  try {
    validateOnPickJSON(body);
    v = JSON.parse(body);
  } catch (e) {
    return fail(`invalid home-ask JSON: ${(e as Error).message}`);
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) fail("home-ask must be a JSON object");
  const m = v as Record<string, unknown>;
  if (m.schema !== V2_SCHEMA) fail(`schema must be ${V2_SCHEMA}`);
  for (const k of Object.keys(m).sort()) {
    if (V1_ONLY.has(k)) fail(`v1-only field "${k}" in home-ask/v2`);
    if (!V2_ALLOWED.has(k)) fail(`unknown field "${k}" in home-ask/v2`);
  }
  let pull: "" | "mycroft" = "";
  if (Object.prototype.hasOwnProperty.call(m, "pull")) {
    if (m.pull !== "mycroft") fail("pull must be mycroft");
    pull = "mycroft";
  }
  if (Object.prototype.hasOwnProperty.call(m, "urgency") && m.urgency !== "blocker") fail('urgency must be "blocker" when set');
  if (Object.prototype.hasOwnProperty.call(m, "keep_open") && typeof m.keep_open !== "boolean") fail("keep_open must be a boolean");
  const stopped = validateStopped(m, false);
  if (stopped !== undefined) m.stopped = stopped;
  if (Object.prototype.hasOwnProperty.call(m, "evidence")) validateEvidence(m.evidence);
  if (Object.prototype.hasOwnProperty.call(m, "group")) m.group = validateGroup(m.group);
  if (Object.prototype.hasOwnProperty.call(m, "auto_close")) parseAutoClose(m.auto_close, m.options);
  const subject_key = Object.hasOwn(m, "subject_key") ? parseSubjectKey(m.subject_key) : undefined;
  const signals = Object.hasOwn(m, "signals") ? parseSignals(m.signals) : undefined;
  delete m.subject_key; delete m.signals;
  return { ask: m, pull, subject_key, signals };
}

const AC_REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const AC_NUMBER = /^[1-9][0-9]{0,8}$/;
const AC_HEAD = /^[0-9a-f]{40}$/;

/** A parsed auto_close block: close the card when the named PR is merged. */
export interface AutoClose {
  option: "merged";
  evidence: { kind: "pr_merged"; repo: string; number: number; head?: string };
}

const exactKeys = (o: Record<string, unknown>, allowed: string[], what: string): void => {
  for (const k of Object.keys(o).sort()) if (!allowed.includes(k)) fail(`unknown field "${k}" in ${what}`);
};

/**
 * Validates the optional auto_close block of a home-ask/v2 object. The block is only a claim; it is
 * parsed so a reader that does not act on it still accepts the card. It never reaches the v1 ask or
 * the fingerprint. The option it names must be a plain ruling-only "merged" option whose label states the PR.
 */
export function parseAutoClose(raw: unknown, options: unknown): AutoClose {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return fail("auto_close must be an object");
  const a = raw as Record<string, unknown>;
  exactKeys(a, ["option", "evidence"], "auto_close");
  if (a.option !== "merged") fail('auto_close option must be "merged"');
  const e = a.evidence;
  if (e === null || typeof e !== "object" || Array.isArray(e)) return fail("auto_close evidence must be an object");
  const ev = e as Record<string, unknown>;
  if (ev.kind !== "pr_merged") fail("auto_close evidence kind must be pr_merged");
  exactKeys(ev, ["kind", "repo", "number", "head"], "auto_close evidence");
  if (typeof ev.repo !== "string" || !AC_REPO.test(ev.repo)) fail("auto_close evidence repo must be owner/name");
  // The same rule as the Go twin: a JSON number that is a whole number in float64, 1 to 9 digits.
  if (typeof ev.number !== "number" || !Number.isInteger(ev.number) || !AC_NUMBER.test(String(ev.number))) fail("auto_close evidence number must be a pull request number");
  let head: string | undefined;
  if (Object.prototype.hasOwnProperty.call(ev, "head")) {
    if (typeof ev.head !== "string" || !AC_HEAD.test(ev.head)) fail("auto_close evidence head must be 40 lowercase hex characters");
    head = ev.head as string;
  }
  const opt = Array.isArray(options) ? options.find((o) => o !== null && typeof o === "object" && (o as Record<string, unknown>).id === "merged") : undefined;
  if (!opt) fail("auto_close names an option that is not in options");
  const o = opt as Record<string, unknown>;
  if (o.kind !== "ruling-only") fail("auto_close option must be ruling-only");
  if (Object.prototype.hasOwnProperty.call(o, "instruction") || Object.prototype.hasOwnProperty.call(o, "approval")) fail("auto_close option must carry no instruction or approval");
  if (o.label !== `PR ${ev.repo}#${ev.number} is merged`) fail("auto_close option label must state the pull request");
  return { option: "merged", evidence: { kind: "pr_merged", repo: ev.repo as string, number: ev.number as number, ...(head ? { head } : {}) } };
}

/**
 * Converts the wire ask into a rev-4 home-ask/v1 Ask through the unchanged parseAsk.
 * A thread card needs the asking thread (from askingThread); a pull:mycroft card
 * ignores the thread argument and becomes a mycroft ask.
 */
export function toV1(card: Pick<Card, "ask" | "pull">, thread: string): Ask {
  const v1: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(card.ask)) if (k !== "schema" && k !== "pull" && k !== "auto_close" && k !== "subject_key" && k !== "signals") v1[k] = v;
  v1.v = 1;
  v1.kind = "decide";
  if (card.pull === "mycroft") v1.asker = "mycroft";
  else {
    v1.asker = "thread";
    v1.thread = thread;
  }
  try {
    return parseStoredCardAsk(v1);
  } catch (e) {
    return fail(`home-ask: ${(e as Error).message}`);
  }
}

function parseRootRun(body: string): RootRun {
  const vals = new Map<string, string>();
  for (const line of body.split("\n")) {
    if (line.trim() === "") continue;
    const m = ROOT_LINE.exec(line);
    if (!m) fail("invalid root-run line");
    const key = m![1]!;
    if (!["script", "sha256", "timeout", "set"].includes(key)) fail(`unknown root-run key "${key}"`);
    if (vals.has(key)) fail(`duplicate root-run key "${key}"`);
    vals.set(key, m![2]!.trim());
  }
  for (const k of ["script", "sha256", "timeout", "set"]) if (!vals.has(k)) fail("root-run needs script, sha256, timeout and set");
  const script = vals.get("script")!;
  const sha256 = vals.get("sha256")!;
  const t = vals.get("timeout")!;
  const set = vals.get("set")!;
  if (!validRootScript(script)) fail("script must be an absolute path with no .. segment or control character, at most 4096 bytes");
  if (!ROOT_SHA.test(sha256)) fail("sha256 must be 64 lowercase hex characters");
  const n = Number(t);
  if (!ROOT_TIMEOUT.test(t) || n < 1 || n > MAX_ROOT_TIMEOUT) fail("timeout must be 1-3600 seconds");
  if (!ROOT_SET.test(set)) fail("set must match ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$");
  return { script, sha256, timeout: n, set };
}

function validRootScript(s: string): boolean {
  if (s.length === 0 || Buffer.byteLength(s, "utf8") > MAX_ROOT_SCRIPT || !s.isWellFormed() || s[0] !== "/") return false;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c < 0x20 || c === 0x7f) return false;
  }
  return !s.split("/").includes("..");
}

/** The slice of a tasks comment askingThread reads. */
export interface TaskComment {
  id: string;
  kind: string;
  threadId: string | null;
  createdAt: string;
}

/**
 * The one selector for who asked: the threadId of the earliest kind:"agent" comment,
 * ordering by (createdAt, id). It is "" when there is no agent comment, or when the
 * earliest one carries no thread. authorName is never read. The input is not modified.
 */
export function askingThread(comments: readonly TaskComment[]): string {
  let first: TaskComment | undefined;
  for (const c of comments) {
    if (c.kind !== "agent") continue;
    if (!first || c.createdAt < first.createdAt || (c.createdAt === first.createdAt && c.id < first.id)) first = c;
  }
  return first?.threadId ?? "";
}

/**
 * H5: the card fingerprint, the only hash that decides whether a valid edit is a new generation.
 * It covers everything a reader of the card sees: title, the sorted and deduplicated Blocks refs,
 * the ask as v1 (without request_id and supersedes), the root-run tuple, the Request line, the
 * asking thread and the tasks project. Two cards with the same fingerprint are the same card.
 */
export function cardFingerprint(i: { title: string; card: Card; thread: string; tasksProject: string }): string {
  const v1 = toV1({ pull: i.card.pull, ask: i.card.ask }, i.thread);
  const ask = JSON.parse(normalizedJson(v1)) as Record<string, unknown>;
  delete ask.request_id;
  delete ask.supersedes;
  // normalizedJson leaves urgency out (it is not part of what the ask says), but an urgency-only edit must still be a
  // new generation so it is stored and pushes once. Only when set, so every existing fingerprint is unchanged.
  if (v1.urgency === "blocker") ask.urgency = "blocker";
  const refs = [...new Set(i.card.blocks.map((b) => b.ref))].sort();
  const text = canonicalJson({
    title: i.title,
    blocks: refs,
    ask,
    root_run: i.card.root_run,
    // Only when present, so every fingerprint of a card without a move is unchanged.
    ...(i.card.move ? { move: i.card.move } : {}),
    ...(i.card.secret ? { secret: i.card.secret } : {}),
    ...(i.card.cujgel_json ? { cujgel: i.card.cujgel_json } : {}),
    request: i.card.request,
    asking_thread: i.thread,
    tasks_project: i.tasksProject,
  });
  return createHash("sha256").update(text).digest("hex");
}
