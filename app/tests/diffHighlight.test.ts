import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import { createSyntaxWorker, type codeSyntaxWorker } from "../src/lib/codeSyntaxWorker.ts";
import { chooseDiffEngine, diffWasmForBuild } from "../src/lib/diffSyntaxEngine.ts";
import { createDiffHighlight } from "../src/lib/diffHighlight.ts";
import type { DiffLine, FileDiff, Source } from "../src/lib/types.ts";
import { SYNTAX_BLOCK_LINES, type SyntaxMessage, type SyntaxWorkerInput } from "../src/lib/browseCodeSyntax.ts";
import { codeRun } from "../src/lib/diffSyntax.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const blob = (id: string): Source => ({ kind: "blob", id });
const working: Source = { kind: "worktree", path: "a.ts" };
const line: DiffLine = { kind: "context", oldLine: 1, newLine: 1, text: "let", words: null };
const diffOf = (old: Source | null, next: Source, path = "a.ts"): FileDiff => ({
  file: { path, oldPath: null, status: old ? "modified" : "added", additions: 1, deletions: 0, binary: false },
  hunks: [], old, new: next, limited: false, tooLarge: false,
});
const frame = () => new Promise<void>((resolve) => setTimeout(resolve, 2));
async function until(check: () => boolean) {
  for (let retry = 0; retry < 100; retry++) {
    if (check()) return;
    await frame();
  }
  assert.ok(check(), "highlighting did not reach the expected state");
}
const readTokens: typeof codeSyntaxWorker.read = async (_path, _text, onBlock, { fromBlock = 0 }) =>
  onBlock({ id: 1, block: fromBlock, ranges: Uint32Array.of(0, 3, 0) }) !== false;
function blockTokens(block: number, count: number, style: number) {
  const ranges = new Uint32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const offset = (block * SYNTAX_BLOCK_LINES + i) * 4;
    ranges.set([offset, offset + 3, style], i * 3);
  }
  return ranges;
}

test("visible sides stop at their own last line and only new demand extends a cached prefix", async () => {
  let reads = 0;
  const jobs: [number, number, number][] = [];
  const syntax = createDiffHighlight(async () => { reads++; return encode("let\n".repeat(206)); }, {
    async readSyntax(_path, _text, accept, { maxLine, endOffset, resume }) {
      jobs.push([maxLine!, endOffset!, resume!]);
      return accept({ id: 1, block: 0, ranges: blockTokens(0, maxLine!, 16) }) !== false;
    },
  });
  const node = {};
  const diff = diffOf(blob("before"), blob("after"));
  const show = (current: FileDiff) => {
    syntax.attach(node, { diff: current, split: true, near: true });
    return syntax.need(current, true, { right: [19, 30], left: [18, 28] });
  };
  const style = (current: FileDiff, newLine: number) => syntax.rangesFor(current)({ ...line, newLine }, "right", "let")[0]?.style;
  syntax.active(true);
  try {
    const leave = show(diff);
    await until(() => jobs.length === 2);
    assert.deepEqual(jobs.map(([last, end]) => [last, end]), [[30, 120], [28, 112]]);
    assert.equal(style(diff, 30), 16);
    assert.equal(style(diff, 31), undefined);
    assert.equal(syntax.rangesFor(diff)({ ...line, oldLine: 28 }, "left", "let")[0]?.style, 16);

    leave();
    syntax.attach(node);
    const reopened = { ...diff };
    const close = show(reopened);
    assert.equal(style(reopened, 30), 16);
    await frame();
    assert.equal(jobs.length, 2);
    syntax.need(reopened, true, { right: [31, 40] });
    syntax.need(reopened, true, { right: [49, 50] });
    await until(() => style(reopened, 50) === 16);
    assert.equal(style(reopened, 51), undefined);
    syntax.need(reopened, true, { right: [51, 206] });
    await until(() => style(reopened, 206) === 16);
    close();
    syntax.attach(node);
    const again = { ...diff };
    show(again);
    assert.equal(style(again, 206), 16);
    await frame();
    assert.deepEqual(jobs.slice(2), [[50, 200, jobs[0][2]], [206, 824, jobs[0][2]]]);
    assert.equal(reads, 2);
  } finally { syntax.active(false); }
});

test("crossing 255–257 completes only the first block and extends the second from its boundary", async () => {
  const jobs: [number, number, number][] = [];
  const syntax = createDiffHighlight(async () => encode("let\n".repeat(300)), {
    async readSyntax(_path, _text, accept, { fromBlock = 0, maxLine, endOffset }) {
      jobs.push([fromBlock, maxLine!, endOffset!]);
      for (let block = fromBlock; block * SYNTAX_BLOCK_LINES < maxLine!; block++) {
        const count = Math.min(SYNTAX_BLOCK_LINES, maxLine! - block * SYNTAX_BLOCK_LINES);
        accept({ id: 1, block, ranges: blockTokens(block, count, 16) });
      }
      return true;
    },
  });
  const diff = diffOf(null, blob("crossing"));
  const style = (newLine: number) => syntax.rangesFor(diff)({ ...line, newLine }, "right", "let")[0]?.style;
  syntax.active(true);
  try {
    syntax.attach(diff, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [255, 257] });
    await until(() => style(257) === 16);
    assert.deepEqual([255, 256, 257, 258].map(style), [16, 16, 16, undefined]);
    syntax.need(diff, false, { right: [250, 280] });
    await until(() => style(280) === 16);
    assert.deepEqual(jobs, [[0, 257, 1028], [1, 280, 1120]]);
  } finally { syntax.active(false); }
});

test("a failed extension preserves the external theme prefix and bounds retries, including overscan", async () => {
  const text = "let\n".repeat(206);
  for (const failure of ["stalled", "budget", "overscan", "mismatch"]) {
    const jobs: number[] = [];
    let reads = 0;
    const syntax = createDiffHighlight(async () => { reads++; return encode(text); }, {
      cacheBytes: 2 * (codeRun({ start: 1, text })!.bytes + 50 * 8),
      async readSyntax(_path, _text, accept, { maxLine, partial }) {
        jobs.push(maxLine!);
        if (failure === "stalled" && maxLine === 60) return false;
        const from = partial?.throughLine ?? 0;
        assert.equal(from, maxLine === 60 ? 50 : maxLine === 50 ? 30 : 0);
        const ranges = blockTokens(0, maxLine!, 16).slice(from * 3);
        const appendFrom = failure === "mismatch" && maxLine === 60 ? { ...partial!, throughLine: 49 } : partial;
        return accept({ id: 1, block: 0, ranges, appendFrom }) !== false;
      },
    });
    const diff = diffOf(null, blob(failure));
    const style = (newLine: number) => syntax.rangesFor(diff)({ ...line, newLine }, "right", "let")[0]?.style;
    syntax.theme("user/p/soft/r1/dark");
    syntax.active(true);
    try {
      syntax.attach(diff, { diff, split: false, near: true });
      syntax.need(diff, false, { right: [19, 30] });
      await until(() => style(30) === 16);
      syntax.need(diff, false, { right: [31, 50] });
      await until(() => style(50) === 16); // Only the delta fits.
      const close = syntax.need(diff, false, { right: [51, 60] }, () => failure !== "overscan");
      const expected = failure === "stalled" || failure === "mismatch" ? [30, 50, 60, 60] : [30, 50, 60];
      await until(() => jobs.length >= expected.length);
      syntax.visibilityChanged();
      await frame();
      assert.equal(style(60), undefined);
      close();
      syntax.active(false);
      syntax.active(true);
      assert.equal(style(30), 16);
      assert.equal(style(50), 16);
      await frame();
      assert.deepEqual(jobs, expected);
      assert.equal(reads, 1);
    } finally { syntax.active(false); }
  }
});

test("different mounted windows of one blob cannot alternate unaffordable extensions", async () => {
  const text = "let\n".repeat(206);
  const jobs: number[] = [];
  const syntax = createDiffHighlight(async () => encode(text), {
    cacheBytes: 2 * (codeRun({ start: 1, text })!.bytes + 40 * 8),
    async readSyntax(_path, _text, accept, { maxLine }) {
      jobs.push(maxLine!);
      if (jobs.length > 6) return new Promise<boolean>(() => {}); // Bound a regression that starves timers.
      return accept({ id: 1, block: 0, ranges: blockTokens(0, maxLine!, 16) }) !== false;
    },
  });
  syntax.active(true);
  try {
    const views = [30, 50, 60, 40, 20].map(last => {
      const diff = diffOf(null, blob("same"));
      syntax.attach(diff, { diff, split: false, near: true });
      syntax.need(diff, false, { right: [1, last] });
      return diff;
    });
    await until(() => jobs.length >= 4);
    syntax.visibilityChanged();
    await frame();
    assert.deepEqual(jobs, [30, 50, 60, 40]);
    for (const diff of views) assert.equal(syntax.rangesFor(diff)({ ...line, newLine: 40 }, "right", "let")[0]?.style, 16);
  } finally { syntax.active(false); }
});

