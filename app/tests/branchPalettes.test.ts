import assert from "node:assert/strict";
import test from "node:test";
import { branchPaletteById, branchVariables } from "../src/lib/branchPalettes.ts";

test("clean status backs a light branch color without overriding Oxbow's palette", () => {
  const vars = branchVariables(branchPaletteById("oxbow"), "light", "#8a8f98");
  assert.equal(vars["--lane-2"], null);
  assert.equal(vars["--history-clean-bg-2"], "#202124");
  assert.equal(vars["--history-clean-bg-11"], "#202124");
});

test("clean status only needs a solid surface over a photo when its graph color already has contrast", () => {
  const vars = branchVariables(branchPaletteById("mineral"), "light", "#8a8f98");
  assert.equal(vars["--lane-0"], "#286499");
  assert.equal(vars["--history-clean-bg-0"], "transparent");
  assert.equal(vars["--history-clean-solid-0"], "#ffffff");
});

test("clean status can fall back to black where white and graphite both lack contrast", () => {
  const vars = branchVariables(branchPaletteById("oxbow"), "dark", "#9ea3ab");
  assert.equal(vars["--history-clean-bg-4"], "#000000");
  assert.equal(vars["--history-clean-bg-11"], "transparent");
});
