// The update provenance line in scripts/install-home-your-move.sh's report: caller and reference presence from the three
// HOME_UPDATE_* variables only. Hermetic: a temp data.db, a stub bb and the --check-only test hook; never live.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";

const SCRIPT = resolve(__dirname, "../../../scripts/install-home-your-move.sh");
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const REF = "QUAL-2026.12/abc_9";
type Env = Record<string, string>;

/** The function alone, sourced into a minimal environment, as the script defines it. */
function line(mode: string, env: Env): string {
  const r = spawnSync("bash", ["-c", `source "${SCRIPT}"; update_provenance_line "$1"`, "x", mode], { env: { PATH: process.env.PATH!, ...env }, encoding: "utf8" });
  expect(r.status).toBe(0);
  expect(r.stdout.endsWith("\n")).toBe(true);
  expect(r.stdout.split("\n")).toHaveLength(2); // exactly one line, however hostile the input
  return r.stdout.trimEnd();
}

describe("update_provenance_line", () => {
  it("names a generic client, a plugin with its id, and the reference by presence only", () => {
    expect(line("go", { HOME_UPDATE_CALLER_KIND: "client" })).toBe("Update provenance: caller generic client; qualification reference absent");
    expect(line("go", { HOME_UPDATE_CALLER_KIND: "plugin", HOME_UPDATE_CALLER_PLUGIN_ID: "tasks" })).toBe("Update provenance: caller plugin tasks; qualification reference absent");
    expect(line("go", { HOME_UPDATE_CALLER_KIND: "plugin", HOME_UPDATE_CALLER_PLUGIN_ID: "A.b-c_d:e@f/g+h", HOME_UPDATE_MIGRATION_QUALIFICATION_REF: REF })).toBe("Update provenance: caller plugin A.b-c_d:e@f/g+h; qualification reference present");
    expect(line("go", { HOME_UPDATE_CALLER_KIND: "client", HOME_UPDATE_MIGRATION_QUALIFICATION_REF: REF })).not.toContain(REF);
  });
  it("says unknown when there is no evidence, and that check and rollback are not update requests", () => {
    expect(line("go", {})).toMatch(/^Update provenance: caller unknown; qualification reference unknown/);
    expect(line("check", {})).toBe("Update provenance: none; --check is not an update request");
    expect(line("rollback", {})).toBe("Update provenance: none; --rollback is not an update request");
    expect(line("go", { HOME_UPDATE_CALLER_KIND: "" })).toBe("Update provenance: caller unknown; qualification reference absent");
  });
  it("reports provenance for check and rollback when the runner did supply it", () => {
    expect(line("rollback", { HOME_UPDATE_CALLER_KIND: "client" })).toBe("Update provenance: caller generic client; qualification reference absent");
  });
  it.each([
    ["an unknown kind", { HOME_UPDATE_CALLER_KIND: "person" }],
    ["a plugin with no id", { HOME_UPDATE_CALLER_KIND: "plugin" }],
    ["a plugin with an empty id", { HOME_UPDATE_CALLER_KIND: "plugin", HOME_UPDATE_CALLER_PLUGIN_ID: "" }],
    ["a plugin id with a space", { HOME_UPDATE_CALLER_KIND: "plugin", HOME_UPDATE_CALLER_PLUGIN_ID: "a b" }],
    ["a plugin id with a trailing newline", { HOME_UPDATE_CALLER_KIND: "plugin", HOME_UPDATE_CALLER_PLUGIN_ID: "tasks\n" }],
    ["a plugin id with a leading newline", { HOME_UPDATE_CALLER_KIND: "plugin", HOME_UPDATE_CALLER_PLUGIN_ID: "\ntasks" }],
    ["a plugin id with an escape", { HOME_UPDATE_CALLER_KIND: "plugin", HOME_UPDATE_CALLER_PLUGIN_ID: "a\u001b[31m" }],
    ["a plugin id with a non-ASCII letter", { HOME_UPDATE_CALLER_KIND: "plugin", HOME_UPDATE_CALLER_PLUGIN_ID: "tâsks" }],
    ["a plugin id of 129 characters", { HOME_UPDATE_CALLER_KIND: "plugin", HOME_UPDATE_CALLER_PLUGIN_ID: "a".repeat(129) }],
    ["a client that names a plugin", { HOME_UPDATE_CALLER_KIND: "client", HOME_UPDATE_CALLER_PLUGIN_ID: "tasks" }],
    ["a kind with a trailing newline", { HOME_UPDATE_CALLER_KIND: "client\n" }],
    ["a kind in other case", { HOME_UPDATE_CALLER_KIND: "Client" }],
  ] as [string, Env][])("is unknown for %s", (_n, env) => {
    expect(line("go", env)).toMatch(/^Update provenance: caller unknown; /);
  });
  it("accepts a plugin id of exactly 128 characters", () => {
    expect(line("go", { HOME_UPDATE_CALLER_KIND: "plugin", HOME_UPDATE_CALLER_PLUGIN_ID: "a".repeat(128) })).toBe(`Update provenance: caller plugin ${"a".repeat(128)}; qualification reference absent`);
  });
  it.each([
    ["a space", "a b"], ["a trailing newline", `${REF}\n`], ["a leading newline", `\n${REF}`], ["a tab", "a\tb"], ["a carriage return", "a\rb"],
    ["a control byte", "a\u0001b"], ["DEL", "a\u007fb"], ["a non-ASCII letter", "qüal"], ["257 characters", "x".repeat(257)],
  ])("calls a reference with %s invalid and prints none of it", (_n, ref) => {
    const out = line("go", { HOME_UPDATE_CALLER_KIND: "client", HOME_UPDATE_MIGRATION_QUALIFICATION_REF: ref });
    expect(out).toBe("Update provenance: caller generic client; qualification reference invalid (not shown)");
  });
  it("accepts references of 1 and 256 characters, and every printable non-space ASCII character", () => {
    for (const ref of ["a", "x".repeat(256), "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~09azAZ"]) {
      expect(line("go", { HOME_UPDATE_CALLER_KIND: "client", HOME_UPDATE_MIGRATION_QUALIFICATION_REF: ref })).toBe("Update provenance: caller generic client; qualification reference present");
    }
  });
});