test("only uncovered visible lines protect a background extension during reads and tokenization", async () => {
  for (const waiting of ["source", "worker", "visible"]) {
    const data = encode("let\n".repeat(206));
    const source = Promise.withResolvers<Uint8Array>();
    const extend = Promise.withResolvers<void>();
    let reads = 0;
    let visible = false;
    let signal: AbortSignal | undefined;
    const jobs: number[] = [];
    const syntax = createDiffHighlight(async () => ++reads === 2 && waiting === "source" ? source.promise : data, {
      cacheBytes: 12_000, // No retained input. Remount to force a fresh read.
      async readSyntax(_path, _text, accept, options) {
        const last = options.maxLine!;
        jobs.push(last);
        if (last === 200) {
          signal = options.signal;
          assert.deepEqual(options.partial, { block: 0, throughLine: 30, offset: 120 });
          await extend.promise;
        }
        const ranges = blockTokens(0, last, 16).slice((options.partial?.throughLine ?? 0) * 3);
        return accept({ id: 1, block: 0, ranges, appendFrom: options.partial }) !== false;
      },
    });
    const first = diffOf(null, blob("a"), "a.ts");
    const next = diffOf(null, blob("b"), "b.ts");
    const style = (diff: FileDiff, newLine: number) => syntax.rangesFor(diff)({ ...line, newLine }, "right", "let")[0]?.style;
    syntax.active(true);
    try {
      const shown = { diff: first, split: false, near: true };
      syntax.attach(first, shown);
      syntax.need(first, false, { right: [19, 30] });
      await until(() => style(first, 30) === 16);
      syntax.attach(first);
      syntax.attach(first, shown);
      const stop = syntax.need(first, false, { right: [31, 200] }, () => visible);
      await until(() => waiting === "source" ? reads === 2 : !!signal);
      visible = waiting === "visible";
      syntax.attach(next, { diff: next, split: false, near: true });
      syntax.need(next, false, { right: [1, 10] });
      if (visible) {
        await frame();
        assert.equal(signal?.aborted, false);
        extend.resolve();
      }
      await until(() => style(next, 10) === 16);
      stop();
      syntax.attach(first, { ...shown, near: false });
      if (waiting === "worker") assert.equal(signal?.aborted, true);
      source.resolve(data);
      extend.resolve();
      await frame();
      assert.equal(style(first, 30), 16);
      assert.equal(style(first, 200), visible ? 16 : undefined);
      assert.deepEqual(jobs.slice(0, jobs.indexOf(10) + 1), waiting === "source" ? [30, 10] : [30, 200, 10]);
    } finally { syntax.active(false); source.resolve(data); extend.resolve(); }
  }
});

test("a full tab cache stops rereading visible sides and resumes when some leave", async () => {
  let reads = 0;
  const syntax = createDiffHighlight(async () => { reads++; return encode("let"); }, { delayMs: 0, readSyntax: readTokens });
  const views = Array.from({ length: 14 }, (_, i) => ({
    diff: diffOf(blob(`old-${i}`), blob(`new-${i}`), `file-${i}.ts`),
    split: true, near: true,
  }));
  syntax.theme("vscode-2026/light");
  syntax.active(true);
  try {
    for (const [index, shown] of views.entries()) {
      syntax.attach(shown, shown);
      syntax.need(shown.diff, true, { left: [1, 1], right: [1, 1] }, () => index < 8);
    }
    await until(() => reads >= 28);
    for (let i = 0; i < 3; i++) {
      syntax.scrolled();
      await new Promise(resolve => setTimeout(resolve, 35));
      assert.equal(reads, 28, "an unchanged viewport must not reread blocked sides");
    }
    const waiting = views.at(-1)!;
    const ranges = syntax.rangesFor(waiting.diff);
    assert.equal(ranges(line, "right", "let").length, 0);
    for (const shown of views.slice(0, 2)) syntax.attach(shown, { ...shown, near: false });
    await until(() => ranges(line, "right", "let").length === 1);
    assert.ok(reads <= 32, "only the sides waiting for room need to be read again");
  } finally { syntax.active(false); }
});

test("a budget block belongs to all live views of its blob and expires when the last one leaves", async () => {
  let reads = 0;
  const syntax = createDiffHighlight(async () => { reads++; return encode("let"); }, { readSyntax: readTokens });
  const show = (diff: FileDiff) => {
    syntax.attach(diff, { diff, split: true, near: true });
    const release = syntax.need(diff, true, { left: [1, 1], right: [1, 1] });
    return () => { release(); syntax.attach(diff); };
  };
  const pinned = Array.from({ length: 12 }, (_, i) => diffOf(blob(`left-${i}`), blob(`right-${i}`), `pinned-${i}.ts`));
  const shared = () => diffOf(blob("left-shared"), blob("right-shared"), "shared.ts");
  syntax.active(true);
  try {
    const unpin = pinned.map(show);
    await until(() => reads === 24 && pinned.every(diff => syntax.rangesFor(diff)(line, "left", "let").length));

    const leave = show(shared());
    await until(() => reads === 26);
    const leaveAlias = show(shared());
    leave();
    await frame();
    assert.equal(reads, 26, "a second view still owns the blocked source");

    leaveAlias();
    const reopened = shared();
    show(reopened);
    await until(() => reads === 28);
    assert.equal(syntax.rangesFor(reopened)(line, "right", "let").length, 0);

    unpin[0]();
    await until(() => syntax.rangesFor(reopened)(line, "left", "let").length === 1);
    assert.ok(reads <= 30, "the reopened side retries only when cached sides can be evicted");
  } finally { syntax.active(false); }
});

test("byte-blocked highlighting retries when retained source text expires", async () => {
  const syntax = createDiffHighlight(async () => encode("let"), { cacheBytes: 748, retainedInputIdleMs: 50, readSyntax: readTokens });
  const diffs = Array.from({ length: 5 }, (_, i) => diffOf(null, blob(`source-${i}`)));
  const ranges = diffs.map((diff) => syntax.rangesFor(diff));
  syntax.theme("vscode-2026/light");
  syntax.active(true);
  try {
    for (const diff of diffs) {
      syntax.attach(diff, { diff, split: false, near: true });
      syntax.need(diff, false, { right: [1, 1] });
    }
    const colored = () => ranges.filter((get) => get(line, "right", "let").length).length;
    await until(() => colored() === 4);
    await until(() => colored() === 5);
  } finally { syntax.active(false); }
});

test("theme switches reuse immutable inputs, ignore obsolete blocks and skip an equivalent theme", async () => {
  let reads = 0;
  const jobs: { theme?: string; signal: AbortSignal; finish: () => void }[] = [];
  const syntax = createDiffHighlight(async () => { reads++; return encode("let"); }, {
    delayMs: 0,
    readSyntax: (_path, _text, onBlock, { theme, signal }) => new Promise(resolve => {
      jobs.push({ theme, signal, finish: () => {
        onBlock({ id: jobs.length, block: 0, ranges: Uint32Array.of(0, 3, theme === "atom-one/light" ? 16 : 0) });
        resolve(true);
      } });
    }),
  });
  const diff = diffOf(null, blob("same-source"));
  const ranges = syntax.rangesFor(diff);
  syntax.theme("vscode-2026/light");
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 1] });
    await until(() => jobs.length === 1);
    jobs[0].finish();
    assert.equal(ranges(line, "right", "let")[0]?.role, "kw");
    syntax.theme("vscode-2026/light");
    assert.equal(ranges(line, "right", "let")[0]?.role, "kw");
    await new Promise(resolve => setTimeout(resolve, 190));
    assert.equal(jobs.length, 1);

    syntax.theme("atom-one/light");
    assert.equal(ranges(line, "right", "let")[0]?.role, "kw");
    await until(() => jobs.length === 2);
    syntax.theme("github/light");
    assert.ok(jobs[1].signal.aborted);
    jobs[1].finish();
    assert.equal(ranges(line, "right", "let")[0]?.role, "kw");
    await until(() => jobs.length === 3);
    jobs[2].finish();
    assert.equal(jobs[2].theme, "github/light");
    assert.equal(reads, 1);
  } finally {
    for (const job of jobs) job.finish();
    syntax.active(false);
  }
});

test("the current theme colors a shared source read that outlives the input cache", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const source = Promise.withResolvers<Uint8Array>();
  let reads = 0;
  const themes: (string | undefined)[] = [];
  const syntax = createDiffHighlight(() => { reads++; return source.promise; }, {
    readSyntax(path, text, onBlock, options) {
      themes.push(options.theme);
      return readTokens(path, text, onBlock, options);
    },
  });
  const diff = diffOf(null, blob("slow-source"));
  const ranges = syntax.rangesFor(diff);
  syntax.theme("github/light");
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 1] });
    t.mock.timers.tick(0);
    assert.equal(reads, 1);

    syntax.theme("github/dark");
    t.mock.timers.tick(50);
    t.mock.timers.tick(200);
    source.resolve(encode("let"));
    await new Promise<void>(resolve => setImmediate(resolve));

    assert.deepEqual(ranges(line, "right", "let"), [{ from: 0, to: 3, role: "kw" }]);
    assert.deepEqual(themes, ["github/dark"]);
    assert.equal(reads, 1);
  } finally {
    syntax.active(false);
  }
});

test("the render only drops old ranges when the requested theme changes polarity", async () => {
  const syntax = createDiffHighlight(async () => encode("let"), { delayMs: 0, readSyntax: readTokens });
  const diff = diffOf(null, blob("same-source"));
  let selected = "vscode-2026/light";
  const ranges = syntax.rangesFor(diff, () => selected);
  syntax.theme(selected);
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 1] });
    await until(() => ranges(line, "right", "let").length === 1);
    selected = "ayu/light";
    assert.equal(ranges(line, "right", "let").length, 1);
    selected = "github/light";
    assert.equal(ranges(line, "right", "let").length, 1);
    syntax.theme(selected);
    selected = "github/dark";
    assert.deepEqual(ranges(line, "right", "let"), []);
    syntax.theme(selected);
    assert.deepEqual(ranges(line, "right", "let"), []);
    await until(() => ranges(line, "right", "let").length === 1);
  } finally {
    syntax.active(false);
  }
});

test("retained text expires while colored blocks stay cached, and large inputs expire earlier", async () => {
  async function check(text: string, idle: number) {
    let reads = 0;
    const syntax = createDiffHighlight(async () => { reads++; return encode(text); }, { retainedInputIdleMs: 25, readSyntax: readTokens });
    const diff = diffOf(null, blob("same-source"));
    const ranges = syntax.rangesFor(diff);
    syntax.theme("vscode-2026/light");
    syntax.active(true);
    try {
      syntax.attach({}, { diff, split: false, near: true });
      syntax.need(diff, false, { right: [1, 1] });
      await until(() => ranges(line, "right", "let").length === 1);
      await new Promise(resolve => setTimeout(resolve, idle));
      assert.equal(ranges(line, "right", "let").length, 1);
      syntax.theme("github/light");
      await until(() => reads === 2);
    } finally {
      syntax.active(false);
    }
  }
  await Promise.all([check("let", 180), check("let\n".repeat(34_000), 180)]);
});

