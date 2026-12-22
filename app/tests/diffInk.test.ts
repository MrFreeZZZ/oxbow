import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { themedSyntaxStyle } from "../src/lib/browseCodeSyntax.ts";
import { markWhitespace } from "../src/lib/textFilters.ts";
import { syntaxClass, tokenClass } from "../src/lib/syntaxPaint.ts";
import { resolveCodeTheme, themeVariables } from "../src/lib/themes.ts";

const source = (name: string) => readFileSync(new URL("../src/" + name, import.meta.url), "utf8");

test("syntax spans share one lazy rule per color across views and theme changes", (t) => {
  const rules: string[] = [];
  let sheets = 0;
  t.after(() => Reflect.deleteProperty(globalThis, "document"));
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    createElement() {
      return { dataset: {}, sheet: { cssRules: rules, insertRule: (rule: string) => rules.push(rule) } };
    },
    head: { append() { sheets++; } },
  } });
  assert.equal(syntaxClass({}), undefined);
  assert.equal(syntaxClass({ style: 0 }), undefined);
  assert.equal(syntaxClass({ role: "kw" }), "syntax-token syn-kw");
  assert.equal(sheets, 0);
  const old = syntaxClass({ style: themedSyntaxStyle });
  assert.equal(syntaxClass({ style: themedSyntaxStyle | 15 })?.split(" ").slice(0, 2).join(" "), old);
  assert.equal(sheets, 1);
  assert.equal(rules.length, 1);
  for (const id of ["ayu", "vscode-2026", "atom-one"]) {
    themeVariables(resolveCodeTheme(`${id}/light`, "light"));
    assert.equal(syntaxClass({ style: themedSyntaxStyle }), old);
  }
  assert.equal(rules.length, 1);
  syntaxClass({ style: 2 * themedSyntaxStyle });
  assert.equal(sheets, 1);
  assert.equal(rules.length, 2);
});

test("plain changed text inherits row ink while Find still gets a span", () => {
  const diff = source("lib/DiffView.svelte");
  assert.match(diff, /\{#if color \|\| piece\.found\}<span/);
  assert.match(diff, /data-hit=\{counted \? piece\.hit : undefined\}/);
  assert.doesNotMatch(diff, /piece\.changed/);
  for (const view of ["DiffView", "DiffPreview", "InterDiff", "FileHistoryView", "ConflictCode"]) {
    const component = source(`lib/${view}.svelte`);
    assert.match(component, /syntaxClass\(piece\)/);
    assert.doesNotMatch(component, /style:color=\{themeInk|inkTable/);
  }
  assert.match(source("lib/SplitSheet.svelte"), /<DiffView\b[^\n]*\bsolid\b/, "Split Commit uses the solid surface");
});

test("static CSS applies word layers and faded ink without dimming row background", () => {
  const css = source("app.css");
  for (const [kind, varName] of [["added", "add"], ["removed", "del"]]) {
    const block = css.split(`.diff-row-${kind}-whole:not(.lit) {`)[1]?.split("}")[0];
    assert.ok(block?.includes(`linear-gradient(var(--diff-${varName}-word), var(--diff-${varName}-word))`));
    assert.ok(block.includes("--diff-found-bg: transparent"));
  }
  assert.match(css, /\.diff-row\.faded \{\s*--line-ink: color-mix\(in srgb, var\(--code-fg\) 70%, transparent\);/);
  assert.match(css, /\.diff-row\.faded \.syntax-token \{\s*color: color-mix\(in srgb, var\(--syntax-color\) 70%, transparent\);/);
});

test("Repository Files fallback comments use the themed syntax class", () => {
  assert.match(source("lib/RepoFileEditor.svelte"), /piece\.comment && this\.fallback \? syntaxClass\(\{ role: "com" \}\)/);
  assert.equal(syntaxClass({ role: "com" }), "syntax-token syn-com");
  assert.match(source("app.css"), /\.syn-com \{ --syntax-color: var\(--theme-com\)/);
});

test("Repository Files notes use the secondary text color", () => {
  assert.match(source("lib/RepoFileEditor.svelte"), /\.note \{[^}]*color: var\(--text2\);/);
});

test("invisible marks have a budget for the entire line, including syntax and search fragments", () => {
  assert.equal(markWhitespace("a b\tc"), true);
  assert.equal(markWhitespace("x".repeat(4095) + " "), true);
  assert.equal(markWhitespace("x".repeat(4096) + " "), false);
  assert.equal(markWhitespace("a\t".repeat(257)), false);
  assert.equal(markWhitespace("a\t".repeat(500_000)), false);
  const view = source("lib/DiffView.svelte");
  assert.match(view, /invisible && markWhitespace\(text\)/);
  assert.match(view, /codePieces\(run.parts, counted, mark\)/);
  assert.match(view, /codePieces\(parts, counted, mark\)/);
  assert.match(view, /inkText\(shownText, mark\)/);
});

test("highlighted search tokens preserve syntax and count only one side", () => {
  const keyword = syntaxClass({ role: "kw" });
  assert.equal(tokenClass(keyword, false), keyword);
  assert.equal(tokenClass(keyword, true), "syntax-token syn-kw found");
  assert.equal(tokenClass(keyword, true, false), "syntax-token syn-kw twin");
  assert.equal(tokenClass(undefined, true), "found");
  assert.equal(tokenClass(undefined, true, false), "twin");
});
