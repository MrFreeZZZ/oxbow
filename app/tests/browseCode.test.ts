import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { BrowseMatches, browseText, scanBrowseMatches } from "../src/lib/browseTree.ts";
import { SYNTAX_BLOCK_LINES, saveSyntaxBoundary, syntaxRanges, syntaxRoles, themedSyntaxStyle, type SyntaxBlock, type SyntaxBoundary, type SyntaxCheckpoint, type SyntaxJob, type SyntaxMessage, type SyntaxRequest, type SyntaxWorkerInput } from "../src/lib/browseCodeSyntax.ts";
import { codeAt, codeRun, packDiffRanges } from "../src/lib/diffSyntax.ts";
import { createSyntaxPalette } from "../src/lib/syntaxPalette.ts";
import { createDiffHighlight } from "../src/lib/diffHighlight.ts";
import type { DiffLine, FileDiff } from "../src/lib/types.ts";
import { createSyntaxWorker } from "../src/lib/codeSyntaxWorker.ts";
import { diffPreviewRanges, previewAbove, previewBelow, previewChange } from "../src/lib/diffPreviewSample.ts";
import { themeInk } from "../src/lib/syntaxPaint.ts";
import diffSyntaxColors from "../src/lib/diffSyntaxColors.json" with { type: "json" };

function findIn(text: string, query: string, matchCase: boolean) {
  const scan = scanBrowseMatches(text, query, matchCase);
  let step = scan.next();
  while (!step.done) step = scan.next();
  return new BrowseMatches(text, query, matchCase, step.value);
}

test("a full syntax boundary buffer keeps a middle insertion and removes the densest checkpoint", () => {
  const blocks = Array.from({ length: 24 }, (_, i) => i * 10);
  blocks.splice(12, 3, 120, 121, 122);
  const boundary = (block: number) => ({ block, offset: block * 1024 });
  const saved = blocks.map(boundary);
  assert.equal(saveSyntaxBoundary(saved, 55, () => boundary(55)), true);
  assert.deepEqual(saved, blocks.toSpliced(6, 0, 55).filter(block => block !== 121).map(boundary));
});

test("Browse Find uses literal Unicode matches and the document's UTF-16 offsets", () => {
  const text = browseText("İ😀 K.[x]\r\n\r\nk.[x]\r\nKx");
  const search = findIn(text, "k.[x]", false);
  assert.equal(search.count, 2);
  assert.deepEqual(search.at(0), { from: 4, to: 9 });
  assert.equal(text.slice(search.at(1)!.from, search.at(1)!.to), "k.[x]");
  assert.deepEqual([...search.between(5, 8)], [{ from: 5, to: 8 }]);
  assert.equal(findIn(text, "k.[x]", true).count, 1);
  assert.deepEqual(findIn(text, "k", false).at(0), { from: 4, to: 5 });
  assert.equal(findIn(text, "", false).count, 0);
});

test("Browse Find can step through frequent matches near the preview limit", () => {
  const length = 8 * 1024 * 1024 - 1;
  const text = "a".repeat(length);
  assert.equal(scanBrowseMatches(text, "A", false).next().done, false, "a dense scan yields to newer input");
  const search = findIn(text, "A", false);
  assert.equal(search.count, length);
  assert.deepEqual(search.at(length - 1), { from: length - 1, to: length });
  assert.deepEqual([...search.between(length - 2, length)], [
    { from: length - 2, to: length - 1 }, { from: length - 1, to: length },
  ]);
});

