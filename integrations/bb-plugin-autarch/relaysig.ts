// Signed relay picks, step one: is this signature mk's? (bead mk-sla01.16)
//
// mk signs a canonical pick payload on their Mac with OpenSSH (`ssh-keygen -Y sign -n citadel-pick`). Agents on this
// machine run as the same user as this plugin, so the only thing they cannot do is edit the trust file: it is owned by
// root and writable by nobody else. This module refuses any trust file that is not, and verifies against the very file
// it validated: it opens the file once, checks the open descriptor (not the path), and hands ssh-keygen that
// descriptor, so a path swapped after the check is never read. The bytes it consumed are hashed before and after, and
// the hash is kept with the pick.
//
// Everything here is data: the payload and signature are passed as bytes, ssh-keygen is started without a shell, and
// no argument is built from them.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const RELAY_NAMESPACE = "citadel-pick";
export const RELAY_IDENTITY = "mk-clavain";
export const RELAY_SIGNERS_PATH = "/etc/autarch/relay-allowed-signers";
export const SIGNERS_MAX_BYTES = 64 * 1024;
/**
 * The longest reason a relayed pick may carry, in UTF-16 code units: what the Mac signer allows, and the same number the
 * browser "own words" box allows (OTHER_MAX in service.ts, kept equal by a test). The Mac signer and the relay schema count a
 * character outside the basic plane as two units; the browser box counts code points, so it takes at least as many.
 */
export const RELAY_REASON_MAX = 20000;
/**
 * The widest signed payload. A reason holds no control character and no lone surrogate (the schema refuses both), so JSON
 * spells each of its units in at most three UTF-8 bytes; the rest of the payload (eleven short fields and at most eight
 * answers) is far under 8 KiB. Every other size limit on the relay path derives from this one.
 */
export const PAYLOAD_MAX_BYTES = 3 * RELAY_REASON_MAX + 8 * 1024;
export const SIGNATURE_MAX_BYTES = 4 * 1024;
const VERIFY_TIMEOUT_MS = 10_000;

export interface VerifyOptions {
  /** Defaults to RELAY_SIGNERS_PATH. A test points it at a throwaway file; production never does. */
  signersPath?: string;
  /** The uid the trust file and its directories must belong to. Root (0) in production. */
  trustedUid?: number;
  /** The directory the ownership walk stops at, inclusive. Defaults to "/". */
  chainStop?: string;
  /** Path to ssh-keygen. */
  sshKeygen?: string;
}

export type VerifyResult =
  | { ok: true; fingerprint: string; trust_path: string; trust_sha256: string }
  | { ok: false; status: number; error: string; code: "trust-file" | "bad-signature" | "verifier-unavailable" };

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const writableByOthers = (mode: number) => (mode & 0o022) !== 0;

type Trust = { ok: true; fd: number; bytes: Buffer; sha: string; path: string } | { ok: false; error: string };

/** Open the trust file and prove it is the root-owned, write-protected file this check is about. The caller closes `fd`. */
function openTrustFile(o: VerifyOptions): Trust {
  const path = o.signersPath ?? RELAY_SIGNERS_PATH;
  const uid = o.trustedUid ?? 0;
  const stop = o.chainStop ?? "/";
  const bad = (why: string): Trust => ({ ok: false, error: `relay trust file refused: ${why}` });
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0")) return bad("the path is not absolute");
  let real: string;
  try { real = realpathSync(path); } catch { return bad("it does not exist"); }
  if (real !== path) return bad("the path goes through a symbolic link");
  // Every directory above the file must be owned by the trusted user and closed to group and world writes, or the file could be replaced.
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    let st;
    try { st = lstatSync(dir); } catch { return bad(`${dir} cannot be read`); }
    if (!st.isDirectory()) return bad(`${dir} is not a directory`);
    if (st.uid !== uid) return bad(`${dir} is not owned by the trusted user`);
    if (writableByOthers(st.mode)) return bad(`${dir} is group or world writable`);
    if (dir === stop || dir === "/" || dir === dirname(dir)) break;
  }
  let fd: number;
  // O_NONBLOCK: a FIFO swapped in at this path must fail the isFile check below, never block the open.
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return bad("it cannot be opened"); }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("it is not a regular file");
    if (st.uid !== uid) throw new Error("it is not owned by the trusted user");
    if (writableByOthers(st.mode)) throw new Error("it is group or world writable");
    if (st.size === 0 || st.size > SIGNERS_MAX_BYTES) throw new Error("its size is outside what a signers file holds");
    const bytes = Buffer.alloc(st.size);
    if (readSync(fd, bytes, 0, st.size, 0) !== st.size) throw new Error("it could not be read in full");
    return { ok: true, fd, bytes, sha: sha256(bytes), path };
  } catch (e) {
    closeSync(fd);
    return bad(e instanceof Error ? e.message : "it could not be checked");
  }
}

