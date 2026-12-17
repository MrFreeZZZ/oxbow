import assert from "node:assert/strict";
import { test } from "node:test";
import initial from "../src/lib/diffSyntaxColors.json" with { type: "json" };
import { createSyntaxPalette, registerSyntaxColors, syntaxPalette } from "../src/lib/syntaxPalette.ts";
import { syntaxClass, themeInk } from "../src/lib/syntaxPaint.ts";
import { codeAt, codeRun, packDiffRanges } from "../src/lib/diffSyntax.ts";
import { syntaxViewport, readSyntaxLines, type SyntaxLineRanges } from "../src/lib/syntaxViewport.ts";
import { blameHighlight } from "../src/lib/blameHighlight.ts";

const blameSource = {
  rev: "HEAD", path: "a.ts", command: "", cut: false, commits: [], ignoreRevs: null,
  lines: [{ text: "let", commit: 0 }],
};

test("HEX normalization reuses indices and rejects non-colors atomically", () => {
  const palette = createSyntaxPalette(initial.length + 2);
  assert.deepEqual(palette.register(["#000", "#000F", "#000000FF", "#1234ab", "#1234ABff", "#1234"]),
    [0, 0, 0, initial.length, initial.length, initial.length + 1]);
  assert.equal(palette.colors.at(-1), "#11223344");
  assert.throws(() => palette.register(["#222", "red;background:url(x)"]));
  assert.throws(() => palette.register(["#123405", "#123406", "#123407"]));
  assert.equal(palette.generation, 0);
  assert.equal(palette.colors.at(-1), "#11223344");
  assert.equal(palette.register(["#123408"])[0], initial.length);
  assert.equal(palette.generation, 1);
  assert.equal(palette.colors.at(-1), "#123408");
});

test("TextMate foreground IDs fit nine bits per theme independently of the window dictionary", () => {
  const palette = createSyntaxPalette();
  const settings = Array.from({ length: 509 }, (_, index) => ({
    scope: "scope" + index, settings: { foreground: "#31" + index.toString(16).padStart(4, "0") },
  }));
  const syntax = { fg: "#000", bg: "#FFF", brackets: ["#654321"], settings };
  assert.ok(palette.prepare({ key: "user/p/soft/r1/dark", syntax }));
  const before = palette.colors.slice();
  settings.push({ scope: "comment", settings: { foreground: "#1234AB" } });
  assert.throws(() => palette.prepare({ key: "user/p/soft/r2/dark", syntax }), /511/);
  assert.deepEqual(palette.colors, before);
});

test("recycling indices clears CSS, diff, snapshots, blame and one-shot reads", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rules: string[] = [];
  let removed = 0;
  Object.assign(globalThis, { document: {
    createElement: () => ({ dataset: {}, sheet: {
      ownerNode: { remove() { removed++; rules.length = 0; } },
      cssRules: rules, insertRule: (rule: string) => rules.push(rule),
    } }),
    head: { append() {} },
  } });
  t.after(() => Reflect.deleteProperty(globalThis, "document"));
  const [index] = registerSyntaxColors(["#1234ab"]);
  const style = (index + 1) * 16 + 3;
  const before = syntaxClass({ style });
  assert.match(before!, /diff-font-italic diff-font-bold/);
  assert.match(rules[0], /#1234AB/);
  const ranges = Uint32Array.of(0, 3, style);
  const run = codeRun({ start: 1, text: "let" })!;
  run.blocks[0].value = packDiffRanges(ranges);
  const read: NonNullable<NonNullable<Parameters<typeof syntaxViewport>[3]>["read"]> = async (_path, _text, accept) => {
    accept({ id: 1, block: 0, ranges });
    return true;
  };
  let line!: SyntaxLineRanges;
  await readSyntaxLines("a.ts", ["let"], new AbortController().signal, 750, (_, value) => { line = value; }, read);
  const reader = syntaxViewport("a.ts", { lines: 1, prefix: () => "let" }, () => {}, { read });
  const blame = blameHighlight(blameSource, () => {}, { read });
  t.after(() => { reader.dispose(); blame.dispose(); });
  reader.show([0]);
  blame.draw(1, 1)();
  blame.enable();
  t.mock.timers.tick(0);
  await Promise.resolve();
  const snapshot = reader.snapshot()!;
  const shown = () => [codeAt([run], 1, "let"), line(0), blame.ranges(1, 3)];
  assert.ok(shown().every(rows => rows[0]?.style === style));
  assert.equal(snapshot(0), ranges);
  assert.ok(reader.checkpoint(1));

  registerSyntaxColors(Array.from({ length: 65_536 - syntaxPalette.colors.length }, (_, i) => "#31" + i.toString(16).padStart(4, "0") + "03"));
  assert.equal(syntaxPalette.colors.length, 65_536);
  assert.equal(themeInk(style), "#1234AB");
  assert.equal(registerSyntaxColors(["#ABC123"])[0], index);
  assert.equal(removed, 1);
  assert.deepEqual(rules, []);
  assert.deepEqual(shown(), [[], [], []]);
  assert.equal(reader.ranges(0), undefined);
  assert.equal(snapshot(0), undefined);
  assert.equal(reader.checkpoint(1), undefined);
  assert.notEqual(syntaxClass({ style }), before);
  assert.match(rules[0], /#ABC123/);
});

test("same-look revisions replace blame and conflict tokens on arrival, opposite looks clear them", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const read: NonNullable<NonNullable<Parameters<typeof syntaxViewport>[3]>["read"]> = async (_path, _text, accept, { theme }) => {
    const style = theme === "user/p/soft/r1/dark" ? 16 : 32;
    accept({ id: 1, block: 0, ranges: Uint32Array.of(0, 3, style) });
    return true;
  };
  const options = { read, theme: "user/p/soft/r1/dark" };
  const reader = syntaxViewport("a.ts", { lines: 1, prefix: () => "let" }, () => {}, options);
  const blame = blameHighlight(blameSource, () => {}, options);
  t.after(() => { reader.dispose(); blame.dispose(); });
  reader.show([0]);
  blame.draw(1, 1)();
  blame.enable();
  const shown = () => [reader.ranges(0)?.[2], blame.ranges(1, 3)[0]?.style];
  t.mock.timers.tick(0);
  await Promise.resolve();
  assert.deepEqual(shown(), [16, 16]);
  for (const view of [reader, blame]) view.setTheme("user/p/soft/r2/dark");
  assert.deepEqual(shown(), [16, 16]);
  t.mock.timers.tick(0);
  await Promise.resolve();
  assert.deepEqual(shown(), [32, 32]);
  for (const view of [reader, blame]) view.setTheme("github/light");
  assert.deepEqual(shown(), [undefined, undefined]);
});
