// Exercise DiffView's actual batching effect with controlled IPC and real Svelte effects.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { contextLines, type Known } from "../src/lib/diffRows.ts";

const view = fs.readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8");
const effect = view.slice(view.indexOf("  // How long each file drawn is,"), view.indexOf("  /** Starts of the blocks"));
const key = view.slice(view.indexOf("  const newContextSource"), view.indexOf("  /** What a file draws"));
const source = `
  let items = $state.raw([]);
  let whole = $state(false);
  let active = $state(true);
  const scope = { isActive: () => active };
  const viewKey = $derived(nav.repo);
  const ignoring = false;
  const shown = $derived({ files: items });
  ${key}
  $effect.pre(retainContexts);
  ${effect}
  return {
    set: (files) => items = files,
    totals: () => [...contexts.values()].map(({ total }) => total.value).filter((value) => value !== undefined),
    context: (diff) => contextOf(openKey(diff)),
    effectiveTotal: (diff) => contextTotal(contextOf(openKey(diff))),
    active: (value) => active = value,
  };
`;
const compiled = compileModule(ts.transpile(`function start() { ${source} }`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), { filename: "totals.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");

function diff(path: string, id = path, extra = {}) {
  return { file: { path }, old: { kind: "blob", id }, hunks: [{}], ...extra };
}
function fixture() {
  const calls: { sources: unknown[]; resolve: (counts: (number | null)[]) => void; reject: (reason: unknown) => void }[] = [];
  const repo = runtime.state("first");
  const nav = { get repo() { return runtime.get(repo); }, set repo(value: string) { runtime.set(repo, value); } };
  let destroy!: () => void;
  const start = Function("$", "api", "nav", "onDestroy", "isFolded", "special", "untrack", "reactiveSlot", `${compiled}; return start;`)(runtime,
    { sourceTotals: (sources: unknown[]) => new Promise((resolve, reject) => calls.push({ sources, resolve, reject })) },
    nav, (callback: () => void) => { destroy = callback; }, (diff: any) => !!diff.folded, (diff: any) => !!diff.special,
    runtime.untrack, () => {
      const state = runtime.state<number | null | undefined>(undefined);
      return { get value() { return runtime.get(state); }, set value(next) { runtime.set(state, next); } };
    });
  let state!: {
    set: (files: unknown[]) => void;
    totals: () => (number | null)[];
    context: (file: unknown) => { opened: { value?: { runs: Known; end: number } }; total: { value?: number | null } };
    effectiveTotal: (file: unknown) => number | null;
    active: (value: boolean) => void;
  };
  const stop = runtime.effect_root(() => { state = start(); });
  runtime.flush();
  return { calls, nav, state, stop() { destroy(); stop(); } };
}
async function settle() { await new Promise<void>((resolve) => setImmediate(resolve)); runtime.flush(); }

test("totals use one IPC per batch, deduplicate sources and preserve per-file failures", async () => {
  const f = fixture();
  try {
    f.state.set([diff("a", "same"), diff("b", "same"), diff("bad"), diff("folded", "folded", { folded: true }), diff("special", "special", { special: true })]);
    runtime.flush();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].sources.length, 2);
    f.calls[0].resolve([20, null]);
    await settle();
    assert.deepEqual(f.state.totals(), [20, 20, null]);
    assert.equal(f.calls.length, 1, "writing totals does not schedule another request");
    const calls = f.calls.length;
    f.state.set([diff("a", "same"), diff("b", "same"), diff("bad")]);
    runtime.flush();
    assert.equal(f.calls.length, calls, "cached sources need no new IPC");
    f.state.set([diff("a", "same"), diff("new")]);
    runtime.flush();
    assert.deepEqual(f.calls.at(-1)!.sources, [{ kind: "blob", id: "new" }]);
    f.calls.at(-1)!.reject(new Error("read failed"));
    await settle();
    assert.deepEqual(f.state.totals(), [20]);
  } finally { f.stop(); }
});