interface Ran { code: number | null; stdout: string; stderr: string; timedOut: boolean }

function run(bin: string, args: string[], stdin: Buffer, extraFd: number): Promise<Ran | null> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe", extraFd], env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, shell: false });
    } catch { resolve(null); return; }
    let stdout = ""; let stderr = ""; let timedOut = false; let settled = false;
    const done = (r: Ran | null) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, VERIFY_TIMEOUT_MS);
    if (!child.stdout || !child.stderr || !child.stdin) { child.kill("SIGKILL"); done(null); return; }
    child.stdout.on("data", (d: Buffer) => { if (stdout.length < 4096) stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { if (stderr.length < 4096) stderr += d.toString("utf8"); });
    child.on("error", () => done(null));
    child.on("close", (code) => done({ code, stdout, stderr, timedOut }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });
}

const GOOD = new RegExp(`^Good "${RELAY_NAMESPACE}" signature for ${RELAY_IDENTITY} with ED25519 key (SHA256:[A-Za-z0-9+/]{43})\\s*$`);

/** Verify `signature` (an armored OpenSSH signature) over exactly `payload`. */
export async function verifyRelaySignature(payload: Buffer, signature: Buffer, o: VerifyOptions = {}): Promise<VerifyResult> {
  if (payload.length === 0 || payload.length > PAYLOAD_MAX_BYTES) return { ok: false, status: 400, code: "bad-signature", error: "payload size is outside what a pick holds" };
  if (signature.length === 0 || signature.length > SIGNATURE_MAX_BYTES || !signature.toString("latin1").startsWith("-----BEGIN SSH SIGNATURE-----")) {
    return { ok: false, status: 403, code: "bad-signature", error: "signature refused: not an OpenSSH signature" };
  }
  const trust = openTrustFile(o);
  if (!trust.ok) return { ok: false, status: 500, code: "trust-file", error: trust.error };
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "relay-sig-"));
    const sigPath = join(dir, "sig");
    writeFileSync(sigPath, signature, { mode: 0o600 });
    // fd 3 in the child is the descriptor validated above; /dev/fd/3 reopens that same inode, never the path.
    // The relay key is accepted only as a software ED25519 key (GOOD requires "with ED25519 key"); a hardware ED25519-SK key is refused by design.
    const r = await run(o.sshKeygen ?? "/usr/bin/ssh-keygen", ["-Y", "verify", "-f", "/dev/fd/3", "-I", RELAY_IDENTITY, "-n", RELAY_NAMESPACE, "-s", sigPath], payload, trust.fd);
    if (r === null) return { ok: false, status: 500, code: "verifier-unavailable", error: "signature check unavailable: ssh-keygen could not run" };
    if (r.timedOut) return { ok: false, status: 500, code: "verifier-unavailable", error: "signature check unavailable: ssh-keygen timed out" };
    // A verifier killed by a signal gave no verdict: that is an outage, not a bad signature.
    if (r.code === null) return { ok: false, status: 500, code: "verifier-unavailable", error: "signature check unavailable: ssh-keygen was terminated" };
    // The trust file must still be the bytes that were checked: a change during verification voids it.
    const again = Buffer.alloc(trust.bytes.length);
    const n = readSync(trust.fd, again, 0, again.length, 0);
    if (n !== again.length || sha256(again) !== trust.sha || fstatSync(trust.fd).size !== trust.bytes.length) {
      return { ok: false, status: 500, code: "trust-file", error: "relay trust file refused: it changed during verification" };
    }
    const m = r.code === 0 ? GOOD.exec(r.stdout) : null;
    if (!m) return { ok: false, status: 403, code: "bad-signature", error: "signature refused: not a valid signature by mk's relay key" };
    return { ok: true, fingerprint: m[1]!, trust_path: trust.path, trust_sha256: trust.sha };
  } catch {
    // A scratch-directory, write or read fault is the verifier being unavailable, never a verdict on the signature.
    return { ok: false, status: 500, code: "verifier-unavailable", error: "signature check unavailable: the verifier could not be prepared" };
  } finally {
    // Each cleanup step is its own best effort, so a failed close cannot leave the scratch directory behind.
    try { closeSync(trust.fd); } catch { /* best effort */ }
    if (dir !== undefined) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
  }
}