test("the shared Shiki worker keeps document context and replaces obsolete requests", { timeout: 5000 }, async (t) => {
  // The token assertions exercise grammar state, independently of time spent descheduled under load.
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.method(performance, "now", () => 0);
  const blocks = new Map<number, SyntaxBlock[]>();
  const done = new Map<number, () => void>();
  const failed = new Set<number>();
  const terminal: SyntaxMessage[] = [];
  const restarted = new Set<number>();
  let onBlock: ((block: SyntaxBlock) => void) | undefined;
  let idleId = 0;
  let turns = 0;
  let onYield: (() => void) | undefined;
  const idleTasks = new Map<number, () => void>();
  const worker = {
    setTimeout(callback: () => void, delay: number) {
      assert.equal(delay, 120_000);
      idleTasks.set(++idleId, callback);
      return idleId;
    },
    clearTimeout(id: number) { idleTasks.delete(id); },
    MessageChannel: class {
      port1: { onmessage?: () => void } = {};
      port2 = { postMessage: () => { turns++; onYield?.(); queueMicrotask(() => this.port1.onmessage?.()); } };
    },
    onmessage: (_event: { data: SyntaxWorkerInput }) => {},
    postMessage: (result: SyntaxMessage) => {
      if ("block" in result) {
        blocks.get(result.id)?.push(result);
        onBlock?.(result);
      } else {
        terminal.push(result);
        if ("failed" in result) failed.add(result.id);
        if ("restart" in result) restarted.add(result.id);
        done.get(result.id)?.();
      }
    },
  };
  const global = Object.assign(globalThis, { self: worker });
  const submit = (data: SyntaxJob) => {
    const received: SyntaxBlock[] = [];
    blocks.set(data.id, received);
    const complete = new Promise<void>((resolve) => done.set(data.id, resolve));
    worker.onmessage({ data });
    return { received, complete };
  };
  const start = (id: number, path: string, text: string, maxLine?: number, fromBlock?: number, resume?: number, inherit?: SyntaxCheckpoint, theme?: string, skipBrackets?: boolean, checkpoint?: SyntaxBoundary) =>
    submit({ id, path, text, maxLine, fromBlock, resume, inherit, theme, skipBrackets, checkpoint });

  try {
    await import("../src/lib/browseCode.worker.ts");
    worker.onmessage({ data: { ink: diffSyntaxColors } });
    // TextMate and Shiki's scanner both check Date.now(). Keep time past the
    // deadline once it expires, even when the first scanner read starts its timer.
    const interruptions = new Set([1, 4, SYNTAX_BLOCK_LINES]);
    let currentLine = 1;
    let reads = 0;
    const lineClock = t.mock.method(performance, "now", () => {
      if (reads) currentLine++;
      reads = 0;
      return 0;
    });
    let coldTime = 0;
    const coldClock = t.mock.method(Date, "now", () => {
      if (++reads === (currentLine === SYNTAX_BLOCK_LINES ? 2 : 3) && interruptions.delete(currentLine)) coldTime += 201;
      return coldTime;
    });
    onYield = () => { reads = 0; };
    const profile = [
      "export const profile = {", " timeout:30,", " // 🐱", " nested: [", " /*",
      ...Array<string>(SYNTAX_BLOCK_LINES - 5).fill("a comment }"),
      "still a comment ]", "*/ 1]", "};",
    ].join("\n");
    const cold = start(73, "client.ts", profile, undefined, undefined, 110, undefined, "vscode-2026/dark");
    await cold.complete;
    coldClock.mock.restore();
    lineClock.mock.restore();
    onYield = undefined;
    assert.equal(interruptions.size, 0);
    assert.equal(turns, 4, "each interrupted line and the block boundary yield once");
    const reference = start(78, "client.ts", profile, undefined, undefined, undefined, undefined, "vscode-2026/dark");
    await reference.complete;
    assert.deepEqual(cold.received.map(b => b.ranges), reference.received.map(b => b.ranges));
    const spans = cold.received.flatMap(({ ranges }) => syntaxRanges(ranges, 0, profile.length));
    for (const [token, ink] of [["export", "#C586C0"], ["const", "#FF7B72"], ["{", "#FFD700"], ["[", "#DA70D6"],
      ["still a comment ]", "#8B949E"], ["]", "#DA70D6"], ["}", "#FFD700"]]) {
      const span = spans.find(({ from, to }) => profile.slice(from, to) === token);
      assert.equal(span && themeInk(span.style!), ink, token);
    }
    const saved = cold.received[0].checkpoints![0];
    const continued = start(79, "client.ts", profile.slice(saved.offset), undefined, 1, 110,
      undefined, "vscode-2026/dark", false, saved);
    await continued.complete;
    assert.deepEqual(continued.received[0].ranges, reference.received[1].ranges);

    const multiline = [
      "const value = [{ message: `", ...Array<string>(255).fill("a string 🐱 }"),
      "still in the string ]", "`, nested: [{ n: 1 }] }];", "const other = []",
    ];
    const full = start(91, "client.ts", multiline.join("\n"), undefined, 0, undefined, undefined, "vscode-2026/dark");
    await full.complete;
    const prefix30 = start(92, "client.ts", multiline.slice(0, 30).join("\n") + "\n", 30, 0, 112, undefined, "vscode-2026/dark");
    await prefix30.complete;
    assert.equal(prefix30.received[0].checkpoints, undefined);
    const late = start(93, "client.ts", multiline.slice(0, 258).join("\n") + "\n", 258, 1, 112, undefined, "vscode-2026/dark");
    await late.complete;
    const expected = full.received[1].ranges;
    const visibleEnd = multiline.slice(0, 258).join("\n").length;
    const lateBlock = late.received.find(({ block }) => block === 1)!;
    assert.deepEqual(syntaxRanges(lateBlock.ranges, 0, visibleEnd), syntaxRanges(expected, 0, visibleEnd));
    const stringBoundary = late.received.flatMap(({ checkpoints }) => checkpoints ?? []).find(({ block }) => block === 1)!;
    assert.deepEqual(stringBoundary, { block: 1, offset: multiline.slice(0, 256).join("\n").length + 1 });
    const tailReplay = start(94, "client.ts", multiline.slice(256).join("\n"), 259, 1, 112,
      undefined, "vscode-2026/dark", false, stringBoundary);
    await tailReplay.complete;
    assert.deepEqual(tailReplay.received[0].ranges, expected);

    let elapsed = 0;
    const slowClock = t.mock.method(Date, "now", () => elapsed += 201);
    const beforeSlow = turns;
    for (const id of [74, 75]) {
      const slow = start(id, "slow.js", profile);
      await slow.complete;
      assert.deepEqual(slow.received, []);
      assert.deepEqual(terminal.filter(message => message.id === id), [{ id, incomplete: true, line: 1 }]);
    }
    assert.equal(turns - beforeSlow, 2, "one retry per interrupted line on each request");
    const partialText = "\n".repeat(SYNTAX_BLOCK_LINES) + profile;
    const stalled = start(80, "slow.js", partialText, undefined, undefined, 111);
    await stalled.complete;
    assert.deepEqual(stalled.received.map(b => b.block), [0]);
    assert.deepEqual(stalled.received[0].checkpoints, [{ block: 1, offset: SYNTAX_BLOCK_LINES }]);
    assert.deepEqual(terminal.filter(message => message.id === 80), [{ id: 80, incomplete: true, line: SYNTAX_BLOCK_LINES + 1 }]);
    const cancelRetry = new Promise<void>((resolve) => done.set(77, resolve));
    onYield = () => worker.onmessage({ data: { id: 77, cancel: true } });
    const interruptedRetry = start(76, "slow.json", "{}");
    await cancelRetry;
    onYield = undefined;
    slowClock.mock.restore();

    const first = ["/*", ...Array<string>(SYNTAX_BLOCK_LINES - 1).fill("a comment")].join("\n");
    const lastLine = "\tstill a comment 😀";
    const code = 'export const greeting = "after 🐱";';
    const document = browseText(`${first}\r\n${lastLine}\r\n*/\r\n${code}\r\n`);
    const browse = start(1, "example.ts", document);
    await browse.complete;
    assert.deepEqual(interruptedRetry.received, [], "a cancelled retry emits no tokens");
    assert.ok(!terminal.some(message => message.id === 76), "cancelled jobs emit no completion");
    const run = codeRun({ start: 1, text: document })!;
    for (const { block, ranges } of browse.received) run.blocks[block].value = packDiffRanges(ranges);
    const comment = syntaxRoles.indexOf("com");
    assert.deepEqual([...browse.received[1].ranges.slice(0, 3)], [first.length + 1, first.length + 1 + lastLine.length, comment]);
    assert.deepEqual(codeAt([run], SYNTAX_BLOCK_LINES + 1, lastLine), [{ from: 0, to: lastLine.length, role: "com" }]);

    const rendered = codeAt([run], SYNTAX_BLOCK_LINES + 3, code);
    assert.deepEqual(rendered.filter(({ role }) => role === "str").map(({ from, to }) => code.slice(from, to)), ['"after 🐱"']);

    const obsolete = start(2, "example.ts", document);
    const replacement = start(3, "renamed.rs", "let n = 2;");
    await replacement.complete;
    assert.deepEqual(obsolete.received, []);
    assert.deepEqual(Array.from(replacement.received[0].ranges.slice(0, 3)), [0, 3, syntaxRoles.indexOf("kw")]);

    const cancellation = new Promise<void>((resolve) => done.set(21, resolve));
    onBlock = ({ id }) => { if (id === 20) worker.onmessage({ data: { id: 21, cancel: true } }); };
    const cancelled = start(20, "example.ts", document);
    await cancellation;
    onBlock = undefined;

    const again = start(4, "example.ts", document);
    await again.complete;
    assert.deepEqual(cancelled.received.map(({ block }) => block), [0]);
    assert.deepEqual(again.received.map(({ ranges }) => ranges), browse.received.map(({ ranges }) => ranges));

    const rust = 'use oxbow_core::{DiffOptions};\nconst THEME_KEY: &str = "{word}";\n// {comment}';
    const themed = start(40, "example.rs", rust, undefined, undefined, undefined, undefined, "atom-one/dark");
    await themed.complete;
    const themedRanges = syntaxRanges(themed.received[0].ranges, 0, rust.length);
    const colorAt = (offset: number) => {
      const style = themedRanges.find(({ from, to }) => from <= offset && to > offset)?.style;
      return style === undefined ? undefined : themeInk(style);
    };
    assert.equal(colorAt(rust.indexOf("DiffOptions")), "#56B6C2");
    assert.equal(colorAt(rust.indexOf("THEME_KEY")), "#D19A66");
    assert.equal(colorAt(rust.indexOf("{DiffOptions")), "#FFD700");
    assert.equal(colorAt(rust.indexOf("{word")), "#98C379");
    assert.equal(colorAt(rust.indexOf("{comment")), "#5C6370");
    const doc = themedRanges.find(({ from, to }) => from <= rust.indexOf("{comment") && to > rust.indexOf("{comment"));
    assert.ok(doc!.style! <= diffSyntaxColors.length * themedSyntaxStyle + 15, "comments carry only palette and font bits");
    assert.equal(doc!.style! & 15, 1, "the font flags from Atom One Dark stay in the low nibble");

    for (const [id, look, commentColor] of [[48, "light", "#6E7781"], [49, "dark", "#8B949E"]] as const) {
      const request = start(id, "example.rs", rust, undefined, undefined, undefined, undefined, `vscode-2026/${look}`);
      await request.complete;
      const offset = rust.indexOf("{comment");
      const range = syntaxRanges(request.received[0].ranges, 0, rust.length).find(({ from, to }) => from <= offset && to > offset);
      assert.equal(themeInk(range!.style!), commentColor);
    }

    for (const [id, look, control, storage] of [
      [70, "light", "#AF00DB", "#CF222E"], [71, "dark", "#C586C0", "#FF7B72"],
    ] as const) {
      const request = start(id, "example.ts", code, undefined, undefined, undefined, undefined, `vscode-2026/${look}`);
      await request.complete;
      const spans = syntaxRanges(request.received[0].ranges, 0, code.length);
      for (const [word, color] of [["export", control], ["const", storage]]) {
        const span = spans.find(({ from, to }) => code.slice(from, to) === word);
        assert.equal(themeInk(span!.style!), color, `${look} ${word}`);
      }
    }

    const plainTheme = registerHooks({
      load(url, context, next) {
        if (!url.endsWith("/noctis-light.json")) return next(url, context);
        return { shortCircuit: true, format: "json", source: JSON.stringify({
          fg: "#202020", bg: "#FFFFFF", brackets: [],
          settings: [{ scope: "comment", settings: { foreground: "#202020" } }],
        }) };
      },
    });
    try {
      const plain = start(53, "comment.rs", "// normal foreground", undefined, undefined, undefined, undefined, "noctis/light");
      await plain.complete;
      assert.deepEqual([...plain.received[0].ranges], [], "unstyled foreground comments don't need a span");
    } finally { plainTheme.deregister(); }

    const nesting = "(((((((7))))))))";
    const brackets = start(43, "example.rs", nesting, undefined, undefined, undefined, undefined, "atom-one/dark");
    await brackets.complete;
    const bracketInks = syntaxRanges(brackets.received[0].ranges, 0, nesting.length).map(({ style }) => themeInk(style!));
    assert.deepEqual(bracketInks.slice(0, 7), ["#FFD700", "#DA70D6", "#179FFF", "#FFD700", "#DA70D6", "#179FFF", "#FFD700"]);
    assert.equal(bracketInks.at(-1), "#FF1212CC");
    const noBrackets = start(44, "example.rs", nesting, undefined, undefined, undefined, undefined, "atom-one/dark", true);
    await noBrackets.complete;
    assert.deepEqual(syntaxRanges(noBrackets.received[0].ranges, 0, nesting.length).map(({ from, to }) => nesting.slice(from, to)), ["7"]);

    const boundary = "/* 🐱 */" + "(".repeat(7) + "\n".repeat(SYNTAX_BLOCK_LINES) + ")";
    const bracketPrefix = start(45, "example.rs", boundary, SYNTAX_BLOCK_LINES, 0, 104, undefined, "atom-one/dark");
    await bracketPrefix.complete;
    const bracketCheckpoint = bracketPrefix.received[0].checkpoints![0];
    const bracketTail = start(52, "example.rs", boundary.slice(bracketCheckpoint.offset), SYNTAX_BLOCK_LINES + 1, 1, 104,
      undefined, "atom-one/dark", undefined, bracketCheckpoint);
    await bracketTail.complete;
    assert.deepEqual(bracketTail.received.map(({ block }) => block), [1]);
    const closing = bracketTail.received[0].ranges;
    assert.deepEqual([...closing.slice(0, 2)], [boundary.length - 1, boundary.length], "delta offsets stay absolute after UTF-16 text");
    assert.equal(themeInk(closing[2]), "#FFD700", "the checkpoint brackets are still balanced across the delta");
    const newTheme = start(46, "example.rs", boundary, undefined, 1, 104, undefined, "vscode-2026/light");
    await newTheme.complete;
    const nextBlock = newTheme.received.find(({ block }) => block === 1)!;
    assert.equal(themeInk(nextBlock.ranges[2]), "#0431FA", "theme switch replays bracket context with the new palette");
    const hook = registerHooks({
      resolve(specifier, context, next) {
        if (specifier.endsWith("/nightowl-dark.json")) throw Error("test: theme asset unavailable");
        if (specifier === "@shikijs/langs/go") throw Error("test: grammar module unavailable");
        return next(specifier, context);
      },
    });
    try {
      await start(47, "example.rs", rust, undefined, undefined, undefined, undefined, "nightowl/dark").complete;
      assert.ok(failed.has(47), "a missing theme invalidates the worker");
      const grammar = start(54, "example.go", "func main() {}");
      await grammar.complete;
      assert.ok(failed.has(54), "a missing grammar invalidates the worker");
      assert.deepEqual(grammar.received, []);
    } finally {
      hook.deregister();
    }
    const skippedLine = "fn f() { // " + "x".repeat(2000) + "\n}";
    const skipped = start(42, "example.rs", skippedLine, undefined, undefined, undefined, undefined, "atom-one/dark");
    await skipped.complete;
    const afterSkip = syntaxRanges(skipped.received[0].ranges, skippedLine.length - 1, skippedLine.length);
    assert.ok(afterSkip.every(({ style }) => style === undefined || themeInk(style) !== "#FF1212CC"), "a skipped line invalidates bracket pairing");
    const plainRust = start(41, "example.rs", rust);
    await plainRust.complete;
    assert.deepEqual(syntaxRanges(plainRust.received[0].ranges, 0, rust.length).find(({ from }) => from === rust.indexOf("DiffOptions")), {
      from: rust.indexOf("DiffOptions"), to: rust.indexOf("DiffOptions") + "DiffOptions".length, role: "type",
    });
    const prefix = start(5, "example.ts", document, SYNTAX_BLOCK_LINES, 0, 100);
    await prefix.complete;
    assert.equal(prefix.received.length, 1);
    const expanded = start(6, "example.ts", document, SYNTAX_BLOCK_LINES + 1, 1);
    await expanded.complete;
    assert.deepEqual(expanded.received.map(({ ranges }) => [...ranges]), [
      [first.length + 1, first.length + 1 + lastLine.length, comment],
    ]);
    const beforeResume = turns;
    const resumed = start(10, "example.ts", document, SYNTAX_BLOCK_LINES + 1, 1, 100);
    await resumed.complete;
    const checkpoint = prefix.received[0].checkpoints![0];
    assert.deepEqual(checkpoint, { block: 1, offset: first.length + 1 });
    const tail = start(50, "example.ts", document.slice(checkpoint.offset), SYNTAX_BLOCK_LINES + 1, 1, 100,
      undefined, undefined, undefined, checkpoint);
    await tail.complete;
    assert.deepEqual(tail.received.map(({ ranges }) => ranges), resumed.received.map(({ ranges }) => ranges));
    assert.deepEqual(tail.received.map(({ block }) => block), [1]);
    assert.deepEqual(resumed.received.map(({ block, ranges }) => [block, [...ranges]]), [
      [1, [first.length + 1, first.length + 1 + lastLine.length, comment]],
    ]);
    assert.equal(turns, beforeResume);
    const changed = start(11, "example.ts", first + '\nnew comment\n', SYNTAX_BLOCK_LINES + 1, 1, 101, { id: 100, through: 1 });
    await changed.complete;
    assert.deepEqual([...changed.received[0].ranges], [first.length + 1, first.length + 12, comment]);
    assert.equal(turns, beforeResume);
    const outside = start(12, "example.ts", first.replace("/*", "//") + '\nconst n = 1;\n', SYNTAX_BLOCK_LINES + 1, 1, 102, { id: 101, through: 0 });
    await outside.complete;
    assert.equal(outside.received.at(-1)?.ranges[2], syntaxRoles.indexOf("kw"));
    assert.ok(turns > beforeResume);
    const long = "/*\n" + "words\n".repeat(8 * SYNTAX_BLOCK_LINES - 1) + "*/ const after = 1;\n";
    const low = start(60, "deep.ts", long, undefined, 7, 105);
    await low.complete;
    assert.deepEqual(low.received.map(({ block }) => block), [7, 8], "prefix boundaries travel with painted blocks");
    const boundaries = low.received[0].checkpoints!;
    const middle = boundaries.find(({ block }) => block === 3);
    const end = boundaries.find(({ block }) => block === 8);
    assert.ok(middle && end, "the pass records boundaries even before the first painted block");
    const up = start(61, "deep.ts", long.slice(middle.offset), 3 * SYNTAX_BLOCK_LINES + 1, 3, 105,
      undefined, undefined, undefined, middle);
    await up.complete;
    assert.deepEqual(up.received.map(({ block }) => block), [3]);
    assert.equal(up.received[0].ranges[2], comment);
    const down = start(62, "deep.ts", long.slice(end.offset), undefined, 8, 105, undefined, undefined, undefined, end);
    await down.complete;
    assert.deepEqual(down.received.map(({ block }) => block), [8], "moving up leaves later checkpoints usable");
    assert.deepEqual(down.received[0].ranges, low.received.at(-1)?.ranges);

    const far = start(65, "deep.ts", "\n".repeat(100_000), undefined, 389, 106);
    await far.complete;
    assert.deepEqual(far.received.map(({ block }) => block), [389, 390]);
    assert.equal(far.received[0].checkpoints?.length, 24);
    assert.equal(far.received[0].checkpoints?.[0].block, 1);
    assert.equal(far.received[0].checkpoints?.at(-1)?.block, 390);

    const throughLine = 390 * SYNTAX_BLOCK_LINES + 1;
    const job = { path: "deep.ts", resume: 106, fromBlock: 390, maxLine: throughLine, savePartial: true };
    const empty = submit({ id: 101, ...job, text: "\n".repeat(throughLine) });
    await empty.complete;
    const partialBoundary = { block: 390, throughLine, offset: throughLine };
    assert.deepEqual(empty.received[0].partial, partialBoundary);
    assert.equal(empty.received[0].checkpoints?.length, 23);
    const extension = { ...job, maxLine: throughLine + 1, partial: partialBoundary, text: "const n = 1;\n" };
    let nowForLine = 0;
    const expiredLine = t.mock.method(Date, "now", () => nowForLine += 201);
    const incomplete = submit({ id: 102, ...extension });
    await incomplete.complete;
    expiredLine.mock.restore();
    assert.deepEqual(incomplete.received, []);
    assert.deepEqual(terminal.at(-1), { id: 102, incomplete: true, line: throughLine + 1 });
    const retry = submit({ id: 103, ...extension });
    await retry.complete;
    assert.deepEqual(retry.received[0].appendFrom, partialBoundary);
    assert.equal(retry.received[0].ranges[0], partialBoundary.offset);
    const stale = submit({ id: 104, ...extension });
    await stale.complete;
    assert.ok(restarted.has(104), "only the latest partial is retained");
    assert.deepEqual(stale.received, []);

    const warmup = Promise.withResolvers<void>();
    let ignored = false;
    const warmupHook = registerHooks({
      load(url, context, next) {
        if (url.endsWith("/winter-is-coming-dark.json")) warmup.resolve();
        if (url.endsWith("/noctis-dark.json")) ignored = true;
        return next(url, context);
      },
    });
    try {
      const active = start(63, "deep.ts", long);
      worker.onmessage({ data: { warmupTheme: "winter-is-coming/dark" } });
      worker.onmessage({ data: { warmupTheme: "noctis/dark" } });
      await active.complete;
      assert.equal(active.received.length, 9);
      await warmup.promise;
      const warmed = start(64, "example.rs", rust, undefined, undefined, undefined, undefined, "winter-is-coming/dark");
      await warmed.complete;
      assert.ok(warmed.received[0]?.ranges.length);
      assert.equal(ignored, false, "only one unused theme can be warmed");
    } finally { warmupHook.deregister(); }

    let now = 0;
    const clock = t.mock.method(performance, "now", () => now += 25);
    const interrupted = new Promise<void>(resolve => done.set(71, resolve));
    onYield = () => worker.onmessage({ data: { id: 71, cancel: true } });
    const partial = start(70, "file.ts", "const value = 2;\n".repeat(12));
    await interrupted;
    onYield = undefined;
    clock.mock.restore();
    const afterInterrupt = start(72, "file.ts", "const value = 3;");
    await afterInterrupt.complete;
    assert.deepEqual(partial.received, [], "cancelling inside the first block emits no partial tokens");
    assert.equal(afterInterrupt.received.length, 1);

    const beforeIdle = turns;
    assert.equal(idleTasks.size, 1);
    idleTasks.get(idleId)!();
    const lost = submit({ id: 105, ...extension, partial: retry.received[0].partial, maxLine: throughLine + 2 });
    await lost.complete;
    assert.ok(restarted.has(105));
    assert.deepEqual(lost.received, []);
    const expired = start(51, "example.ts", document.slice(checkpoint.offset), SYNTAX_BLOCK_LINES + 1, 1, 100,
      undefined, undefined, undefined, checkpoint);
    await expired.complete;
    assert.equal(restarted.has(51), true);
    assert.deepEqual(expired.received, []);

    const afterIdle = start(18, "example.ts", document, SYNTAX_BLOCK_LINES + 1, 1, 100);
    await afterIdle.complete;
    assert.deepEqual(afterIdle.received.map(({ ranges }) => [...ranges]), [[first.length + 1, first.length + 1 + lastLine.length, comment]]);
    assert.equal(turns, beforeIdle + 1);
    const plainBlock = start(82, "example.ts", " ".repeat(2000));
    await plainBlock.complete;
    assert.deepEqual([...plainBlock.received[0].ranges], []);
    const blanks = start(81, "example.ts", "\n\n");
    await blanks.complete;
    for (const id of [82, 81, 1]) {
      const result = terminal.find(message => message.id === id);
      assert.ok(result && "done" in result);
      assert.equal(result.tokenized, id === 1);
    }
    for (const [id, path] of [[12, "empty.ts"], [13, "unknown.data"]] as const) {
      const empty = start(id, path, "");
      await empty.complete;
      assert.deepEqual(empty.received, []);
    }

    // Rust is already loaded by the replacement request above.
    for (const [id, word] of [[30, "10"], [31, "30"]] as const) {
      const sample = [...previewAbove, previewChange.before + word + previewChange.after, ...previewBelow];
      const file = start(id, "config.rs", sample.join("\n") + "\n");
      await file.complete;
      let offset = 0;
      assert.deepEqual(sample.map((text) => {
        const ranges = syntaxRanges(file.received[0].ranges, offset, offset + text.length);
        offset += text.length + 1;
        return ranges;
      }), diffPreviewRanges);
    }
  } finally {
    Reflect.deleteProperty(global, "self");
  }
});