test("totals ignore removed files, previous repositories and a destroyed view", async () => {
  const f = fixture();
  f.state.set([diff("a"), diff("b")]);
  runtime.flush();
  f.state.set([diff("a")]);
  runtime.flush();
  f.calls[0].resolve([10, 20]);
  await settle();
  assert.deepEqual(f.state.totals(), [10]);
  f.state.set([diff("c")]);
  runtime.flush();
  f.nav.repo = "second";
  f.calls[1].resolve([30]);
  await settle();
  assert.deepEqual(f.state.totals(), []);
  f.state.set([diff("a")]);
  runtime.flush();
  assert.equal(f.calls.length, 4, "the same path/blob in another repo has a separate key");
  f.stop();
  f.calls.at(-1)!.resolve([40]);
  await settle();
  assert.deepEqual(f.state.totals(), []);
});

test("totals are freed in the background and re-read for a fresh worktree diff", async () => {
  const f = fixture();
  try {
    const old = { kind: "worktree", path: "file" };
    f.state.set([diff("file", "", { old })]);
    runtime.flush();
    f.calls[0].resolve([10]);
    await settle();
    assert.deepEqual(f.state.totals(), [10]);
    f.state.set([diff("file", "", { old })]);
    runtime.flush();
    assert.deepEqual(f.state.totals(), []);
    f.calls[1].resolve([12]);
    await settle();
    assert.deepEqual(f.state.totals(), [12]);
    f.state.active(false);
    runtime.flush();
    assert.deepEqual(f.state.totals(), []);
    f.state.active(true);
    runtime.flush();
    assert.equal(f.calls.length, 3);
    f.state.set([]);
    f.calls[2].resolve([15]);
    await settle();
    assert.deepEqual(f.state.totals(), []);
  } finally { f.stop(); }
});

test("switching tabs frees totals and keeps opened context for files still in the view", async () => {
  const f = fixture();
  try {
    const file = diff("file");
    f.state.set([file]);
    runtime.flush();
    const slots = f.state.context(file);
    const opened = { runs: [{ start: 40, lines: contextLines(40, 0, [{ text: "revealed tail" }]) }], end: 100 };
    slots.opened.value = opened;
    f.calls[0].resolve([100]);
    await settle();
    f.state.active(false);
    runtime.flush();
    assert.equal(slots.total.value, undefined);
    assert.equal(slots.opened.value, opened);
    assert.equal(f.state.effectiveTotal(file), 100, "opened rows and the remaining gap keep their positions");
    f.state.active(true);
    runtime.flush();
    assert.equal(f.calls.length, 2);
    f.calls[1].resolve([100]);
    await settle();
    assert.equal(slots.total.value, 100);
    f.state.set([]);
    runtime.flush();
    assert.equal(slots.opened.value, undefined);
    assert.equal(slots.total.value, undefined);
  } finally { f.stop(); }
});

test("an Unstaged reload reuses context and totals of the same index blob", async () => {
  const f = fixture();
  try {
    const file = diff("file", "index", { new: { kind: "worktree", path: "file" } });
    f.state.set([file]);
    runtime.flush();
    const slots = f.state.context(file);
    const opened = { runs: [{ start: 1, lines: contextLines(1, 0, [{ text: "index lines" }]) }], end: 40 };
    slots.opened.value = opened;
    f.calls[0].resolve([40]);
    await settle();
    const refreshed = diff("file", "index", { new: { kind: "worktree", path: "file" } });
    f.state.set([refreshed]);
    runtime.flush();
    assert.equal(f.state.context(refreshed), slots);
    assert.equal(slots.opened.value, opened);
    assert.equal(f.calls.length, 1);
    f.state.set([diff("file", "different-index", { new: refreshed.new })]);
    runtime.flush();
    assert.equal(f.calls.length, 2);
    assert.equal(slots.opened.value, undefined);
  } finally { f.stop(); }
});
