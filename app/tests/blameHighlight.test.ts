import { ReadLane } from "../src/lib/reads.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { blameHighlight } from "../src/lib/blameHighlight.ts";
import { EMPTY_RANGES, MAX_CODE_LINES, SYNTAX_BLOCK_LINES, syntaxRoles } from "../src/lib/browseCodeSyntax.ts";
import type { codeSyntaxWorker } from "../src/lib/codeSyntaxWorker.ts";
import { occurrences } from "../src/lib/syntax.ts";
import type { Blame, BlameOptions } from "../src/lib/types.ts";

test("Blame reads only drawn blocks and retries a distant block after a budget expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: {
    text: string;
    emit: Parameters<typeof codeSyntaxWorker.read>[2];
    options: Parameters<typeof codeSyntaxWorker.read>[3];
    finish: (done: boolean) => void;
  }[] = [];
  const read: typeof codeSyntaxWorker.read = (_, text, emit, options) => new Promise(resolve => {
    calls.push({ text, emit, options, finish: resolve });
  });
  const source: Blame = {
    rev: "HEAD", path: "example.ts", command: "", cut: true, commits: [], ignoreRevs: null,
    lines: Array.from({ length: 6800 }, () => ({ text: " 🐱 abc", commit: 0 })),
  };
  const notified: number[] = [];
  const syntax = blameHighlight(source, block => notified.push(block), { read });
  const step = async (count: number) => {
    await Promise.resolve();
    t.mock.timers.tick(0);
    assert.equal(calls.length, count);
    return calls.at(-1)!;
  };

  const leaveFirst = syntax.draw(1, 64)();
  assert.equal(calls.length, 0);
  syntax.enable();
  const first = await step(1);
  assert.equal(first.options.maxLine, SYNTAX_BLOCK_LINES);
  assert.equal(first.text.length, source.lines[0].text.length * SYNTAX_BLOCK_LINES + SYNTAX_BLOCK_LINES);
  const role = syntaxRoles.indexOf("com");
  first.emit({ id: 1, block: 0, ranges: Uint32Array.of(1, 3, role) });
  first.finish(true);
  assert.deepEqual(syntax.ranges(1, source.lines[0].text.length), [{ from: 1, to: 3, role: "com" }]);
  leaveFirst();

  const target = 22;
  const line = target * SYNTAX_BLOCK_LINES + 1;
  const leaveLast = syntax.draw(line, 64)();
  const distant = await step(2);
  assert.equal(distant.options.fromBlock, target);
  assert.equal(distant.options.maxLine, (target + 1) * SYNTAX_BLOCK_LINES);
  assert.ok(distant.options.budgetMs);
  distant.emit({ id: 2, block: 17, ranges: new Uint32Array() });
  distant.finish(false);
  const resumed = await step(3);
  assert.equal(resumed.options.resume, distant.options.resume);
  assert.equal(resumed.options.fromBlock, target);
  const offset = (line - 1) * (source.lines[0].text.length + 1);
  resumed.emit({ id: 3, block: target, ranges: Uint32Array.of(offset + 1, offset + 3, role) });
  resumed.finish(true);
  assert.deepEqual(syntax.ranges(line, source.lines[0].text.length), [{ from: 1, to: 3, role: "com" }]);
  assert.deepEqual(notified, [0, target]);
  leaveLast();

  const leave = syntax.draw(350, 64)();
  const pending = await step(4);
  syntax.dispose();
  assert.equal(pending.options.signal.aborted, true);
  assert.deepEqual(syntax.ranges(1, source.lines[0].text.length), []);
  pending.emit({ id: 4, block: 1, ranges: Uint32Array.of(0, 3, role) });
  pending.finish(false);
  assert.deepEqual(notified, [0, target]);
  leave();
  await step(4);
});

test("Blame batches adjacent blocks drawn in descending order", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: Parameters<typeof codeSyntaxWorker.read>[3][] = [];
  const line = { text: "// comment", commit: 0 };
  const source: Blame = {
    rev: "HEAD", path: "example.ts", command: "", cut: false, commits: [], ignoreRevs: null,
    lines: Array(10 * SYNTAX_BLOCK_LINES).fill(line),
  };
  const read: typeof codeSyntaxWorker.read = async (_path, _text, _emit, options) => {
    calls.push(options);
    return true;
  };
  const syntax = blameHighlight(source, () => {}, { read });
  syntax.enable();
  syntax.draw(9 * SYNTAX_BLOCK_LINES + 1, 64)();
  syntax.draw(8 * SYNTAX_BLOCK_LINES + 1, 64)();
  t.mock.timers.tick(0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fromBlock, 8);
  assert.equal(calls[0].maxLine, 10 * SYNTAX_BLOCK_LINES);
  syntax.dispose();
});

