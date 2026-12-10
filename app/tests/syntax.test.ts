import { syntaxLanguage } from "../src/lib/browseCodeSyntax.ts";
import { countOccurrences, occurrences } from "../src/lib/syntax.ts";
import assert from "node:assert/strict";
import test from "node:test";

test("Shiki maps extensions and conventional filenames to grammars", () => {
  assert.equal(syntaxLanguage("notes.txt"), undefined);
  assert.equal(syntaxLanguage("src/lib.rs"), "rust");
  assert.equal(syntaxLanguage("Dockerfile"), "dockerfile");
  assert.equal(syntaxLanguage("constructor"), undefined);
});

test("Find counts the same non-overlapping matches it paints on real lines", () => {
  for (const [text, find, matchCase] of [
    ["", " ", true], [" ", " ", true], ["aaaaa", "aa", true],
    ["aB Ab ab", "Ab", false], ["aB Ab ab", "Ab", true], ["ab", "", false],
  ] as const) {
    assert.equal(countOccurrences(text, matchCase ? find : find.toLowerCase(), matchCase), occurrences(text, find, matchCase).length);
  }
});
