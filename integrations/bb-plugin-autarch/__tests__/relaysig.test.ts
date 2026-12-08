// Signed relay picks, signature step (bead mk-sla01.16): whose signature is this, and which trust file decided it.
// Throwaway keys only; ssh-keygen is the real verifier, run against a real file in a temp tree.
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { PAYLOAD_MAX_BYTES, RELAY_IDENTITY, RELAY_NAMESPACE, RELAY_SIGNERS_PATH, verifyRelaySignature } from "../relaysig.js";
import { cleanupKeys, makeSigner, makeTrust, sign } from "./relay-keys.js";

afterEach(cleanupKeys);
const PAYLOAD = Buffer.from('{"v":1}');

describe("verifyRelaySignature", () => {
  it("accepts a good signature and reports the signer fingerprint and the trust file it read", async () => {
    const s = makeSigner(); const t = makeTrust([s]);
    const r = await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), t.verify);
    expect(r).toMatchObject({ ok: true, fingerprint: s.fingerprint, trust_path: t.path });
    if (r.ok) expect(r.trust_sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it("names the production namespace, identity and trust path", () => {
    expect([RELAY_NAMESPACE, RELAY_IDENTITY, RELAY_SIGNERS_PATH]).toEqual(["citadel-pick", "mk-clavain", "/etc/autarch/relay-allowed-signers"]);
  });
  it("refuses a signature over different bytes (a forged or edited payload)", async () => {
    const s = makeSigner(); const t = makeTrust([s]);
    expect(await verifyRelaySignature(Buffer.from('{"v":2}'), sign(s, PAYLOAD), t.verify)).toMatchObject({ ok: false, status: 403, code: "bad-signature" });
  });
  it("refuses a signature by a key that is not in the signers file", async () => {
    const trusted = makeSigner(); const other = makeSigner(); const t = makeTrust([trusted]);
    expect(await verifyRelaySignature(PAYLOAD, sign(other, PAYLOAD), t.verify)).toMatchObject({ ok: false, status: 403, code: "bad-signature" });
  });
  it("refuses a signature made in another namespace", async () => {
    const s = makeSigner(); const t = makeTrust([s]);
    expect(await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD, "file"), t.verify)).toMatchObject({ ok: false, status: 403 });
  });
  it("refuses a key trusted only for another principal or namespace", async () => {
    const s = makeSigner();
    expect(await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), makeTrust([s], { principal: "someone-else" }).verify)).toMatchObject({ ok: false, status: 403 });
    expect(await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), makeTrust([s], { namespaces: "git" }).verify)).toMatchObject({ ok: false, status: 403 });
  });
  it("refuses garbage, a truncated signature and an empty or oversize payload", async () => {
    const s = makeSigner(); const t = makeTrust([s]); const sig = sign(s, PAYLOAD);
    expect(await verifyRelaySignature(PAYLOAD, Buffer.from("not a signature"), t.verify)).toMatchObject({ ok: false, status: 403 });
    expect(await verifyRelaySignature(PAYLOAD, sig.subarray(0, sig.length - 40), t.verify)).toMatchObject({ ok: false, status: 403 });
    expect(await verifyRelaySignature(Buffer.alloc(0), sig, t.verify)).toMatchObject({ ok: false, status: 400 });
    expect(await verifyRelaySignature(Buffer.alloc(PAYLOAD_MAX_BYTES + 1, 97), sig, t.verify)).toMatchObject({ ok: false, status: 400 });
  });
  it("treats option-looking or shell-looking bytes as data", async () => {
    const s = makeSigner(); const t = makeTrust([s]);
    const evil = Buffer.from('-O "; $(touch /tmp/relay-pwned) `id` \u0000 -f /etc/passwd');
    expect(await verifyRelaySignature(evil, sign(s, evil), t.verify)).toMatchObject({ ok: true });
    expect(await verifyRelaySignature(evil, sign(s, PAYLOAD), t.verify)).toMatchObject({ ok: false, status: 403 });
  });

  describe("trust file", () => {
    it("refuses a file owned by someone other than the trusted user (the file is mk's, not root's)", async () => {
      const s = makeSigner(); const t = makeTrust([s]);
      const r = await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), { ...t.verify, trustedUid: process.getuid!() + 1 });
      expect(r).toMatchObject({ ok: false, status: 500, code: "trust-file" });
    });
    it.each([0o664, 0o646, 0o666, 0o620])("refuses a signers file with mode %o", async (mode) => {
      const s = makeSigner(); const t = makeTrust([s], { mode });
      expect(await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), t.verify)).toMatchObject({ ok: false, status: 500, code: "trust-file", error: expect.stringMatching(/writable/) });
    });
    it("accepts the read-only modes", async () => {
      const s = makeSigner();
      for (const mode of [0o644, 0o444, 0o640]) expect(await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), makeTrust([s], { mode }).verify)).toMatchObject({ ok: true });
    });
    it("refuses a file in a group- or world-writable directory", async () => {
      const s = makeSigner(); const t = makeTrust([s]);
      chmodSync(t.dir, 0o775);
      expect(await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), t.verify)).toMatchObject({ ok: false, code: "trust-file", error: expect.stringMatching(/writable/) });
      chmodSync(t.dir, 0o757);
      expect(await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), t.verify)).toMatchObject({ ok: false, code: "trust-file" });
    });
    it("refuses a file under a writable ancestor up to the chain stop", async () => {
      const s = makeSigner(); const t = makeTrust([s]);
      chmodSync(join(t.root, "etc"), 0o777);
      expect(await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), t.verify)).toMatchObject({ ok: false, code: "trust-file" });
    });
    it("refuses a symbolic link, whether the file or a directory above it", async () => {
      const s = makeSigner(); const t = makeTrust([s]);
      const link = join(t.dir, "link"); symlinkSync(t.path, link);
      expect(await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), { ...t.verify, signersPath: link })).toMatchObject({ ok: false, code: "trust-file", error: expect.stringMatching(/symbolic link/) });
      const dirLink = join(t.root, "alias"); symlinkSync(join(t.root, "etc"), dirLink);
      expect(await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), { ...t.verify, signersPath: join(dirLink, "autarch", "relay-allowed-signers") })).toMatchObject({ ok: false, code: "trust-file" });
    });
    it("refuses a missing, empty, directory or relative path", async () => {
      const s = makeSigner(); const t = makeTrust([s]); const sig = sign(s, PAYLOAD);
      expect(await verifyRelaySignature(PAYLOAD, sig, { ...t.verify, signersPath: join(t.dir, "nope") })).toMatchObject({ ok: false, code: "trust-file" });
      writeFileSync(join(t.dir, "empty"), "", { mode: 0o644 });
      expect(await verifyRelaySignature(PAYLOAD, sig, { ...t.verify, signersPath: join(t.dir, "empty") })).toMatchObject({ ok: false, code: "trust-file" });
      mkdirSync(join(t.dir, "adir"), { mode: 0o755 });
      expect(await verifyRelaySignature(PAYLOAD, sig, { ...t.verify, signersPath: join(t.dir, "adir") })).toMatchObject({ ok: false, code: "trust-file" });
      expect(await verifyRelaySignature(PAYLOAD, sig, { ...t.verify, signersPath: "relative/signers" })).toMatchObject({ ok: false, code: "trust-file" });
    });
    it("never reads the real production file when the test points elsewhere", async () => {
      const s = makeSigner(); const t = makeTrust([s]);
      expect(t.path).not.toBe(RELAY_SIGNERS_PATH);
      expect((await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), t.verify) as { trust_path?: string }).trust_path).toBe(t.path);
    });
    it("records the sha256 of the bytes it consulted", async () => {
      const s = makeSigner(); const t = makeTrust([s]);
      const r = await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), t.verify);
      expect(r.ok && r.trust_sha256).toBe(createHash("sha256").update(readFileSync(t.path)).digest("hex"));
    });
  });

  it("reports an unavailable verifier as a server fault, not a refusal of mk's key", async () => {
    const s = makeSigner(); const t = makeTrust([s]);
    expect(await verifyRelaySignature(PAYLOAD, sign(s, PAYLOAD), { ...t.verify, sshKeygen: "/nonexistent/ssh-keygen" })).toMatchObject({ ok: false, status: 500, code: "verifier-unavailable" });
  });
});
