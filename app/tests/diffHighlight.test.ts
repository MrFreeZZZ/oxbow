import assert from "node:assert/strict";
import { test } from "node:test";
import type { codeSyntaxWorker } from "../src/lib/codeSyntaxWorker.ts";
import { createDiffHighlight } from "../src/lib/diffHighlight.ts";
import type { DiffLine, FileDiff, Source } from "../src/lib/types.ts";
import { SYNTAX_BLOCK_LINES } from "../src/lib/browseCodeSyntax.ts";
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

test("a full tab cache stops rereading visible sides and resumes when some leave", async () => {
  let reads = 0;
  const syntax = createDiffHighlight(async () => { reads++; return encode("let"); }, { delayMs: 0, readSyntax: readTokens });
  const views = Array.from({ length: 14 }, (_, i) => ({
    diff: diffOf(blob(`old-${i}`), blob(`new-${i}`), `file-${i}.ts`),
    split: true, near: true,
  }));
  syntax.theme("oxbow/light");
  syntax.active(true);
  try {
    for (const shown of views) {
      syntax.attach(shown, shown);
      syntax.need(shown.diff, true, { left: [1, 1], right: [1, 1] });
    }
    await until(() => reads >= 28);
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.equal(reads, 28, "when visible sides fill the cache, do not evict them just to reread them");
    const waiting = views.at(-1)!;
    const ranges = syntax.rangesFor(waiting.diff);
    assert.equal(ranges(line, "right", "let").length, 0);
    for (const shown of views.slice(0, 2)) syntax.attach(shown, { ...shown, near: false });
    await until(() => ranges(line, "right", "let").length === 1);
    assert.ok(reads <= 32, "only the sides waiting for room need to be read again");
  } finally { syntax.active(false); }
});

test("byte-blocked highlighting retries when retained source text expires", async () => {
  const syntax = createDiffHighlight(async () => encode("let"), { cacheBytes: 748, delayMs: 0, readSyntax: readTokens });
  const diffs = Array.from({ length: 5 }, (_, i) => diffOf(null, blob(`source-${i}`)));
  const ranges = diffs.map((diff) => syntax.rangesFor(diff));
  syntax.theme("oxbow/light");
  syntax.active(true);
  try {
    for (const diff of diffs) {
      syntax.attach(diff, { diff, split: false, near: true });
      syntax.need(diff, false, { right: [1, 1] });
    }
    const colored = () => ranges.filter((get) => get(line, "right", "let").length).length;
    await until(() => colored() === 4);
    await new Promise(resolve => setTimeout(resolve, 1010));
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
  syntax.theme("oxbow/light");
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 1] });
    await until(() => jobs.length === 1);
    jobs[0].finish();
    assert.equal(ranges(line, "right", "let")[0]?.role, "kw");
    syntax.theme("estuary/light");
    assert.equal(ranges(line, "right", "let")[0]?.role, "kw");
    await new Promise(resolve => setTimeout(resolve, 190));
    assert.equal(jobs.length, 1);

    syntax.theme("atom-one/light");
    assert.equal(ranges(line, "right", "let").length, 0);
    await until(() => jobs.length === 2);
    syntax.theme("github/light");
    assert.ok(jobs[1].signal.aborted);
    jobs[1].finish();
    assert.equal(ranges(line, "right", "let").length, 0);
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

test("the render stops using old ranges as soon as the requested syntax theme changes", async () => {
  const syntax = createDiffHighlight(async () => encode("let"), { delayMs: 0, readSyntax: readTokens });
  const diff = diffOf(null, blob("same-source"));
  let selected = "oxbow/light";
  const ranges = syntax.rangesFor(diff, () => selected);
  syntax.theme(selected);
  syntax.active(true);
  try {
    syntax.attach({}, { diff, split: false, near: true });
    syntax.need(diff, false, { right: [1, 1] });
    await until(() => ranges(line, "right", "let").length === 1);
    selected = "estuary/light";
    assert.equal(ranges(line, "right", "let").length, 1);
    selected = "github/light";
    assert.deepEqual(ranges(line, "right", "let"), []);
    syntax.theme(selected);
    await until(() => ranges(line, "right", "let").length === 1);
  } finally {
    syntax.active(false);
  }
});

test("retained text expires while colored blocks stay cached, and large inputs expire earlier", async () => {
  async function check(text: string, idle: number) {
    let reads = 0;
    const syntax = createDiffHighlight(async () => { reads++; return encode(text); }, { delayMs: 0, readSyntax: readTokens });
    const diff = diffOf(null, blob("same-source"));
    const ranges = syntax.rangesFor(diff);
    syntax.theme("oxbow/light");
    syntax.active(true);
    try {
      syntax.attach({}, { diff, split: false, near: true });
      syntax.need(diff, false, { right: [1, 1] });
      await until(() => ranges(line, "right", "let").length === 1);
      await new Promise(resolve => setTimeout(resolve, idle));
      assert.equal(ranges(line, "right", "let").length, 1);
      syntax.theme("github/light");
      await until(() => ranges(line, "right", "let").length === 1);
      assert.equal(reads, 2);
    } finally {
      syntax.active(false);
    }
  }
  await Promise.all([check("let", 1050), check("let\n".repeat(34_000), 200)]);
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
    syntax.need(diff, false, { right: [1, second] });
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

test("extending a worktree side validates fresh text before resuming the tokenizer", async () => {
  const second = SYNTAX_BLOCK_LINES + 1;
  const third = SYNTAX_BLOCK_LINES * 2 + 1;
  const original = "let\n".repeat(third);
  const changed = original.replace("let\nlet\n", "a\nlong!\n");
  const jobs: { from: number; resume: number | undefined; text: string }[] = [];
  let work = original;
  const syntax = createDiffHighlight(async () => encode(work), {
    delayMs: 0,
    readSyntax: async (_path, text, onBlock, { fromBlock = 0, maxLine, resume }) => {
      jobs.push({ from: fromBlock, resume, text });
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
    demand(1);
    await until(() => range(line, "right", "let").length === 1);

    // Leaving the viewport discards the temporary text while preserving the cached ranges.
    show(false);
    show(true);
    demand(second);
    await until(() => range({ ...line, newLine: second }, "right", "let").length === 1);
    assert.equal(jobs[1].from, 1);
    assert.equal(jobs[1].resume, jobs[0].resume);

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
    syntax.active(false);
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
    assert.deepEqual(jobs, [{ from: 0, to: 256 }, { from: 0, to: 1 }]);

    syntax.need(diff, true, { left: [1, 1], right: [1, 290] });
    await until(() => jobs.length === 3);
    assert.deepEqual(jobs[2], { from: 1, to: 300 });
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

test("returning to a tab reuses the visible syntax without reading its source again", async () => {
  let reads = 0;
  const syntax = createDiffHighlight(async () => { reads++; return encode("let"); }, {
    readSyntax: readTokens, delayMs: 0,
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

    syntax.reset();
    assert.deepEqual(ranges(visible), []);
  } finally {
    syntax.active(false);
    syntax.reset();
  }
});

test("both 8 MiB sides pass a bounded 256-line window to the worker", async () => {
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
    assert.deepEqual(parsed, Array(2).fill({ rows: 256, size, end: 32 * 1024 }));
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
