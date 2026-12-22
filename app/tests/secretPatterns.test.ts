import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import { check } from "../src/lib/jsonCheck.ts";
import type { Request } from "../src/lib/confirm.svelte.ts";

const source = fs.readFileSync(new URL("../src/lib/settingsGit.ts", import.meta.url), "utf8");
const sheets = source.slice(source.indexOf("/** The sheet that adds a secret pattern"), source.indexOf("/** Turning the secrets check off"));
const turn = () => new Promise(resolve => setTimeout(resolve, 180));

test("Rust validates the draft against the opening list and a late answer cannot change the active request", async () => {
  const calls: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
  const writes: unknown[] = [];
  const api = { validateSecretPatterns: () => { const result = Promise.withResolvers<unknown>(); calls.push(result); return result.promise; } };
  const confirm = { request: null as Request | null, phase: "ask", change(request: Request) { this.request = request; } };
  const opened = { revision: 3, patterns: [{ kind: "name", pattern: "OLD" }] };
  let base = opened;
  const prefs = { get: () => base.patterns, patternSnapshot: () => base, savePatterns: async (...args: unknown[]) => { writes.push(args); } };
  const request = Function("api", "prefs", "confirm", "patternConflict", "patternMessage",
    ts.transpile(sheets) + ";return patternRequest;")(api, prefs, confirm, () => null, () => "Invalid");
  confirm.request = request("", "text");
  base = { revision: 4, patterns: [] };
  const edit = (value: string) => { confirm.request = confirm.request!.fields![1].text!.edit(value); };
  edit("foo(?=bar)");
  await turn();
  edit("(?i)acme");
  await turn();
  assert.equal(calls.length, 2);
  assert.ok(confirm.request!.invalid);
  calls[1].resolve(null);
  await turn();
  assert.equal(confirm.request!.invalid, null);
  calls[0].resolve({ index: 1, reason: "invalid" });
  await turn();
  assert.equal(confirm.request!.invalid, null);
  await confirm.request!.local!.run();
  assert.deepEqual(writes, [[opened, [...opened.patterns, { kind: "text", pattern: "(?i)acme" }]]]);
});

test("JSON validation points at the offending secret pattern", () => {
  const value = { kind: "text", pattern: "sample(?=x)" };
  const text = JSON.stringify({ "oxbow.secrets.patterns": [{ kind: "name", pattern: "X" }, value] });
  const result = check(text, () => true, () => null, undefined, { index: 1, message: "Invalid" });
  const problem = result.problems[0];
  assert.equal(text.slice(problem.from, problem.to), JSON.stringify(value));
  assert.equal(problem.message, "Invalid");
});

test("two add forms keep their own opening lists in either save order", async () => {
  for (const [first, second] of [["alpha", "beta"], ["beta", "alpha"]]) {
    type Pattern = { kind: string; pattern: string };
    const opening = { revision: 1, patterns: [] as Pattern[] };
    let active = opening;
    const writes: unknown[] = [];
    const open = (value: string) => {
      const prefs = {
        get: () => active.patterns,
        patternSnapshot: () => active,
        savePatterns: async (base: typeof opening, patterns: Pattern[]) => { writes.push([base, patterns]); },
      };
      const confirm = { request: null as Request | null, phase: "ask", change(next: Request) { this.request = next; } };
      const request = Function("api", "prefs", "confirm", ts.transpile(sheets) + ";return patternRequest;")(
        { validateSecretPatterns: async () => null }, prefs, confirm);
      confirm.request = request(value, "text");
      return confirm;
    };
    const a = open(first), b = open(second);
    await turn();
    assert.equal(a.request!.invalid, null);
    assert.equal(b.request!.invalid, null);
    await a.request!.local!.run();
    active = { revision: 2, patterns: [{ kind: "text", pattern: first }] };
    await b.request!.local!.run();
    assert.deepEqual(writes, [[opening, active.patterns], [opening, [{ kind: "text", pattern: second }]]]);
  }
});

test("conflicting changes keep the draft, and a reset or removal never rebases itself", async () => {
  const resets = fs.readFileSync(new URL("../src/lib/settingsReset.ts", import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  const first = { kind: "name", pattern: "SAME" };
  const second = { kind: "text", pattern: "SAME" };
  const opened = { revision: 1, patterns: [first, second] };
  const newer = { revision: 2, patterns: [second, first] };
  let base = opened;
  const writes: unknown[] = [];
  let action: { label: string; run: () => void } | undefined;
  const confirm = {
    request: null as Request | null,
    phase: "ask",
    run(next: Request) { this.request = next; },
    change(next: Request) { this.request = next; },
    say(_message: string, _tone: string, next: typeof action) { action = next; },
  };
  const prefs = {
    get: () => base.patterns,
    reload: async () => { base = newer; },
    patternSnapshot: () => base,
    savePatterns: async (...args: unknown[]) => { writes.push(args); },
  };
  const api = { validateSecretPatterns: async () => null };
  const { patternRequest, removePattern, confirmSettingReset } = Function("api", "prefs", "confirm",
    ts.transpile(resets + "\n" + sheets) + ";return { patternRequest, removePattern, confirmSettingReset };")(api, prefs, confirm);
  confirmSettingReset(["oxbow.secrets.patterns"], "Secret Patterns", "Reset");
  base = newer;
  await confirm.request!.local!.run();
  assert.deepEqual(writes.pop(), [opened, []]);
  removePattern(first);
  base = opened;
  await confirm.request!.local!.run();
  assert.deepEqual(writes.pop(), [newer, [second]]);
  const draft: Request = patternRequest("PARK_*", "name");
  const conflict = draft.recover!({ kind: "other", output: "Secret patterns changed. Reload the settings.", incoming: [], remoteTip: null, hook: null });
  assert.equal(conflict?.act?.label, "Reload Patterns");
  await conflict!.act!.run();
  assert.equal(action?.label, "Review Draft…");
  assert.deepEqual(writes, []);
  action!.run();
  await turn();
  assert.equal(confirm.request!.fields![1].text!.value, "PARK_*");
  await confirm.request!.local!.run();
  assert.deepEqual(writes.pop(), [newer, [...newer.patterns, { kind: "name", pattern: "PARK_*" }]]);
});
