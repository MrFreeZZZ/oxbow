import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EditorState, StateEffect } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import * as ts from "./transpile.ts";
import { test } from "node:test";
import { firstSyntaxRange, syntaxRoles, MAX_CODE_BYTES, MAX_CODE_LINES, shellSyntaxPath, syntaxLanguage, SYNTAX_BLOCK_LINES, type SyntaxBlock } from "../src/lib/browseCodeSyntax.ts";
import { sameSyntaxLook } from "../src/lib/diffSyntaxThemes.ts";
import { createSyntaxPalette, syntaxPalette } from "../src/lib/syntaxPalette.ts";
import { indexedSyntaxText, indexedSyntaxLines, lineSyntaxRanges, readSyntaxLines, syntaxBlockOf, syntaxViewport } from "../src/lib/syntaxViewport.ts";

test("configuration files and the actual command shell select their own grammar", () => {
  assert.equal(syntaxLanguage("nested/.gitignore"), undefined);
  assert.equal(syntaxLanguage(".github/CODEOWNERS"), "codeowners");
  assert.equal(syntaxLanguage(".editorconfig"), "ini");
  assert.equal(syntaxLanguage(".gitmodules"), "ini");
  assert.equal(syntaxLanguage(shellSyntaxPath("zsh")), "shellscript");
  assert.equal(syntaxLanguage(shellSyntaxPath("cmd.exe")), "bat");
  assert.equal(syntaxLanguage(shellSyntaxPath("fish")), "fish");
  assert.equal(syntaxLanguage(shellSyntaxPath("nu")), "nushell");
  assert.equal(syntaxLanguage(shellSyntaxPath("custom-shell")), undefined);
});

test("the conflict pane clips tokens through dedent using exact UTF-16 coordinates", () => {
  const source = indexedSyntaxText("  \t\n  \tconst animal = '🐈';\n")!;
  const ranges = Uint32Array.of(4, 12, 0, 21, 25, 1);
  assert.deepEqual(lineSyntaxRanges(source, ranges, 1, "", true), []);
  assert.deepEqual(lineSyntaxRanges(source, ranges, 2, "const animal = '🐈';", true), [
    { from: 0, to: 5, role: "kw" }, { from: 14, to: 18, role: "str" },
  ]);
  assert.deepEqual(lineSyntaxRanges(source, ranges, 2, "animal = '🐈';", true), []);
  const parts = indexedSyntaxLines([["a", "🐈"], [], ["tail"]])!;
  assert.equal(parts.prefix(2), "a\n🐈\n");
  assert.equal(parts.prefix(3), "a\n🐈\ntail\n");
  assert.deepEqual(parts.offsets, [0, 2, 5, 10]);
});

test("one-shot syntax indexes block boundaries, empty rows and UTF-16 offsets", async () => {
  const lines = ["🐈", ...Array<string>(SYNTAX_BLOCK_LINES).fill(""), "const"];
  const signal = new AbortController().signal;
  const received = [];
  await readSyntaxLines("file.ts", lines, signal, 750, (block, ranges) => {
    received.push([block, ranges(0), ranges(SYNTAX_BLOCK_LINES), ranges(SYNTAX_BLOCK_LINES + 1)]);
  }, async (_path, text, accept, options) => {
    assert.equal(text, "🐈" + "\n".repeat(SYNTAX_BLOCK_LINES + 1) + "const\n");
    assert.equal(options.signal, signal);
    for (const block of [-1, 0.5, 2]) {
      accept({ id: 1, block, ranges: Uint32Array.of(0, 2, 1) });
    }
    accept({ id: 1, block: 0, ranges: Uint32Array.of(0, 2, 1) });
    const tail = SYNTAX_BLOCK_LINES + 3;
    accept({ id: 1, block: 1, ranges: Uint32Array.of(tail, tail + 5, 0) });
    return true;
  });
  assert.deepEqual(received, [
    [0, [{ from: 0, to: 2, role: "str" }], [], []],
    [1, [], [], [{ from: 0, to: 5, role: "kw" }]],
  ]);
});