function localWorkers(t: TestContext) {
  // Run the real worker module with a fresh global and module instance after each restart.
  const workers: LocalWorker[] = [];
  class LocalWorker {
    onmessage: ((event: { data: SyntaxMessage }) => void) | null = null;
    onerror: (() => void) | null = null;
    sent: SyntaxWorkerInput[] = [];
    scope = {
      name: "",
      onmessage: (_event: { data: SyntaxWorkerInput }) => {},
      postMessage: (data: SyntaxMessage) => queueMicrotask(() => this.onmessage?.({ data })),
    };
    ready: Promise<unknown>;
    constructor(_url: URL, options: WorkerOptions) {
      this.scope.name = options.name ?? "";
      workers.push(this);
      Object.assign(globalThis, { self: this.scope });
      this.ready = import(new URL("../src/lib/browseCode.worker.ts?preview=" + t.name + workers.length, import.meta.url).href);
    }
    postMessage(input: SyntaxWorkerInput) {
      const data = structuredClone(input);
      this.sent.push(data);
      void this.ready.then(() => {
        Object.assign(globalThis, { self: this.scope });
        this.scope.onmessage({ data });
      });
    }
    terminate() {}
  }
  Object.assign(globalThis, { Worker: LocalWorker });
  t.after(() => {
    for (const worker of workers) worker.onerror?.();
    Reflect.deleteProperty(globalThis, "self");
    Reflect.deleteProperty(globalThis, "Worker");
  });
  return workers;
}

