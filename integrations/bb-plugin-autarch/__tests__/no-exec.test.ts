import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { execViolations, parse, parseFile, rel, serverSources } from "./static-scan.js";

const ROOT = join(import.meta.dirname, "..");
const EXEMPT_IMPORT = /(?:ghview|governor-runtime|relaysig)\.ts:\d+ import of node:child_process$/;

describe("no process execution in server code (plan Task 2.7)", () => {
  it("scans a real set of server sources, and none of them spawns or forks", () => {
    const files = serverSources();
    expect(files.map(rel)).toEqual(expect.arrayContaining(["server.ts", "serve.ts", "service.ts", "store.ts", "cli.ts"]));
    expect(files.map(rel).filter((f) => /^(ui|__tests__|e2e|scripts)\//.test(f))).toEqual([]);
    const bad = files.flatMap((f) => execViolations(parseFile(f)));
    // Audited adapters: read-only PR rechecks, and bounded governor orchestration (bead mk-z0lht.1).
    // Only those files and imports are exempt; every other process API still fails.
    expect(bad.filter((b) => !EXEMPT_IMPORT.test(b))).toEqual([]);
  });

  it.each(["ghview.ts", "governor-runtime.ts"])("%s imports only execFile, and uses no shell, spawn or exec", (file) => {
    const text = readFileSync(join(ROOT, file), "utf8");
    expect(text.match(/import \{([^}]*)\} from "node:child_process"/)![1]!.trim()).toBe("execFile");
    expect(text).not.toMatch(/\bspawn(Sync)?\b|\bexec(Sync)?\(|shell\s*:/);
  });

  it("relaysig.ts imports only spawn, never uses a shell, and gives ssh-keygen a fixed environment", () => {
    const text = readFileSync(join(ROOT, "relaysig.ts"), "utf8");
    expect(text.match(/import \{([^}]*)\} from "node:child_process"/)![1]!.trim()).toBe("spawn");
    expect(text.match(/\bspawn\(/g)).toHaveLength(1);
    expect(text).toContain('shell: false');
    expect(text).toContain('env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }');
    expect(text).not.toMatch(/\bspawnSync\b|(?<![.\w])exec(Sync|File)?\(|(?<![.\w])fork\(|shell:\s*true/);
  });

  describe("positive fixtures prove the check fires", () => {
    const hits = (src: string) => execViolations(parse(src));
    it.each([
      ['import { spawn } from "node:child_process";'],
      ['import cp from "child_process";'],
      ['import { execa } from "execa";'],
      ['import { Worker } from "node:worker_threads";'],
      ['import cluster from "node:cluster";'],
      ['export * from "node:child_process";'],
      ['const cp = require("child_process");'],
      ['const cp = require("node:child_process");'],
      ['const m = await import("node:child_process");'],
      ['const m = await import(name);'],
      ['const r = require(name);'],
      ['import cp = require("node:child_process");'],
      ['Bun.spawn(["ls"]);'],
      ['Bun.spawnSync(["ls"]);'],
      ['Bun["spawn"](["ls"]);'],
      ['process.binding("spawn_sync");'],
      ['process["binding"]("spawn_sync");'],
    ])("flags %s", (src) => {
      expect(hits(src).length).toBeGreaterThan(0);
    });
  });

  describe("legitimate .exec() calls do not trigger it", () => {
    const hits = (src: string) => execViolations(parse(src));
    it("regexp exec, SQLite exec and unrelated requires pass", () => {
      expect(hits("const m = /a(b)/.exec(s); const m2 = re.exec(s);")).toEqual([]);
      expect(hits("db.exec('CREATE TABLE t(x)'); this.db.exec(sql);")).toEqual([]);
      expect(hits('import { readFileSync } from "node:fs"; const x = require("node:path"); await import("./cards.js");')).toEqual([]);
      expect(hits('const text = "child_process"; // spawn exec import("node:child_process")')).toEqual([]);
    });
  });
});
