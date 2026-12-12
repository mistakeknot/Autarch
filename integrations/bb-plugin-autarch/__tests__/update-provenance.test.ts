import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { homeMethods } from "../contract.js";
import { wireHome, type HomeConfig } from "../server.js";
import { createStoreHandle } from "../store.js";
import { QUALIFICATION_REF_ERROR, callerFromHandlerContext, normalizeCaller, validPluginId, validQualificationRef } from "../updateprov.js";
import { checkRequest, parseRequest, updateInfo } from "../updates.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const status = { installed: A, latest: B, count: 1, subjects: ["s"], checked_at: "2026-10-07T05:00:00Z" };
const REF = "QUAL-2026.12/abc_9";

describe("caller from the handler context", () => {
  it("reads only experimental_caller", () => {
    expect(callerFromHandlerContext({ experimental_caller: { kind: "client" } })).toEqual({ kind: "client" });
    expect(callerFromHandlerContext({ experimental_caller: { kind: "plugin", pluginId: "tasks" } })).toEqual({ kind: "plugin", pluginId: "tasks" });
  });
  it("is unknown for a missing, foreign or malformed context", () => {
    for (const ctx of [undefined, null, "client", 7, [], {}, { experimental_caller: null }, { experimental_caller: "client" }, { experimental_caller: [] },
    { experimental_caller: { kind: "plugin" } }, { experimental_caller: { kind: "plugin", pluginId: "" } }, { experimental_caller: { kind: "plugin", pluginId: "a b" } },
    { experimental_caller: { kind: "plugin", pluginId: "x\n" } }, { experimental_caller: { kind: "plugin", pluginId: "a".repeat(129) } },
    { experimental_caller: { kind: "plugin", pluginId: 7 } }, { experimental_caller: { kind: "client", pluginId: "tasks" } },
    { experimental_caller: { kind: "person" } }, { caller: { kind: "client" } }, { name: "mk", pluginId: "tasks" }]) {
      expect(callerFromHandlerContext(ctx), JSON.stringify(ctx)).toEqual({ kind: "unknown" });
    }
  });
  it("is unknown when reading the context throws", () => {
    const hostile = new Proxy({}, { get() { throw new Error("no"); } });
    expect(callerFromHandlerContext(hostile)).toEqual({ kind: "unknown" });
    expect(normalizeCaller(hostile)).toEqual({ kind: "unknown" });
  });
  it("keeps only the id and the kind; a caller-supplied name is dropped", () => {
    expect(callerFromHandlerContext({ experimental_caller: { kind: "plugin", pluginId: "tasks", name: "mk", user: "root" } })).toEqual({ kind: "plugin", pluginId: "tasks" });
  });
});

describe("bounds", () => {
  it("plugin id: 1..128 of the allowed set, no control characters or trailing newline", () => {
    for (const ok of ["a", "tasks", "A.b-c_d:e@f/g+h", "a".repeat(128)]) {
      expect(validPluginId(ok)).toBe(true);
    }
    for (const bad of ["", "a".repeat(129), "a b", "a\n", "\na", "a\tb", "a\u0000", "a\u007f", "é", "a#b", "a;b", 5, null]) {
      expect(validPluginId(bad)).toBe(false);
    }
  });
  it("reference: 1..256 printable ASCII without spaces, no control characters or trailing newline", () => {
    for (const ok of ["a", "!", "~", "x".repeat(256), REF]) {
      expect(validQualificationRef(ok)).toBe(true);
    }
    for (const bad of ["", "x".repeat(257), "a b", " a", "a ", "a\n", "a\r", "\na", "a\tb", "a\u0000", "a\u007f", "é", "a\u2028b", 5, null]) {
      expect(validQualificationRef(bad)).toBe(false);
    }
  });
});