test("Blame ranges stop at the line limit inside the last syntax block", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const line = { text: "x", commit: 0 };
  const source: Blame = {
    rev: "HEAD", path: "example.ts", command: "", cut: false, commits: [], ignoreRevs: null,
    lines: Array(MAX_CODE_LINES + SYNTAX_BLOCK_LINES).fill(line),
  };
  const boundary = (line.text.length + 1) * MAX_CODE_LINES;
  const role = syntaxRoles.indexOf("kw");
  const read: typeof codeSyntaxWorker.read = async (_path, _text, emit, options) => {
    assert.equal(options.maxLine, MAX_CODE_LINES);
    const block = options.fromBlock!;
    emit({ id: 1, block, ranges: Uint32Array.of(boundary - 2, boundary - 1, role, boundary, boundary + 1, role) });
    return true;
  };
  const syntax = blameHighlight(source, () => {}, { read });
  syntax.enable();
  syntax.draw(MAX_CODE_LINES, 64)();
  t.mock.timers.tick(0);
  assert.deepEqual(syntax.ranges(MAX_CODE_LINES, 1), [{ from: 0, to: 1, role: "kw" }]);
  assert.equal(syntax.ranges(MAX_CODE_LINES + 1, 1), EMPTY_RANGES);
  assert.equal(syntax.ranges(MAX_CODE_LINES + 2, 1), EMPTY_RANGES);
  syntax.dispose();
});

test("Blame evicts unused blocks after 32 and retains a block that remains drawn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const source: Blame = {
    rev: "HEAD", path: "example.ts", command: "", cut: false, commits: [], ignoreRevs: null,
    lines: Array(34 * SYNTAX_BLOCK_LINES).fill({ text: "let", commit: 0 }),
  };
  const syntax = blameHighlight(source, () => {}, {
    async read(_path, _text, emit, { fromBlock = 0 }) {
      const offset = fromBlock * SYNTAX_BLOCK_LINES * 4;
      emit({ id: 1, block: fromBlock, ranges: Uint32Array.of(offset, offset + 3, 0) });
      return true;
    },
  });
  syntax.enable();
  const leavePinned = syntax.draw(SYNTAX_BLOCK_LINES + 1, 1)();
  for (let block = 0; block < 34; block++) {
    const line = block * SYNTAX_BLOCK_LINES + 1;
    const leave = syntax.draw(line, 1)();
    t.mock.timers.tick(0);
    await Promise.resolve();
    assert.equal(syntax.ranges(line, 3).length, 1);
    leave();
  }
  assert.equal(syntax.ranges(1, 3).length, 0);
  assert.equal(syntax.ranges(SYNTAX_BLOCK_LINES + 1, 3).length, 1);
  leavePinned();
  syntax.dispose();
});

test("Blame switches theme without rebuilding the text index or dropping visible subscriptions", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let indexed = 0;
  const source: Blame = {
    rev: "HEAD", path: "example.ts", command: "", cut: false, commits: [], ignoreRevs: null,
    lines: [{ get text() { indexed++; return "let x"; }, commit: 0 }],
  };
  const jobs: Parameters<typeof codeSyntaxWorker.read>[3][] = [];
  let finish!: (done: boolean) => void;
  let emit!: Parameters<typeof codeSyntaxWorker.read>[2];
  const syntax = blameHighlight(source, () => {}, {
    theme: "ayu/light",
    read(_path, text, accept, options) {
      assert.equal(text, "let x\n");
      jobs.push(options);
      emit = accept;
      return new Promise(resolve => { finish = resolve; });
    },
  });
  const undraw = syntax.draw(1, 1)();
  syntax.enable();
  t.mock.timers.tick(0);
  emit({ id: 1, block: 0, ranges: Uint32Array.of(0, 3, 0) });
  assert.equal(syntax.ranges(1, 5).length, 1);

  syntax.setTheme("ayu/dark");
  assert.ok(jobs[0].signal.aborted);
  assert.equal(syntax.ranges(1, 5).length, 0);
  emit({ id: 1, block: 0, ranges: Uint32Array.of(0, 3, 0) });
  finish(false);
  await Promise.resolve();
  t.mock.timers.tick(0);
  assert.deepEqual(jobs.map(job => job.theme), ["ayu/light", "ayu/dark"]);
  assert.equal(indexed, 1);
  emit({ id: 2, block: 0, ranges: Uint32Array.of(0, 3, 0) });
  assert.equal(syntax.ranges(1, 5).length, 1);
  finish(true);
  undraw();
  syntax.dispose();
});