test("theme changes reuse retained blob text after several seconds of idle", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  const themes: (string | undefined)[] = [];
  const syntax = createDiffHighlight(async () => { reads++; return encode("let"); }, {
    readSyntax(path, text, onBlock, options) {
      themes.push(options.theme);
      return readTokens(path, text, onBlock, options);
    },
  });
  const diff = diffOf(null, blob("retained"));
  const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
  syntax.theme("ayu/dark");
  syntax.active(true);
  try {
    syntax.attach(diff, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 1] });
    t.mock.timers.tick(0);
    await nextTurn();
    t.mock.timers.tick(6000);
    syntax.theme("github/dark");
    t.mock.timers.tick(0);
    await nextTurn();
    assert.deepEqual(themes, ["ayu/dark", "github/dark"]);
    assert.equal(reads, 1);
    t.mock.timers.tick(10_001);
    syntax.theme("tokyo/dark");
    t.mock.timers.tick(0);
    await nextTurn();
    assert.deepEqual(themes, ["ayu/dark", "github/dark", "tokyo/dark"]);
    assert.equal(reads, 2);
  } finally { syntax.active(false); }
});

test("a same-look theme replaces each file's blocks as new tokens arrive", async () => {
  const jobs: { paint: (block: number) => void; done: () => void }[] = [];
  const second = SYNTAX_BLOCK_LINES + 1;
  const syntax = createDiffHighlight(async () => encode("let\n".repeat(second)), {
    readSyntax: (_path, _text, onBlock, { theme, fromBlock }) => new Promise(resolve => jobs.push({
      paint: (block) => {
        assert.ok(block >= fromBlock!);
        const offset = block * SYNTAX_BLOCK_LINES * 4;
        onBlock({ id: 1, block, ranges: Uint32Array.of(offset, offset + 3, theme === "github/dark" ? 16 : 32) });
      },
      done: () => resolve(true),
    })),
  });
  const files = [diffOf(null, blob("one"), "one.ts"), diffOf(null, blob("two"), "two.ts")];
  const styles = () => files.flatMap(diff => [1, second].map(newLine => syntax.rangesFor(diff)({ ...line, newLine }, "right", "let")[0]?.style));
  syntax.theme("github/dark");
  syntax.active(true);
  try {
    for (const diff of files) {
      syntax.attach(diff, { diff, split: false, near: true });
      syntax.need(diff, false, { right: [1, second] });
    }
    for (let i = 0; i < 2; i++) {
      await until(() => jobs.length > i);
      jobs[i].paint(0);
      jobs[i].paint(1);
      jobs[i].done();
    }
    syntax.theme("ayu/dark");
    assert.deepEqual(styles(), [16, 16, 16, 16]);
    await until(() => jobs.length === 3);
    jobs[2].paint(0);
    assert.deepEqual(styles(), [32, 16, 16, 16]);
    jobs[2].paint(1);
    jobs[2].done();
    await until(() => jobs.length === 4);
    jobs[3].paint(0);
    assert.deepEqual(styles(), [32, 32, 32, 16]);
    jobs[3].paint(1);
    jobs[3].done();
    assert.deepEqual(styles(), [32, 32, 32, 32]);
  } finally { syntax.active(false); }
});

test("continuous scrolling starts highlighting and leaves an active visible file running", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const job = Promise.withResolvers<boolean>();
  const signals: AbortSignal[] = [];
  const syntax = createDiffHighlight(async () => encode("let"), {
    readSyntax: (_path, _text, _onBlock, { signal }) => {
      signals.push(signal);
      return job.promise;
    },
  });
  const diff = diffOf(null, blob("scroll"));
  syntax.active(true);
  try {
    syntax.scrolled();
    syntax.attach(diff, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 1] });
    for (let i = 0; i < 20; i++) {
      syntax.scrolled();
      t.mock.timers.tick(16);
      await new Promise<void>(resolve => setImmediate(resolve));
      if (i === 0) assert.equal(signals.length, 0);
      else {
        assert.equal(signals.length, 1);
        assert.equal(signals[0].aborted, false);
      }
    }
    syntax.attach(diff, { diff, split: false, near: false });
    assert.equal(signals[0].aborted, true);
  } finally { syntax.active(false); job.resolve(false); }
});

test("viewport blocks and files are highlighted before mounted overscan", async () => {
  const calls: [string, number][] = [];
  const syntax = createDiffHighlight(async () => encode("let\n".repeat(3 * SYNTAX_BLOCK_LINES)), {
    readSyntax: (path, text, onBlock, options) => {
      calls.push([path, options.fromBlock!]);
      return readTokens(path, text, onBlock, options);
    },
  });
  try {
    syntax.active(true);
    const above = diffOf(null, blob("above"), "above.ts");
    const visible = diffOf(null, blob("visible"), "visible.ts");
    for (const diff of [above, visible]) {
      syntax.attach(diff, { diff, split: false, near: true });
      syntax.need(diff, false, { right: [1, 64] }, () => false);
    }
    syntax.need(visible, false, { right: [513, 576] }, () => true);
    await until(() => calls.length === 3);
    assert.deepEqual(calls, [["visible.ts", 2], ["above.ts", 0], ["visible.ts", 0]]);
  } finally { syntax.active(false); }
});

test("mounting syntax blocks needs no layout, and scrolling before observation rechecks priority", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads: string[] = [];
  const syntax = createDiffHighlight(async source => {
    assert.ok(source.kind === "blob");
    reads.push(source.id);
    return encode("let");
  }, { mac: true, readSyntax: readTokens });
  // Exercise the Svelte binding with the real viewport cache and controlled geometry.
  const source = readFileSync(new URL("../src/lib/diffHighlight.svelte.ts", import.meta.url), "utf8");
  const method = source.slice(source.indexOf("    needBlock("), source.indexOf("    rangesFor:"));
  const measured: string[] = [];
  const observers = new Map<string, (visible: boolean) => void>();
  let visible = "";
  const needBlock = Function("syntax", "scrollerOf", "observeNear", "nearNow",
    ts.transpile(`const binding = { ${method} }; return binding.needBlock;`))(
    syntax, () => null,
    (id: string, _root: null, notify: (visible: boolean) => void) => {
      observers.set(id, notify);
      return () => observers.delete(id);
    },
    (id: string) => { measured.push(id); return visible === id; },
  );
  syntax.active(true);
  try {
    const release = ["first", "second"].map(id => {
      const diff = diffOf(null, blob(id), id + ".mjs");
      syntax.attach(diff, { diff, split: true, near: true });
      return needBlock(diff, true, { right: [1, 1] }, id);
    });
    assert.deepEqual(measured, []);
    observers.get("first")!(false);
    t.mock.timers.tick(0);
    assert.deepEqual(measured, ["second"]);
    assert.deepEqual(reads, []);
    visible = "second";
    syntax.scrolled();
    t.mock.timers.tick(40);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(reads, ["second"]);
    observers.get("second")!(false);
    observers.get("first")!(true);
    t.mock.timers.tick(0);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(reads, ["second", "first"]);
    assert.deepEqual(measured, ["second", "second"]);
    release.forEach(stop => stop());
    assert.equal(observers.size, 0);
  } finally { syntax.active(false); }
});

test("only a restored macOS Diff yields a frame to show cached colors before a visible miss", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = { hidden: false };
  const frames = new Map<number, () => void>();
  let next = 0;
  for (const [key, value] of Object.entries({
    document: page,
    requestAnimationFrame: (run: () => void) => { frames.set(++next, run); return next; },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else Reflect.deleteProperty(globalThis, key); });
  }
  const tick = async (ms = 0) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  for (const mode of ["frame", "layout", "replace", "cancel", "scroll", "timeout", "hidden", "other platform"]) {
    const reads: string[] = [];
    const syntax = createDiffHighlight(async source => {
      assert.ok(source.kind === "blob");
      reads.push(source.id);
      return encode("let");
    }, { mac: mode !== "other platform", readSyntax: readTokens });
    const mount = (id: string, visible = () => true) => {
      const diff = diffOf(null, blob(id), id + ".mjs");
      syntax.attach(diff, { diff, split: true, near: true });
      const release = syntax.need(diff, true, { right: [1, 1] }, visible);
      return {
        colored: () => syntax.rangesFor(diff)(line, "right", "let").length,
        close() { release(); syntax.attach(diff); },
      };
    };
    syntax.active(true);
    try {
      page.hidden = mode === "hidden";
      const original = mount("cached");
      const cold = mount("cold");
      await tick();
      assert.equal(cold.colored(), 1, "no delay between two cold files");
      original.close();
      cold.close();
      const restored = mount("cached");
      let moved = false;
      const neighbour = mount("neighbour", () => !moved);
      if (mode === "layout") mount("replacement", () => moved);
      assert.equal(restored.colored(), 1);
      await tick();
      if (page.hidden || mode === "other platform") {
        assert.equal(neighbour.colored(), 1);
        assert.equal(frames.size, 0);
        continue;
      }
      assert.deepEqual(reads, ["cached", "cold"]);
      assert.equal(frames.size, 1);
      // Geometry can change before the first intersection notification, without a scroll.
      if (mode === "layout") moved = true;
      if (mode === "frame" || moved) frames.get(next)!();
      if (mode === "replace") { neighbour.close(); mount("replacement"); }
      if (mode === "cancel") syntax.active(false);
      if (mode === "scroll") syntax.scrolled();
      const replaced = mode === "replace" || moved;
      await tick(mode === "frame" || replaced ? 0 : 24);
      assert.equal(frames.size, 0);
      assert.equal(neighbour.colored(), Number(!replaced && mode !== "cancel"), mode);
      await tick(50);
      const expected = mode === "cancel" ? [] : [replaced ? "replacement" : "neighbour"];
      assert.deepEqual(reads, ["cached", "cold", ...expected], mode);
    } finally { syntax.active(false); }
  }
});