test("evicted Diff sides use the live JS grammar for fresh runs and reproduce the original ranges", async t => {
  const workers = localWorkers(t);
  const client = createSyntaxWorker();
  const text = "const a = [1];";
  const line: DiffLine = { kind: "added", oldLine: null, newLine: 1, text, words: null };
  const path = "example.mjs";
  const side = (id: string): FileDiff => ({
    file: { path, oldPath: null, status: "added", additions: 1, deletions: 0, binary: false },
    hunks: [], old: null, new: { kind: "blob", id }, limited: false, tooLarge: false,
  });
  const expected: SyntaxBlock[] = [];
  assert.ok(await client.read(path, text, block => { expected.push(block); }, { signal: new AbortController().signal }));
  assert.ok(expected[0].ranges.length > 0);
  const syntax = createDiffHighlight(async () => new TextEncoder().encode(text), {
    mac: true, cacheBytes: 480, readSyntax: client.read,
  });
  const node = {};
  const sides = ["a", "b", "c"].map(side);
  const ranges = (diff: FileDiff) => syntax.rangesFor(diff)(line, "right", text);
  syntax.active(true);
  try {
    for (const diff of [...sides, ...sides, ...sides]) {
      syntax.attach(node, { diff, split: false, near: true });
      const stop = syntax.need(diff, false, { right: [1, 1] });
      assert.deepEqual(ranges(diff), [], "the side was evicted");
      for (let retry = 0; retry < 100 && !ranges(diff).length; retry++) await new Promise(resolve => setTimeout(resolve, 2));
      assert.deepEqual(ranges(diff), syntaxRanges(expected[0].ranges, 0, text.length));
      stop();
    }
    assert.deepEqual(workers.map(worker => worker.scope.name), ["javascript"]);
    const runs = workers[0].sent.flatMap(input => "resume" in input && input.resume !== undefined ? [input.resume] : []);
    assert.equal(new Set(runs).size, 9);
  } finally { syntax.active(false); syntax.reset(); }
});

function rustWorkers(t: TestContext) {
  const workers = localWorkers(t);
  const bytes = readFileSync(new URL(import.meta.resolve("vscode-textmate/release/wasm/vscode-textmate.wasm")));
  const assets = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.endsWith("/vscode-textmate.wasm?url")) {
        return { shortCircuit: true, url: 'data:text/javascript,export default "local.wasm"' };
      }
      return next(specifier, context);
    },
  });
  t.after(() => assets.deregister());
  const fetch = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, "local.wasm");
    return new Response(bytes);
  });
  return { workers, fetch, bytes };
}

for (const engine of ["javascript", "oniguruma", "rust"] as const) {
  test(`Diff on ${engine} tokenizes each revealed line once and matches a full JS pass`, async t => {
    const workers = engine === "rust" ? rustWorkers(t).workers : localWorkers(t);
    const client = createSyntaxWorker(3000, undefined, engine === "rust" ? engine : "oniguruma");
    const theme = "vscode-2026/dark";
    t.mock.method(Date, "now", () => 0);
    const path = "context.ts";
    const lines = ["const a = [ /* кот 🐈", ...Array<string>(92).fill("a comment ]"), "*/ {",
      ...Array<string>(160).fill("n: 1,"), "x: [", "2]", "}];"];
    const text = lines.join("\n");
    const row = (n: number): DiffLine => ({ kind: "context", oldLine: n, newLine: n, text: lines[n - 1], words: null });
    const run = codeRun({ start: 1, text })!;
    const oracle = createSyntaxWorker();
    assert.ok(await oracle.read(path, text, ({ block, ranges }) => {
      run.blocks[block].value = { ...packDiffRanges(ranges), theme };
    }, { theme, signal: new AbortController().signal }));
    const diff: FileDiff = {
      file: { path, oldPath: null, status: "modified", additions: 1, deletions: 1, binary: false },
      hunks: [], old: { kind: "blob", id: "left" }, new: { kind: "blob", id: "right" }, limited: false, tooLarge: false,
    };
    let reads = 0;
    const replies: SyntaxBlock[] = [];
    const syntax = createDiffHighlight(async () => { reads++; return new TextEncoder().encode(text); }, {
      mac: engine !== "javascript",
      readSyntax(path, text, accept, options) {
        return client.read(path, text, block => { replies.push(block); return accept(block); }, options);
      },
    });
    syntax.theme(theme);
    syntax.active(true);
    try {
      syntax.attach(diff, { diff, split: true, near: true });
      const ranges = syntax.rangesFor(diff);
      for (const last of [30, 50, 94, 158, 206, 255, 256, 257, 30]) {
        const leave = syntax.need(diff, true, { left: [1, last], right: [1, last] });
        for (let retry = 0; retry < 500; retry++) {
          await new Promise(resolve => setTimeout(resolve, 2));
          if (ranges(row(last), "left", lines[last - 1]).length) break;
        }
        for (let n = 1; n <= last; n++) {
          const line = row(n);
          const expected = codeAt([run], n, line.text, theme);
          for (const side of ["left", "right"] as const) assert.deepEqual(ranges(line, side, line.text), expected);
        }
        if (last === 206) {
          const jobs = workers[1].sent.filter(input => "path" in input);
          const counts = [...new Set(jobs.map(job => job.resume))].map(id =>
            jobs.filter(job => job.resume === id).reduce((sum, job) => sum + job.text.split("\n").length - 1, 0));
          assert.deepEqual(counts, [206, 206]);
        }
        leave();
      }
      assert.equal(reads, 2);
      assert.equal(replies.length, 16);
      assert.ok(replies.every(block => block.engine === engine));
      assert.deepEqual(replies.filter((_, i) => i % 2 === 0).map(block => block.appendFrom?.throughLine),
        [undefined, 30, 50, 94, 158, 206, 255, undefined]);
    } finally { syntax.active(false); syntax.reset(); }
  });
}

