import assert from "node:assert/strict";
import { test } from "node:test";
import { blameHighlight } from "../src/lib/blameHighlight.ts";
import { EMPTY_RANGES, MAX_CODE_LINES, SYNTAX_BLOCK_LINES, syntaxRoles } from "../src/lib/browseCodeSyntax.ts";
import type { codeSyntaxWorker } from "../src/lib/codeSyntaxWorker.ts";
import type { Blame } from "../src/lib/types.ts";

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