test("quick Diff returns reuse visible colors before an offscreen neighbour can add tokens", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads: string[] = [];
  const jobs: string[] = [];
  const syntax = createDiffHighlight(async source => {
    assert.ok(source.kind === "blob");
    reads.push(source.id);
    return encode("let");
  }, {
    mac: true,
    readSyntax(path, ...args) {
      jobs.push(path);
      return readTokens(path, ...args);
    },
  });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const mount = (id: string, visible = true) => {
    const diff = diffOf(null, blob(id), id + ".mjs");
    syntax.attach(diff, { diff, split: true, near: true });
    syntax.need(diff, true, { right: [1, 1] }, () => visible);
    return diff;
  };
  const colored = (diff: FileDiff) => syntax.rangesFor(diff)(line, "right", "let").length;
  syntax.active(true);
  try {
    const a = mount("a");
    const driver = mount("driver");
    const hidden = mount("scenarios", false);
    await tick(0);
    assert.equal(colored(driver), 1);
    await tick(40);
    for (const diff of [a, driver, hidden]) syntax.attach(diff);
    const b = mount("b");
    await tick(0);
    syntax.attach(b);
    const returned = mount("a");
    const neighbour = mount("scenarios", false);
    assert.equal(colored(returned), 1);
    assert.equal(colored(neighbour), 0);
    await tick(0);
    await tick(40);
    assert.deepEqual(reads, ["a", "driver", "b"]);
    assert.deepEqual(jobs, ["a.mjs", "driver.mjs", "b.mjs"]);
    await tick(150);
    assert.equal(colored(neighbour), 1);
    assert.deepEqual(reads, ["a", "driver", "b", "scenarios"]);
  } finally { syntax.active(false); }
});

test("a visible job moving into overscan cannot publish stale tokens while the viewport is cached", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let visible = true;
  const pending = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const syntax = createDiffHighlight(async () => encode("let"), {
    mac: true,
    async readSyntax(path, text, accept, options) {
      signals.push(options.signal);
      await pending.promise;
      return readTokens(path, text, accept, options);
    },
  });
  const diff = diffOf(blob("before"), blob("hidden"));
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  syntax.active(true);
  try {
    syntax.attach(diff, { diff, split: true, near: true });
    syntax.need(diff, true, { right: [1, 1], left: [1, 1] }, () => visible);
    t.mock.timers.tick(0);
    await flush();
    syntax.scrolled();
    visible = false;
    syntax.visibilityChanged();
    pending.resolve();
    await flush();
    assert.equal(syntax.rangesFor(diff)(line, "right", "let").length, 0);
    assert.equal(signals[0].aborted, true);
    syntax.attach(diff);
    t.mock.timers.tick(150);
    await flush();
    assert.equal(signals.length, 1);
  } finally { pending.resolve(); syntax.active(false); }
});

test("the next visible file's two reads overlap tokenization and run without a second scheduling delay", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sources = new Map<string, ReturnType<typeof Promise.withResolvers<Uint8Array>>>();
  const first = Promise.withResolvers<boolean>();
  const requests: string[] = [];
  const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
  const syntax = createDiffHighlight((source) => {
    assert.ok(source.kind === "blob");
    const pending = Promise.withResolvers<Uint8Array>();
    sources.set(source.id, pending);
    return pending.promise;
  }, {
    delayMs: 75,
    readSyntax: (path, text, onBlock, options) => {
      requests.push(path);
      return path === "one.ts" ? first.promise : readTokens(path, text, onBlock, options);
    },
  });
  syntax.active(true);
  try {
    const one = diffOf(null, blob("one"), "one.ts");
    const two = diffOf(blob("two-left"), blob("two-right"), "two.ts");
    one.file.newSize = 3;
    two.file.oldSize = two.file.newSize = 3;
    for (const diff of [one, two]) {
      syntax.attach(diff, { diff, split: true, near: true });
      syntax.need(diff, true, { right: [1, 1], ...(diff.old && { left: [1, 1] }) });
    }
    t.mock.timers.tick(75);
    assert.deepEqual([...sources.keys()], ["one"]);
    sources.get("one")!.resolve(encode("let"));
    await nextTurn();
    assert.deepEqual(requests, ["one.ts"]);
    assert.deepEqual([...sources.keys()], ["one", "two-right", "two-left"]);
    for (const pending of sources.values()) pending.resolve(encode("let"));
    first.resolve(true);
    await nextTurn();
    assert.deepEqual(requests, ["one.ts", "two.ts", "two.ts"]);
  } finally { syntax.active(false); first.resolve(false); }
});

test("the side budget discards offscreen old tokens to recolor visible code", async () => {
  const source = encode("let\n".repeat(640));
  const syntax = createDiffHighlight(async () => source, {
    cacheBytes: 16_000,
    async readSyntax(_path, _text, onBlock, { fromBlock = 0, maxLine, theme }) {
      for (let block = fromBlock; block < Math.ceil(maxLine! / SYNTAX_BLOCK_LINES); block++) {
        const count = theme === "github/dark" && block === 2 ? 1 : 120;
        const ranges = blockTokens(block, count, theme === "github/dark" ? 16 : 32);
        if (onBlock({ id: 1, block, ranges }) === false) return false;
      }
      return true;
    },
  });
  const diff = diffOf(null, blob("budget"));
  const colors = syntax.rangesFor(diff);
  const visible = { ...line, newLine: 513 };
  syntax.theme("github/dark");
  syntax.active(true);
  try {
    syntax.attach(diff, { diff, split: false, near: true });
    const leave = syntax.need(diff, false, { right: [1, 512] });
    syntax.need(diff, false, { right: [513, 576] });
    await until(() => colors(visible, "right", "let")[0]?.style === 16);
    leave();
    syntax.theme("tokyo/light");
    await until(() => colors(visible, "right", "let")[0]?.style === 32);
  } finally { syntax.active(false); }
});

test("the total budget reclaims old offscreen tokens from other visible sides", async () => {
  const source = encode("let\n".repeat(640));
  for (const nextTheme of ["tokyo/light", "tokyo/dark"]) {
    const firstRepaint = Promise.withResolvers<boolean>();
    const continueRepaint = Promise.withResolvers<void>();
    const files = ["a.ts", "b.ts", "c.ts"].map(path => diffOf(null, blob(path), path));
    const syntax = createDiffHighlight(async () => source, {
      cacheBytes: 24_000,
      async readSyntax(path, _text, onBlock, { fromBlock = 0, maxLine, theme }) {
        const old = theme === "github/dark";
        for (let block = fromBlock; block < Math.ceil(maxLine! / SYNTAX_BLOCK_LINES); block++) {
          const count = block < 2 ? 210 : path === "a.ts" && !old ? 120 : 1;
          const accepted = onBlock({ id: 1, block, ranges: blockTokens(block, count, old ? 16 : 32) }) !== false;
          if (!old && path === "a.ts") {
            firstRepaint.resolve(accepted);
            await continueRepaint.promise;
          }
          if (!accepted) return false;
        }
        return true;
      },
    });
    const visible = { ...line, newLine: 513 };
    const styles = () => files.map(diff => syntax.rangesFor(diff)(visible, "right", "let")[0]?.style);
    syntax.theme("github/dark");
    syntax.active(true);
    try {
      const release = [];
      for (const [index, diff] of files.entries()) {
        syntax.attach(diff, { diff, split: false, near: true });
        if (index) release.push(syntax.need(diff, false, { right: [1, 512] }));
        syntax.need(diff, false, { right: [513, 576] });
      }
      await until(() => styles().every(style => style === 16));
      for (const leave of release) leave();

      syntax.theme(nextTheme);
      assert.equal(await firstRepaint.promise, true);
      const pending = nextTheme === "tokyo/dark" ? 16 : undefined;
      assert.deepEqual(styles(), [32, pending, pending]);

      continueRepaint.resolve();
      await until(() => styles().every(style => style === 32));
    } finally { continueRepaint.resolve(); syntax.active(false); }
  }
});

test("the total byte budget retries a different visible block without retrying the same block on scroll", async () => {
  const source = encode("let\n".repeat(640));
  const attempts: { block: number; accepted: boolean }[] = [];
  const syntax = createDiffHighlight(async () => source, {
    cacheBytes: 24_000,
    async readSyntax(path, _text, onBlock, { fromBlock = 0, maxLine }) {
      for (let block = fromBlock; block < Math.ceil(maxLine! / SYNTAX_BLOCK_LINES); block++) {
        const count = path !== "a.ts" ? 210 : block === 1 ? 120 : 1;
        const accepted = onBlock({ id: 1, block, ranges: blockTokens(block, count, 16) }) !== false;
        if (path === "a.ts") attempts.push({ block, accepted });
        if (!accepted) return false;
      }
      return true;
    },
  });
  const [a, b, c] = ["a.ts", "b.ts", "c.ts"].map(path => diffOf(null, blob(path), path));
  const colored = (diff: FileDiff, newLine: number) => syntax.rangesFor(diff)({ ...line, newLine }, "right", "let").length;
  syntax.theme("github/dark");
  syntax.active(true);
  try {
    for (const diff of [a, b, c]) syntax.attach(diff, { diff, split: false, near: true });
    const leaveFirst = syntax.need(a, false, { right: [1, 1] });
    syntax.need(b, false, { right: [1, 512] });
    syntax.need(c, false, { right: [1, 512] });
    await until(() => !!(colored(a, 1) && colored(b, 257) && colored(c, 257)));
    leaveFirst();

    const leaveDense = syntax.need(a, false, { right: [257, 257] });
    await until(() => attempts.length === 2);
    syntax.scrolled();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(attempts, [{ block: 0, accepted: true }, { block: 1, accepted: false }]);

    leaveDense();
    syntax.need(a, false, { right: [513, 513] });
    syntax.scrolled();
    await until(() => colored(a, 513) === 1);
    assert.deepEqual(attempts.at(-1), { block: 2, accepted: true });
    assert.deepEqual([colored(b, 257), colored(c, 257)], [1, 1]);
  } finally { syntax.active(false); }
});