test("a fresh worktree read cannot resume a partial comment on a colliding line hash", async t => {
  localWorkers(t);
  const client = createSyntaxWorker();
  const old = "/* 002kvv";
  const next = "// 000pb0";
  const source = (first: string) => first + "\n" + "const x = 1;\n".repeat(256);
  const hashes = [old, next].map(first => codeRun({ start: 1, text: source(first) })!.hashes[0]);
  assert.equal(hashes[0], hashes[1]);
  const path = "collision.ts";
  const diff: FileDiff = {
    file: { path, oldPath: null, status: "modified", additions: 1, deletions: 1, binary: false },
    hunks: [], old: null, new: { kind: "worktree", path }, limited: false, tooLarge: false,
  };
  let first = old;
  const syntax = createDiffHighlight(async () => new TextEncoder().encode(source(first)), { readSyntax: client.read });
  const role = (newLine: number) => syntax.rangesFor(diff)({ kind: "added", newLine, oldLine: null, words: null,
    text: "const x = 1;" }, "right", "const x = 1;")[0]?.role;
  const show = (near: boolean) => syntax.attach(diff, { diff, split: false, near });
  const wait = async (n: number) => {
    for (let retry = 0; retry < 500 && !role(n); retry++) await new Promise(resolve => setTimeout(resolve, 2));
  };
  syntax.active(true);
  try {
    show(true);
    const hide = syntax.need(diff, false, { right: [257, 257] });
    await wait(257);
    assert.equal(role(257), "com");
    hide();
    syntax.need(diff, false, { right: [1, 1] });
    const firstLine: DiffLine = { kind: "added", newLine: 1, oldLine: null, words: null, text: old };
    const ready = () => syntax.rangesFor(diff)(firstLine, "right", old).length;
    for (let retry = 0; retry < 500 && !ready(); retry++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.ok(ready());
    show(false);
    first = next;
    show(true);
    syntax.need(diff, false, { right: [2, 2] });
    await wait(2);
    assert.equal(role(2), "kw");
    assert.equal(role(257), undefined, "offscreen colors from the old copy were discarded");
    syntax.need(diff, false, { right: [257, 257] });
    await wait(257);
    assert.equal(role(257), "kw");
  } finally { syntax.active(false); syntax.reset(); }
});

test("Rust matches JS ranges through embedded languages, theme revisions and a fresh worker", async (t) => {
  const { workers } = rustWorkers(t);
  const palette = createSyntaxPalette();
  const client = createSyntaxWorker(3000, palette, "rust");
  const signal = new AbortController().signal;
  const diff = { run: {}, mac: true };
  const read = async (path: string, text: string, engine: "rust" | "javascript", fromBlock = 0) => {
    const blocks: SyntaxBlock[] = [];
    assert.ok(await client.read(path, text, block => { blocks.push(block); }, {
      signal, resume: 42, fromBlock, diff: engine === "rust" ? diff : undefined,
    }));
    assert.ok(blocks.length);
    for (const block of blocks) assert.equal(block.engine, engine);
    return blocks.filter(block => block.block >= fromBlock).map(block => block.ranges);
  };
  client.setTheme("vscode-2026/dark");
  for (const [path, text] of [
    ["file.js", "const value = ['🐈', 42]; // текст\r\nvalue.push(1)"],
    ["file.ts", "type Value = { id: number };\nconst v: Value = { id: 1 }"],
    ["file.svelte", '<script lang="ts">let count: number = 1;</script>\n<p>{count}</p>\n<style>p { color: red }</style>'],
  ]) {
    const rust = await read(path, text, "rust");
    assert.ok(rust[0].length > 3);
    assert.deepEqual(rust, await read(path, text, "javascript"));
  }
  const text = "/*\n" + "line\n".repeat(255) + "текст 🐈 */ const v = 1";
  const tail = async () => {
    const before = workers[0].sent.length;
    const [rust] = await read("file.ts", text, "rust", 1);
    assert.equal(workers[0].sent.slice(before).filter(input => "path" in input).length, 1);
    const input = workers[0].sent.at(-1)!;
    assert.ok("path" in input);
    assert.equal(input.checkpoint, undefined);
    assert.deepEqual(rust, (await read("file.ts", text, "javascript"))[1]);
    return rust;
  };
  const dark = await tail();
  await read("file.ts", text, "rust", 1);
  const resumed = workers[0].sent.at(-1)!;
  assert.ok("path" in resumed && resumed.checkpoint?.block === 1);
  client.setTheme("vscode-2026/light");
  assert.notDeepEqual(await tail(), dark);
  client.setTheme("vscode-2026/dark");
  assert.deepEqual(await tail(), dark);
  for (const revision of [1, 2, 3, 4, 1, 5, 1]) {
    const foreground = "#ABC00" + revision;
    client.setTheme({ key: `user/p/example/r${revision}/dark`, syntax: {
      fg: "#FFFFFF", bg: "#000000", brackets: [],
      settings: [{ scope: "comment", settings: { foreground, fontStyle: "italic" } }],
    } });
    const ranges = await tail();
    assert.equal(palette.colors[(ranges[2] >> 4) - 1], foreground);
  }
  assert.equal(workers.length, 2);
  const fresh = createSyntaxWorker(3000, palette, "rust");
  fresh.setTheme("vscode-2026/dark");
  const result: SyntaxBlock[] = [];
  assert.ok(await fresh.read("file.ts", text, block => { result.push(block); }, { signal, resume: 42, diff, fromBlock: 1 }));
  assert.equal(result.at(-1)?.engine, "rust");
  assert.deepEqual(result.at(-1)?.ranges, dark);
});

test("canceling a Rust load cannot publish stale colors and a stopped line never becomes ready", { timeout: 5000 }, async (t) => {
  const { workers, fetch, bytes } = rustWorkers(t);
  const imports = new Set<string>();
  const hook = registerHooks({
    resolve(specifier, context, next) {
      imports.add(specifier);
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  const loading = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  fetch.mock.mockImplementationOnce(() => { started.resolve(); return loading.promise; });
  const client = createSyntaxWorker(3000, undefined, "rust");
  client.setTheme("vscode-2026/dark");
  const controller = new AbortController();
  const diff = { run: {}, mac: true };
  const blocks: SyntaxBlock[] = [];
  const read = (signal: AbortSignal) => client.read("file.js", "const text = 'hello';", block => { blocks.push(block); }, { signal, diff });
  const obsolete = read(controller.signal);
  await started.promise;
  await workers[0].ready;
  assert.ok(!imports.has("@shikijs/engine-javascript"));
  assert.ok(imports.has("@shikijs/langs/javascript"));
  assert.ok(imports.has("./diffSyntaxThemes/vscode-2026-dark.json"));
  controller.abort();
  assert.equal(await obsolete, false);
  const signal = new AbortController().signal;
  const next = read(signal);
  loading.resolve(new Response(bytes));
  assert.ok(await next);
  assert.deepEqual(blocks.map(block => block.engine), ["rust"]);
  let now = 0;
  const clock = t.mock.method(performance, "now", () => now += 201);
  assert.equal(await read(signal), false);
  clock.mock.restore();
  assert.equal(blocks.length, 1);
  assert.ok(await read(signal));
  assert.deepEqual(blocks[1].ranges, blocks[0].ranges);
  assert.equal(workers.length, 1);
});

test("a missing Rust asset falls back once and disables further WASM loads", async (t) => {
  const { workers, fetch } = rustWorkers(t);
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 404 }));
  const client = createSyntaxWorker(3000, undefined, "rust");
  for (const path of ["file.js", "another.ts"]) {
    const blocks: SyntaxBlock[] = [];
    assert.ok(await client.read(path, "const x = 1", block => { blocks.push(block); }, {
      signal: new AbortController().signal, diff: { run: {}, mac: true }, budgetMs: 2000,
    }));
    assert.deepEqual(blocks.map(block => block.engine), ["javascript"]);
  }
  assert.deepEqual(workers.map(worker => worker.scope.name), ["rust", "javascript"]);
  assert.equal(fetch.mock.callCount(), 1);
});

test("external palettes survive revisions, eviction, worker restart and generation reset", { timeout: 10000 }, async (t) => {
  const workers = localWorkers(t);
  const palette = createSyntaxPalette(2052);
  const client = createSyntaxWorker(3000, palette);
  const signal = new AbortController().signal;
  const theme = (revision: string, foreground: string, bracket: string, variant = "soft") => ({
    key: `user/p/${variant}/${revision}/dark`,
    syntax: {
      fg: "#000000", bg: "#ffffff", brackets: [bracket],
      settings: [{ scope: "comment", settings: { foreground, fontStyle: "italic bold" } }],
    },
  });
  const first = theme("r1", "#1234ab", "#abc123");
  const next = theme("r2", "#A1B2C3", "#123abc");
  const other = theme("r1", "#1234AB", "#987654", "other");
  const text = "() // hello";
  async function check(value: typeof first, comment: string, bracket: string, run?: object) {
    client.setTheme(value);
    const blocks: SyntaxBlock[] = [];
    assert.equal(await client.read("file.ts", text, block => { blocks.push(block); }, { signal, theme: value.key, diff: run && { run, mac: true } }), true);
    const spans = syntaxRanges(blocks[0].ranges, 0, text.length);
    const ink = (style: number) => palette.colors[(style >> 4) - 1];
    const token = spans.find(range => range.to === text.length)!.style!;
    assert.equal(ink(token), comment);
    assert.equal(token & 15, 3);
    assert.equal(ink(spans[0].style!), bracket);
    return token;
  }

  palette.register(Array.from({ length: 2046 - palette.colors.length }, (_, i) => "#31" + i.toString(16).padStart(4, "0") + "03"));
  client.warmupTheme(first);
  const token = await check(first, "#1234AB", "#ABC123");
  assert.equal(token, 2048 * 16 + 3);
  await check(other, "#1234AB", "#987654");
  const additions = workers[0].sent.filter(input => "ink" in input);
  assert.equal(additions.length, 2);
  assert.deepEqual(additions[1], { start: 2048, ink: ["#987654"] });
  await check(next, "#A1B2C3", "#123ABC");
  assert.equal(await check(first, "#1234AB", "#ABC123"), token);

  const prefix = "()\n".repeat(SYNTAX_BLOCK_LINES);
  const lastCheckpoint = () => {
    const input = workers.at(-1)!.sent.at(-1)!;
    assert.ok("path" in input);
    return input.checkpoint;
  };
  const tail = (key: string) => client.read("file.ts", prefix + ")", () => {}, { signal, resume: 42, theme: key, fromBlock: 1 });
  await tail(first.key);
  await tail(first.key);
  assert.equal(lastCheckpoint()?.offset, prefix.length);
  client.setTheme(next);
  await tail(next.key);
  assert.equal(lastCheckpoint(), undefined);
  const late: number[] = [];
  const obsolete = client.read("file.ts", text, block => { late.push(block.id); }, { signal, theme: next.key });
  const old = workers[0].sent.at(-1)!;
  assert.ok("path" in old);
  const queued = tail(next.key);
  client.setTheme(first);
  workers[0].onmessage!({ data: { id: old.id, block: 1, ranges: Uint32Array.of(0, 3, 32) } });
  assert.deepEqual(await Promise.all([obsolete, queued]), [false, false]);
  await check(first, "#1234AB", "#ABC123");
  assert.deepEqual(late, []);
  workers[0].onerror!();
  assert.equal(await check(first, "#1234AB", "#ABC123"), token);
  assert.deepEqual(workers[1].sent.slice(0, 2), [
    { ink: palette.colors }, { activeTheme: palette.prepare(first) },
  ]);

  await tail(first.key);
  for (let n = 0; n < 100; n++) {
    const color = "#18" + n.toString(16).padStart(4, "0").toUpperCase();
    await check(theme("preview" + n, color, "#ABC123"), color, "#ABC123");
  }
  assert.equal(palette.generation, 1);
  assert.equal(workers.length, 3);
  await check(first, "#1234AB", "#ABC123");
  await tail(first.key);
  assert.equal(lastCheckpoint(), undefined);

  workers.at(-1)!.onerror!();
  const run = {};
  const wasm = await check(first, "#1234AB", "#ABC123", run);
  assert.equal(workers.at(-1)!.scope.name, "oniguruma");
  assert.equal(await check(first, "#1234AB", "#ABC123"), wasm);
  assert.notEqual(workers.at(-1)!.scope.name, "oniguruma");
  const js = await check(next, "#A1B2C3", "#123ABC");
  assert.equal(await check(next, "#A1B2C3", "#123ABC", run), js);
  assert.equal(workers.length, 5);
  for (let n = 0; palette.generation === 1; n++) {
    palette.register(["#41" + n.toString(16).padStart(4, "0")]);
  }
  assert.ok(workers.slice(-2).every(worker => !worker.onmessage), "both clients discarded the previous palette");
  const recycled = await check(next, "#A1B2C3", "#123ABC", {});
  assert.equal(workers.at(-1)!.scope.name, "oniguruma", "the old JS readiness was discarded too");
  assert.equal(await check(next, "#A1B2C3", "#123ABC"), recycled);
});

test("the worker client stays warm while idle and recovers after a timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const workers: FakeWorker[] = [];
  class FakeWorker {
    onmessage: ((event: { data: SyntaxMessage }) => void) | null = null;
    onerror: (() => void) | null = null;
    sent: SyntaxRequest[] = [];
    warmed: string[] = [];
    ink?: readonly string[];
    stopped = false;
    constructor() { workers.push(this); }
    postMessage(data: SyntaxWorkerInput) {
      if ("ink" in data) this.ink = data.ink;
      else if ("warmupTheme" in data) this.warmed.push(typeof data.warmupTheme === "string" ? data.warmupTheme : data.warmupTheme.key);
      else if ("activeTheme" in data) assert.fail("built-in themes have no payload");
      else {
        assert.equal(this.ink, diffSyntaxColors);
        this.sent.push(data);
      }
    }
    terminate() { this.stopped = true; }
  }
  t.after(() => { Reflect.deleteProperty(globalThis, "Worker"); });
  Object.assign(globalThis, { Worker: FakeWorker });
  const syntax = createSyntaxWorker(50);
  const blocks: number[] = [];
  const read = (signal: AbortSignal, budgetMs?: number) =>
    syntax.read("example.ts", "let a = 1", (block) => { blocks.push(block.id); }, { signal, budgetMs });
  const noSignal = new AbortController().signal;
  assert.equal(await syntax.read("LICENSE", "text", () => {}, { signal: noSignal }), false);
  assert.equal(await syntax.read("example.ts", "", () => {}, { signal: noSignal }), false);
  assert.equal(workers.length, 0);

  const cancelled = new AbortController();
  const nearDeadline = read(cancelled.signal);
  const firstWorker = workers[0];
  t.mock.timers.tick(49);
  cancelled.abort();
  t.mock.timers.tick(2);
  assert.equal(firstWorker.stopped, false, "cancellation gets its own watchdog window");
  firstWorker.onmessage!({ data: { id: firstWorker.sent.at(-1)!.id, done: true } });
  assert.equal(await nearDeadline, false);
  const generations: number[] = [];
  const text = "a".repeat(1024);
  const initial = syntax.read("example.ts", text + "tail", () => {}, { signal: noSignal, resume: 42 });
  const first = firstWorker.sent.at(-1)!;
  const checkpoint = { block: 1, offset: 1024 };
  firstWorker.onmessage!({ data: { id: first.id, block: 0, ranges: new Uint32Array(), checkpoints: [checkpoint] } });
  const resumed = syntax.read("example.ts", text + "tail beyond the window", () => {}, {
    signal: noSignal, resume: 42, fromBlock: 1, endOffset: text.length + 4,
    onGeneration: (generation) => { generations.push(generation); },
  });
  firstWorker.onmessage!({ data: { id: first.id, incomplete: true, line: SYNTAX_BLOCK_LINES + 1 } });
  assert.notEqual(firstWorker.sent.at(-1)!.id, first.id, "the next queued job starts immediately");
  assert.equal(await initial, false);
  assert.equal(firstWorker.stopped, false);
  assert.equal(workers.length, 1);
  const delta = firstWorker.sent.at(-1)!;
  assert.ok("text" in delta);
  assert.equal(delta.text, "tail");
  assert.deepEqual(delta.checkpoint, checkpoint);
  firstWorker.onmessage!({ data: { id: delta.id, restart: true } });
  const full = firstWorker.sent.at(-1)!;
  assert.ok("text" in full);
  assert.equal(full.text, text + "tail");
  assert.equal(full.checkpoint, undefined);
  assert.equal(generations.length, 2);
  assert.ok(generations[1] > generations[0]);
  firstWorker.onmessage!({ data: { id: full.id, done: true } });
  assert.equal(await resumed, true);

  const many = syntax.read("example.ts", text, () => {}, { signal: noSignal, resume: 42 });
  const manyId = firstWorker.sent.at(-1)!.id;
  firstWorker.onmessage!({ data: { id: manyId, block: 8, ranges: new Uint32Array(),
    checkpoints: Array.from({ length: 9 }, (_, i) => ({ block: i + 1, offset: (i + 1) * 100 })) } });
  syntax.warmupTheme("nightowl/dark");
  assert.deepEqual(firstWorker.warmed, ["nightowl/dark"]);
  assert.equal(firstWorker.sent.at(-1)?.id, manyId);
  firstWorker.onmessage!({ data: { id: manyId, done: true } });
  assert.equal(await many, true);

  for (const theme of ["github/dark", "ayu/dark", "tokyo/dark", "material/dark", "nightowl/dark", "atom-one/dark"]) {
    const themed = syntax.read("example.ts", text, () => {}, { signal: noSignal, theme });
    assert.equal(workers.length, 1);
    firstWorker.onmessage!({ data: { id: firstWorker.sent.at(-1)!.id, done: true } });
    assert.equal(await themed, true);
  }
  const up = syntax.read("example.ts", text, () => {}, { signal: noSignal, resume: 42, fromBlock: 3 });
  const upRequest = firstWorker.sent.at(-1)!;
  assert.ok("checkpoint" in upRequest);
  assert.deepEqual(upRequest.checkpoint, { block: 3, offset: 300 });
  firstWorker.onmessage!({ data: { id: upRequest.id, done: true } });
  assert.equal(await up, true);

  firstWorker.sent.length = 0;

  const old = new AbortController();
  const obsolete = read(old.signal);
  const worker = workers[0];
  const queued = worker.onmessage!;
  const soft = read(noSignal, 5);
  assert.equal(worker.sent.length, 1);
  old.abort();
  assert.equal(await obsolete, false);
  assert.equal(worker.sent.length, 2);
  queued({ data: { id: worker.sent[0].id, block: 0, ranges: Uint32Array.of(0, 3, 0) } });
  assert.deepEqual(blocks, []);
  worker.onmessage!({ data: { id: worker.sent[1].id, done: true } });
  t.mock.timers.tick(5);
  assert.equal(await soft, false);
  worker.onmessage!({ data: { id: worker.sent.at(-1)!.id, done: true } });
  t.mock.timers.tick(60_000);
  assert.equal(worker.stopped, false);

  const slow = read(noSignal);
  assert.equal(workers.length, 1);
  t.mock.timers.tick(50);
  assert.equal(await slow, false);
  assert.equal(worker.stopped, true);

  const other = read(noSignal);
  const next = workers[1];
  const id = next.sent[0].id;
  t.mock.timers.tick(40);
  next.onmessage!({ data: { id, block: 0, ranges: new Uint32Array() } });
  t.mock.timers.tick(40);
  assert.equal(next.stopped, false);
  next.onmessage!({ data: { id, block: 1, ranges: Uint32Array.of(0, 3, 0) } });
  next.onmessage!({ data: { id, done: true } });
  assert.equal(await other, true);
  assert.deepEqual(blocks, [id, id]);
  t.mock.timers.tick(60_000);
  assert.equal(next.stopped, false);
  const warm = read(noSignal);
  assert.equal(workers.length, 2);
  next.onmessage!({ data: { id: next.sent.at(-1)!.id, done: true } });
  assert.equal(await warm, true);

  const hung = read(noSignal, 5);
  const queuedAfterDeadline = read(noSignal);
  const sentBeforeTimeout = next.sent.length;
  t.mock.timers.tick(5);
  assert.equal(await hung, false);
  assert.equal(next.stopped, false);
  assert.equal(next.sent.length, sentBeforeTimeout + 1);
  t.mock.timers.tick(50);
  assert.equal(next.stopped, true);
  const restarted = workers[2];
  restarted.onmessage!({ data: { id: restarted.sent[0].id, done: true } });
  assert.equal(await queuedAfterDeadline, true);

  const broken = read(noSignal);
  restarted.onerror!();
  assert.equal(await broken, false);
  assert.equal(restarted.stopped, true);
  const recovered = read(noSignal);
  const healthy = workers[3];
  healthy.onmessage!({ data: { id: healthy.sent[0].id, done: true } });
  assert.equal(await recovered, true);

  const languages = ["a.rs", "a.css", "a.sh", "a.py", "a.go", "a.c", "a.java", "a.rb"];
  for (const path of languages) {
    const request = syntax.read(path, "value", () => {}, { signal: noSignal });
    const current = workers.at(-1)!;
    current.onmessage!({ data: { id: current.sent.at(-1)!.id, done: true } });
    assert.equal(await request, true);
  }
  assert.equal(healthy.stopped, true);
  assert.equal(workers.length, 5);

  const themedRead = (theme: string) => syntax.read("example.ts", "value", () => {}, { signal: noSignal, theme });
  const firstThemeWorker = workers.at(-1)!;
  for (const theme of ["github/light", "github/dark", "atom-one/light", "atom-one/dark", "vscode-2026/light"]) {
    const request = themedRead(theme);
    const current = workers.at(-1)!;
    current.onmessage!({ data: { id: current.sent.at(-1)!.id, done: true } });
    assert.equal(await request, true);
  }
  assert.equal(firstThemeWorker.stopped, false);
  const overflow = themedRead("dracula/dark");
  assert.equal(firstThemeWorker.stopped, false, "unknown themes don't load a theme into Shiki");
  firstThemeWorker.onmessage!({ data: { id: firstThemeWorker.sent.at(-1)!.id, done: true } });
  assert.equal(await overflow, true);
  const missingTheme = themedRead("material/dark");
  assert.equal(firstThemeWorker.stopped, false);
  const themeWorker = workers.at(-1)!;
  themeWorker.onmessage!({ data: { id: themeWorker.sent.at(-1)!.id, failed: true } });
  assert.equal(await missingTheme, false);
  assert.equal(themeWorker.stopped, true, "a failed dynamic import must not poison the next job");
  const retried = themedRead("material/dark");
  const retryWorker = workers.at(-1)!;
  retryWorker.onmessage!({ data: { id: retryWorker.sent.at(-1)!.id, done: true } });
  assert.equal(await retried, true);
  t.mock.timers.tick(179_999);
  assert.equal(retryWorker.stopped, false);
  t.mock.timers.tick(1);
  assert.equal(retryWorker.stopped, true, "idle workers release the grammar and imported themes");
  const afterIdle = read(noSignal);
  const fresh = workers.at(-1)!;
  assert.notEqual(fresh, retryWorker);
  fresh.onmessage!({ data: { id: fresh.sent.at(-1)!.id, done: true } });
  assert.equal(await afterIdle, true);
});

