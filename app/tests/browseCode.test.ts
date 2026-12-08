import assert from "node:assert/strict";
import { test } from "node:test";
import { linesOf } from "../src/lib/browseTree.ts";
import { SYNTAX_BLOCK_LINES, syntaxRanges, syntaxRoles, type SyntaxBlock, type SyntaxCheckpoint, type SyntaxMessage, type SyntaxRequest } from "../src/lib/browseCodeSyntax.ts";
import { codeAt, codeRun } from "../src/lib/diffSyntax.ts";
import { createSyntaxWorker } from "../src/lib/codeSyntaxWorker.ts";
import { diffPreviewRanges, previewAbove, previewBelow, previewChange } from "../src/lib/diffPreviewSample.ts";

test("the shared Shiki worker keeps document context and replaces obsolete requests", { timeout: 5000 }, async () => {
  const blocks = new Map<number, SyntaxBlock[]>();
  const done = new Map<number, () => void>();
  let onBlock: ((block: SyntaxBlock) => void) | undefined;
  let idleId = 0;
  let turns = 0;
  const idleTasks = new Map<number, () => void>();
  const worker = {
    setTimeout(callback: () => void, delay: number) {
      assert.equal(delay, 20_000);
      idleTasks.set(++idleId, callback);
      return idleId;
    },
    clearTimeout(id: number) { idleTasks.delete(id); },
    MessageChannel: class {
      port1: { onmessage?: () => void } = {};
      port2 = { postMessage: () => { turns++; queueMicrotask(() => this.port1.onmessage?.()); } };
    },
    onmessage: (_event: { data: SyntaxRequest }) => {},
    postMessage: (result: SyntaxMessage) => {
      if ("done" in result) done.get(result.id)?.();
      else {
        blocks.get(result.id)?.push(result);
        onBlock?.(result);
      }
    },
  };
  const global = Object.assign(globalThis, { self: worker });
  const start = (id: number, path: string, text: string, maxLine?: number, fromBlock?: number, resume?: number, inherit?: SyntaxCheckpoint) => {
    const received: SyntaxBlock[] = [];
    blocks.set(id, received);
    const complete = new Promise<void>((resolve) => done.set(id, resolve));
    worker.onmessage({ data: { id, path, text, maxLine, fromBlock, resume, inherit } });
    return { received, complete };
  };

  try {
    await import("../src/lib/browseCode.worker.ts");
    const first = ["/*", ...Array<string>(SYNTAX_BLOCK_LINES - 1).fill("a comment")].join("\n");
    const lastLine = "\tstill a comment 😀";
    const code = 'export const greeting = "after 🐱";';
    const lines = linesOf(`${first}\r\n${lastLine}\r\n*/\r\n${code}\r\n`);
    const browse = start(1, "example.ts", lines.join("\n"));
    await browse.complete;
    const run = codeRun({ start: 1, text: lines.join("\n") })!;
    for (const { block, ranges } of browse.received) run.blocks[block].value = ranges;
    const comment = syntaxRoles.indexOf("com");
    assert.deepEqual([...run.blocks[1].value!.slice(0, 3)], [first.length + 1, first.length + 1 + lastLine.length, comment]);
    assert.deepEqual(codeAt([run], SYNTAX_BLOCK_LINES + 1, lastLine), [{ from: 0, to: lastLine.length, role: "com" }]);

    const rendered = codeAt([run], SYNTAX_BLOCK_LINES + 3, code);
    assert.deepEqual(rendered.filter(({ role }) => role === "str").map(({ from, to }) => code.slice(from, to)), ['"after 🐱"']);

    const obsolete = start(2, "example.ts", lines.join("\n"));
    const replacement = start(3, "renamed.rs", "let n = 2;");
    await replacement.complete;
    assert.deepEqual(obsolete.received, []);
    assert.deepEqual(Array.from(replacement.received[0].ranges.slice(0, 3)), [0, 3, syntaxRoles.indexOf("kw")]);

    const cancellation = new Promise<void>((resolve) => done.set(21, resolve));
    onBlock = ({ id }) => { if (id === 20) worker.onmessage({ data: { id: 21, cancel: true } }); };
    const cancelled = start(20, "example.ts", lines.join("\n"));
    await cancellation;
    onBlock = undefined;

    const again = start(4, "example.ts", lines.join("\n"));
    await again.complete;
    assert.deepEqual(cancelled.received.map(({ block }) => block), [0]);
    assert.deepEqual(again.received.map(({ ranges }) => ranges), browse.received.map(({ ranges }) => ranges));
    const prefix = start(5, "example.ts", lines.join("\n"), SYNTAX_BLOCK_LINES, 0, 100);
    await prefix.complete;
    assert.equal(prefix.received.length, 1);
    const expanded = start(6, "example.ts", lines.join("\n"), SYNTAX_BLOCK_LINES + 1, 1);
    await expanded.complete;
    assert.deepEqual(expanded.received.map(({ ranges }) => [...ranges]), [
      [first.length + 1, first.length + 1 + lastLine.length, comment],
    ]);
    const beforeResume = turns;
    const resumed = start(10, "example.ts", lines.join("\n"), SYNTAX_BLOCK_LINES + 1, 1, 100);
    await resumed.complete;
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
    const beforeIdle = turns;
    assert.equal(idleTasks.size, 1);
    idleTasks.get(idleId)!();
    const afterIdle = start(18, "example.ts", lines.join("\n"), SYNTAX_BLOCK_LINES + 1, 1, 100);
    await afterIdle.complete;
    assert.deepEqual(afterIdle.received.map(({ ranges }) => [...ranges]), [[first.length + 1, first.length + 1 + lastLine.length, comment]]);
    assert.equal(turns, beforeIdle + 1);
    const plainBlock = start(11, "example.ts", " ".repeat(2000));
    await plainBlock.complete;
    assert.deepEqual([...plainBlock.received[0].ranges], []);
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

test("the worker client stays warm while idle and recovers after a timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const workers: FakeWorker[] = [];
  class FakeWorker {
    onmessage: ((event: { data: SyntaxMessage }) => void) | null = null;
    onerror: (() => void) | null = null;
    sent: SyntaxRequest[] = [];
    stopped = false;
    constructor() { workers.push(this); }
    postMessage(data: SyntaxRequest) { this.sent.push(data); }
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
  t.mock.timers.tick(45);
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
});