describe("request row", () => {
  const info = () => {
    const d = mkdtempSync(join(tmpdir(), "prov-"));
    writeFileSync(join(d, "status.json"), JSON.stringify(status));
    return updateInfo(d, undefined);
  };
  it("stores the caller and the reference, and defaults to unknown with none", () => {
    expect(checkRequest(info(), B, "t", { kind: "plugin", pluginId: "tasks" }, REF)).toEqual({ ok: true, request: { sha: B, clicked_at: "t", caller: { kind: "plugin", pluginId: "tasks" }, migration_qualification_ref: REF } });
    expect(checkRequest(info(), B, "t", { kind: "client" })).toEqual({ ok: true, request: { sha: B, clicked_at: "t", caller: { kind: "client" } } });
    expect(checkRequest(info(), B, "t")).toEqual({ ok: true, request: { sha: B, clicked_at: "t", caller: { kind: "unknown" } } });
  });
  it("rejects a bad reference without echoing it", () => {
    for (const bad of ["", "a b", "a\n", "x".repeat(257), "é"]) {
      expect(checkRequest(info(), B, "t", { kind: "client" }, bad), JSON.stringify(bad)).toEqual({ ok: false, error: QUALIFICATION_REF_ERROR });
    }
  });
  it("an old row (no caller, no reference) decodes as unknown with no reference", () => {
    expect(parseRequest(JSON.stringify({ sha: B, clicked_at: "t" }))).toEqual({ sha: B, clicked_at: "t", caller: { kind: "unknown" } });
  });
  it("a malformed stored caller or reference decodes as unknown / absent", () => {
    expect(parseRequest(JSON.stringify({ sha: B, clicked_at: "t", caller: { kind: "plugin", pluginId: "bad id" }, migration_qualification_ref: "bad ref" }))).toEqual({ sha: B, clicked_at: "t", caller: { kind: "unknown" } });
    expect(parseRequest(JSON.stringify({ sha: B, clicked_at: "t", caller: "mk", migration_qualification_ref: 5 }))).toEqual({ sha: B, clicked_at: "t", caller: { kind: "unknown" } });
  });
  it("the panel read model carries presence only, never the raw reference", () => {
    const d = mkdtempSync(join(tmpdir(), "prov-"));
    writeFileSync(join(d, "status.json"), JSON.stringify(status));
    const raw = JSON.stringify({ sha: B, clicked_at: "t", caller: { kind: "client" }, migration_qualification_ref: REF });
    const view = updateInfo(d, raw).request;
    expect(view).toEqual({ sha: B, clicked_at: "t", caller: { kind: "client" }, has_qualification_ref: true });
    expect(JSON.stringify(updateInfo(d, raw))).not.toContain(REF);
    expect(updateInfo(d, JSON.stringify({ sha: B, clicked_at: "t" })).request).toMatchObject({ has_qualification_ref: false, caller: { kind: "unknown" } });
  });
});