function fakeEngines(t: TestContext, create?: (name?: string) => void) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const workers: FakeWorker[] = [];
  class FakeWorker {
    onmessage: ((event: { data: SyntaxMessage }) => void) | null = null;
    onerror: (() => void) | null = null;
    sent: SyntaxRequest[] = [];
    stopped = false;
    name?: string;
    constructor(_url: URL, options: WorkerOptions) { create?.(options.name); this.name = options.name; workers.push(this); }
    postMessage(data: SyntaxWorkerInput) { if ("id" in data) this.sent.push(data); }
    terminate() { this.stopped = true; }
    done(tokenized = true) { this.onmessage!({ data: { id: this.sent.at(-1)!.id, done: true, tokenized } }); }
  }
  t.after(() => { Reflect.deleteProperty(globalThis, "Worker"); });
  Object.assign(globalThis, { Worker: FakeWorker });
  return workers;
}

test("a missing partial replays from a full boundary within the original deadline, then JS rebuilds from scratch", async t => {
  const workers = fakeEngines(t);
  const syntax = createSyntaxWorker(3000, undefined, "rust");
  const text = "\n".repeat(257) + "let x = 1;";
  const options = { signal: new AbortController().signal, diff: { mac: true, run: {} }, resume: 42, budgetMs: 2000, fromBlock: 1 };
  const checkpoint = { block: 1, offset: 256 };
  const partial = { block: 1, throughLine: 257, offset: 257 };
  const begin = () => syntax.read("file.ts", text, () => {}, { ...options, endOffset: 257, maxLine: 257 });
  const initial = begin();
  const rust = workers[0];
  const complete = () => {
    rust.onmessage!({ data: { id: rust.sent.at(-1)!.id, block: 1, ranges: new Uint32Array(), checkpoints: [checkpoint], partial } });
    rust.done();
  };
  complete();
  assert.ok(await initial);
  const received: SyntaxBlock[] = [];
  const extend = () => syntax.read("file.ts", text, block => { received.push(block); }, { ...options, partial, maxLine: 258 });
  const extension = extend();
  const delta = rust.sent.at(-1)!;
  assert.ok("text" in delta && delta.text === "let x = 1;");
  t.mock.timers.tick(1900);
  rust.onmessage!({ data: { id: delta.id, restart: true } });
  const replay = rust.sent.at(-1)!;
  assert.ok("text" in replay && replay.text === "\nlet x = 1;");
  assert.deepEqual(replay.checkpoint, checkpoint);
  assert.equal(replay.partial, undefined);
  t.mock.timers.tick(100);
  assert.ok("cancel" in rust.sent.at(-1)!);
  rust.done();
  assert.equal(await extension, false);
  assert.deepEqual(received, []);

  const again = begin();
  complete();
  assert.ok(await again);
  const fallback = extend();
  rust.onerror!();
  const js = workers[1];
  const fresh = js.sent[0];
  assert.ok("text" in fresh && fresh.text === text);
  assert.equal(fresh.partial, undefined);
  js.onmessage!({ data: { id: fresh.id, block: 0, ranges: new Uint32Array(), checkpoints: [checkpoint] } });
  js.onmessage!({ data: { id: fresh.id, block: 1, ranges: Uint32Array.of(257, 260, 16) } });
  js.done();
  assert.ok(await fallback);
  assert.deepEqual(received.map(block => [block.block, block.appendFrom]), [[0, undefined], [1, undefined]]);
  t.mock.timers.tick(180_000);
});