test("one-shot syntax rejects unsupported, oversized and cancelled requests", async () => {
  const request = new AbortController();
  const noRead = async () => { throw Error("unexpected worker request"); };
  const noBlock = () => { throw Error("unexpected token block"); };
  for (const [path, lines] of [
    ["file.ts", []], ["file.txt", ["const x = 1;"]],
    ["file.ts", Array<string>(MAX_CODE_LINES + 1).fill("")],
    ["file.ts", [" ".repeat(MAX_CODE_BYTES)]],
  ] as const) {
    assert.equal(await readSyntaxLines(path, lines, request.signal, 750, noBlock, noRead), false);
  }
  assert.equal(await readSyntaxLines("file.ts", ["x"], request.signal, 750, noBlock, async (_path, _text, accept) => {
    request.abort();
    assert.equal(accept({ id: 1, block: 0, ranges: Uint32Array.of(0, 1, 0) }), false);
    return false;
  }), false);
  assert.equal(await readSyntaxLines("file.ts", ["x"], request.signal, 750, noBlock, noRead), false);
});

test("viewport reads are bounded, resume after a budget, and ignore abandoned revisions", async () => {
  type Read = NonNullable<NonNullable<Parameters<typeof syntaxViewport>[3]>["read"]>;
  type Call = { text: string; accept: Parameters<Read>[2]; options: Parameters<Read>[3]; finish: (done: boolean) => void };
  const calls: Call[] = [];
  let wake = () => {};
  const read: Read = (_path, text, accept, options) => new Promise(resolve => {
    calls.push({ text, accept, options, finish: resolve });
    wake();
  });
  async function call(at: number) {
    while (!calls[at]) await new Promise<void>(resolve => { wake = resolve; });
    return calls[at];
  }
  const block = (block: number): SyntaxBlock => ({ id: 1, block, ranges: Uint32Array.of(0, 4, 0) });
  const source = { lines: 50_000, prefix: String };
  const target = 120;
  const first = syntaxViewport("file.ts", source, () => {}, { read });
  first.show([target]);
  const job = await call(0);
  assert.equal(job.options.fromBlock, target);
  assert.equal(job.text, String((target + 1) * SYNTAX_BLOCK_LINES));
  job.options.onGeneration?.(1);
  job.accept(block(target - 1));
  job.finish(false);
  const resumed = await call(1);
  assert.equal(resumed.options.resume, job.options.resume);
  resumed.options.onGeneration?.(2);
  resumed.accept(block(target - 2));
  resumed.finish(false);
  const restarted = await call(2);
  restarted.options.onGeneration?.(2);
  restarted.accept(block(target));
  restarted.finish(true);
  assert.ok(first.ranges(target));

  first.show([target + 1]);
  const stale = await call(3);
  const inherit = first.checkpoint(target);
  first.dispose();
  stale.accept(block(target + 1));
  assert.equal(first.ranges(target + 1), undefined);
  assert.ok(stale.options.signal.aborted);
  stale.finish(false);

  const edited = syntaxViewport("file.ts", source, () => {}, { read, inherit });
  edited.show([target]);
  const current = await call(4);
  assert.notEqual(current.options.resume, job.options.resume);
  assert.deepEqual(current.options.inherit, { id: job.options.resume, through: target });
  current.accept(block(target));
  current.finish(true);
  edited.dispose();
  assert.equal(edited.ranges(target), undefined);
});

test("scrolling through distant blocks evicts the old token buffers", async () => {
  let loaded = (_block: number) => {};
  const view = syntaxViewport("file.ts", { lines: 50_000, prefix: String }, (block) => loaded(block), {
    read: (_path, _text, accept, options) => {
      accept({ id: 0, block: options.fromBlock!, ranges: Uint32Array.of(0, 4, 0) });
      return Promise.resolve(true);
    },
  });
  for (let block = 0; block < 40; block++) {
    await new Promise<void>((ready) => {
      loaded = (colored) => { if (colored === block) ready(); };
      view.show([block]);
    });
  }
  assert.equal(view.ranges(0), undefined);
  assert.ok(view.ranges(39));
  view.dispose();
});

test("the replacement viewport settles after every requested block has an outcome", async () => {
  let settle = () => {};
  const ready = new Promise<void>((resolve) => { settle = resolve; });
  let repaints = 0;
  const viewport = syntaxViewport("file.ts", { lines: 800, prefix: String }, () => { repaints++; }, {
    read: (_path, _text, accept, options) => {
      if (options.fromBlock === 0) accept({ id: 0, block: 0, ranges: new Uint32Array() });
      return Promise.resolve(true);
    },
    onSettled: settle,
  });
  viewport.show([0, 3]);
  assert.equal(viewport.settled(), false);
  assert.equal(viewport.ranges(3), undefined);
  await ready;
  assert.equal(viewport.settled(), true);
  assert.ok(viewport.ranges(0));
  assert.deepEqual(viewport.ranges(3), new Uint32Array());
  assert.equal(repaints, 2);
  viewport.dispose();
});