describe("contract input", () => {
  const input = homeMethods.requestUpdate.input;
  it("takes the sha alone as before, or with a valid reference", () => {
    expect(input.safeParse({ sha: B }).success).toBe(true);
    expect(input.safeParse({ sha: B, migration_qualification_ref: REF }).success).toBe(true);
  });
  it("refuses a bad reference", () => {
    for (const bad of ["", "a b", "a\n", "\n", "x".repeat(257), "é", "a\u0000", 5]) {
      expect(input.safeParse({ sha: B, migration_qualification_ref: bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
  it("is strict: a caller or any other field in the input is refused", () => {
    expect(input.safeParse({ sha: B, caller: { kind: "client" } }).success).toBe(false);
    expect(input.safeParse({ sha: B, by: "mk" }).success).toBe(false);
  });
});

describe("requestUpdate handler", () => {
  const cfg: HomeConfig = { serveAddr: "127.0.0.1:8110", serveTokenFile: "/nope", serveProjectDirs: [], autarchBin: "autarch" };
  const serve = { projects: async () => [], health: async () => ({ build: { commit: "abc" } }), healthy: async () => true };
  function wire() {
    const updateDir = mkdtempSync(join(tmpdir(), "prov-h-"));
    writeFileSync(join(updateDir, "status.json"), JSON.stringify(status));
    const db = new Database(":memory:");
    const handle = createStoreHandle(() => db, {});
    const disposers: (() => void)[] = [];
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const bb = { log, onDispose: (fn: () => void) => disposers.push(fn), background: { service: () => undefined }, events: { on: () => undefined }, agents: { configure: () => undefined }, cli: { register: () => undefined }, sdk: { threads: {} }, realtime: { publish: vi.fn() } };
    const home = wireHome(bb as never, handle, { ...cfg, updateDir }, { serve });
    const call: (i: object, ctx?: unknown) => Promise<{ ok: boolean; request?: Record<string, unknown>; error?: string }> = home.handlers.requestUpdate as never;
    const row = () => JSON.parse((db.prepare("SELECT value FROM settings_kv WHERE key = 'update_request'").get() as { value: string }).value) as Record<string, unknown>;
    return { call, row, log, updateDir, db, done: () => disposers.forEach((d) => d()) };
  }
  it("records a plugin caller from the host context", async () => {
    const w = wire();
    const r = await w.call({ sha: B }, { experimental_caller: { kind: "plugin", pluginId: "tasks" } });
    expect(r.ok).toBe(true);
    expect(w.row()).toMatchObject({ sha: B, caller: { kind: "plugin", pluginId: "tasks" } });
    expect(w.row()).not.toHaveProperty("migration_qualification_ref");
    w.done();
  });
  it("records the generic client caller", async () => {
    const w = wire();
    await w.call({ sha: B }, { experimental_caller: { kind: "client" } });
    expect(w.row().caller).toEqual({ kind: "client" });
    w.done();
  });
  it("records unknown for a missing or malformed context (SDK-free calls still work)", async () => {
    for (const ctx of [undefined, {}, { experimental_caller: "x" }]) {
      const w = wire();
      expect((await w.call({ sha: B }, ctx)).ok).toBe(true);
      expect(w.row().caller).toEqual({ kind: "unknown" });
      w.done();
    }
  });
  it("a caller smuggled into the input is not trusted: the stored caller still comes from the context", async () => {
    const w = wire();
    await w.call({ sha: B, caller: { kind: "plugin", pluginId: "evil" } }, { experimental_caller: { kind: "client" } });
    expect(w.row().caller).toEqual({ kind: "client" });
    w.done();
  });
  it("stores the reference for the runner but does not return or log it", async () => {
    const w = wire();
    const r = await w.call({ sha: B, migration_qualification_ref: REF }, { experimental_caller: { kind: "client" } });
    expect(w.row().migration_qualification_ref).toBe(REF);
    expect(r).toMatchObject({ ok: true, request: { sha: B, caller: { kind: "client" }, has_qualification_ref: true } });
    expect(JSON.stringify(r)).not.toContain(REF);
    expect(JSON.stringify(w.log.info.mock.calls) + JSON.stringify(w.log.warn.mock.calls)).not.toContain(REF);
    w.done();
  });
  it("an invalid reference refuses the click, stores nothing and writes no trigger", async () => {
    const w = wire();
    const r = await w.call({ sha: B, migration_qualification_ref: "has space" }, { experimental_caller: { kind: "client" } });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("has space");
    expect(w.db.prepare("SELECT value FROM settings_kv WHERE key = 'update_request'").get()).toBeUndefined();
    expect(() => readFileSync(join(w.updateDir, "trigger"))).toThrow();
    w.done();
  });
  it("availability and retry are unchanged: a second request is refused while pending, no reference needed", async () => {
    const w = wire();
    expect((await w.call({ sha: B })).ok).toBe(true);
    expect((await w.call({ sha: B })).ok).toBe(false);
    w.done();
  });
});