test("the total byte budget retries when a different watched side can release old tokens", async () => {
  const source = encode("let\n".repeat(640));
  const blocked = Promise.withResolvers<boolean>();
  const resume = Promise.withResolvers<void>();
  const syntax = createDiffHighlight(async () => source, {
    cacheBytes: 24_000,
    async readSyntax(path, _text, onBlock, { fromBlock = 0, maxLine, theme }) {
      const old = theme === "github/dark";
      for (let block = fromBlock; block < Math.ceil(maxLine! / SYNTAX_BLOCK_LINES); block++) {
        const count = block < 2 ? 210 : path === "a.ts" && !old ? 120 : 1;
        const accepted = onBlock({ id: 1, block, ranges: blockTokens(block, count, old ? 16 : 32) }) !== false;
        if (!old && path === "a.ts" && !accepted) {
          blocked.resolve(accepted);
          await resume.promise;
        }
        if (!accepted) return false;
      }
      return true;
    },
  });
  const [a, b, c] = ["a.ts", "b.ts", "c.ts"].map(path => diffOf(null, blob(path), path));
  const style = (diff: FileDiff) => syntax.rangesFor(diff)({ ...line, newLine: 513 }, "right", "let")[0]?.style;
  syntax.theme("github/dark");
  syntax.active(true);
  try {
    for (const diff of [a, b, c]) {
      syntax.attach(diff, { diff, split: false, near: true });
      syntax.need(diff, false, { right: [513, 576] });
    }
    const leaveDonorBlocks = syntax.need(b, false, { right: [1, 512] });
    syntax.need(c, false, { right: [1, 512] });
    await until(() => [a, b, c].every(diff => style(diff) === 16));
    syntax.theme("tokyo/light");
    assert.equal(await blocked.promise, false);
    leaveDonorBlocks();
    resume.resolve();
    await until(() => [a, b, c].every(diff => style(diff) === 32));
  } finally { resume.resolve(); syntax.active(false); }
});

test("a visible request preempts a now offscreen block in the same or another nearby file", async () => {
  for (const separate of [false, true]) {
    const calls: { path: string; block: number; signal: AbortSignal; finish: () => void }[] = [];
    const syntax = createDiffHighlight(async () => encode("let\n".repeat(768)), {
      readSyntax: (path, _text, _onBlock, { signal, fromBlock = 0 }) => new Promise(resolve => {
        calls.push({ path, block: fromBlock, signal, finish: () => resolve(true) });
      }),
    });
    const first = diffOf(null, blob("first"), "first.ts");
    const next = separate ? diffOf(null, blob("next"), "next.ts") : first;
    let jumped = false;
    syntax.active(true);
    try {
      syntax.attach(first, { diff: first, split: false, near: true });
      syntax.need(first, false, { right: [1, 64] }, () => !jumped);
      if (separate) syntax.attach(next, { diff: next, split: false, near: true });
      syntax.need(next, false, { right: [513, 576] }, () => jumped);
      await until(() => calls.length === 1);
      jumped = true;
      syntax.scrolled();
      await until(() => calls.length === 2);
      assert.equal(calls[0].signal.aborted, true);
      assert.equal(calls[1].path, next.file.path);
      assert.equal(calls[1].block, 2);
    } finally { syntax.active(false); calls.forEach(({ finish }) => finish()); }
  }
});

test("oversized prefetch reservations are held through cancellation until the input is released", async () => {
  const source = new Uint8Array(8 * 1024 * 1024).fill(32);
  source[6] = 10;
  const reads: string[] = [];
  const first = Promise.withResolvers<boolean>();
  const second = Promise.withResolvers<boolean>();
  const jobs: AbortSignal[] = [];
  const syntax = createDiffHighlight(async (sourceId) => {
    assert.ok(sourceId.kind === "blob");
    reads.push(sourceId.id);
    return source;
  }, {
    readSyntax(path, _text, _accept, options) {
      jobs.push(options.signal);
      return path === "one.ts" ? first.promise : second.promise;
    },
  });
  const one = diffOf(blob("old-one"), blob("new-one"), "one.ts");
  const two = diffOf(blob("old-two"), blob("new-two"), "two.ts");
  syntax.active(true);
  try {
    for (const diff of [one, two]) {
      syntax.attach(diff, { diff, split: true, near: true });
      syntax.need(diff, true, { right: [1, 1], left: [1, 1] });
    }
    await until(() => jobs.length === 1);
    assert.deepEqual(reads, ["new-one", "old-one"], "no room for an unknown-sized prefetch");
    syntax.attach(one);
    await until(() => jobs[0].aborted && reads.length === 3);
    assert.equal(reads[2], "new-two");
    assert.equal(reads.includes("old-two"), false, "canceling a worker still using its text does not release the reservation");
    first.resolve(false);
    second.resolve(true);
    await until(() => reads.includes("old-two"));
  } finally { syntax.active(false); first.resolve(false); second.resolve(false); }
});

test("scrolling defers uncached blocks without clearing displayed colors", async () => {
  const second = SYNTAX_BLOCK_LINES + 1;
  const data = encode("let\n".repeat(second));
  const requests: number[] = [];
  const syntax = createDiffHighlight(async () => data, {
    delayMs: 0,
    readSyntax: async (_path, _text, onBlock, { fromBlock = 0 }) => {
      requests.push(fromBlock);
      const start = fromBlock * SYNTAX_BLOCK_LINES * 4;
      return onBlock({ id: 1, block: fromBlock, ranges: Uint32Array.of(start, start + 3, 0) }) !== false;
    },
  });
  const diff = diffOf(null, blob("scrolling"));
  const range = syntax.rangesFor(diff);
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 1] });
    await until(() => range(line, "right", "let").length === 1);

    syntax.scrolled();
    syntax.need(diff, false, { right: [second, second] });
    await frame();
    assert.deepEqual(requests, [0]);
    assert.equal(range(line, "right", "let").length, 1);

    await until(() => range({ ...line, newLine: second }, "right", "let").length === 1);
    assert.deepEqual(requests, [0, 1]);
  } finally {
    syntax.active(false);
  }
});

test("completed blob sides survive worktree refresh and replacement of a diff", async () => {
  const sources: Source[] = [];
  let work = "let";
  const syntax = createDiffHighlight(async (source) => {
    sources.push(source);
    return encode(source.kind === "worktree" ? work : "let");
  }, { readSyntax: readTokens, delayMs: 0 });
  const node = {};
  const old = blob("before");
  const diff = diffOf(old, working);
  const ready = (d: FileDiff, side: "left" | "right", text = "let") => syntax.rangesFor(d)(line, side, text).length === 1;
  syntax.active(true);
  try {
    syntax.attach(node, { diff, split: true, near: true });
    const first = syntax.need(diff, true, { left: [1, 1], right: [1, 1] });
    await until(() => ready(diff, "left") && ready(diff, "right"));
    assert.deepEqual(sources, [working, old]);

    work = "var";
    syntax.refresh();
    assert.equal(ready(diff, "right"), false);
    assert.equal(ready(diff, "left"), true);
    await until(() => ready(diff, "right", "var"));
    assert.equal(ready(diff, "right", "let"), false);
    assert.deepEqual(sources, [working, old, working]);

    const next = diffOf(old, working);
    syntax.attach(node, { diff: next, split: true, near: true });
    const last = syntax.need(next, true, { left: [1, 1], right: [1, 1] });
    first();
    await until(() => ready(next, "right", "var"));
    assert.equal(ready(diff, "right", "var"), false);
    assert.equal(ready(next, "left"), true);
    assert.deepEqual(sources, [working, old, working, working]);
    last();
  } finally {
    syntax.active(false);
  }
});

test("extending after a fresh worktree read replays visible blocks without losing the previous colors", async () => {
  const second = SYNTAX_BLOCK_LINES + 1;
  const third = SYNTAX_BLOCK_LINES * 2 + 1;
  const original = "let\n".repeat(third);
  const changed = original.replace("let\nlet\n", "a\nlong!\n");
  const jobs: { from: number; resume: number | undefined; text: string }[] = [];
  let work = original;
  const resumeReplay = Promise.withResolvers<void>();
  const syntax = createDiffHighlight(async () => encode(work), {
    delayMs: 0,
    readSyntax: async (_path, text, onBlock, { fromBlock = 0, maxLine, resume }) => {
      jobs.push({ from: fromBlock, resume, text });
      if (jobs.length === 2) await resumeReplay.promise;
      const lines = text.split("\n");
      let offset = 0;
      for (let block = 0; block < Math.ceil(maxLine! / SYNTAX_BLOCK_LINES); block++) {
        const index = block * SYNTAX_BLOCK_LINES;
        if (block >= fromBlock && onBlock({ id: 1, block, ranges: Uint32Array.of(offset, offset + lines[index].length, 0) }) === false) return false;
        for (const row of lines.slice(index, index + SYNTAX_BLOCK_LINES)) offset += row.length + 1;
      }
      return true;
    },
  });
  const node = {};
  const diff = diffOf(null, working);
  const range = syntax.rangesFor(diff);
  const demand = (right: number) => syntax.need(diff, false, { right: [1, right] });
  const show = (near: boolean) => syntax.attach(node, { diff, split: false, near });
  syntax.active(true);
  try {
    show(true);
    demand(SYNTAX_BLOCK_LINES);
    await until(() => range(line, "right", "let").length === 1);

    // Leaving the viewport discards the temporary text while preserving the cached ranges.
    show(false);
    show(true);
    demand(second);
    await until(() => jobs.length === 2);
    assert.equal(range(line, "right", "let").length, 1);
    resumeReplay.resolve();
    await until(() => range({ ...line, newLine: second }, "right", "let").length === 1);
    assert.equal(range(line, "right", "let").length, 1);
    assert.equal(jobs[1].from, 0);
    assert.notEqual(jobs[1].resume, jobs[0].resume);

    assert.equal(original.length, changed.length);
    await new Promise((resolve) => setTimeout(resolve, 170));
    work = changed;
    demand(third);
    await until(() => jobs.length === 3);
    assert.equal(jobs[2].from, 0);
    assert.notEqual(jobs[2].resume, jobs[1].resume);
    assert.equal(jobs[2].text, changed);
    assert.equal(range(line, "right", "let").length, 0);
    assert.equal(range(line, "right", "a").length, 1);
    assert.equal(range({ ...line, newLine: third }, "right", "let").length, 1);
  } finally {
    resumeReplay.resolve();
    syntax.active(false);
  }
});