test("the editor plugin requests visible ranges across a fold and inherits only unchanged text after edits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: Parameters<NonNullable<NonNullable<Parameters<typeof syntaxViewport>[3]>["read"]>>[3][] = [];
  const viewport: typeof syntaxViewport = (path, source, changed, options) => syntaxViewport(path, source, changed, {
    ...options,
    async read(_path, _text, accept, options) {
      calls.push(options);
      accept({ id: 1, block: options.fromBlock!, ranges: new Uint32Array() });
      return true;
    },
  });
  const source = readFileSync(new URL("../src/lib/codeEditorTheme.ts", import.meta.url), "utf8")
    .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
  const frames = new Map<number, () => void>();
  let frame = 0;
  let changeTheme!: (theme: string | undefined) => void;
  let active = true;
  let unsubscribe = 0;
  const resets: StateEffect<unknown>[] = [];
  const palette = createSyntaxPalette(syntaxPalette.colors.length + 1);
  const { codeEditorSyntax: create, syntaxMark, themedMarks } = Function(
    "StateEffect", "Decoration", "EditorView", "ViewPlugin", "syntaxLanguage", "syntaxRoles",
    "MAX_CODE_BYTES", "MAX_CODE_LINES", "firstSyntaxRange", "syntaxViewport", "syntaxBlockOf", "requestAnimationFrame",
    "cancelAnimationFrame", "untrack", "diffSyntaxTheme", "watchCodeTheme", "syntaxClass", "syntaxPalette", "sameSyntaxLook",
    `${js}; return { codeEditorSyntax, syntaxMark, themedMarks };`,
  )(
    StateEffect, Decoration, EditorView, { fromClass: (cls: unknown) => cls }, syntaxLanguage, syntaxRoles,
    MAX_CODE_BYTES, MAX_CODE_LINES, firstSyntaxRange, viewport, syntaxBlockOf,
    (callback: () => void) => { frames.set(++frame, callback); return frame; },
    (id: number) => frames.delete(id), (read: () => string) => read(), () => "ayu/light",
    (isActive: () => boolean, initial: string, update: typeof changeTheme) => {
      assert.ok(isActive());
      assert.equal(initial, "ayu/light");
      changeTheme = (theme) => update(isActive() ? theme : undefined);
      return () => { unsubscribe++; };
    },
    ({ style, role }: { style?: number; role?: string }) => `syntax-token ${role ?? style}`, palette, sameSyntaxLook,
  );
  const target = 6 * SYNTAX_BLOCK_LINES;
  const state = EditorState.create({ doc: "let x\n".repeat(target + 10) });
  const view = {
    state, visibleRanges: [{ from: 0, to: 5 }, { from: target * 6, to: target * 6 + 5 }],
    dispatch({ effects }: { effects: StateEffect<unknown> }) {
      resets.push(effects);
      plugin.update({ docChanged: false, viewportChanged: false, transactions: [{ effects: [effects] }], view });
    },
  };
  const plugin = new (create("file.ts", undefined, () => active))(view);
  plugin.paint = () => assert.fail("clearing decorations must not paint an empty viewport");
  try {
    t.mock.timers.tick(0);
    await Promise.resolve();
    t.mock.timers.tick(0);
    await Promise.resolve();
    assert.deepEqual(calls.map(({ fromBlock }) => fromBlock), [0, 6]);
    assert.deepEqual(calls.map(({ theme }) => theme), ["ayu/light", "ayu/light"]);
    assert.equal(frames.size, 1, "two asynchronous blocks share one repaint");

    const edit = state.update({ changes: { from: target * 6, to: target * 6 + 3, insert: "var" } });
    view.state = edit.state;
    plugin.update({ docChanged: true, startState: state, changes: edit.changes, transactions: [], view });
    assert.equal(frames.size, 0, "editing cancels the previous reader's repaint");
    t.mock.timers.tick(140);
    await Promise.resolve();
    assert.deepEqual(calls[2].inherit, { id: calls[0].resume, through: 6 });
    assert.equal(frames.size, 1);

    const old = syntaxMark((palette.register(["#1234AB"])[0] + 1) * 16);
    plugin.decorations = Decoration.set([old.range(0, 3)]);
    changeTheme("user/p/soft/r1/light");
    assert.equal(plugin.decorations.size, 1, "same-look changes keep marks until replacement");
    changeTheme("user/p/soft/r2/dark");
    assert.equal(plugin.decorations.size, 0, "opposite-look changes clear old ink immediately");
    resets.length = 0;
    active = false;
    changeTheme("ayu/dark");
    t.mock.timers.tick(0);
    await Promise.resolve();
    assert.equal(frames.size, 0, "hiding cancels the queued repaint");
    const pausedAt = calls.length;
    changeTheme("atom-one/dark");
    t.mock.timers.tick(150);
    await Promise.resolve();
    assert.equal(calls.length, pausedAt);
    assert.equal(resets.length, 0);

    const reused = palette.register(["#1234AC"])[0];
    assert.equal(palette.generation, 1);
    assert.equal(themedMarks.size, 0);
    assert.notEqual(syntaxMark((reused + 1) * 16), old);
    assert.equal(resets.length, 1, "reset also removes stale DOM marks from hidden editors");
    assert.equal(calls.length, pausedAt);
    resets.length = 0;
    active = true;
    changeTheme("atom-one/dark");
    t.mock.timers.tick(0);
    await Promise.resolve();
    assert.equal(calls[pausedAt].theme, "atom-one/dark");
    assert.equal(calls[pausedAt].inherit, undefined);
    assert.equal(resets.length, 1);

    const show = t.mock.method(plugin, "show");
    const paint = t.mock.method(plugin, "paint", () => {});
    const transactions = [{ effects: resets }];
    view.visibleRanges = [{ from: 6 * SYNTAX_BLOCK_LINES, to: 6 * SYNTAX_BLOCK_LINES + 5 }];
    plugin.update({ docChanged: false, viewportChanged: true, transactions, view });
    assert.equal(show.mock.callCount(), 1, "reset and geometry changes request the new visible blocks");
    assert.equal(paint.mock.callCount(), 1);

    const read = t.mock.method(plugin, "read");
    const nextEdit = view.state.update({ changes: { from: 0, to: 3, insert: "const" } });
    const startState = view.state;
    view.state = nextEdit.state;
    plugin.update({ docChanged: true, viewportChanged: false, startState, changes: nextEdit.changes, transactions, view });
    assert.equal(read.mock.callCount(), 1, "reset and document changes read the edited text");
    assert.equal(show.mock.callCount(), 2);
    assert.equal(paint.mock.callCount(), 1, "editing waits for fresh worker results");

    assert.equal(syntaxMark(16), syntaxMark(16));
    for (let style = 17; style < 330; style++) syntaxMark(style);
    assert.equal(themedMarks.size, 256);
  } finally { plugin.destroy(); }
  assert.equal(unsubscribe, 1);
  assert.equal(frames.size, 0);
});

