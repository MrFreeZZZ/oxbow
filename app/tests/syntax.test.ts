import { syntaxLanguage } from "../src/lib/browseCodeSyntax.ts";
import assert from "node:assert/strict";
import test from "node:test";

test("Shiki maps extensions and conventional filenames to grammars", () => {
  assert.equal(syntaxLanguage("notes.txt"), undefined);
  assert.equal(syntaxLanguage("src/lib.rs"), "rust");
  assert.equal(syntaxLanguage("Dockerfile"), "dockerfile");
  assert.equal(syntaxLanguage("constructor"), undefined);
});
