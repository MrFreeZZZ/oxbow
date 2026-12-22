import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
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

test("a failed add preview permits a new validation during save", async () => {
  const confirm = { request: null as Request | null, phase: "ask", change(request: Request) { this.request = request; } };
  let saved = false;
  const prefs = { patternSnapshot: () => ({ revision: 1, patterns: [] }), get: () => [], savePatterns: async () => { saved = true; } };
  const request = Function("api", "prefs", "confirm", ts.transpile(sheets) + ";return patternRequest;")(
    { validateSecretPatterns: async () => { throw new Error("offline"); } }, prefs, confirm);
  confirm.request = request("TEST_*", "name");
  await turn();
  assert.equal(confirm.request!.invalid, null);
  assert.match(confirm.request!.fields![1].error!, /try again/);
  await confirm.request!.local!.run();
  assert.equal(saved, true);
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
  const failedRemoval = confirm.request!.recover!({ kind: "other", output: "Secret pattern 1 is invalid.", incoming: [], remoteTip: null, hook: null });
  assert.equal(failedRemoval?.title, "Couldn’t remove the pattern");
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

test("duplicate pattern keys keep earlier errors and apply the server error only to the last list", () => {
  const key = "oxbow.secrets.patterns";
  const first = "[false]";
  const last = JSON.stringify([{ kind: "text", pattern: "[" }]);
  const text = `{"${key}":${first},"${key}":${last}}`;
  const result = check(text, () => true, () => "Malformed list", undefined, { key: last, index: 0, message: "Invalid regex" });
  assert.deepEqual(result.problems.filter(p => p.level === "error").map(p => [text.slice(p.from, p.to), p.message]), [
    [first, "Malformed list"], [last.slice(1, -1), "Invalid regex"],
  ]);
  assert.equal(result.problems.filter(p => p.level === "warn").length, 1);
});

const prefSource = fs.readFileSync(new URL("../src/lib/prefs.svelte.ts", import.meta.url), "utf8");
const patternMessage = Function(ts.transpile(prefSource.slice(prefSource.indexOf("export function patternMessage"),
  prefSource.indexOf("function patternsProblem")).replace("export ", "")) + "return patternMessage;")();

test("pattern limits are distinguished from regex errors", () => {
  const issue = { index: 0, reason: "invalid" };
  assert.match(patternMessage({ ...issue, index: 256 }), /256/);
  assert.match(patternMessage(issue, { kind: "name", pattern: "*".repeat(65) }), /64/);
  assert.match(patternMessage(issue, { kind: "text", pattern: "я".repeat(1025) }), /2,048/);
  assert.match(patternMessage(issue, { kind: "text", pattern: "(" }), /regular expression/);
});


test("file and switch errors stay on the switch even when a valid pattern occupies index zero", () => {
  const group = source.slice(source.indexOf('title: "Secrets Check"'), source.indexOf('title: "Repository Trust"'));
  const rows = Function("prefs", "patternMessage", "prefRow",
    ts.transpile("const groups = [{" + group + "}];") + "return groups[0].rows;");
  for (const reason of ["unreadable", "invalidToggle"]) {
    for (const patterns of [[], [{ kind: "text", pattern: "first" }]]) {
      const problem = { reason, index: 0 };
      const prefs = { get: (key: string) => key === "oxbow.secrets.patterns" ? patterns : true, secretPatternsProblem: problem };
      const items = rows(prefs, patternMessage, (_key: string, _label: string, _kind: string, options: object) => options);
      assert.equal(items[0].sub(), patternMessage(problem));
      if (patterns.length) assert.match(items[1].sub, /^Text:/);
      assert.equal(items.at(-1).off(), true);
    }
  }
});

// Run the editor's derived values, validation effect and Save with a controlled timer and IPC replies.
function jsonEditor(initial = "{}") {
  const code = fs.readFileSync(new URL("../src/lib/SettingsJson.svelte", import.meta.url), "utf8");
  const fragment = [
    "let text = $state(initial), baseline = $state({ raw: initial, text: initial });",
    code.slice(code.indexOf("let error ="), code.indexOf("function analyze(")),
    code.slice(code.indexOf("$effect(() => {", code.indexOf("view.state.toText(next)")), code.indexOf("function goTo(")),
    code.slice(code.indexOf("async function saveJson()"), code.indexOf("</script>")),
    `let dispatches = 0;
    view = { dispatch() { dispatches++; checked = validate(text); } };
    const editor = {
      edit(value) { queued = null; text = value; checked = validate(value); },
      save: saveJson,
      status() { return { checking, failed, errors: errors.length, dispatches }; }
    };`,
  ].join("\n");
  const compiled = compileModule(ts.transpile(fragment, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }),
    { filename: "jsonEditor.svelte.js", generate: "client" }).js.code.replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  const writes: string[] = [];
  let timer: (() => Promise<void>) | undefined;
  let reply = Promise.withResolvers<unknown>();
  const api = {
    validateSecretPatterns: () => reply.promise,
    saveSettingsText: async (_base: string, text: string) => { writes.push(text); return text; },
  };
  let editor!: { edit(text: string): void; save(): Promise<void>; status(): { checking: boolean; failed: boolean; errors: number; dispatches: number } };
  const stop = runtime.effect_root(() => {
    editor = Function("$", "initial", "api", "check", "knownSetting", "problemOf", "patternMessage", "themeStore", "untrack", "load", "prefs",
      "setTimeout", "clearTimeout", compiled + ";return editor;")(
      runtime, initial, api, check, () => true, () => null, patternMessage, { ready: false }, runtime.untrack, () => {}, { reload() {} },
      (callback: typeof timer) => timer = callback, (callback: typeof timer) => { if (timer === callback) timer = undefined; });
  });
  return {
    ...editor, stop, writes,
    start() {
      runtime.flush();
      assert.ok(timer);
      reply = Promise.withResolvers<unknown>();
      const done = timer();
      timer = undefined;
      return { ...reply, done };
    },
  };
}

test("JSON queues Save, reuses validation for unrelated edits, ignores stale replies and retries an IPC failure", async () => {
  const editor = jsonEditor();
  const text = (pattern: string, other = false) => JSON.stringify({ "oxbow.secrets.patterns": [{ kind: "text", pattern }], other });
  try {
    editor.edit(text("first"));
    const stale = editor.start();
    editor.edit(text("second"));
    const current = editor.start();
    stale.resolve({ reason: "invalid", index: 0 });
    await stale.done;
    assert.equal(editor.status().checking, true);
    assert.equal(editor.status().dispatches, 0);
    await editor.save();
    assert.deepEqual(editor.writes, []);
    current.resolve(null);
    await current.done;
    runtime.flush();
    assert.deepEqual(editor.writes, [text("second")]);
    editor.edit(text("second", true));
    runtime.flush();
    assert.equal(editor.status().checking, false);
    assert.equal(editor.status().dispatches, 0);
    await editor.save();
    assert.deepEqual(editor.writes, [text("second"), text("second", true)]);

    editor.edit(text("third"));
    const failed = editor.start();
    failed.reject(new Error("IPC unavailable"));
    await failed.done;
    runtime.flush();
    assert.ok(editor.status().failed);
    assert.equal(editor.status().errors, 0);
    await editor.save();
    const retry = editor.start();
    retry.resolve(null);
    await retry.done;
    runtime.flush();
    assert.equal(editor.writes.at(-1), text("third"));

    editor.edit(text("["));
    const invalid = editor.start();
    await editor.save();
    invalid.resolve({ reason: "invalid", index: 0 });
    await invalid.done;
    runtime.flush();
    assert.equal(editor.status().errors, 1);
    assert.equal(editor.status().dispatches, 1);
    assert.equal(editor.writes.length, 3);
  } finally { editor.stop(); }
});

test("an unedited settings file retries a failed preview without writing it again", async () => {
  const editor = jsonEditor(JSON.stringify({ "oxbow.secrets.patterns": [{ kind: "name", pattern: "ONE" }] }));
  try {
    const failed = editor.start();
    failed.reject(new Error("offline"));
    await failed.done;
    runtime.flush();
    assert.ok(editor.status().failed);
    await editor.save();
    const retry = editor.start();
    retry.resolve(null);
    await retry.done;
    runtime.flush();
    assert.equal(editor.status().checking, false);
    assert.ok(!editor.status().failed);
    assert.deepEqual(editor.writes, []);
  } finally { editor.stop(); }
});

test("a static JSON error takes priority over an IPC retry until the error is fixed", async () => {
  const editor = jsonEditor();
  const valid = '{"oxbow.secrets.patterns":[{"kind":"name","pattern":"ONE"}],"other":1}';
  try {
    editor.edit(valid.slice(0, -1) + ',}');
    const failed = editor.start();
    failed.reject(new Error("offline"));
    await failed.done;
    runtime.flush();
    assert.ok(editor.status().errors);
    assert.ok(!editor.status().failed);
    await editor.save();
    assert.deepEqual(editor.writes, []);
    editor.edit(valid);
    runtime.flush();
    assert.ok(editor.status().failed);
    await editor.save();
    const retry = editor.start();
    retry.resolve(null);
    await retry.done;
    runtime.flush();
    assert.deepEqual(editor.writes, [valid]);
  } finally { editor.stop(); }
});