test("repeated worker failures stop retrying an unchanged viewport", async () => {
  let calls = 0;
  let settled = () => {};
  const finished = new Promise<void>(resolve => { settled = resolve; });
  const reader = syntaxViewport("file.ts", { lines: 4, prefix: String }, () => {}, {
    async read(_path, _text, _accept, { onGeneration }) {
      onGeneration?.(++calls);
      return false;
    },
    onSettled: settled,
  });
  reader.show([0]);
  try {
    await finished;
    assert.equal(calls, 2);
    assert.deepEqual(reader.ranges(0), new Uint32Array());
  } finally { reader.dispose(); }
});

test("theme-only retokenization keeps drawn blocks and bypasses the edit delay", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: string[] = [];
  const viewport = syntaxViewport("file.ts", { lines: 1, prefix: () => "let x" }, () => {}, {
    theme: "ayu/light", delay: 140,
    async read(_path, _text, _accept, { theme }) {
      calls.push(theme!);
      return true;
    },
  });
  const undraw = viewport.draw([0])!;
  t.mock.timers.tick(0);
  assert.deepEqual(calls, []);
  viewport.setTheme("ayu/dark");
  t.mock.timers.tick(0);
  assert.deepEqual(calls, ["ayu/dark"]);
  undraw();
  viewport.dispose();
});

test("EditBox doesn't apply an additional opacity to line numbers", () => {
  const editBox = readFileSync(new URL("../src/lib/EditBox.svelte", import.meta.url), "utf8");
  assert.match(editBox, /cm-gutterElement/);
  assert.doesNotMatch(editBox, /cm-gutterElement[^\n]*opacity/);
});