test("a large worktree finishes disjoint hidden ranges without starving the other side", async () => {
  const diff = diffOf(blob("previous"), working);
  const data = encode("let\n".repeat(33_000));
  const blocks: number[] = [];
  let reads = 0;
  const syntax = createDiffHighlight(async source => {
    if (source.kind === "worktree" && ++reads > 3) return new Uint8Array();
    return data;
  }, {
    async readSyntax(_path, _text, accept, { fromBlock = 0 }) {
      blocks.push(fromBlock);
      if (blocks.length > 8) return new Promise<boolean>(() => {});
      return accept({ id: 1, block: fromBlock, ranges: blockTokens(fromBlock, 1, 16) }) !== false;
    },
  });
  syntax.active(true);
  try {
    syntax.attach(diff, { diff, split: true, near: true });
    syntax.need(diff, true, { right: [1025, 1025] });
    await until(() => blocks.length > 0);
    for (const n of [1, 513]) syntax.need(diff, true, { right: [n, n] }, () => false);
    syntax.need(diff, true, { left: [1, 1] });
    await until(() => blocks.includes(2) || reads > 3 || blocks.length > 8);
    await frame();
    assert.equal(reads, 2);
    assert.equal(syntax.rangesFor(diff)(line, "left", "let")[0]?.style, 16);
    for (const newLine of [1, 513, 1025]) {
      assert.equal(syntax.rangesFor(diff)({ ...line, newLine }, "right", "let")[0]?.style, 16);
    }
  } finally { syntax.active(false); }
});

test("a background budget refusal cannot release a large worktree during its visible replay", async () => {
  const diff = diffOf(null, working);
  const text = "let\n".repeat(33_000);
  const blocks: number[] = [];
  let visible = false;
  let reads = 0;
  const syntax = createDiffHighlight(async () => ++reads <= 3 ? encode(text) : new Uint8Array(), {
    cacheBytes: 2 * (codeRun({ start: 1, text })!.bytes + 8),
    async readSyntax(_path, _text, accept, { fromBlock = 0 }) {
      blocks.push(fromBlock);
      if (blocks.length > 6) return new Promise<boolean>(() => {});
      return accept({ id: 1, block: fromBlock, ranges: blockTokens(fromBlock, 1, 16) }) !== false;
    },
  });
  syntax.active(true);
  try {
    syntax.attach(diff, { diff, split: false, near: true });
    for (const n of [1, 513]) syntax.need(diff, false, { right: [n, n] }, () => visible);
    await until(() => blocks.length >= 2);
    assert.deepEqual(blocks, [0, 2]);
    visible = true;
    syntax.visibilityChanged();
    await until(() => blocks.length >= 4 || reads > 3);
    await frame();
    assert.equal(reads, 2);
    assert.deepEqual(blocks, [0, 2, 0, 2]);
    assert.equal(syntax.rangesFor(diff)(line, "right", "let")[0]?.style, 16);
    assert.deepEqual(syntax.rangesFor(diff)({ ...line, newLine: 513 }, "right", "let"), []);
  } finally { syntax.active(false); }
});

test("a failed source read during extension keeps the verified blob or worktree prefix and stops retrying", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let paints = 0;
  t.mock.method(performance, "now", () => ++paints);
  const settle = async () => {
    // Bound a regression that can starve the timer queue with microtasks.
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  for (const source of [blob("unreadable"), working]) {
    const diff = diffOf(null, source);
    let reads = 0;
    const syntax = createDiffHighlight(async () => {
      if (++reads === 2) throw Error("unavailable");
      return encode("let\nlet");
    }, {
      async readSyntax(_path, _text, accept, { maxLine }) {
        return accept({ id: 1, block: 0, ranges: blockTokens(0, maxLine!, 16) }) !== false;
      },
    });
    const style = (newLine: number) => syntax.rangesFor(diff)({ ...line, newLine }, "right", "let")[0]?.style;
    syntax.active(true);
    try {
      syntax.attach(diff, { diff, split: false, near: true });
      syntax.need(diff, false, { right: [1, 1] });
      t.mock.timers.tick(0);
      await settle();
      assert.equal(style(1), 16);
      t.mock.timers.tick(10_001);
      syntax.need(diff, false, { right: [2, 2] });
      t.mock.timers.tick(0);
      await settle();
      const afterFailure = paints;
      await settle();
      assert.equal(paints, afterFailure);
      assert.deepEqual([reads, style(1), style(2)], [2, 16, undefined]);
      syntax.active(false);
      syntax.active(true);
      t.mock.timers.tick(0);
      await settle();
      assert.deepEqual([reads, style(1), style(2)], [3, 16, 16]);
    } finally { syntax.active(false); syntax.reset(); }
  }
});

test("a failed extension cannot block a reopened or concurrently mounted view of the same blob", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = async () => {
    t.mock.timers.tick(0);
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  for (const keepFirst of [false, true]) {
    const first = diffOf(null, blob("same"));
    const next = diffOf(null, blob("same"));
    const jobs: number[] = [];
    let reads = 0;
    const syntax = createDiffHighlight(async () => {
      if (++reads === 2) throw Error("temporary read failure");
      return encode("let\nlet\nlet");
    }, {
      async readSyntax(_path, _text, accept, { maxLine }) {
        jobs.push(maxLine!);
        return accept({ id: 1, block: 0, ranges: blockTokens(0, maxLine!, 16) }) !== false;
      },
    });
    const style = (diff: FileDiff, newLine: number) => syntax.rangesFor(diff)({ ...line, newLine }, "right", "let")[0]?.style;
    syntax.active(true);
    try {
      syntax.attach(first, { diff: first, split: false, near: true });
      syntax.need(first, false, { right: [1, 1] });
      await flush();
      t.mock.timers.tick(10_001);
      syntax.need(first, false, { right: [2, 2] });
      await flush();
      t.mock.timers.tick(10_001);
      syntax.visibilityChanged();
      await flush();
      assert.deepEqual([reads, jobs, style(first, 1), style(first, 2)], [2, [1], 16, undefined]);

      if (!keepFirst) syntax.attach(first);
      syntax.attach(next, { diff: next, split: false, near: true });
      syntax.need(next, false, { right: [1, 2] });
      assert.equal(style(next, 1), 16);
      await flush();
      assert.deepEqual([reads, jobs, style(next, 2)], [3, [1, 2], 16]);
      syntax.need(keepFirst ? first : next, false, { right: [3, 3] });
      await flush();
      assert.deepEqual([reads, jobs, style(next, 3)], [3, [1, 2, 3], 16]);
      if (keepFirst) assert.equal(style(first, 2), 16);
    } finally { syntax.active(false); syntax.reset(); }
  }
});

test("canceling a side leaves the finished side warm and stale IPC cannot block a different file", async () => {
  const sources: Source[] = [];
  const tokens: typeof codeSyntaxWorker.read = async (path, text, onBlock, options) => {
    if (text === "old") {
      await new Promise<void>((resolve) => options.signal.addEventListener("abort", () => resolve(), { once: true }));
      return false;
    }
    return readTokens(path, text, onBlock, options);
  };
  let release = (_value: Uint8Array) => {};
  const stale = new Promise<Uint8Array>((resolve) => { release = resolve; });
  const slow = blob("slow");
  const old = blob("before");
  const added = blob("after");
  const syntax = createDiffHighlight(async (source) => {
    sources.push(source);
    return source === slow ? stale : encode(source === old ? "old" : "let");
  }, { readSyntax: tokens, delayMs: 0 });
  const node = {};
  const diff = diffOf(old, added);
  const wait = diffOf(null, slow, "waiting.ts");
  const next = diffOf(null, added);
  const ready = (d: FileDiff) => syntax.rangesFor(d)(line, "right", "let").length === 1;
  syntax.active(true);
  try {
    syntax.attach(node, { diff, split: true, near: true });
    syntax.need(diff, true, { left: [1, 1], right: [1, 1] });
    await until(() => ready(diff));
    assert.deepEqual(sources, [added, old]);

    syntax.attach(node, { diff: wait, split: false, near: true });
    syntax.need(wait, false, { right: [1, 1] });
    await until(() => sources.includes(slow));
    syntax.attach(node, { diff: next, split: false, near: true });
    syntax.need(next, false, { right: [1, 1] });
    assert.equal(ready(next), true);
    assert.deepEqual(sources, [added, old, slow]);

    syntax.reset();
    release(encode("let"));
    await frame();
    assert.equal(ready(next), false);
    assert.equal(ready(wait), false);
  } finally {
    release(encode("let"));
    syntax.active(false);
  }
});

test("growing displayed context requests new blocks and an exhausted side stops without starving the other", async () => {
  const jobs: { from: number; to: number | undefined }[] = [];
  let reads = 0;
  let rejected = false;
  const tokens: typeof codeSyntaxWorker.read = async (_path, text, onBlock, { maxLine, fromBlock = 0 }) => {
    jobs.push({ from: fromBlock, to: maxLine });
    if (text === "dense") {
      rejected = onBlock({ id: 1, block: 0, ranges: new Uint32Array(1000) }) === false;
      return !rejected;
    }
    for (let block = fromBlock; block < Math.ceil(maxLine! / SYNTAX_BLOCK_LINES); block++) {
      if (onBlock({ id: 1, block, ranges: block === 0 ? Uint32Array.of(0, 3, 0) : new Uint32Array() }) === false) return false;
    }
    return true;
  };
  const syntax = createDiffHighlight(async (source) => {
    reads++;
    return encode(source.kind === "blob" && source.id === "before" ? "dense" : "let\n".repeat(300));
  }, { readSyntax: tokens, cacheBytes: 8000, delayMs: 0 });
  const node = {};
  const diff = diffOf(blob("before"), blob("after"));
  syntax.active(true);
  try {
    syntax.attach(node, { diff, split: true, near: true });
    syntax.need(diff, true, { left: [1, 1], right: [1, 1] });
    await until(() => rejected);
    assert.ok(syntax.rangesFor(diff)(line, "right", "let").length);
    assert.deepEqual(syntax.rangesFor(diff)(line, "left", "dense"), []);
    assert.deepEqual(jobs, [{ from: 0, to: 1 }, { from: 0, to: 1 }]);

    syntax.need(diff, true, { left: [1, 1], right: [1, 290] });
    await until(() => jobs.length === 3);
    assert.deepEqual(jobs[2], { from: 0, to: 290 });
    assert.equal(reads, 2);
  } finally {
    syntax.active(false);
  }
});

