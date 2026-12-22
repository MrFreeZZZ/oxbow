import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import * as ts from "./transpile.ts";
import { workingSnapshotChanged } from "../src/lib/compareView.ts";

// Run the actual refresh effects and both prepare methods. Only the IPC, tab,
// preferences and render boundary are controlled by the test.
function section(file: string, from: string, until: string) {
  const text = readFileSync(new URL("../src/lib/" + file, import.meta.url), "utf8");
  const start = text.indexOf(from), end = text.indexOf(until, start);
  assert.ok(start >= 0 && end > start, file + " " + from);
  return text.slice(start, end).replaceAll("export ", "");
}
const source = ts.transpile(`
  ${section("api.ts", "export const stopped =", "\n")}
  function mount(api, tick, onFailed) {
    const base = "main", target = { scope: "allChanges" }, mode = "tips", request = 1;
    const instance = "one", working = target.scope, branches = false, baseId = "base", checkout = "main:base";
    const onReady = undefined;
    let activeTab = $state(true), workingVersion = $state(0);
    const scope = { isActive: () => activeTab };
    let path = null, whole = false, options = {};
    const diffSettings = () => options;
    function mountDiff() {
      ${section("CompareDiff.svelte", "export async function prepare(", "function readFile(")}
      return { prepare };
    }
    const diff = mountDiff();
    ${section("CompareResults.svelte", "export async function prepare(", "function origin(")}
    const results = { prepare };
    ${section("CompareView.svelte", "let loaded =", "let scopeMenu =")}
    ${section("CompareView.svelte", "let error =", "const pauseLabel =")}
    let commands = false;
    ${section("CompareView.svelte", "const key = $derived(", "const result =")}
    ${section("CompareView.svelte", "const release =", "function change(")}
    return {
      state: () => ({ loaded, newer, busy, error, paused }),
      edit: () => workingVersion++, tab: value => activeTab = value,
      pause: () => paused = true, refresh: refreshOnce,
      select: name => path = name, whole: () => whole = true,
      settings: () => options = { context: 7 },
    };
  }
`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
const compiled = compileModule(source, { filename: "compareRefresh.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
const mount = Function("$", "untrack", "workingSnapshotChanged", compiled + "; return mount;")(
  runtime, runtime.untrack, workingSnapshotChanged,
);
const snapshot = (targetId: string, files = [] as { path: string; status: string }[]) => ({
  comparison: { from: "base", baseId: "base", mode: "tips", targetId, files }, unmergedPaths: [],
});
const files = [{ path: "a", status: "added" }, { path: "b", status: "added" }, { path: "c", status: "modified" }];
const page = (index: number) => ({ diffs: [{ file: files[index] }] });

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads: (PromiseWithResolvers<ReturnType<typeof snapshot>> & { lane: string })[] = [];
  const pages: (PromiseWithResolvers<ReturnType<typeof page>> & { start: number; lane: string })[] = [];
  const singles: string[] = [], stops: string[] = [];
  const ticks: PromiseWithResolvers<void>[] = [];
  let failed = 0;
  const api = {
    compareWorkingTree(_base: string, _scope: string, lane: string) {
      const read = { ...Promise.withResolvers<ReturnType<typeof snapshot>>(), lane };
      reads.push(read);
      return read.promise;
    },
    compareCounts: async () => [],
    compareDiff: async (_from: string, _tree: string, path: string) => { singles.push(path); return [{ file: { path } }]; },
    compareDiffPage(_from: string, _tree: string, start: number, _limit: number, _whole: boolean, lane: string) {
      const read = { ...Promise.withResolvers<ReturnType<typeof page>>(), start, lane };
      pages.push(read);
      return read.promise;
    },
    stopReads: async (lanes: string[]) => { stops.push(...lanes); },
  };
  const tick = () => {
    const gate = Promise.withResolvers<void>();
    ticks.push(gate);
    return gate.promise;
  };
  let view!: ReturnType<typeof mount>;
  t.after(runtime.effect_root(() => { view = mount(api, tick, () => failed++); }));
  runtime.flush();
  const flush = () => { runtime.flush(); t.mock.timers.tick(100); };
  const edit = () => { view.edit(); flush(); };
  const ready = async () => {
    reads[0].resolve(snapshot("initial"));
    await setImmediate();
    ticks[0].resolve();
    await setImmediate();
  };
  return { view, reads, pages, singles, stops, ticks, ready, edit, flush, get failed() { return failed; } };
}

test("a late render and an interrupted prepare cannot retire the newest working comparison", async t => {
  const { view, reads, stops, pages, ticks, edit, ready } = setup(t);
  await ready();
  edit();
  reads[1].resolve(snapshot("second"));
  await setImmediate();
  assert.equal(view.state().loaded.result.targetId, "second");
  edit(); // second is published but its tick is still pending
  reads[2].resolve(snapshot("third", files));
  await setImmediate();
  assert.equal(pages[0].lane, reads[2].lane + "-page");
  edit();
  assert.equal(new Set(reads.map(r => r.lane)).size, 4);
  ticks[1].resolve();
  pages[0].resolve(page(0));
  await setImmediate();
  assert.equal(pages.length, 1);
  assert.equal(view.state().busy, true);
  assert.equal(view.state().loaded.result.targetId, "second");
  assert.ok(stops.includes(reads[2].lane + "-page"));
  assert.ok(!stops.includes(reads[3].lane));
  reads[3].resolve(snapshot("latest"));
  await setImmediate();
  ticks[2].resolve();
  await setImmediate();
  assert.equal(view.state().loaded.result.targetId, "latest");
  assert.equal(view.state().busy, false);
  assert.deepEqual(stops.filter(lane => !/-(counts|page)$/.test(lane)), [reads[0].lane, reads[2].lane, reads[1].lane]);
});

test("a paused refresh interrupted by a tab switch resumes with a change check only", async t => {
  const { view, reads, pages, stops, flush, ready } = setup(t);
  await ready();
  view.pause(); flush();
  view.refresh(); flush();
  view.tab(false); flush();
  assert.ok(stops.includes(reads[1].lane));
  view.tab(true); flush();
  assert.equal(view.state().busy, false);
  reads[2].resolve(snapshot("later", files));
  reads[1].resolve(snapshot("stale", files));
  await setImmediate();
  assert.equal(view.state().paused, true);
  assert.equal(view.state().newer, true);
  assert.equal(view.state().loaded.result.targetId, "initial");
  assert.equal(pages.length, 0);
  assert.ok(!stops.includes(reads[0].lane));
});

test("stopped reads and prepared pages are silent, while a genuine failure is reported", async t => {
  const run = setup(t);
  const { view, reads, pages, stops, edit, ready } = run;
  await ready();
  edit();
  reads[1].reject("stopped");
  await setImmediate();
  assert.equal(view.state().error, null);
  edit();
  reads[2].resolve(snapshot("new", files));
  await setImmediate();
  pages[0].reject("stopped");
  await setImmediate();
  assert.equal(view.state().error, null);
  assert.equal(view.state().busy, false);
  assert.equal(run.failed, 0);
  assert.ok(stops.includes(reads[2].lane + "-counts"));
  edit();
  reads[3].reject("failed");
  await setImmediate();
  assert.equal(view.state().error, "failed");
  assert.equal(run.failed, 1);
  assert.equal(view.state().loaded.result.targetId, "initial");
});

for (const change of ["whole", "settings"]) {
  test("changing " + change + " during prepare discards old pages and stops prefetch", async t => {
    const { view, reads, pages, ready, edit } = setup(t);
    await ready();
    edit();
    reads[1].resolve(snapshot("new", files));
    await setImmediate();
    view[change]();
    pages[0].resolve(page(0));
    await setImmediate();
    assert.equal(pages.length, 1);
    assert.equal(view.state().loaded.result.targetId, "new");
    assert.equal(view.state().loaded.prepared.diffs.size, 0);
  });
}

test("a vanished open file falls back to one page per remaining section", async t => {
  const { view, reads, pages, singles, ready, edit } = setup(t);
  await ready();
  view.select("gone");
  edit();
  reads[1].resolve(snapshot("new", files));
  await setImmediate();
  assert.deepEqual(singles, []);
  pages[0].resolve(page(0));
  await setImmediate();
  assert.deepEqual(pages.map(p => p.start), [0, 2]);
  pages[1].resolve(page(2));
  await setImmediate();
  assert.deepEqual([...view.state().loaded.prepared.diffs.keys()], ["a", "c"]);
});