test("JS rebuilds the stack after a Rust failure without publishing the prefix twice", async (t) => {
  const workers = fakeEngines(t);
  const syntax = createSyntaxWorker(3000, undefined, "rust");
  const blocks: number[] = [];
  const text = "/*\n".repeat(SYNTAX_BLOCK_LINES) + "*/";
  const request = syntax.read("file.ts", text, block => { blocks.push(block.block); }, {
    signal: new AbortController().signal, diff: { mac: true, run: {} }, resume: 42, budgetMs: 2000,
  });
  const rust = workers[0];
  const id = rust.sent[0].id;
  rust.onmessage!({ data: { id, block: 0, ranges: Uint32Array.of(0, 2, 16), checkpoints: [{ block: 1, offset: text.length - 2 }] } });
  rust.onmessage!({ data: { id, failed: true } });
  const js = workers[1];
  const replay = js.sent[0];
  assert.ok("path" in replay);
  assert.equal(replay.text, text);
  assert.equal(replay.checkpoint, undefined);
  assert.equal(replay.fromBlock, 1);
  // A slow replay may emit a heartbeat while rebuilding the prefix.
  js.onmessage!({ data: { id: replay.id, block: 0, ranges: new Uint32Array() } });
  js.onmessage!({ data: { id: replay.id, block: 1, ranges: Uint32Array.of(text.length - 2, text.length, 16) } });
  js.done();
  assert.ok(await request);
  assert.deepEqual(blocks, [0, 1]);
  t.mock.timers.tick(180_000);
});

