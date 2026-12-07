import assert from "node:assert/strict";
import { test } from "node:test";
import { linesOf } from "../src/lib/browseTree.ts";
import { SYNTAX_BLOCK_LINES, syntaxRoles, type SyntaxBlock, type SyntaxMessage, type SyntaxRequest } from "../src/lib/browseCodeSyntax.ts";
import { codeAt, codeRun } from "../src/lib/diffSyntax.ts";
import { createSyntaxWorker } from "../src/lib/codeSyntaxWorker.ts";

test("the shared Shiki worker keeps document context and replaces obsolete requests", { timeout: 5000 }, async () => {
  const blocks = new Map<number, SyntaxBlock[]>();
  const done = new Map<number, () => void>();
  const worker = {
    onmessage: (_event: { data: SyntaxRequest }) => {},
    postMessage: (result: SyntaxMessage) => {
      if ("done" in result) done.get(result.id)?.();
      else blocks.get(result.id)?.push(result);
    },
  };
  const global = Object.assign(globalThis, { self: worker });
  const start = (id: number, path: string, text: string, maxLine?: number, fromBlock?: number, resume?: number) => {
    const received: SyntaxBlock[] = [];
    blocks.set(id, received);
    const complete = new Promise<void>((resolve) => done.set(id, resolve));
    worker.onmessage({ data: { id, path, text, maxLine, fromBlock, resume } });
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

    const again = start(4, "example.ts", lines.join("\n"));
    await again.complete;
    assert.deepEqual(again.received.map(({ ranges }) => ranges), browse.received.map(({ ranges }) => ranges));
    const prefix = start(5, "example.ts", lines.join("\n"), SYNTAX_BLOCK_LINES, 0, 100);
    await prefix.complete;
    assert.equal(prefix.received.length, 1);
    const expanded = start(6, "example.ts", lines.join("\n"), SYNTAX_BLOCK_LINES + 1, 1);
    await expanded.complete;
    assert.deepEqual(expanded.received.map(({ ranges }) => [...ranges]), [
      [], [first.length + 1, first.length + 1 + lastLine.length, comment],
    ]);
    const resumed = start(10, "example.ts", lines.join("\n"), SYNTAX_BLOCK_LINES + 1, 1, 100);
    await resumed.complete;
    assert.deepEqual(resumed.received.map(({ block, ranges }) => [block, [...ranges]]), [
      [1, [first.length + 1, first.length + 1 + lastLine.length, comment]],
    ]);
    const plainBlock = start(11, "example.ts", " ".repeat(2000));
    await plainBlock.complete;
    assert.deepEqual([...plainBlock.received[0].ranges], []);
    for (const [id, path] of [[12, "empty.ts"], [13, "unknown.data"]] as const) {
      const empty = start(id, path, "");
      await empty.complete;
      assert.deepEqual(empty.received, []);
    }
  } finally {
    Reflect.deleteProperty(global, "self");
  }
});

test("the worker client shares a worker, distinguishes deadlines and unloads while idle", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const workers: FakeWorker[] = [];
  class FakeWorker {
    onmessage: ((event: { data: SyntaxMessage }) => void) | null = null;
    sent: SyntaxRequest[] = [];
    stopped = false;
    constructor() { workers.push(this); }
    postMessage(data: SyntaxRequest) { this.sent.push(data); }
    terminate() { this.stopped = true; }
  }
  t.after(() => { Reflect.deleteProperty(globalThis, "Worker"); });
  Object.assign(globalThis, { Worker: FakeWorker });
  const syntax = createSyntaxWorker(15, 50);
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
  queued({ data: { id: worker.sent[0].id, block: 0, ranges: Uint32Array.of(0, 3, 0) } });
  assert.deepEqual(blocks, []);
  t.mock.timers.tick(5);
  assert.equal(await soft, false);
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
  t.mock.timers.tick(15);
  assert.equal(next.stopped, true);
});