function fileHistoryBlame(svelte = runtime) {
  const view = readFileSync(new URL("../src/lib/FileHistoryView.svelte", import.meta.url), "utf8");
  const between = (start: string, end: string) => {
    const from = view.indexOf(start);
    assert.ok(from >= 0, `FileHistoryView is missing the start anchor ${JSON.stringify(start)}`);
    const to = view.indexOf(end, from + start.length);
    assert.ok(to >= 0, `FileHistoryView is missing the end anchor ${JSON.stringify(end)} after ${JSON.stringify(start)}`);
    return view.slice(from, to);
  };
  const reads = between(
    "  let loadedBlame =",
    '  $effect(() => {\n    if (mode !== "changes"',
  );
  const ranges = between("  // Blame lines in runs", "  function colorOfCommit(");
  const search = between("  const blameHits =", "  const hits =");
  const code = ts.transpile(`
    function setup(api, blameHighlight) {
      let theme = $state("ayu/light");
      let blameCode = $state.raw();
      let blameError;
      let blameAt = $state({ path: "demo.py", rev: "HEAD" });
      let active = $state(true);
      let selected = $state(null);
      let ignoreWhitespace = $state(false);
      let find = $state("");
      let mode = $state("blame");
      const headCommit = "head";
      const BLAME = "blame", BLOCK = 64, nav = { repo: "project" }, scope = { isActive: () => active, blameRead: new ReadLane(() => api.stopReads([BLAME])) };
      const prefs = { get: (name) => name === "oxbow.blame.ignoreWhitespace" && ignoreWhitespace };
      const diffSyntaxTheme = () => theme;
      const query = { value: { matchCase: false } };
      ${reads}
      ${ranges}
      ${search}
      return {
        setTheme(value) { theme = value; },
        setPath(path) { blameAt.path = path; },
        setActive(value) { active = value; },
        setMode(value) { mode = value; },
        isBlame: () => mode === "blame",
        ignoreWhitespace() { ignoreWhitespace = true; },
        setSelected(value) { selected = value; },
        setFind(value) { find = value; },
        shown: () => blame,
        cached: () => loadedBlame,
        groups: () => groups,
        linesHere: () => linesHere,
        ageAt: (time) => ages(time),
        hits: () => blameHits,
      };
    }
  `, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
  const js = compileModule(code, { filename: "blameTheme.svelte.js" }).js.code
    .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  return Function("ReadLane", "$", "untrack", "syntaxLanguage", "reactiveSlot", "requestAnimationFrame", "cancelAnimationFrame", "occurrences",
    `${js}; return setup;`)(ReadLane, svelte, runtime.untrack, () => "python", null, () => 1, () => {}, occurrences);
}

function blameFile(path = "demo.py"): Blame {
  return {
    rev: "HEAD", path, command: "", cut: false, ignoreRevs: null,
    commits: [{ id: "a", summary: "", authorName: "", authorEmail: "", time: 100, path, boundary: false }],
    lines: [{ text: path, commit: 0 }],
  };
}
const plainSyntax = () => ({ enable() {}, dispose() {}, setTheme() {} });

test("File History applies the latest theme to a pending Blame without another Git request", async () => {
  const setup = fileHistoryBlame();
  const pending = Promise.withResolvers<Blame>();
  let gitRequests = 0;
  let readers = 0;
  const colors: string[] = [];
  let set!: (theme: string) => void;
  const close = runtime.effect_root(() => {
    set = setup(
      { blame() { gitRequests++; return pending.promise; } },
      (_source: unknown, _colored: unknown, { theme }: { theme: string }) => {
        readers++;
        colors.push(theme);
        return { enable() {}, dispose() {}, setTheme(next: string) {
          if (next !== colors.at(-1)) colors.push(next);
        } };
      },
    ).setTheme;
  });
  try {
    runtime.flush();
    set("ayu/dark");
    runtime.flush();
    assert.equal(gitRequests, 1);
    pending.resolve(blameFile());
    await pending.promise;
    runtime.flush();
    assert.deepEqual(colors, ["ayu/dark"]);
    set("ayu/light");
    runtime.flush();
    assert.deepEqual(colors, ["ayu/dark", "ayu/light"]);
    assert.equal(readers, 1);
    assert.equal(gitRequests, 1);
  } finally { close(); }
});

test("File History releases previous Blame before a different file or option loads", async () => {
  const setup = fileHistoryBlame();
  const sources = ["demo.py", "second.py", "third.py", "third.py"].map(blameFile);
  const requests = sources.map(() => Promise.withResolvers<Blame>());
  let index = 0;
  let view: ReturnType<typeof setup>;
  const close = runtime.effect_root(() => {
    view = setup({
      blame(_path: string, _rev: string, options: BlameOptions) {
        assert.equal(runtime.untrack(() => view.cached()), null, "drop the old payload before calling the API");
        assert.equal(options.ignoreWhitespace, index === 3);
        return requests[index++].promise;
      },
    }, plainSyntax);
  });
  try {
    runtime.flush();
    requests[0].resolve(sources[0]);
    await requests[0].promise;
    runtime.flush();
    assert.equal(view!.shown(), sources[0]);
    view!.setPath("second.py");
    runtime.flush();
    assert.equal(view!.shown(), null);
    view!.setPath("third.py");
    runtime.flush();
    requests[1].resolve(sources[1]);
    await requests[1].promise;
    runtime.flush();
    assert.equal(view!.shown(), null, "a superseded read stays hidden");
    assert.equal(view!.cached(), null, "a superseded read cannot populate the cache");
    requests[2].resolve(sources[2]);
    await requests[2].promise;
    runtime.flush();
    assert.equal(view!.shown(), sources[2]);
    view!.ignoreWhitespace();
    runtime.flush();
    assert.equal(view!.cached(), null);
    requests[3].resolve(sources[3]);
    await requests[3].promise;
    runtime.flush();
    assert.equal(view!.shown(), sources[3]);
  } finally { close(); }
});

test("File History reuses the same Blame cache after activation", async () => {
  const setup = fileHistoryBlame();
  const source = blameFile();
  let requests = 0;
  let stopped = 0;
  let disposed = 0;
  let view: ReturnType<typeof setup>;
  const close = runtime.effect_root(() => {
    view = setup({
      blame() {
        requests++;
        return Promise.resolve(source);
      },
      async stopReads() { stopped++; },
    }, () => ({ ...plainSyntax(), dispose() { disposed++; } }));
  });
  try {
    runtime.flush();
    await Promise.resolve();
    const cached = view!.cached();
    assert.equal(cached.data, source);
    view!.setActive(false);
    runtime.flush();
    assert.equal(disposed, 1);
    assert.equal(stopped, 0, "a completed request does not need cancellation");
    assert.equal(view!.cached(), cached);
    view!.setActive(true);
    runtime.flush();
    assert.equal(requests, 1);
    assert.equal(view!.cached(), cached);
  } finally { close(); }
});

test("File History clears a Blame whose options change on a hidden tab", async () => {
  const setup = fileHistoryBlame();
  const source = blameFile();
  const seen: BlameOptions[] = [];
  let view: ReturnType<typeof setup>;
  const close = runtime.effect_root(() => {
    view = setup({
      blame(_path: string, _rev: string, options: BlameOptions) {
        seen.push(options);
        return Promise.resolve(source);
      },
      async stopReads() {},
    }, plainSyntax);
  });
  try {
    runtime.flush();
    await Promise.resolve();
    assert.equal(view!.cached().data, source);
    view!.setActive(false);
    runtime.flush();
    view!.ignoreWhitespace();
    runtime.flush();
    assert.equal(seen.length, 1, "an inactive tab does not request Blame");
    assert.equal(view!.cached(), null, "an inactive tab drops the payload as soon as its key changes");
    view!.setActive(true);
    runtime.flush();
    assert.deepEqual(seen, [
      { ignoreWhitespace: false, ignoreRevs: false },
      { ignoreWhitespace: true, ignoreRevs: false },
    ]);
  } finally { close(); }
});

test("Changes mode releases Blame after the pane stops reading it", async () => {
  const signals: { v: unknown }[] = [];
  const setup = fileHistoryBlame({ ...runtime, derived(read) {
    const signal = runtime.derived(read);
    signals.push(signal);
    return signal;
  } });
  const source = blameFile();
  let view: ReturnType<typeof setup>;
  const close = runtime.effect_root(() => {
    view = setup({ blame: () => Promise.resolve(source), async stopReads() {} }, plainSyntax);
    runtime.render_effect(() => { if (view.isBlame()) view.shown(); });
  });
  try {
    runtime.flush();
    await Promise.resolve();
    runtime.flush();
    assert.equal(view!.cached().data, source);
    view!.setMode("changes");
    runtime.flush();
    assert.equal(view!.cached(), null);
    assert(!signals.some((signal) => signal.v === source), "a derived signal still owns the old payload");
  } finally { close(); }
});

test("File History rejects a superseded Blame before the load effect reruns", async () => {
  const setup = fileHistoryBlame();
  const pending = Promise.withResolvers<Blame>();
  const next = Promise.withResolvers<Blame>();
  let requests = 0;
  const shown: string[] = [];
  let view: ReturnType<typeof setup>;
  const close = runtime.effect_root(() => {
    view = setup({ blame: () => (requests++ === 0 ? pending.promise : next.promise) }, (source: Blame) => {
      shown.push(source.path);
      return plainSyntax();
    });
  });
  try {
    runtime.flush();
    pending.resolve(blameFile());
    view!.setPath("second.py");
    await pending.promise;
    runtime.flush();
    next.resolve(blameFile("second.py"));
    await next.promise;
    assert.deepEqual(shown, ["second.py"]);
  } finally { close(); }
});

test("File History counts lines across nonadjacent runs without scanning on selection", async () => {
  const setup = fileHistoryBlame();
  const source = blameFile();
  source.commits.push({ ...source.commits[0], id: "b" }, { ...source.commits[0], id: "c" });
  let indexed = 0;
  const hits = new Map([[0, "hit"], [2, "hit hit"], [66, "hit"], [68, "HIT"], [69, "hit"]]);
  source.lines = Array.from({ length: 70 }, (_, i) => ({
    text: hits.get(i) ?? "",
    get commit() { indexed++; return i < 2 || i === 68 ? 0 : i < 68 ? 1 : 2; },
  }));
  let view: ReturnType<typeof setup>;
  const close = runtime.effect_root(() => {
    view = setup({ blame: () => Promise.resolve(source) }, plainSyntax);
  });
  try {
    runtime.flush();
    await Promise.resolve();
    view!.setSelected("a");
    assert.equal(view!.linesHere(), 3);
    const reads = indexed;
    view!.setSelected("b");
    assert.equal(view!.linesHere(), 66);
    view!.setSelected("outside");
    assert.equal(view!.linesHere(), 0);
    assert.equal(indexed, reads);
    assert.deepEqual(view!.groups(), [
      { runs: [{ commit: 0, from: 1, count: 2 }], lines: 2, long: false },
      { runs: [{ commit: 1, from: 3, count: 66 }], lines: 66, long: true },
      { runs: [{ commit: 0, from: 69, count: 1 }, { commit: 2, from: 70, count: 1 }], lines: 2, long: false },
    ]);
    view!.setFind("hit");
    assert.deepEqual(view!.hits(), [
      { key: "1", count: 1 },
      { key: "3:0", count: 2 },
      { key: "3:64", count: 1 },
      { key: "69", count: 2 },
    ]);
  } finally { close(); }
});

test("File History computes the age range for a large Blame", async () => {
  const setup = fileHistoryBlame();
  const source = blameFile();
  const [first] = source.commits;
  source.commits = Array(150_000).fill(first);
  source.commits[15_000] = { ...first, time: 200 };
  source.commits[130_000] = { ...first, time: 50 };
  let view: ReturnType<typeof setup>;
  const close = runtime.effect_root(() => {
    view = setup({ blame: () => Promise.resolve(source) }, plainSyntax);
  });
  try {
    runtime.flush();
    await Promise.resolve();
    assert.equal(view!.ageAt(50), 0.2);
    assert.equal(view!.ageAt(200), 1);
  } finally { close(); }
});

test("a returning File History waits for the previous Blame stop", async () => {
  const setup = fileHistoryBlame();
  const first = Promise.withResolvers<Blame>();
  const stop = Promise.withResolvers<void>();
  const calls: string[] = [];
  let view: ReturnType<typeof setup>;
  const close = runtime.effect_root(() => {
    view = setup({
      blame() {
        calls.push("start");
        return calls.length === 1 ? first.promise : Promise.resolve(blameFile());
      },
      stopReads() { calls.push("stop"); return stop.promise; },
    }, plainSyntax);
  });
  try {
    runtime.flush();
    view!.setActive(false);
    runtime.flush();
    await Promise.resolve();
    view!.setActive(true);
    runtime.flush();
    assert.deepEqual(calls, ["start", "stop"]);
    first.reject("stopped");
    stop.resolve();
    await new Promise(resolve => setImmediate(resolve));
    runtime.flush();
    assert.deepEqual(calls, ["start", "stop", "start"]);
    assert.equal(view!.shown().path, "demo.py");
  } finally { close(); }
});
