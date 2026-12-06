import assert from "node:assert/strict";
import test from "node:test";
import { branchPaletteById, branchVariables } from "../src/lib/branchPalettes.ts";

const luminance = (hex: string) => [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
  .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
const ratio = (a: string, b: string) => {
  const [ink, paper] = [luminance(a), luminance(b)];
  return (Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05);
};

test("only branch colors with low contrast change on an opaque graph", () => {
  const signal = branchVariables(branchPaletteById("signal"), "light", "#8a8f98");
  const trunk = signal["--lane-0"];
  assert.ok(trunk && ratio(trunk, "#f3f6f7") >= 4.5);
  assert.equal(signal["--lane-1"], "#8552C2");
  assert.equal(signal["--plate-0"], "#0F6C7B");
  const oxbow = branchVariables(branchPaletteById("oxbow"), "light", "#8a8f98");
  assert.equal(oxbow["--lane-0"], null);
  assert.ok(oxbow["--lane-2"] && ratio(oxbow["--lane-2"], "#f7f6f2") >= 4.5);
  assert.ok(oxbow["--lane-11"] && ratio(oxbow["--lane-11"], "#f7f6f2") >= 4.5);
});

test("photo intensity adjusts the shared marker color against the least contrasting photo", () => {
  const palette = branchPaletteById("mineral");
  const light = branchVariables(palette, "light", "#8a8f98", { opacity: 0.35, windowColor: "#ffffff", brightness: 1 });
  const minified = branchVariables(palette, "light", "#8a8f98", { opacity: 0.35, windowColor: "#fff", brightness: 1 });
  const dark = branchVariables(palette, "dark", "#9ea3ab", { opacity: 0.5, windowColor: "#1e1e21", brightness: 0.55 });
  assert.deepEqual(minified, light);
  assert.ok(light["--lane-0"] && ratio(light["--lane-0"], "#a5a5a5") >= 4.5);
  assert.ok(dark["--lane-5"] && ratio(dark["--lane-5"], "#565657") >= 4.5);
  assert.equal(branchVariables(palette, "light", "#8a8f98")["--lane-0"], "#286499");
  assert.equal(branchVariables(palette, "dark", "#9ea3ab")["--lane-11"], null);
});
