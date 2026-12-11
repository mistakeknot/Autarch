import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { readStoredAsk } from "../askbody.js";
import { Asks } from "../asks.js";
import { cardFingerprint, parseCard, toV1 } from "../cards.js";
import { Catchup } from "../catchup.js";
import { homeCli } from "../cli.js";
import { identity, normalizedJson, revision } from "../model.js";
import { buildQueue } from "../queueview.js";
import { cleanupEnvs, rig, T1 } from "./card-rig.js";

afterEach(cleanupEnvs);

const target = { repo: "o/r", number: 211, head: "58814293" + "a".repeat(32) };
const outcome = { schema: 1, kind: "merge", target: { prs: [target] }, by_when: { after_seconds: 7200 } };

const writerFixtures = new URL("../../../testdata/pr-target-writer/", import.meta.url);
type NumberSpellingsFixture = {
  valid: { identity: string; revision: string; equivalent: string[] }[];
  invalid: string[];
};

function readNumberSpellingsFixture(raw: string): NumberSpellingsFixture {
  const fixture = "number-spellings.json";
  let spellings: NumberSpellingsFixture;
  try {
    spellings = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${fixture}: ${String(error)}`, { cause: error });
  }
  if (!Array.isArray(spellings?.valid) || spellings.valid.length === 0) {
    throw new Error(`${fixture}: valid must be a nonempty array`);
  }
  for (const [index, group] of spellings.valid.entries()) {
    if (!Array.isArray(group?.equivalent) || group.equivalent.length === 0) {
      throw new Error(`${fixture}: valid[${index}].equivalent has no first spelling`);
    }
    const [first] = group.equivalent;
    if (typeof first !== "string" || !/^[1-9][0-9]*$/.test(first)) {
      throw new Error(`${fixture}: valid[${index}].equivalent[0] must be a canonical decimal integer, got ${JSON.stringify(first)}`);
    }
  }
  return spellings;
}

it.each([
  ["missing valid", '{"invalid":[]}', "valid must be a nonempty array"],
  ["empty valid", '{"valid":[],"invalid":[]}', "valid must be a nonempty array"],
  ["non-array valid", '{"valid":{},"invalid":[]}', "valid must be a nonempty array"],
  ["missing equivalent", '{"valid":[{}],"invalid":[]}', "valid[0].equivalent has no first spelling"],
  ["empty equivalent", '{"valid":[{"equivalent":[]}],"invalid":[]}', "valid[0].equivalent has no first spelling"],
  ["decimal first", '{"valid":[{"equivalent":["211.0","211"]}],"invalid":[]}', "valid[0].equivalent[0] must be a canonical decimal integer"],
  ["exponent first", '{"valid":[{"equivalent":["2.11e2","211"]}],"invalid":[]}', "valid[0].equivalent[0] must be a canonical decimal integer"],
  ["leading zero", '{"valid":[{"equivalent":["0211","211"]}],"invalid":[]}', "valid[0].equivalent[0] must be a canonical decimal integer"],
])("rejects the number spelling fixture with %s", (_name, raw, diagnostic) => {
  expect(() => readNumberSpellingsFixture(raw)).toThrow("number-spellings.json: " + diagnostic);
});

it("names the number spelling fixture and preserves parser context for malformed JSON", () => {
  expect(() => readNumberSpellingsFixture('{"valid":'))
    .toThrow(/^number-spellings\.json: SyntaxError: .+/);
});

const numberSpellings = readNumberSpellingsFixture(readFileSync(new URL("number-spellings.json", writerFixtures), "utf8"));

function readNumberCard(number: string) {
  const description = readFileSync(new URL("flag-only.md", writerFixtures), "utf8")
    .replace('"number":211,', `"number":${number},`);
  const card = parseCard(description);
  return { card, ask: toV1(card, "thr_fixture") };
}

for (const group of numberSpellings.valid) {
  const [canonical] = group.equivalent;
  it.each(group.equivalent)("canonicalizes PR number %s when reading a card", number => {
    const baseline = readNumberCard(canonical);
    const { card, ask } = readNumberCard(number);
    expect(ask.pr_target).toEqual({ ...target, number: Number(canonical) });
    expect(identity(ask)).toBe(group.identity);
    expect(revision(ask)).toBe(group.revision);
    expect(normalizedJson(ask)).toBe(normalizedJson(baseline.ask));
    const context = { title: "Ship it?", thread: "thr_fixture", tasksProject: "fixture-project" };
    expect(cardFingerprint({ ...context, card })).toBe(cardFingerprint({ ...context, card: baseline.card }));
  });
}

it.each(numberSpellings.invalid)("refuses invalid PR number %s when reading a card", number => {
  expect(() => readNumberCard(number))
    .toThrow(/^home-ask: pr_target requires a repository, positive PR number and full lowercase head$/);
});

it.each(["flag-only", "flag-and-typed", "typed-only", "old-card"])(
  "retains the Go writer's %s card through Home restart",
  async name => {
    const r = rig({ projects: ["autarch"], projectName: "autarch" });
    const fixture = name === "old-card" ? "flag-only" : name;
    let description = readFileSync(new URL(`../../../testdata/pr-target-writer/${fixture}.md`, import.meta.url), "utf8")
      .replace('"/srv/autarch"', JSON.stringify(r.env.roots.autarch));
    if (name === "old-card") {
      description = description.replace(/"pr_target":\{[^}]+\},/, "").replace("fixture-flag-only", "fixture-old-card");
    }
    const task = r.fake.addTask(r.tp.id, { labelIds: [r.label.id], title: "Ship it?", description });
    r.fake.addComment(task.id, { threadId: "thread-x", createdAt: T1 });
    await r.poll();
    expect(r.gens(task.id)).toHaveLength(1);
    r.restart();
    const cli = homeCli({
      svc: r.svc, asks: new Asks(r.svc), catchup: new Catchup(r.svc, r.dele),
      rule: () => { throw new Error("unexpected rule"); }, isVizier: () => false,
    });
    const result = await cli.run(["get", "--request", `fixture-${name}`, "--json"], {});
    expect(result.exitCode).toBe(0);
    const view = JSON.parse(result.stdout!);
    expect(view).toMatchObject({ status: "registered", task_id: task.id, generation: 1, state: "open" });
    const row = r.gens(task.id)[0];
    const ask = readStoredAsk(row.body_json, "card")!;
    const bound = name.startsWith("flag-") ? target : undefined;
    expect(view.pr_target).toEqual(bound);
    expect(ask.pr_target).toEqual(bound);
    const queue = buildQueue(r.svc, new Asks(r.svc));
    const card = queue.rows.find(entry => entry.task_id === task.id);
    expect(card?.ask).toBeDefined();
    expect(card?.ask?.pr_target).toEqual(bound);
    expect(ask.options?.map(o => [o.id, o.kind, o.label, o.expected_outcome])).toEqual([
      ["a", "ruling-only", "A", name.endsWith("typed") || name === "typed-only" ? outcome : undefined],
      ["b", "ruling-only", "B", undefined],
    ]);
  },
);

it("retains both generations when only the verified head moves", async () => {
  const r = rig({ projects: ["autarch"], projectName: "autarch" });
  const description = readFileSync(new URL("../../../testdata/pr-target-writer/flag-only.md", import.meta.url), "utf8")
    .replace('"/srv/autarch"', JSON.stringify(r.env.roots.autarch));
  const task = r.fake.addTask(r.tp.id, { labelIds: [r.label.id], title: "Ship it?", description });
  r.fake.addComment(task.id, { threadId: "thread-x", createdAt: T1 });
  await r.poll();
  const nextHead = "b".repeat(40);
  r.edit(task, { description: description.replace(target.head, nextHead) });
  await r.poll();
  r.restart();
  const rows = r.gens(task.id);
  expect(rows.map(row => readStoredAsk(row.body_json, "card")?.pr_target)).toEqual([
    target, { ...target, head: nextHead },
  ]);
  expect(new Set(rows.map(row => row.revision)).size).toBe(2);
});