test("eviction uses the last visible access and drops disconnected patch sides", async () => {
  const syntax = createDiffHighlight(async () => encode("let"), { readSyntax: readTokens, cacheBytes: 440, delayMs: 0 });
  const node = {};
  const [a, b, c] = ["a", "b", "c"].map((id) => diffOf(null, blob(id), id + ".ts"));
  const visible = (diff: FileDiff) => {
    syntax.attach(node, { diff, split: false, near: true });
    return syntax.need(diff, false, { right: [1, 1] });
  };
  const ready = (d: FileDiff) => syntax.rangesFor(d)(line, "right", "let").length === 1;
  syntax.active(true);
  try {
    for (const diff of [a, b, a, c]) {
      const stop = visible(diff);
      await until(() => ready(diff));
      stop();
    }
    assert.equal(ready(a), true);
    assert.equal(ready(b), false);
    const patch: FileDiff = {
      ...c, new: null, hunks: [{
        header: "", oldStart: 0, newStart: 1, oldLines: 0, newLines: 1,
        lines: [{ ...line, kind: "added", oldLine: null }],
      }],
    };
    visible(patch);
    await until(() => ready(patch));
    syntax.attach(node);
    assert.equal(ready(patch), false);
  } finally {
    syntax.active(false);
  }
});

test("only macOS builds default to Rust TextMate and can switch back to Oniguruma", () => {
  assert.equal(diffWasmForBuild("darwin"), "rust");
  assert.equal(diffWasmForBuild("darwin", "rust"), "rust");
  assert.equal(diffWasmForBuild("darwin", "oniguruma"), "oniguruma");
  for (const target of ["linux", "windows", "win32"]) {
    assert.equal(diffWasmForBuild(target), "oniguruma");
    assert.equal(diffWasmForBuild(target, "rust"), "oniguruma");
  }
});

test("Diff reserves the selected WASM engine for cold heavy grammars on macOS", () => {
  for (const language of ["javascript", "typescript", "svelte"]) {
    assert.equal(chooseDiffEngine(language, true, false, true), "rust");
    assert.equal(chooseDiffEngine(language, true, false, true, "oniguruma"), "oniguruma");
    assert.equal(chooseDiffEngine(language, true, true, true, "oniguruma"), "javascript");
    assert.equal(chooseDiffEngine(language, false, false, true, "oniguruma"), "javascript");
    assert.equal(chooseDiffEngine(language, true, false, false, "oniguruma"), "javascript");
    assert.equal(chooseDiffEngine(language, true, true, true), "javascript");
    assert.equal(chooseDiffEngine(language, false, false, true), "javascript");
    assert.equal(chooseDiffEngine(language, true, false, false), "javascript");
  }
  for (const language of ["rust", "json", "tsx", "jsx"]) {
    assert.equal(chooseDiffEngine(language, true, false, true), "javascript");
    assert.equal(chooseDiffEngine(language, true, false, true, "oniguruma"), "javascript");
  }
});

test("returning to a tab reuses visible syntax without source reads or engine selection", async () => {
  let reads = 0;
  const runs = new Set<object>();
  let requests = 0;
  const syntax = createDiffHighlight(async () => { reads++; return encode("let"); }, {
    mac: true,
    readSyntax(...args) {
      requests++;
      const diff = args[3].diff;
      if (diff?.mac) runs.add(diff.run);
      return readTokens(...args);
    },
  });
  const node = {};
  const other = diffOf(null, blob("scrolled-away"), "other.ts");
  const visible = diffOf(null, blob("visible"));
  const shown = { diff: visible, split: false, near: true };
  const ranges = (diff: FileDiff) => syntax.rangesFor(diff)(line, "right", "let");
  syntax.active(true);
  try {
    syntax.attach(node, { ...shown, diff: other });
    const stopOther = syntax.need(other, false, { right: [1, 1] });
    await until(() => ranges(other).length === 1);
    stopOther();
    syntax.attach(node, shown);
    const stopVisible = syntax.need(visible, false, { right: [1, 1] });
    await until(() => ranges(visible).length === 1);
    const before = ranges(visible);

    syntax.active(false);
    stopVisible();
    syntax.attach(node, { ...shown, near: false });
    assert.deepEqual(ranges(other), []);

    syntax.active(true);
    syntax.attach(node, shown);
    syntax.need(visible, false, { right: [1, 1] });
    assert.deepEqual(ranges(visible), before);
    await frame();
    assert.equal(reads, 2);
    assert.equal(requests, 2);
    assert.equal(runs.size, 2);

    syntax.reset();
    assert.deepEqual(ranges(visible), []);
  } finally {
    syntax.active(false);
    syntax.reset();
  }
});

test("returning to a tab reuses an empty blob prefix and still highlights newly revealed lines", async () => {
  const text = "\n".repeat(30) + "const a = 1;";
  const diff = diffOf(null, blob("empty-prefix"), "foo.ts");
  let reads = 0;
  const jobs: number[] = [];
  const syntax = createDiffHighlight(async () => { reads++; return encode(text); }, {
    async readSyntax(_path, _text, accept, { maxLine, partial }) {
      jobs.push(maxLine!);
      const ranges = maxLine === 31 ? Uint32Array.of(30, 35, 0) : new Uint32Array();
      if (maxLine === 31) assert.deepEqual(partial, { block: 0, throughLine: 30, offset: 30 });
      return accept({ id: 1, block: 0, ranges, appendFrom: partial }) !== false;
    },
  });
  syntax.active(true);
  try {
    syntax.attach(diff, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 30] });
    await until(() => jobs.length === 1);
    syntax.active(false);
    syntax.active(true);
    await frame();
    assert.deepEqual({ reads, jobs }, { reads: 1, jobs: [30] });

    syntax.need(diff, false, { right: [31, 31] });
    const ranges = syntax.rangesFor(diff);
    const revealed = () => ranges({ ...line, newLine: 31 }, "right", "const a = 1;");
    await until(() => revealed().length === 1);
    assert.deepEqual(revealed(), [{ from: 0, to: 5, role: "kw" }]);
    assert.deepEqual({ reads, jobs }, { reads: 2, jobs: [30, 31] });
  } finally { syntax.active(false); }
});

test("both 8 MiB sides pass only the requested line to the worker", async () => {
  const size = 8 * 1024 * 1024;
  const row = "let" + " ".repeat(124) + "\n";
  const data = encode(row.repeat(size / row.length));
  const parsed: { rows: number | undefined; size: number; end: number | undefined }[] = [];
  const tokens: typeof codeSyntaxWorker.read = async (path, text, onBlock, options) => {
    parsed.push({ rows: options.maxLine, size: text.length, end: options.endOffset });
    return readTokens(path, text, onBlock, options);
  };
  const syntax = createDiffHighlight(async () => data, { readSyntax: tokens, delayMs: 0 });
  const diff = { ...diffOf(blob("before"), blob("after")), file: {
    ...diffOf(null, blob("after")).file, status: "modified" as const, newSize: size, oldSize: size,
  } };
  const displayed = row.slice(0, -1);
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: true, near: true });
    syntax.need(diff, true, { left: [1, 1], right: [1, 1] });
    await until(() => parsed.length === 2);
    assert.deepEqual(parsed, Array(2).fill({ rows: 1, size, end: row.length }));
    assert.ok(syntax.rangesFor(diff)(line, "left", displayed).length);
    assert.ok(syntax.rangesFor(diff)(line, "right", displayed).length);
  } finally {
    syntax.active(false);
  }
});

test("a budget slices replay for a deep hunk without caching intervening tokens", async () => {
  const target = 30_000;
  const block = Math.floor((target - 1) / SYNTAX_BLOCK_LINES);
  const jobs: { from: number; resume?: number }[] = [];
  let reads = 0;
  const diff = diffOf(null, blob("deep"));
  const syntax = createDiffHighlight(async () => {
    reads++;
    return encode("let\n".repeat(target));
  }, {
    delayMs: 0,
    async readSyntax(_path, _text, onBlock, { fromBlock = 0, resume }) {
      jobs.push({ from: fromBlock, resume });
      // A budget expires after a heartbeat while the worker is still replaying the prefix.
      onBlock({ id: 1, block: 1, ranges: Uint32Array.of(1024, 1027, 0) });
      if (jobs.length === 1) return false;
      const start = (target - 1) * 4;
      onBlock({ id: 2, block, ranges: Uint32Array.of(start, start + 3, 0) });
      return true;
    },
  });
  const ranges = syntax.rangesFor(diff);
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [target, target] });
    await until(() => ranges({ ...line, newLine: target }, "right", "let").length > 0);
    assert.deepEqual(jobs, [{ from: block, resume: jobs[0].resume }, { from: block, resume: jobs[0].resume }]);
    assert.deepEqual(ranges({ ...line, newLine: 257 }, "right", "let"), []);
    assert.equal(reads, 1);
  } finally {
    syntax.active(false);
  }
});

test("reset cancels the scroll delay before mounting syntax for the new repository", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const syntax = createDiffHighlight(async () => encode("let"), { readSyntax: readTokens });
  const before = diffOf(null, blob("before-reset"));
  const after = diffOf(null, blob("after-reset"));
  const node = {};
  syntax.active(true);
  try {
    syntax.attach(node, { diff: before, split: false, near: true });
    syntax.need(before, false, { right: [1, 1] });
    syntax.scrolled();
    syntax.reset();

    syntax.attach(node, { diff: after, split: false, near: true });
    syntax.need(after, false, { right: [1, 1] });
    t.mock.timers.tick(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(syntax.rangesFor(after)(line, "right", "let"), [{ from: 0, to: 3, role: "kw" }]);
    assert.deepEqual(syntax.rangesFor(before)(line, "right", "let"), []);
  } finally {
    syntax.active(false);
  }
});

test("canceling for a scroll keeps a pending input and resumes in the next viewport", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const target = SYNTAX_BLOCK_LINES + 1;
  const source = Promise.withResolvers<Uint8Array>();
  let reads = 0;
  let observed: number | undefined;
  const syntax = createDiffHighlight(() => { reads++; return source.promise; }, {
    delayMs: 0,
    async readSyntax(_path, _text, _accept, { fromBlock }) { observed = fromBlock; return true; },
  });
  const diff = diffOf(null, blob("scrolling-input"));
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    const first = syntax.need(diff, false, { right: [1, 1] });
    t.mock.timers.tick(0);
    assert.equal(reads, 1);
    syntax.scrolled();
    first();
    syntax.need(diff, false, { right: [target, target] });
    t.mock.timers.tick(81);
    assert.equal(reads, 1);
    source.resolve(encode("let\n".repeat(target)));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(observed, 1);
  } finally {
    syntax.active(false);
  }
});

