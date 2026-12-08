import assert from "node:assert/strict";
import { test } from "node:test";
import { shellSyntaxPath, syntaxLanguage, SYNTAX_BLOCK_LINES, type SyntaxBlock } from "../src/lib/browseCodeSyntax.ts";
import { indexedSyntaxText, indexedSyntaxLines, lineSyntaxRanges, syntaxViewport } from "../src/lib/syntaxViewport.ts";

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
  job.accept(block(target - 1));
  job.finish(false);
  const resumed = await call(1);
  assert.equal(resumed.options.resume, job.options.resume);
  resumed.accept(block(target));
  resumed.finish(true);
  assert.ok(first.ranges(target));

  first.show([target + 1]);
  const stale = await call(2);
  const inherit = first.checkpoint(target);
  first.dispose();
  stale.accept(block(target + 1));
  assert.equal(first.ranges(target + 1), undefined);
  assert.ok(stale.options.signal.aborted);
  stale.finish(false);

  const edited = syntaxViewport("file.ts", source, () => {}, { read, inherit });
  edited.show([target]);
  const current = await call(3);
  assert.notEqual(current.options.resume, job.options.resume);
  assert.deepEqual(current.options.inherit, { id: job.options.resume, through: target });
  current.accept(block(target));
  current.finish(true);
  edited.dispose();
  assert.equal(edited.ranges(target), undefined);
});

test("scrolling through distant blocks evicts the old token buffers", async () => {
  let loaded = () => {};
  const view = syntaxViewport("file.ts", { lines: 50_000, prefix: String }, () => loaded(), {
    read: (_path, _text, accept, options) => {
      accept({ id: 0, block: options.fromBlock!, ranges: Uint32Array.of(0, 4, 0) });
      return Promise.resolve(true);
    },
  });
  for (let block = 0; block < 40; block++) {
    await new Promise<void>((ready) => {
      loaded = ready;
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