test("JS fallback reports deep replay progress before the remaining budget expires", async (t) => {
  const workers = fakeEngines(t);
  const syntax = createSyntaxWorker(3000, undefined, "rust");
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const blocks: number[] = [];
  const text = "let\n".repeat(30_000);
  const diff = { mac: true, run: {} };
  const read = () => syntax.read("file.ts", text, block => { blocks.push(block.block); }, {
    signal: new AbortController().signal, diff, resume: 42, budgetMs: 2000, fromBlock: 117,
  });
  const first = read();
  const rust = workers[0];
  now = 450;
  rust.onmessage!({ data: { id: rust.sent[0].id, failed: true } });
  const js = workers[1];
  const replay = js.sent[0];
  assert.ok("path" in replay && replay.fromBlock === 117);
  const checkpoint = { block: 116, offset: 116 * SYNTAX_BLOCK_LINES * 4 };
  t.mock.timers.tick(1549);
  js.onmessage!({ data: { id: replay.id, block: 115, ranges: new Uint32Array(), checkpoints: [checkpoint] } });
  t.mock.timers.tick(1);
  assert.ok("cancel" in js.sent.at(-1)!);
  js.done();
  assert.equal(await first, false);
  assert.deepEqual(blocks, [115]);
  const next = read();
  const resumed = js.sent.at(-1)!;
  assert.ok("path" in resumed);
  assert.deepEqual(resumed.checkpoint, checkpoint);
  js.onmessage!({ data: { id: resumed.id, block: 117, ranges: Uint32Array.of(text.length - 4, text.length - 1, 16) } });
  js.done();
  assert.ok(await next);
  assert.deepEqual(blocks, [115, 117]);
  t.mock.timers.tick(180_000);
});

test("Diff pins an engine per run and falls back once within the remaining budget", async (t) => {
  const workers = fakeEngines(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const syntax = createSyntaxWorker();
  const signal = new AbortController().signal;
  const blocks: number[] = [];
  const generations: number[] = [];
  const diff = (run: object, path = "a.ts", fromBlock = 0) =>
    syntax.read(path, "let\nlet", block => { blocks.push(block.block); }, {
      signal, budgetMs: 2000, diff: { mac: true, run }, resume: 42, fromBlock,
      onGeneration: generation => { generations.push(generation); },
    });
  const ordinary = syntax.read("a.ts", "let", () => {}, { signal });
  const js = workers[0];
  assert.notEqual(js.name, "oniguruma");
  const run = {};
  const initial = diff(run);
  assert.equal(workers.length, 2, "a request in flight has not warmed JS yet");
  const wasm = workers[1];
  assert.equal(wasm.name, "oniguruma");
  const checkpoint = { block: 1, offset: 4 };
  wasm.onmessage!({ data: { id: wasm.sent[0].id, block: 0, ranges: Uint32Array.of(0, 3, 0), checkpoints: [checkpoint] } });
  wasm.done();
  js.done();
  assert.ok(await initial);
  assert.ok(await ordinary);
  const warm = diff({});
  js.done();
  assert.ok(await warm);
  const continuation = diff(run, "a.ts", 1);
  assert.equal(workers.length, 2);
  const delta = wasm.sent.at(-1)!;
  assert.ok("path" in delta);
  assert.equal(delta.text, "let");
  assert.deepEqual(delta.checkpoint, checkpoint);
  const late = wasm.onmessage!;
  const id = wasm.sent.at(-1)!.id;
  now += 450;
  late({ data: { id, failed: true } });
  await Promise.resolve();
  assert.ok(wasm.stopped);
  const replay = js.sent.at(-1)!;
  assert.ok("path" in replay);
  assert.equal(replay.text, "let\nlet");
  assert.equal(replay.fromBlock, 1);
  assert.equal(replay.checkpoint, undefined);
  assert.notEqual(generations.at(-1), generations.at(-2));
  late({ data: { id, block: 1, ranges: Uint32Array.of(4, 7, 0) } });
  assert.deepEqual(blocks, [0]);
  t.mock.timers.tick(1549);
  assert.equal(js.sent.at(-1), replay);
  t.mock.timers.tick(1);
  assert.ok("cancel" in js.sent.at(-1)!);
  js.done();
  assert.equal(await continuation, false);
  const cold = diff({}, "a.svelte");
  assert.equal(workers.length, 2);
  js.done();
  assert.ok(await cold);
  t.mock.timers.tick(180_000);
  assert.ok(js.stopped);
});

test("failed WASM construction is not retried until the next session", async (t) => {
  let attempts = 0;
  const workers = fakeEngines(t, name => {
    if (name === "oniguruma" && ++attempts === 1) throw Error("worker unavailable");
  });
  const signal = new AbortController().signal;
  const request = (client: ReturnType<typeof createSyntaxWorker>, path: string) =>
    client.read(path, "let", () => {}, { signal, diff: { mac: true, run: {} } });
  const client = createSyntaxWorker();
  for (const path of ["a.ts", "a.js", "a.svelte"]) {
    const read = request(client, path);
    assert.equal(workers.length, 1);
    assert.notEqual(workers[0].name, "oniguruma");
    workers[0].done();
    assert.ok(await read);
  }
  assert.equal(attempts, 1);
  const retry = request(createSyntaxWorker(), "a.ts");
  assert.equal(workers[1].name, "oniguruma");
  workers[1].done();
  assert.ok(await retry);
});

test("cancelled and skipped reads leave JS cold, and a ninth language resets readiness", async t => {
  const workers = fakeEngines(t);
  const syntax = createSyntaxWorker();
  const signal = new AbortController().signal;
  const read = (path: string, text = "let") => syntax.read(path, text, () => {}, { signal });
  const diff = (path: string) => syntax.read(path, "let", () => {}, { signal, diff: { mac: true, run: {} } });
  const skipped = read("a.ts", "\n");
  const js = workers[0];
  js.done(false);
  assert.ok(await skipped);
  const first = diff("a.ts");
  const wasm = workers[1];
  assert.equal(wasm.name, "oniguruma");
  wasm.done();
  assert.ok(await first);
  const abort = new AbortController();
  const pending = syntax.read("a.js", "let", () => {}, { signal: abort.signal });
  const old = js.sent.at(-1)!.id;
  abort.abort();
  js.onmessage!({ data: { id: old, done: true, tokenized: true } });
  js.done();
  assert.equal(await pending, false);
  const cancelled = diff("a.js");
  const queued = diff("a.svelte");
  syntax.setTheme("github/dark");
  wasm.done();
  assert.deepEqual(await Promise.all([cancelled, queued]), [false, false]);
  assert.equal(js.sent.at(-1)!.id, old + 1, "no JS fallback after cancellation");
  for (const path of ["a.ts", "a.rs", "a.css", "a.sh", "a.py", "a.go", "a.c", "a.java"]) {
    const task = read(path);
    workers.at(js.stopped ? -1 : 0)!.done();
    assert.ok(await task);
  }
  assert.ok(js.stopped);
  assert.equal(workers.length, 3);
  assert.ok(!wasm.stopped);
  const cold = diff("a.ts");
  wasm.done();
  assert.ok(await cold);
  t.mock.timers.tick(180_000);
  assert.ok(workers.every(worker => worker.stopped));
});
