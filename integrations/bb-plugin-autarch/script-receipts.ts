import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { userInfo } from "node:os";
import type { Card } from "./cards.js";
import type { ScriptRef } from "./moves.js";

const MAX_LOG_BYTES = 8 * 1024 * 1024;
const RECEIPT = /^RECEIPT sha256=([0-9a-f]{64}) result=(ok|failed) len=([1-9][0-9]{0,2}) script=(\/[A-Za-z0-9._/+-]{1,500}) END$/;
const META = /^RECEIPT-META v=1 id=([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}) at=([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z) sha256=([0-9a-f]{64}) result=(ok|failed)(?: card=([A-Z][A-Z0-9]{1,9}-[0-9]{1,7}) gen=([1-9][0-9]{0,8}))? END$/;

export interface ScriptReceipt extends ScriptRef {
  id: string;
  at: string;
  result: "ok" | "failed";
  binding: { key: string; generation: number } | null;
  duplicate: boolean;
}

export function receiptLogPath(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    return join(userInfo().homedir, ".local/state/report-tell/receipts.log");
  } catch {
    return undefined;
  }
}

/** Only the dedicated, plain confirmation shape can close without a pick. */
export function scriptConfirmation(card: Card): ScriptRef | null {
  if (card.move?.kind !== "script" || !card.move.confirm_receipt ||
      card.move.script.args.length > 0 || card.move.script.recover !== null || card.move.script.path.length > 501 ||
      card.pull || card.root_run || card.secret || card.cujgel ||
      card.ask.questions || card.ask.auto_close || card.ask.pr_target ||
      card.subject_key || card.signals) return null;
  if (Object.hasOwn(card.ask, "keep_open") && typeof card.ask.keep_open !== "boolean") return null;
  const options = card.ask.options as Record<string, unknown>[] | undefined;
  if (options?.length !== 2) return null;
  for (const [id, label] of [["done", "Done"], ["not-now", "Not now"]] as const) {
    const choice = options.find(o => o.id === id);
    if (!choice || choice.kind !== "ruling-only" || choice.label !== label) return null;
    const extra = Object.keys(choice).filter(k => k !== "id" && k !== "label" && k !== "kind");
    if (extra.length > 1 || (extra.length === 1 && (extra[0] !== "keep_open" || typeof choice.keep_open !== "boolean"))) return null;
  }
  return card.move.script;
}

/** The producer appends LF-terminated adjacent records. Ignore a torn final line or malformed pair. */
function parseReceipts(text: string): ScriptReceipt[] {
  const lines = text.split("\n");
  const seen = new Map<string, ScriptReceipt>();
  const receipts: ScriptReceipt[] = [];
  for (let i = 1; i < lines.length - 1; i++) {
    const line = lines[i]!;
    if (!line.startsWith("RECEIPT-META ") || line.length > 250) continue;
    const meta = META.exec(line);
    if (!meta) continue;
    const prior = RECEIPT.exec(lines[i - 1]!);
    const [, id, time, sha256, result, key, generation] = meta;
    if (!prior || prior[1] !== sha256 || prior[2] !== result || Number(prior[3]) !== prior[4]!.length) continue;
    const date = new Date(time!);
    if (!Number.isFinite(date.getTime()) || date.toISOString().replace(".000Z", "Z") !== time) continue;
    const receipt: ScriptReceipt = {
      id: id!, at: date.toISOString(), sha256: sha256!, result: result === "ok" ? "ok" : "failed",
      path: prior[4]!, binding: key ? { key, generation: Number(generation) } : null, duplicate: false,
    };
    const earlier = seen.get(receipt.id);
    if (earlier) earlier.duplicate = receipt.duplicate = true;
    else seen.set(receipt.id, receipt);
    receipts.push(receipt);
  }
  return receipts;
}

/** The default producer log is local account evidence. Refuse alternate file types and oversized snapshots. */
export async function readScriptReceipts(path: string): Promise<ScriptReceipt[]> {
  const uid = process.getuid?.();
  if (process.platform !== "linux" || uid === undefined || !path.startsWith("/")) return [];
  const parts = path.split("/").filter(Boolean);
  const name = parts.pop();
  if (!name || [name, ...parts].some(part => part === "." || part === "..")) return [];
  const dirs: FileHandle[] = [];
  try {
    // Resolve each child relative to a pinned directory, as the Home reminder reader does.
    let dir = await open("/", constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    dirs.push(dir);
    for (const part of parts) {
      dir = await open(`/proc/self/fd/${dir.fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      dirs.push(dir);
    }
    const parent = await dir.stat();
    if (parent.uid !== uid || (parent.mode & 0o022) !== 0) return [];
    const file = await open(`/proc/self/fd/${dir.fd}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await file.stat();
      if (!st.isFile() || st.uid !== uid || (st.mode & 0o022) !== 0 || st.size > MAX_LOG_BYTES) return [];
      const bytes = Buffer.alloc(st.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) return [];
        offset += bytesRead;
      }
      return parseReceipts(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    } finally {
      await file.close();
    }
  } catch {
    // Missing or unreadable evidence is an ordinary no-op for Home.
    return [];
  } finally {
    await Promise.allSettled(dirs.map(dir => dir.close()));
  }
}
