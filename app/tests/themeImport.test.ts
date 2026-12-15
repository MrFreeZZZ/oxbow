import assert from "node:assert/strict";
import { test } from "node:test";
import expected from "./fixtures/themes/expected.json" with { type: "json" };
import { prepareImportedTheme } from "../src/lib/themeImport.ts";
import { themeVariables } from "../src/lib/themes.ts";

test("imported light variant preserves inherited TextMate rules, brackets and Diff layers", () => {
  const candidate = {
    key: "candidate1", source: "file", name: "Paper", displayName: "Paper", warnings: [],
    variants: [{ variantId: "paper", name: "Paper", highContrast: false, look: "light", inferred: false }],
  } as const;
  const { theme, syntax, key } = prepareImportedTheme(candidate, "paper", expected);
  assert.equal(key, "user/candidate1/paper/candidate1/light");
  assert.deepEqual(syntax, { ...expected.syntax, bg: "#FFFFFF" });
  const vars = themeVariables(theme);
  assert.equal(vars["--theme-kw"], "#1234AB");
  assert.equal(vars["--theme-fg"], "#222222");
  assert.equal(vars["--diff-add"], "rgba(0, 255, 0, 0.27)");
  assert.equal(vars["--diff-del-word"], "rgba(187, 34, 51, 0.27)");
  assert.throws(() => prepareImportedTheme(candidate, "other", expected));
});
