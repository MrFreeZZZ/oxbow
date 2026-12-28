// Exercise DiffView's actual batching effect with controlled IPC and real Svelte effects.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { contextLines, pieces, rowsOf, splitFindLine, splitForFile, type Known, type Piece } from "../src/lib/diffRows.ts";
import { countOccurrences } from "../src/lib/syntax.ts";
import type { FindHits } from "../src/lib/Lazy.svelte";

test("near watchers share an observation and hidden diff roots are never near", () => {
  const source = fs.readFileSync(new URL("../src/lib/Lazy.svelte", import.meta.url), "utf8")
    .split("  /** Blocks with matches")[0].split("  const AHEAD")[1];
  const observers = ("const AHEAD" + source)
    .replace("  export { scrollerOf };", "")
    .replaceAll("export function", "function");
  const element = {
    getBoundingClientRect: () => ({ top: 0, bottom: 30, height: 30 }),
    getClientRects: () => [],
  };
  const root = { getBoundingClientRect: () => ({ top: 0, bottom: 0 }) };
  const observed: string[] = [];
  let update = (_entries: { target: typeof element; isIntersecting: boolean }[]) => {};
  class Observer {
    constructor(callback: typeof update) { update = callback; }
    observe() { observed.push("observe"); }
    unobserve() { observed.push("unobserve"); }
  }
  const { observeNear, nearNow } = Function("IntersectionObserver",
    `${ts.transpile(observers)}; return { observeNear, nearNow };`)(Observer);
  const seen: string[] = [];
  const offA = observeNear(element, root, (near: boolean) => seen.push(`a:${near}`));
  const offB = observeNear(element, root, (near: boolean) => seen.push(`b:${near}`));
  assert.equal(nearNow(element, root), false);
  update([{ target: element, isIntersecting: true }]);
  offA();
  update([{ target: element, isIntersecting: false }]);
  assert.deepEqual(seen, ["a:true", "b:true", "b:false"]);
  assert.deepEqual(observed, ["observe"]);
  offB();
  assert.deepEqual(observed, ["observe", "unobserve"]);
});

test("open History lists keep metadata alive without keeping their inactive commit diffs", () => {
  const component = fs.readFileSync(new URL("../src/lib/commitChanges.svelte.ts", import.meta.url), "utf8");
  const start = component.indexOf("  $effect(() => {\n    const current = id;\n    source.repo;\n    const path = tab;");
  const end = component.indexOf("  // A commit never changes", start);
  const effect = component.slice(start, end);
  const createPanel = Function(`
    const source = {}, id = "commit", tab = null, whole = false, DIFF = "diff", FULL = "full";
    const api = { stopReads: () => Promise.resolve() };
    const ignoring = false, diffSettings = () => "", untrack = callback => callback();
    const detail = { files: [{ path: "a" }] }, firstFiles = new Map([["a", detail.files[0]]]);
    let update, showDetails, diffs, summary, summaryKey, firstPage, loadingMore, shownTab, diffError, diffRequest = 0;
    const $effect = effect => { update = effect; };
    const loadDiffs = () => {
      diffs = [{ file: firstFiles.get("a"), hunks: [{ lines: ["large diff"] }] }];
      summary = { diffs };
      summaryKey = id;
      firstPage = { id, files: Promise.resolve(detail.files) };
      loadingMore = true;
      shownTab = "a";
    };
    ${effect}
    return {
      show: enabled => { showDetails = enabled; update(); },
      state: () => ({ detail, firstFiles, diffs, summary, summaryKey, firstPage, loadingMore, shownTab, diffRequest }),
    };
  `);
  const panels = Array.from({ length: 5 }, () => createPanel());
  panels.forEach((panel, index) => {
    panels[index - 1]?.show(false);
    panel.show(true);
  });
  assert.equal(panels.filter(panel => panel.state().diffs.length).length, 1);
  for (const panel of panels.slice(0, -1)) {
    const { detail, firstFiles, summary, summaryKey, firstPage, loadingMore, shownTab, diffRequest } = panel.state();
    assert.equal(detail.files[0], firstFiles.get("a"));
    assert.deepEqual({ summary, summaryKey, firstPage, loadingMore, shownTab, diffRequest },
      { summary: null, summaryKey: "", firstPage: null, loadingMore: false, shownTab: null, diffRequest: 1 });
  }
});

const view = fs.readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8");

function fileDerived(name: string) {
  const match = view.match(new RegExp(String.raw`\{const ${name} = \$derived\((.+)\)\}`));
  assert.ok(match, `Missing derived file value: ${name}`);
  return match[1];
}

