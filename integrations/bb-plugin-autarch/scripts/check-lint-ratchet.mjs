#!/usr/bin/env node
// Shrink-only ledger for lint escapes in the Home plugin: `as unknown as`,
// `as any`, lint-disable comments and oxlint warnings, counted per file. A
// change that raises any count, or adds a file that carries one, fails. A change
// that lowers one must regenerate the baseline with --write so the win shows in
// the diff. --write refuses to raise a count.
//
//   node scripts/check-lint-ratchet.mjs           check live counts against lint-lock.json (exact); also fails while oxlint reports an error,
//                                                 but only after the counts have been compared and reported
//   node scripts/check-lint-ratchet.mjs --write   regenerate the baseline (refuses to raise; creates it when absent)
//   node scripts/check-lint-ratchet.mjs --list    print the live counts
//
// LINT_RATCHET_ROOT=<dir> points the CLI at another tree (tests use it).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const KINDS = ["as_unknown_as", "as_any", "lint_disable", "oxlint_warning"];
const SKIP = new Set(["node_modules", "dist", ".git"]);
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SELF = "scripts/check-lint-ratchet.mjs";
// Whitespace and comments may sit between the tokens of a cast.
const GAP = "(?:\\s|/\\*[\\s\\S]*?\\*/|//[^\\n\\r\\u2028\\u2029]*[\\n\\r\\u2028\\u2029])+";

export function countEscapes(text) {
  return {
    as_unknown_as: (text.match(new RegExp(`\\bas${GAP}unknown${GAP}as\\b`, "g")) ?? []).length,
    as_any: (text.match(new RegExp(`\\bas${GAP}any\\b`, "g")) ?? []).length,
    lint_disable: (text.match(/\b(?:eslint|oxlint)-disable/g) ?? []).length,
  };
}

export function scanTree(root) {
  const out = {};
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(e.name) || e.name.startsWith(".")) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && SOURCE.test(e.name)) {
        const rel = relative(root, p).split(sep).join("/");
        if (rel === SELF) continue;
        const c = countEscapes(readFileSync(p, "utf8"));
        if (c.as_unknown_as || c.as_any || c.lint_disable) out[rel] = c;
      }
    }
  };
  walk(root);
  return out;
}

export function mergeWarnings(counts, perFile) {
  const out = JSON.parse(JSON.stringify(counts));
  for (const [file, n] of Object.entries(perFile)) {
    out[file] ??= { as_unknown_as: 0, as_any: 0, lint_disable: 0 };
    out[file].oxlint_warning = n;
  }
  return out;
}

function n(entry, kind) {
  return entry?.[kind] ?? 0;
}

// diff returns what rose and what fell between the baseline and the live counts.
export function diff(base, live) {
  const rose = [];
  const fell = [];
  for (const file of new Set([...Object.keys(base), ...Object.keys(live)])) {
    for (const kind of KINDS) {
      const b = n(base[file], kind);
      const l = n(live[file], kind);
      if (l > b) rose.push(`${file}: ${kind} ${b} -> ${l}`);
      else if (l < b) fell.push(`${file}: ${kind} ${b} -> ${l}`);
    }
  }
  return { rose, fell };
}

export function normalize(counts) {
  const out = {};
  for (const file of Object.keys(counts).sort()) {
    const e = {};
    for (const kind of KINDS) if (n(counts[file], kind)) e[kind] = n(counts[file], kind);
    if (Object.keys(e).length) out[file] = e;
  }
  return out;
}

function oxlintWarnings(root, threads) {
  const bin = join(root, "node_modules", ".bin", "oxlint");
  const args = ["-c", ".oxlintrc.json", "-f", "json"];
  if (threads) args.push(`--threads=${threads}`);
  let raw;
  try {
    raw = execFileSync(bin, [...args, "."], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 });
  } catch (e) {
    if (e.stdout) raw = e.stdout;
    else throw e;
  }
  const d = JSON.parse(raw);
  const errors = d.diagnostics.filter((x) => x.severity === "error");
  const per = {};
  for (const x of d.diagnostics) if (x.severity === "warning") per[x.filename] = (per[x.filename] ?? 0) + 1;
  return { per, errors };
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const root = env.LINT_RATCHET_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");
  const lock = join(root, "lint-lock.json");
  const noOxlint = env.LINT_RATCHET_NO_OXLINT === "1";
  let live = scanTree(root);
  // Errors do not stop the comparison: the ledger must keep shrinking while a few errors are still being cleared. They fail
  // the check on their own, after the counts have been compared and reported.
  let errorCount = 0;
  if (!noOxlint) {
    const { per, errors } = oxlintWarnings(root, env.OXLINT_THREADS);
    errorCount = errors.length;
    live = mergeWarnings(live, per);
  }
  live = normalize(live);
  // --list and --write still do their work while errors remain (the ledger has to be able to shrink), but their status
  // stays a failure, so a script that trusts the exit code never accepts a tree that has an error.
  const errorNote = () => console.error(`oxlint reports ${errorCount} error(s); run: npx oxlint -c .oxlintrc.json .`);
  if (argv.includes("--list")) {
    console.log(JSON.stringify(live, null, 2));
    if (errorCount) errorNote();
    return errorCount ? 1 : 0;
  }
  const base = existsSync(lock) ? JSON.parse(readFileSync(lock, "utf8")) : {};
  const { rose, fell } = diff(base, live);
  if (argv.includes("--write")) {
    if (rose.length && existsSync(lock)) {
      console.error("refusing to raise the ledger:\n  " + rose.join("\n  "));
      return 1;
    }
    writeFileSync(lock, JSON.stringify(live, null, 2) + "\n");
    console.log(`wrote ${lock}`);
    if (errorCount) errorNote();
    return errorCount ? 1 : 0;
  }
  let failed = false;
  if (rose.length) {
    console.error("lint escapes rose (remove them, do not raise the ledger):\n  " + rose.join("\n  "));
    failed = true;
  }
  if (fell.length) {
    console.error("lint escapes fell; regenerate the ledger with `node scripts/check-lint-ratchet.mjs --write`:\n  " + fell.join("\n  "));
    failed = true;
  }
  if (errorCount) {
    errorNote();
    failed = true;
  }
  if (failed) return 1;
  console.log("lint ratchet: ok");
  return 0;
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) process.exit(main());