test("two stalled attempts settle to plain text, and reactivating schedules fresh syntax", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  let reads = 0;
  const syntax = createDiffHighlight(async () => { reads++; return encode("let"); }, {
    delayMs: 0,
    async readSyntax(path, text, accept, options) {
      options.onGeneration?.(++attempts);
      return attempts <= 2 ? false : readTokens(path, text, accept, options);
    },
  });
  const flush = async (count: number) => {
    for (let frame = 0; frame < count; frame++) {
      t.mock.timers.tick(0);
      await new Promise<void>((ready) => setImmediate(ready));
    }
  };
  const diff = diffOf(null, blob("stalled-input"));
  const ranges = syntax.rangesFor(diff);
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 1] });
    await flush(6);
    assert.equal(attempts, 2);
    assert.deepEqual(ranges(line, "right", "let"), []);
    assert.equal(reads, 1);

    syntax.active(false);
    syntax.active(true);
    await flush(4);
    assert.equal(attempts, 3);
    assert.equal(reads, 2);
    assert.deepEqual(ranges(line, "right", "let"), [{ from: 0, to: 3, role: "kw" }]);
  } finally { syntax.active(false); }
});

test("a JS retry charges failed WASM construction but excludes the JS queue wait", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const jobs: number[] = [];
  let js: LocalWorker;
  class LocalWorker {
    onmessage: ((event: { data: SyntaxMessage }) => void) | null = null;
    constructor(_url: URL, options: WorkerOptions) {
      if (options.name === "oniguruma") {
        now += 450;
        throw Error("WASM unavailable");
      }
      js = this;
    }
    postMessage(data: SyntaxWorkerInput) { if ("path" in data) jobs.push(data.id); }
    terminate() {}
  }
  Object.assign(globalThis, { Worker: LocalWorker });
  t.after(() => { Reflect.deleteProperty(globalThis, "Worker"); });
  const reply = (data: SyntaxMessage) => js.onmessage!({ data });
  const worker = createSyntaxWorker();
  const other = worker.read("other.rs", "let", () => {}, { signal: new AbortController().signal });
  const budgets: (number | undefined)[] = [];
  const syntax = createDiffHighlight(async () => encode("let"), {
    mac: true,
    readSyntax(...args) {
      budgets.push(args[3].budgetMs);
      return worker.read(...args);
    },
  });
  const diff = diffOf(null, blob("after"));
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 1] });
    t.mock.timers.tick(0);
    await flush();
    assert.equal(now, 450);
    assert.equal(jobs.length, 1);
    now += 500;
    reply({ id: jobs[0], done: true, tokenized: true });
    assert.ok(await other);
    now += 250;
    reply({ id: jobs[1], incomplete: true, line: 1 });
    await flush();
    assert.deepEqual(budgets, [2000, 1300]);
    reply({ id: jobs[2], done: true, tokenized: true });
    await flush();
  } finally { syntax.active(false); }
});

test("an incomplete second block retries within the side budget without delaying the other side", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const target = SYNTAX_BLOCK_LINES + 1;
  const jobs: [number, number | undefined][] = [];
  const syntax = createDiffHighlight(async source =>
    encode(source.kind === "blob" && source.id === "before" ? "let" : "let\n".repeat(target)), {
    async readSyntax(_path, text, accept, { fromBlock = 0, budgetMs, onGeneration }) {
      onGeneration?.(1);
      jobs.push([fromBlock, budgetMs]);
      if (fromBlock === 0) accept({ id: 1, block: 0, ranges: blockTokens(0, 1, 0) });
      if (text === "let") return true;
      if (jobs.length < 4) {
        now += 450;
        return false;
      }
      accept({ id: 1, block: 1, ranges: blockTokens(1, 1, 0) });
      return true;
    },
  });
  const diff = diffOf(blob("before"), blob("after"));
  const ranges = syntax.rangesFor(diff);
  const second = { ...line, newLine: target };
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: true, near: true });
    syntax.need(diff, true, { right: [1, target], left: [1, 1] });
    await until(() => jobs.length >= 3);
    await frame();
    assert.deepEqual(jobs, [[0, 2000], [0, 2000], [1, 1550]]);
    assert.ok(ranges(line, "left", "let").length);
    assert.ok(ranges(line, "right", "let").length);
    assert.deepEqual(ranges(second, "right", "let"), []);
    syntax.active(false);
    syntax.active(true);
    await until(() => ranges(second, "right", "let").length > 0);
    assert.deepEqual(jobs.slice(3), [[1, 2000]]);
  } finally { syntax.active(false); }
});

test("deactivation retains demanded blocks on the displayed sides and drops the rest", async () => {
  const second = SYNTAX_BLOCK_LINES + 1;
  const third = SYNTAX_BLOCK_LINES * 2 + 1;
  const text = "let\n".repeat(third);
  const bytes = encode(text);
  const metadata = codeRun({ start: 1, text })!.bytes;
  const syntax = createDiffHighlight(async () => bytes, {
    cacheBytes: 2 * (metadata + 16), // Two packed token blocks fit per side.
    delayMs: 0,
    async readSyntax(_path, _text, accept, { fromBlock = 0, maxLine }) {
      for (let block = fromBlock; block < Math.ceil(maxLine! / SYNTAX_BLOCK_LINES); block++) {
        const offset = block * SYNTAX_BLOCK_LINES * 4;
        if (accept({ id: 1, block, ranges: Uint32Array.of(offset, offset + 3, 0) }) === false) return false;
      }
      return true;
    },
  });
  const diff = diffOf(blob("before"), blob("after"));
  const node = {};
  const ranges = syntax.rangesFor(diff);
  const later = { ...line, newLine: second };
  syntax.active(true);
  try {
    syntax.attach(node, { diff, split: true, near: true });
    syntax.need(diff, true, { left: [1, 1], right: [1, second] });
    await until(() => !!ranges(line, "left", "let").length && !!ranges(later, "right", "let").length);
    syntax.attach(node, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [second, second] });

    syntax.active(false);
    assert.deepEqual(ranges(line, "left", "let"), []);
    assert.deepEqual(ranges(line, "right", "let"), []);
    syntax.active(true);
    assert.deepEqual(ranges(later, "right", "let"), [{ from: 0, to: 3, role: "kw" }]);
    syntax.need(diff, false, { right: [third, third] });
    await until(() => !!ranges({ ...line, newLine: third }, "right", "let").length);
  } finally { syntax.active(false); }
});

test("changing theme while inactive drops the old run and rebuilds it on return", async () => {
  let reads = 0;
  const runs: (number | undefined)[] = [];
  const syntax = createDiffHighlight(async () => { reads++; return encode("let"); }, {
    delayMs: 0,
    readSyntax(path, text, accept, options) {
      runs.push(options.resume);
      return readTokens(path, text, accept, options);
    },
  });
  const diff = diffOf(null, blob("after"));
  const ranges = syntax.rangesFor(diff);
  syntax.theme("github/light");
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 1] });
    await until(() => !!ranges(line, "right", "let").length);
    syntax.active(false);
    syntax.theme("github/dark");
    assert.deepEqual(ranges(line, "right", "let"), []);
    assert.equal(reads, 1);
    syntax.active(true);
    await until(() => !!ranges(line, "right", "let").length);
    assert.equal(reads, 2);
    assert.notEqual(runs[0], runs[1]);
  } finally { syntax.active(false); }
});

test("reactivating retries a stalled block alongside retained colored and plain blocks", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const third = SYNTAX_BLOCK_LINES * 2 + 1;
  const offset = (third - 1) * 4;
  const jobs: number[] = [];
  const syntax = createDiffHighlight(async () => encode("let\n".repeat(third)), {
    delayMs: 0,
    async readSyntax(_path, _text, accept, { fromBlock = 0, onGeneration }) {
      jobs.push(fromBlock);
      onGeneration?.(1);
      if (fromBlock === 0) {
        accept({ id: 1, block: 0, ranges: Uint32Array.of(0, 3, 0) });
        return true;
      }
      if (jobs.length < 4) return false;
      accept({ id: 1, block: 2, ranges: Uint32Array.of(offset, offset + 3, 0) });
      return true;
    },
  });
  const flush = async () => {
    for (let frame = 0; frame < 6; frame++) {
      t.mock.timers.tick(0);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  };
  const diff = diffOf(null, blob("after"));
  const ranges = syntax.rangesFor(diff);
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, third - 1] });
    await flush();
    syntax.need(diff, false, { right: [third, third] });
    await flush();
    assert.deepEqual(jobs, [0, 2, 2]);

    syntax.active(false);
    syntax.active(true);
    assert.ok(ranges(line, "right", "let").length);
    await flush();
    assert.deepEqual(jobs, [0, 2, 2, 2]);
    assert.ok(ranges({ ...line, newLine: third }, "right", "let").length);
  } finally { syntax.active(false); }
});

test("a stalled external revision releases the previous ink and palette reset retries visible blocks", async () => {
  const diff = diffOf(null, blob("same-source"));
  let stalled = false;
  const syntax = createDiffHighlight(async () => encode("let"), {
    async readSyntax(_path, _text, accept, options) {
      if (stalled) return false;
      const style = options.theme === "user/p/soft/r1/dark" ? 16 : 32;
      accept({ id: 1, block: 0, ranges: Uint32Array.of(0, 3, style) });
      return true;
    },
  });
  const ranges = syntax.rangesFor(diff);
  const style = () => ranges(line, "right", "let")[0]?.style;
  syntax.theme("user/p/soft/r1/dark");
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 1] });
    await until(() => style() === 16);
    stalled = true;
    syntax.theme("user/p/soft/r2/dark");
    assert.equal(style(), 16);
    await until(() => style() === undefined);
    stalled = false;
    syntax.resetPalette();
    await until(() => style() === 32);
    syntax.resetPalette();
    assert.equal(style(), undefined);
    await until(() => style() === 32);
  } finally { syntax.active(false); }
});