test("a mounted file keeps its live controls when its list index changes", () => {
  const initialize = fileDerived("near");
  const component = compileModule(ts.transpile(`
    function file() {
      let index = $state(5);
      const near = $derived(${initialize});
      return { near: () => near, move: () => { index--; } };
    }
  `, { target: ts.ScriptTarget.ES2022 }), { filename: "fileControls.svelte.js", generate: "client" }).js.code
    .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  const mount = Function("$", "reactiveSlot", `${component}; return file;`)(
    runtime, (value?: boolean) => ({ value }));
  const file = mount();
  const observed = runtime.effect_root(() => { runtime.render_effect(file.near); });
  try {
    const near = file.near();
    assert.equal(near.value, undefined);
    near.value = true; // IntersectionObserver reveals the already-mounted file.
    file.move();
    runtime.flush();
    assert.equal(file.near(), near);
    assert.equal(file.near().value, true);
  } finally { observed(); }
});

const effect = view.slice(view.indexOf("  // How long each file drawn is,"), view.indexOf("  /** Starts of the blocks"));
const key = view.slice(view.indexOf("  const newContextSource"), view.indexOf("  const contextReads"));
const contextStart = view.indexOf("  $effect.pre(retainContexts)");
const contextEffects = view.slice(contextStart, view.indexOf("</script>", contextStart));
const fileContext = fileDerived("fileContext");
const fileCut = fileDerived("cut");
const filePieces = fileDerived("filePieces");
const copy = view.slice(view.indexOf("  function copyParts"), view.indexOf("  const codeRoots"));
const blocks = view.slice(view.indexOf("  function blocks"), view.indexOf("  /** Old and new lines next to each other"));
const findCode = view.slice(view.indexOf("  const partKey"), view.indexOf("  $effect(() => {\n    hits = found;"))
  .replace("function hitReaderFor(diff: FileDiff) {", 'function hitReaderFor(diff: FileDiff) { record("reader", diff);')
  .replace(/(function countFileHits\([^\n]+\{)/, '$1 record("scan", diff);');
const digitsCode = view.slice(view.indexOf("  const maxNumbers"), view.indexOf("  $effect.pre(() => {\n    const key = viewKey"))
  .replace(/(function digits\([^\n]+\{)/, '$1 record("digits", diff);');
const drawnHunks = view.match(/  const drawnHunks = [^\n]+/)![0];
const shownCut = view.match(/  const shownCut = [^\n]+/)![0];
const source = `
  let items = $state.raw(initial);
  let visible = $state.raw(undefined);
  let whole = $state(false);
  let active = $state(true);
  let visibleCut = $state.raw(null);
  let find = $state(initialFind);
  let split = $state(false);
  const fullWidthOneSided = true;
  let alignReplacements = $state(false);
  const matchCase = true;
  const scope = { isActive: () => active };
  const viewKey = $derived(nav.repo);
  const ignoring = false;
  const shown = $derived({ files: visible ?? items, cut: visibleCut });
  ${shownCut}
  ${key.replace("function contextFor(diff: FileDiff): FileContext | null {", 'function contextFor(diff: FileDiff): FileContext | null { record("context", diff);')}
  ${drawnHunks}
  ${copy}
  ${blocks}
  ${findCode}
  ${digitsCode}
  const diff = $derived(shown.files[0]);
  const filter = $derived(diff?.filter);
  const isShut = $derived(diff ? isFolded(diff) : false);
  const kind = $derived(diff ? special(diff) : null);
  const cut = $derived(${fileCut});
  const fileContext = $derived(diff ? (${fileContext}) : null);
  const drawn = $derived(diff ? (${filePieces}) : []);
  const numberWidth = $derived(diff ? digits(diff, fileContext) : 0);
  ${effect}
  if (render === "before") renderEffect(() => [drawn, numberWidth]);
  renderEffect(() => found);
  ${contextEffects}
  return {
    set: (files) => items = files,
    setVisible: (files) => visible = files,
    setCut: (value) => visibleCut = value,
    search: (value) => find = value,
    sideBySide: (align = false) => { split = true; alignReplacements = align; },
    found: () => found,
    hasReader: (file) => fileHits.has(file),
    copyParts,
    totals: () => [...contexts.values()].map(({ total }) => total.value).filter((value) => value !== undefined),
    drawn: () => drawn,
    numberWidth: () => numberWidth,
    context: (diff) => contexts.get(openKey(diff)),
    contextCount: () => contexts.size,
    hasKey: (file) => openKeys.has(file),
    effectiveTotal: (diff) => contextTotal(contexts.get(openKey(diff))),
    active: (value) => active = value,
  };
`;
const compiled = compileModule(ts.transpile(`function start(initial, render, initialFind) { ${source} }`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), { filename: "totals.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");

function diff(path: string, id = path, extra = {}) {
  return { file: { path, status: "modified", additions: 0, deletions: 0 }, old: { kind: "blob", id }, hunks: [{}], ...extra };
}
function fixture(render?: "before" | "after", initial: unknown[] = [], initialFind: string | null = null) {
  const calls: { sources: unknown[]; resolve: (counts: (number | null)[]) => void; reject: (reason: unknown) => void }[] = [];
  const reads = { reader: [] as string[], context: [] as string[], scan: [] as string[], digits: [] as string[], pieces: [] as Piece["kind"][][] };
  const repo = runtime.state("first");
  const nav = { get repo() { return runtime.get(repo); }, set repo(value: string) { runtime.set(repo, value); } };
  let destroy!: () => void;
  const start = Function("$", "api", "nav", "onDestroy", "isFolded", "special", "untrack", "reactiveSlot", "pieces", "renderEffect", "BLOCK",
    "rowsOf", "splitFindLine", "splitForFile", "countOccurrences", "record", `${compiled}; return start;`)(runtime,
    { sourceTotals: (sources: unknown[]) => new Promise((resolve, reject) => calls.push({ sources, resolve, reject })) },
    nav, (callback: () => void) => { destroy = callback; }, (diff: any) => !!diff.folded, (diff: any) => !!diff.special,
    runtime.untrack, () => {
      const state = runtime.state<number | null | undefined>(undefined);
      return { get value() { return runtime.get(state); }, set value(next) { runtime.set(state, next); } };
    }, (...args: Parameters<typeof pieces>) => {
      const result = pieces(...args);
      reads.pieces.push(result.map(({ kind }) => kind));
      return result;
    }, runtime.render_effect, 64, rowsOf, splitFindLine, splitForFile, countOccurrences,
    (kind: "reader" | "context" | "scan" | "digits", file: ReturnType<typeof diff>) => reads[kind].push(file.file.path));
  let state!: {
    set: (files: unknown[]) => void;
    setVisible: (files: unknown[]) => void;
    setCut: (cut: { diff: unknown; lines: number[] } | null) => void;
    search: (text: string | null) => void;
    sideBySide: (align?: boolean) => void;
    found: () => FindHits;
    hasReader: (file: unknown) => boolean;
    copyParts: (file: unknown, cut: { lines: number[] } | null) => Map<string, { count: number }>;
    totals: () => (number | null)[];
    drawn: () => Piece[];
    numberWidth: () => number;
    context: (file: unknown) => { opened: { value?: { runs: Known; end: number } }; total: { value?: number | null } };
    contextCount: () => number;
    hasKey: (file: unknown) => boolean;
    effectiveTotal: (file: unknown) => number | null;
    active: (value: boolean) => void;
  };
  const stop = runtime.effect_root(() => {
    state = start(initial, render, initialFind);
    if (render === "after") runtime.render_effect(() => { state.drawn(); state.numberWidth(); });
  });
  runtime.flush();
  return { calls, reads, nav, state, stop() { destroy(); stop(); } };
}
async function settle() { await new Promise<void>((resolve) => setImmediate(resolve)); runtime.flush(); }

test("the first render tracks a file's lazily created context", async (t) => {
  const file = diff("file", "blob", { hunks: [{ lines: [{ oldLine: 3, newLine: 3 }] }] });
  const f = fixture("after", [file]);
  t.after(f.stop);
  runtime.flush();
  assert.deepEqual(f.state.drawn().map(({ kind }) => kind), ["folded", "hunk"]);

  f.calls[0].resolve([5]);
  await settle();
  assert.deepEqual(f.state.drawn().map(({ kind }) => kind), ["folded", "hunk", "folded"]);

  f.state.context(file).opened.value = { runs: [{ start: 1, lines: contextLines(1, 0, ["line"]) }], end: 5 };
  runtime.flush();
  assert.deepEqual(f.state.drawn().map(({ kind }) => kind), ["shown", "folded", "hunk", "folded"]);
});

test("rendering before totals preparation still updates the gap and the revealed rows", async (t) => {
  const file = diff("file", "blob", { hunks: [{ lines: [{ oldLine: 3, newLine: 3 }] }] });
  const f = fixture("before", [file]);
  t.after(f.stop);
  assert.deepEqual(f.state.drawn().map(({ kind }) => kind), ["folded", "hunk"]);

  f.calls[0].resolve([5]);
  await settle();
  assert.deepEqual(f.state.drawn().map(({ kind }) => kind), ["folded", "hunk", "folded"]);
  f.state.context(file).opened.value = {
    runs: [
      { start: 1, lines: contextLines(1, 0, ["one", "two"]) },
      { start: 4, lines: contextLines(4, 0, ["four", "five"]) },
    ],
    end: 5,
  };
  runtime.flush();
  assert.deepEqual(f.state.drawn().map(({ kind }) => kind), ["shown", "hunk", "shown"]);
});

function findFile(path: string) {
  const lines = contextLines(3, 0, [{ text: "alpha" }, { text: "after" }]);
  return diff(path, path, {
    hunks: [{ oldStart: 3, oldLines: 2, newStart: 3, newLines: 2, lines }],
  });
}

test("Find subscribes before totals preparation and rescans only for revealed text", async (t) => {
  const a = findFile("a"), b = findFile("b");
  const f = fixture(undefined, [a, b], "a");
  t.after(f.stop);
  assert.deepEqual(f.state.found(), [{ key: "a:0:0", count: 3 }, { key: "b:0:0", count: 3 }]);
  assert.deepEqual(f.reads.scan, ["a", "b"]);

  f.calls[0].resolve([8, 8]);
  await settle();
  f.state.active(false);
  runtime.flush();
  f.state.active(true);
  runtime.flush();
  f.calls[1].resolve([8, 8]);
  await settle();
  assert.deepEqual(f.reads.scan, ["a", "b"], "length updates do not rescan either file");
  assert.deepEqual(f.reads.pieces, [], "search closed context by iterating the hunks directly");

  f.state.context(a).opened.value = {
    runs: [{ start: 5, lines: contextLines(5, 0, [{ text: "atlas" }]) }],
    end: 8,
  };
  runtime.flush();
  assert.deepEqual(f.state.found(), [
    { key: "a:0:0", count: 3 }, { key: "a:x5:0", count: 2 }, { key: "b:0:0", count: 3 },
  ]);
  assert.deepEqual(f.reads.scan, ["a", "b", "a"]);
  assert.deepEqual(f.reads.pieces, [["hunk", "shown"]], "search skips allocation of folded pieces");
});

test("typing in Find reuses readers and context while paging with no cut reuses counts", (t) => {
  const a = findFile("a"), b = findFile("b"), next = findFile("next");
  const f = fixture(undefined, [a, b, next], "a");
  t.after(f.stop);
  f.state.setVisible([a, b]);
  runtime.flush();
  f.reads.reader.length = f.reads.context.length = f.reads.scan.length = 0;
  f.state.search("al");
  runtime.flush();
  assert.deepEqual(f.reads.reader, []);
  assert.deepEqual(f.reads.context, []);
  assert.deepEqual(f.reads.scan, ["a", "b"]);

  f.reads.scan.length = 0;
  f.state.setVisible([a, b, next]);
  runtime.flush();
  assert.deepEqual(f.state.found().map(({ key }) => key), ["a:0:0", "b:0:0", "next:0:0"]);
  assert.deepEqual(f.reads.scan, ["next"], "the same null cut keeps prior counts");
});

test("Find and Copy omit clipped hunk and context lines in Side by Side", (t) => {
  const file = findFile("file");
  const f = fixture(undefined, [file], "after");
  t.after(f.stop);
  f.state.sideBySide();
  const opened = contextLines(5, 0, [{ text: "after" }]);
  f.state.context(file).opened.value = { runs: [{ start: 5, lines: opened }], end: 8 };
  runtime.flush();
  assert.deepEqual(f.state.found(), [{ key: "file:0:0", count: 1 }, { key: "file:x5:0", count: 1 }]);

  const cut = { diff: file, lines: [1] };
  f.state.setCut(cut);
  runtime.flush();
  assert.deepEqual(f.state.found(), []);
  assert.deepEqual([...f.state.copyParts(file, cut)].map(([key, { count }]) => [key, count]), [["file:0", 1]]);
});

test("Find moves the old return across a virtual block boundary when alignment changes", (t) => {
  const lines = [
    ...contextLines(1, 0, Array.from({ length: 63 }, () => ({ text: "" }))),
    { kind: "removed", text: "return total + tax", oldLine: 64, newLine: null, words: null },
    { kind: "added", text: "validate(total)", oldLine: null, newLine: 64, words: null },
    { kind: "added", text: "return total + fees", oldLine: null, newLine: 65, words: null },
  ];
  const file = diff("calc", "calc", { hunks: [{ oldStart: 1, oldLines: 64, newStart: 1, newLines: 65, lines }] });
  const f = fixture(undefined, [file], "return");
  t.after(f.stop);
  f.state.sideBySide();
  runtime.flush();
  assert.deepEqual(f.state.found(), [{ key: "calc:0:0", count: 1 }, { key: "calc:0:64", count: 1 }]);
  f.state.sideBySide(true);
  runtime.flush();
  assert.deepEqual(f.state.found(), [{ key: "calc:0:64", count: 2 }]);
});

test("Find creates readers only for expanded text diffs with hunks", (t) => {
  const text = findFile("text");
  const excluded = [
    diff("folded", "folded", { folded: true }),
    diff("special", "special", { special: true }),
    diff("submodule", "submodule", { submodule: {} }),
    diff("empty", "empty", { hunks: [] }),
  ];
  const f = fixture(undefined, [text, ...excluded], "a");
  t.after(f.stop);
  assert.equal(f.state.hasReader(text), true);
  for (const file of excluded) assert.equal(f.state.hasReader(file), false, file.file.path);
  assert.deepEqual(f.reads.reader, ["text"]);
});

test("background tabs do not prepare new files until activated", (t) => {
  const f = fixture();
  t.after(f.stop);
  const file = diff("file");
  f.state.active(false);
  f.state.set([file]);
  runtime.flush();
  assert.equal(f.state.contextCount(), 0);
  assert.equal(f.state.hasKey(file), false);
  assert.equal(f.calls.length, 0);
  f.state.active(true);
  runtime.flush();
  assert.equal(f.state.contextCount(), 1);
  assert.deepEqual(f.calls[0].sources, [file.old]);
});

test("copying from a diff without opened context does not create slots or pieces", (t) => {
  const f = fixture();
  t.after(f.stop);
  const file = findFile("file");
  assert.deepEqual([...f.state.copyParts(file, null).keys()], ["file:0"]);
  assert.equal(f.state.contextCount(), 0);
  assert.deepEqual(f.reads.pieces, []);
});

test("folded, special and undrawn files do not acquire context slots or source keys", async () => {
  const f = fixture();
  try {
    const text = diff("text");
    const folded = diff("folded", "folded", { folded: true });
    const binary = diff("image", "image", { special: true });
    const pending = diff("pending");
    f.state.setVisible([text, folded, binary]);
    f.state.set([text, folded, binary, pending]);
    runtime.flush();
    assert.equal(f.state.contextCount(), 1);
    assert.equal(f.state.hasKey(folded), false);
    assert.equal(f.state.hasKey(binary), false);
    assert.equal(f.state.hasKey(pending), false);
    f.calls[0].resolve([40]);
    await settle();
    assert.deepEqual(f.state.totals(), [40]);
    assert.equal(f.state.hasKey(pending), false);
  } finally { f.stop(); }
});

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
  const file = findFile("file");
  const f = fixture("after", [file]);
  try {
    const slots = f.state.context(file);
    const lineCount = 1_000;
    const opened = { runs: [{ start: lineCount, lines: contextLines(lineCount, 0, [{ text: "revealed tail" }]) }], end: lineCount };
    slots.opened.value = opened;
    f.calls[0].resolve([lineCount]);
    await settle();
    assert.equal(f.state.numberWidth(), 4);
    const drawn = f.state.drawn();
    const numberReads = f.reads.digits.length;
    f.state.active(false);
    runtime.flush();
    assert.equal(slots.total.value, undefined);
    assert.equal(slots.opened.value, opened);
    assert.equal(f.state.effectiveTotal(file), lineCount, "opened rows and the remaining gap keep their positions");
    f.state.active(true);
    runtime.flush();
    assert.equal(f.calls.length, 2);
    f.calls[1].resolve([lineCount]);
    await settle();
    assert.equal(slots.total.value, lineCount);
    assert.equal(f.state.drawn(), drawn, "opened pieces survive the totals refresh");
    assert.equal(f.state.numberWidth(), 4);
    assert.equal(f.reads.digits.length, numberReads, "line number width does not read the measured total");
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

test("filtered gaps use the processed line count without requesting original context", (t) => {
  const file = diff("config.json", "blob", {
    old: null, new: null, filter: { total: 8 },
    hunks: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: contextLines(3, 0, [{ text: "processed" }]) }],
  });
  const f = fixture("after", [file]);
  t.after(f.stop);
  assert.deepEqual(f.state.drawn().map(piece => piece.kind === "folded" ? [piece.from, piece.to] : piece.kind), [[1, 2], "hunk", [4, 8]]);
  assert.equal(f.calls.length, 0);
});