describe("the report written by --check", () => {
  function check(env: Env) {
    const root = mkdtempSync(join(tmpdir(), "ihyp-"));
    dirs.push(root);
    const data = join(root, "data");
    mkdirSync(data);
    const db = new Database(join(data, "data.db"));
    db.exec("CREATE TABLE migration_log (version INTEGER); CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
    db.prepare("INSERT INTO schema_meta VALUES ('schema_version', 3)").run();
    db.close();
    const bb = join(root, "bb");
    writeFileSync(bb, `#!/bin/sh\nif [ "$2" = list ]; then echo '{"plugins":[{"id":"autarch","enabled":true,"status":"running"}]}'; exit 0; fi\n`);
    chmodSync(bb, 0o755);
    const out = join(root, "out");
    mkdirSync(out);
    const r = spawnSync("bash", [SCRIPT, "--check"], { env: { PATH: process.env.PATH!, HOME: root, HOME_YOUR_MOVE_OUT_DIR: out, HOME_YOUR_MOVE_TEST_DATA_DIR: data, HOME_YOUR_MOVE_TEST_BB: bb, ...env }, encoding: "utf8" });
    const sub = join(out, readdirSync(out)[0]!);
    const files = readdirSync(sub).map((f) => readFileSync(join(sub, f), "utf8"));
    return { r, report: readFileSync(join(sub, "report.txt"), "utf8"), log: readFileSync(join(sub, "install.log"), "utf8"), everything: [r.stdout, r.stderr, ...files].join("\n") };
  }
  it("carries the caller line and never the raw reference, in the report, the log, stdout or any output file", () => {
    const { r, report, log, everything } = check({ HOME_UPDATE_CALLER_KIND: "plugin", HOME_UPDATE_CALLER_PLUGIN_ID: "tasks", HOME_UPDATE_MIGRATION_QUALIFICATION_REF: REF });
    expect(r.status).toBe(0);
    const want = "Update provenance: caller plugin tasks; qualification reference present";
    expect(report).toContain(want);
    expect(log).toContain(want);
    expect(r.stdout).toContain(want);
    expect(everything).not.toContain(REF);
  });
  it("says it is not an update request when no evidence was supplied", () => {
    const { r, report } = check({});
    expect(r.status).toBe(0);
    expect(report).toContain("Update provenance: none; --check is not an update request");
  });
  it("an invalid reference is reported invalid, still not printed, and does not fail the check", () => {
    const { r, report, everything } = check({ HOME_UPDATE_CALLER_KIND: "client", HOME_UPDATE_MIGRATION_QUALIFICATION_REF: "has space" });
    expect(r.status).toBe(0);
    expect(report).toContain("Update provenance: caller generic client; qualification reference invalid (not shown)");
    expect(everything).not.toContain("has space");
  });
});
