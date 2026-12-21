import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { divAttributes } from "./markup.ts";
import * as ts from "./transpile.ts";
import { hasWork, makeDraft, readDraft, takeDraft, type DraftState } from "../src/lib/drafts.ts";
import { pristine } from "../src/lib/conflictRows.ts";
import { linesOf, workingText } from "../src/lib/conflicts.ts";
import { EMPTY_RANGES, syntaxLanguage } from "../src/lib/browseCodeSyntax.ts";
import { indexedSyntaxLines, indexedSyntaxText, lineSyntaxRanges, syntaxBlockOf } from "../src/lib/syntaxViewport.ts";
import type { ConflictFile } from "../src/lib/types.ts";

function deferred<T>() { let resolve!: (v: T) => void, reject!: (e: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const file = (stages: string, worktree: string): ConflictFile => ({ path: "a.txt", stages, worktree, text: true, base: true, ours: true, theirs: true, binary: false, link: false, renamed: null, openEnd: false, chunks: [{ kind: "conflict", ours: ["ours"], base: ["base"], theirs: ["theirs"] }] });

// Run the component's real async file loader with controllable API completions.
function loader(state = takeDraft(null, "merge", ["a.txt"])) {
  const requests: ReturnType<typeof deferred<ConflictFile>>[] = [];
  const api = { conflictFile: () => { const d = deferred<ConflictFile>(); requests.push(d); return d.promise; } };
  const source = fs.readFileSync(new URL("../src/lib/ConflictsView.svelte", import.meta.url), "utf8");
  const start = source.indexOf("  async function open(");
  const end = source.indexOf("  $effect", start);
  const js = ts.transpile(source.slice(start, end), { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  const value = Function("state", "api", "hasWork", "workingText", "pristine", `
    let {choices, texts, stages, results, old} = state;
    let preview, openTicket = 0, current = null, file = null, error = null;
    let at = -1, leaving = false, comparing = false, draftAt = 1000;
    const flushEditors = () => {}, writeResult = () => {};
    ${js}
    return { open, get current() { return current; }, get file() { return file; }, get error() { return error; },
      get state() { return {...state, choices, texts, stages, results, old}; } };
  `)(state, api, hasWork, workingText, pristine);
  return { value, requests };
}

// Partial external work is the initial result. Restart keeps a fitting draft; an external
// edit with unchanged index stages invalidates that draft and is shown instead.
{
  const l = loader();
  const first = l.value.open("a.txt");
  l.requests[0].resolve(file("index\nworktree:one", "partial\r\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> topic\n"));
  await first;
  const saved = l.value.state as DraftState;
  assert.equal(saved.texts.get("a.txt")?.text, l.value.file.worktree);
  saved.texts.set("a.txt", { text: "draft edit\r\n", start: l.value.file.worktree, stray: 0 });
  const disk = readDraft(JSON.parse(JSON.stringify(makeDraft("merge", saved, ["a.txt"], 5000))));
  const restarted = loader(takeDraft(disk, "merge", ["a.txt"]));
  const same = restarted.value.open("a.txt");
  restarted.requests[0].resolve(file("index\nworktree:one", "old working text"));
  await same;
  assert.equal(restarted.value.state.texts.get("a.txt").text, "draft edit\r\n");
  const refresh = restarted.value.open("a.txt", true);
  restarted.requests[1].resolve(file("index\nworktree:two", "new external solution\r\n"));
  await refresh;
  assert.equal(restarted.value.state.texts.get("a.txt").text, "new external solution\r\n");
  assert.equal(restarted.value.state.old.get("a.txt").result, "draft edit\r\n");
}

// Out-of-order reads of the same path cannot replace a newer version, or resurrect a file
// after an external git add removed it from the conflicted list.
for (const resolved of [false, true]) {
  const l = loader();
  const old = l.value.open("a.txt");
  const fresh = l.value.open(resolved ? null : "a.txt", true);
  if (!resolved) l.requests[1].resolve(file("new", "new result"));
  await fresh;
  l.requests[0].resolve(file("old", "obsolete result"));
  await old;
  assert.equal(l.value.file?.stages ?? null, resolved ? null : "new");
  assert.equal(l.value.current, resolved ? null : "a.txt");
}

test("the palette and change shortcuts target this tab even when a later tab also has conflicts", () => {
  const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
  const palette = app.slice(app.indexOf("    if (operation?.conflicted) add("), app.indexOf('    add("undo",'));
  const step = app.slice(app.indexOf("  function stepAnyChange("), app.indexOf("  /** The answer a key gives"));
  const compile = ts.transpile(`
    const operation = { conflicted: 1 }, showConflicts = true;
    const commands = new Map(), add = (name, action) => commands.set(name, action);
    ${palette}
    ${step}
    return { apply: commands.get("applyNonConflicting"), step: stepAnyChange };
  `, { target: ts.ScriptTarget.ES2022 });
  const mount = Function("conflictView", "conflictSteps", compile);
  const calls: string[] = [];
  const editor = (id: string) => ({
    applyAll: () => calls.push(id + ":apply"),
    stepConflict: (by: number) => calls.push(id + ":" + by),
  });
  const a = editor("a"), b = editor("b");
  const last = { applyAll: b.applyAll, step: b.stepConflict };
  for (const tab of [a, b, a]) {
    const commands = mount(tab, last);
    commands.apply();
    commands.step(1);
  }
  assert.deepEqual(calls, ["a:apply", "a:1", "b:apply", "b:1", "a:apply", "a:1"]);
});

test("deactivating a tab releases syntax without unmounting the editor and its undo stack", async () => {
  const view = fs.readFileSync(new URL("../src/lib/ConflictsView.svelte", import.meta.url), "utf8");
  const loadSides = view.slice(view.indexOf("  let stageSources ="), view.indexOf("  function sideRanges("));
  const loading = view.slice(view.indexOf("  const loadingSides ="), view.indexOf("  const rows = $derived(mapped"));
  const script = view.slice(view.indexOf("  type ResultSyntax"), view.indexOf("  function resultRanges("));
  const ranges = view.slice(view.indexOf("  function resultRanges("), view.indexOf("  /** Tints of the text"));
  const file = {
    path: "conflict.ts", stages: "index", base: true, ours: true, theirs: true, text: true,
    chunks: [{ kind: "same", lines: ["let keep"] }, { kind: "conflict", ours: ["let old"], theirs: ["var new"], base: [] }],
  };
  type Source = { text: string; lines: number[] };
  const requests: { wanted: boolean[]; data: ReturnType<typeof deferred<[null, Source, Source]>> }[] = [];
  const sources = (label: string): [null, Source, Source] => [
    null, { text: `side ours ${label}`, lines: [1] }, { text: `side theirs ${label}`, lines: [1] },
  ];
  const api = { conflictSyntax(path: string, version: string, wanted: boolean[]) {
    assert.equal(path, "conflict.ts");
    assert.equal(version, "index");
    const data = deferred<[null, Source, Source]>();
    requests.push({ data, wanted });
    return data.promise;
  } };
  const old = Uint32Array.of(0, 3, 0, 9, 12, 0);
  const runs: { theme: string; inherit: unknown; settled: boolean; disposed: boolean; ready: () => void }[] = [];
  const sideRuns: { disposed: boolean; theme: string }[] = [];
  const syntaxLayer = (_path: string, source: NonNullable<ReturnType<typeof indexedSyntaxLines>>, theme: string, _delay: number, inherit: unknown, ready: () => void) => {
    source.prefix(source.lines);
    if (source.text.startsWith("side ")) {
      const current = { disposed: false, theme };
      sideRuns.push(current);
      return { source, viewport: { dispose: () => { current.disposed = true; }, setTheme: (theme: string) => { current.theme = theme; } } };
    }
    const run = { theme, inherit, settled: false, disposed: false, ready };
    runs.push(run);
    const first = runs.length === 1;
    return {
      source,
      ranges: () => !run.disposed && first ? old : undefined,
      viewport: {
        setTheme: (theme: string) => { run.theme = theme; },
        checkpoint: (through: number) => ({ id: 1, through }),
        snapshot: () => first ? () => old : undefined,
        settled: () => run.settled,
        dispose: () => { run.disposed = true; },
      },
    };
  };
  const js = ts.transpile(`
    function mount() {
      const syntaxStages = ["base", "ours", "theirs"];
      const showBase = false, step="merge", lineByLine=true, deleted=null;
      const starts = [1, 2];
      const sides = { left: "ours", right: "theirs" };
      let picked = $state.raw(["left"]);
      let active = $state(true);
      let theme = $state("ayu/light");
      const diffSyntaxTheme = () => theme;
      const asText = false, comparing = false;
      const scope = { isActive: () => active };
      ${loadSides}
      ${loading}
      ${script}
      ${ranges}
      return {
        resultRanges,
        theme: (value) => { theme = value; },
        change: (choice) => { picked = [choice]; },
        show: (value) => { active = value; },
        get sideLoad() { return sideLoad; },
        get loading() { return loadingSides; },
        get sources() { return stageSources; },
        get highlighted() { return highlightedSides; },
        get current() { return resultCode; },
        get previous() { return previousResult; },
      };
    }
  `, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
  const compiled = compileModule(js, { filename: "conflictResult.svelte.js" }).js.code
    .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  let dispose = () => {};
  const create = Function("$", "api", "file", "indexedSyntaxLines", "indexedSyntaxText", "syntaxLanguage", "linesOf", "syntaxBlockOf", "syntaxLayer",
    "lineSyntaxRanges", "EMPTY_RANGES", "untrack", "tick", "onDestroy", `${compiled}; return mount;`)(
    runtime, api, file, indexedSyntaxLines, indexedSyntaxText, syntaxLanguage, linesOf, syntaxBlockOf, syntaxLayer, lineSyntaxRanges,
    EMPTY_RANGES, runtime.untrack, async () => {}, (callback: () => void) => { dispose = callback; },
  );
  let state!: ReturnType<typeof create>;
  const close = runtime.effect_root(() => { state = create(); });
  try {
    runtime.flush();
    assert.equal(state.resultRanges("let old", 1, 0).length, 1);
    assert.equal(state.loading, true);
    assert.deepEqual(requests[0].wanted, [false, true, true]);
    const initialLoad = state.sideLoad;
    requests[0].data.resolve(sources("initial"));
    await Promise.resolve();
    assert.equal(state.highlighted.ours.source.text, "side ours initial");
    assert.equal(state.loading, false);
    state.change("right");
    runtime.flush();
    assert.equal(runs[0].disposed, true);
    assert.deepEqual(runs[1].inherit, { id: 1, through: 0 });
    assert.equal(state.resultRanges("let keep", 0, 0).length, 1);
    assert.equal(state.resultRanges("var new", 1, 0).length, 0);

    runs[1].settled = true;
    runs[1].ready();
    await Promise.resolve();
    assert.equal(state.previous, undefined);

    state.show(false);
    runtime.flush();
    assert.equal(runs[1].disposed, true);
    assert.equal(state.current, undefined);
    assert.equal(initialLoad.alive, false);
    assert.equal(state.sideLoad, undefined);
    assert.equal(state.loading, false, "Reading conflict would destroy the local editor session");
    assert.equal(state.sources.ours.text, "side ours initial");
    assert.deepEqual(state.highlighted, {});
    assert.ok(sideRuns.every(({ disposed }) => disposed));

    state.show(true);
    runtime.flush();
    assert.equal(state.loading, false, "the current snapshot remains usable while syntax reloads");
    assert.equal(state.current.source.text, "let keep\nvar new\n");
    assert.deepEqual(requests[1].wanted, [false, true, true]);
    state.show(false);
    runtime.flush();
    state.show(true);
    runtime.flush();
    requests[1].data.resolve(sources("obsolete"));
    await Promise.resolve();
    assert.deepEqual(state.highlighted, {});
    requests[2].data.resolve(sources("current"));
    await Promise.resolve();
    assert.equal(state.highlighted.ours.source.text, "side ours current");
    assert.equal(state.highlighted.theirs.source.text, "side theirs current");
    const beforeTheme = state.current;
    const beforeSides = state.highlighted;
    const count = requests.length;
    state.theme("ayu/dark");
    runtime.flush();
    assert.equal(requests.length, count, "retokenization must not reload the conflict from Git");
    assert.equal(state.current, beforeTheme);
    assert.equal(state.highlighted, beforeSides);
    assert.equal(runs.at(-1)?.theme, "ayu/dark");
    assert.ok(sideRuns.slice(-2).every(({ theme }) => theme === "ayu/dark"));
  } finally { close(); dispose(); }
});

test("the editor stays locked after Save and Stage until the next conflict is selected", async () => {
  const view = fs.readFileSync(new URL("../src/lib/ConflictsView.svelte", import.meta.url), "utf8");
  const fields = view.slice(view.indexOf("  let preview ="), view.indexOf("  const groups ="));
  const save = view.slice(view.indexOf("  async function save("), view.indexOf("  const resolved ="));
  const reload = view.slice(view.indexOf("  async function reload("), view.indexOf("  async function loadDraft("));
  const lock = divAttributes(view, "editing").find(attr => attr.type === "Attribute" && attr.name === "inert");
  assert.ok(lock?.type === "Attribute" && lock.value !== true, "Missing editor inert binding");
  const value = Array.isArray(lock.value) ? lock.value[0] : lock.value;
  assert.equal(value.type, "ExpressionTag");
  const inert = view.slice(value.start + 1, value.end - 1);
  const js = ts.transpile(`
    function mount(run, api) {
      const conflicted = ["a", "b", "c"], reviewing = false;
      const history = { head: {} }, op = { kind: "merge" }, flushEditors = () => {};
      let current = "b", seen = conflicted, tree, error, step = "merge::", openTicket = 0, reloadTicket = 0;
      const open = path => { current = path; };
      ${fields}
      ${save}
      ${reload}
      return { save, reload, get inert() { return ${inert}; }, get current() { return current; } };
    }
  `, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
  const compiled = compileModule(js, { filename: "conflictSave.svelte.js" }).js.code
    .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  const mount = Function("$", compiled + "\nreturn mount;")(runtime);
  for (const success of [true, false]) {
    const done = deferred<boolean>();
    const tree = deferred<{ conflicted: { path: string }[] }>();
    const state = mount(async (request: { after: () => void }) => {
      const ok = await done.promise;
      if (ok) request.after();
      return ok;
    }, { workingTree: () => tree.promise });
    const result = state.save({});
    assert.equal(state.inert, true);
    done.resolve(success);
    await result;
    assert.equal(state.inert, success, "only a successful stage waits for the file list");
    const refresh = state.reload();
    assert.equal(state.inert, success);
    tree.resolve({ conflicted: (success ? ["a", "c"] : ["a", "b", "c"]).map(path => ({ path })) });
    await refresh;
    assert.equal(state.current, success ? "c" : "b");
    assert.equal(state.inert, false);
  }
});

test("applyAll keeps input made while reading another path", async () => {
  const view = fs.readFileSync(new URL("../src/lib/ConflictsView.svelte", import.meta.url), "utf8");
  const source = view.slice(
    view.indexOf("async function applyAll("),
    view.indexOf("  /** How many conflicts of", view.indexOf("async function applyAll(")),
  );
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022 });
  const load = deferred<ConflictFile>();
  const run = Function(
    "load",
    `
    let applying=false,reviewing=false,step="merge",current="a",file=null,choices=new Map(),texts=new Map(),stages=new Map(),results=new Map();
    const scope={isActive:()=>true},saving=false;
    const conflicted=["b"],api={conflictFile:()=>load.promise},confirm={say(){},fail(e){throw e}},reloadTicket=1;
    ${js}
    const pending=applyAll();
    choices=new Map(choices).set("a",["right"]);
    return pending.then(()=>choices.get("a"));
  `,
  )(load);
  load.resolve({ ...file("s", ""), chunks: [], worktree: null });
  assert.deepEqual(await run, ["right"]);
});

test("untouched working text saved by v1 opens as choices, edits stay verbatim", async () => {
  const working = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> refs/heads/weekend\n";
  for (const text of [working, working.replace("ours","manual")]) {
    const draft = readDraft({version:1, step:"merge", savedAt:1, seen:["a.txt"], old:[], files:[
      {path:"a.txt",stages:"s",choices:[null],text:{start:working,text,stray:0},result:""},
    ]});
    const l=loader(takeDraft(draft,"merge",["a.txt"]));
    const pending=l.value.open("a.txt");
    l.requests[0].resolve(file("s",working));
    await pending;
    assert.equal(l.value.state.texts.get("a.txt")?.text, text===working?undefined:text);
  }
});

test("modify/delete migrates a saved text replacement to comparison only, including empty deletions", async () => {
  for (const text of ["", "old edited content\n"]) {
    for (const side of ["ours", "theirs"] as const) {
      const state = takeDraft(null, "merge", ["a.txt"]);
      state.stages.set("a.txt", "s");
      state.texts.set("a.txt", { text, start: "", stray: 0 });
      state.choices.set("a.txt", [null]);
      const again = () => takeDraft(readDraft(JSON.parse(JSON.stringify(makeDraft("merge", state, ["a.txt"], 1000)))), "merge", ["a.txt"]);
      const l = loader(again());
      const pending = l.value.open("a.txt");
      l.requests[0].resolve({ ...file("s", "kept\n"), [side]: false, chunks: [] });
      await pending;
      assert.equal(l.value.error, null);
      const restored = l.value.state as DraftState;
      assert.equal(restored.texts.has("a.txt"), false);
      assert.equal(restored.old.get("a.txt")?.result, text);
      assert.deepEqual(restored.choices.get("a.txt"), [null]);
      const disk = makeDraft("merge", restored, ["a.txt"], 2000);
      assert.equal(takeDraft(disk, "merge", ["a.txt"]).old.get("a.txt")?.result, text);
    }
  }
});
