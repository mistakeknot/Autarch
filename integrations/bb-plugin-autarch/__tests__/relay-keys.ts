// Throwaway OpenSSH keys for the relay-pick tests (bead mk-sla01.16). Every key here is generated into a temp directory
// for one test run and thrown away: no production key, no production signing path, no trust file outside the temp tree.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELAY_IDENTITY, RELAY_NAMESPACE } from "../relaysig.js";

export interface Signer { dir: string; key: string; pub: string; fingerprint: string }

const dirs: string[] = [];
export function cleanupKeys() { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); }

export function tempDir(prefix = "relay-test-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o755);
  dirs.push(d);
  return d;
}

/** A fresh Ed25519 key pair in its own directory. */
export function makeSigner(dir = tempDir("relay-key-")): Signer {
  const key = join(dir, "id");
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "test-only", "-f", key], { stdio: "ignore" });
  const pub = readFileSync(`${key}.pub`, "utf8").trim();
  const fp = execFileSync("/usr/bin/ssh-keygen", ["-l", "-f", `${key}.pub`], { encoding: "utf8" }).split(/\s+/)[1]!;
  return { dir, key, pub, fingerprint: fp };
}

/** `ssh-keygen -Y sign` over exactly `payload`, in `namespace` (the production namespace unless a test says otherwise). */
export function sign(s: Signer, payload: string | Buffer, namespace = RELAY_NAMESPACE): Buffer {
  const f = join(s.dir, `payload-${Math.random().toString(36).slice(2)}`);
  writeFileSync(f, payload);
  execFileSync("/usr/bin/ssh-keygen", ["-Y", "sign", "-q", "-f", s.key, "-n", namespace, f], { stdio: "ignore" });
  const sig = readFileSync(`${f}.sig`);
  rmSync(f); rmSync(`${f}.sig`);
  return sig;
}

export interface Trust { root: string; dir: string; path: string; verify: { signersPath: string; trustedUid: number; chainStop: string } }

/** An allowed-signers file under a temp tree, closed to group and world writes like the production one. */
export function makeTrust(signers: Signer[], opts: { principal?: string; namespaces?: string; mode?: number } = {}): Trust {
  const root = tempDir("relay-trust-");
  const dir = join(root, "etc", "autarch");
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(join(root, "etc"), 0o755); chmodSync(dir, 0o755);
  const path = join(dir, "relay-allowed-signers");
  const principal = opts.principal ?? RELAY_IDENTITY;
  writeFileSync(path, signers.map((s) => `${principal} namespaces="${opts.namespaces ?? RELAY_NAMESPACE}" ${s.pub}`).join("\n") + "\n", { mode: opts.mode ?? 0o644 });
  chmodSync(path, opts.mode ?? 0o644);
  return { root, dir, path, verify: { signersPath: path, trustedUid: process.getuid!(), chainStop: root } };
}
