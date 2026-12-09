import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { BRANCH_PALETTES, branchBackdrop, branchPaletteById, branchVariables } from "../src/lib/branchPalettes.ts";
import { CODE_THEMES, themeVariables } from "../src/lib/themes.ts";

const luminance = (hex: string) => [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
  .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
const ratio = (a: string, b: string) => {
  const [ink, paper] = [luminance(a), luminance(b)];
  return (Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05);
};
const mix = (base: string, tint: string, opacity: number) => "#" + [1, 3, 5].map(i => {
  const channel = Math.round(Number.parseInt(base.slice(i, i + 2), 16) * (1 - opacity)
    + Number.parseInt(tint.slice(i, i + 2), 16) * opacity);
  return channel.toString(16).padStart(2, "0");
}).join("");

test("branch contrast uses the same surface and tints as the window CSS", () => {
  const css = fs.readFileSync(new URL("../src/app.css", import.meta.url), "utf8");
  const light = css.match(/:root\s*\{([^}]+)/)![1];
  const dark = css.match(/:root\[data-theme="dark"\]\s*\{([^}]+)/)![1];
  const darkPhoto = css.match(/:root\[data-theme="dark"\]\[data-background="on"\][^\{]*\{([^}]+)/)![1];
  const token = (body: string, name: string) => body.match(new RegExp(`--${name}:\\s*([^;]+);`))![1];
  for (const [look, root, photo] of [["light", light, light], ["dark", dark, darkPhoto]] as const) {
    assert.deepEqual(branchBackdrop[look], {
      detached: token(root, "lane-11-base"),
      windowColor: token(root, "window-base"),
      brightness: Number(token(root, "window-background-brightness")),
      labelTint: parseFloat(token(root, "tint-label")) / 100,
      photoLabelTint: parseFloat(token(photo, "tint-label")) / 100,
      selectionTint: parseFloat(token(root, "tint-head")) / 100,
    });
  }
});

test("Winter keeps its saved ID as Oxbow and removed palettes fall back to Mineral", () => {
  const renamed = branchPaletteById("winter");
  assert.equal(renamed.id, "winter");
  assert.equal(renamed.name, "Oxbow");
  assert.equal(renamed.light.lines[0], "#18315E");
  const mineral = branchPaletteById("mineral");
  assert.equal(branchPaletteById("oxbow"), mineral);
  assert.equal(branchPaletteById("missing-palette"), mineral);
});

test("Mineral generates the approved light and dark graph colors from its trunk", () => {
  const mineral = branchPaletteById("mineral");
  const light = branchVariables(mineral, "light", "#8a8f98");
  const dark = branchVariables(mineral, "dark", "#9ea3ab");
  assert.equal(light["--graph-bg"], "#F2F6F9");
  assert.equal(dark["--graph-bg"], "#1F2731");
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => light[`--lane-${i}`]),
    ["#286499", "#715995", "#207A73", "#863F1F", "#42474D", "#587584", "#39448F", "#8B633F"]);
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => dark[`--lane-${i}`]),
    ["#77B4EE", "#C5ACEF", "#70C2BA", "#CC7F5E", "#C9CED6", "#87A7B7", "#8395E7", "#DDB18B"]);
});

test("every preset supplies eight distinct readable colors on its generated background", () => {
  for (const palette of BRANCH_PALETTES) {
    for (const look of ["light", "dark"] as const) {
      const label = `${palette.name}, ${look}`;
      const detached = look === "light" ? "#8a8f98" : "#9ea3ab";
      const vars = branchVariables(palette, look, detached);
      const background = vars["--graph-bg"];
      assert.ok(background && /^#[\da-f]{6}$/i.test(background), label);
      const colors = new Set<string>();
      for (let i = 0; i < 8; i++) {
        const lane = vars[`--lane-${i}`];
        const plate = vars[`--plate-${i}`];
        assert.ok(lane && ratio(lane, background) >= 4.5, `${label}, lane ${i}`);
        assert.ok(plate && ratio(plate, background) >= 4.5, `${label}, label ${i}`);
        colors.add(lane);
      }
      assert.equal(colors.size, 8, label);
      assert.ok(ratio(vars["--lane-11"] ?? detached, background) >= 4.5, label);
    }
  }
});

test("the themed graph keeps markers and tinted branch labels readable on the sidebar color", () => {
  for (const look of ["light", "dark"] as const) {
    const dark = look === "dark";
    const { detached, labelTint, selectionTint } = branchBackdrop[look];
    for (const theme of CODE_THEMES.filter(theme => theme.look === look)) {
      const background = themeVariables(theme)["--theme-sidebar"];
      const selected = mix(background, dark ? "#ffffff" : "#000000", selectionTint);
      for (const palette of BRANCH_PALETTES) {
        const colors = branchVariables(palette, look, detached, undefined, background);
        const caption = `${theme.id}, ${look}, ${palette.id}`;
        assert.equal(colors["--graph-bg"], background, caption);
        for (let slot = 0; slot < 8; slot++) {
          const lane = colors[`--lane-${slot}`]!;
          const label = colors[`--plate-${slot}`]!;
          assert.ok(ratio(lane, background) >= 4.5, `${caption}, marker ${slot}`);
          assert.ok(ratio(label, mix(selected, lane, labelTint)) >= 4.5, `${caption}, label ${slot}`);
        }
        assert.ok(ratio(colors["--lane-11"] ?? detached, background) >= 4.5, `${caption}, detached`);
      }
    }
  }
});

test("photo intensity adjusts the shared marker color against the least contrasting photo", () => {
  const palette = branchPaletteById("mineral");
  const photo = { opacity: 0.35, windowColor: "#ffffff", brightness: 1, labelTint: 0.12, selectionTint: 0.10 };
  const light = branchVariables(palette, "light", "#8a8f98", photo);
  const minified = branchVariables(palette, "light", "#8a8f98", { ...photo, windowColor: "#fff" });
  const dark = branchVariables(palette, "dark", "#9ea3ab", {
    opacity: 0.5, windowColor: "#1e1e21", brightness: 0.55, labelTint: 0.10, selectionTint: 0.11,
  });
  assert.deepEqual(minified, light);
  assert.ok(light["--lane-0"] && ratio(light["--lane-0"], "#a5a5a5") >= 4.5);
  assert.ok(dark["--lane-5"] && ratio(dark["--lane-5"], "#565657") >= 4.5);
  assert.equal(branchVariables(palette, "light", "#8a8f98")["--lane-0"], "#286499");
  assert.equal(branchVariables(palette, "dark", "#9ea3ab")["--lane-11"], null);
});

test("branch label contrast uses the photo through the capsule and selection tints", () => {
  const light = {
    opacity: 0.35, windowColor: "#ffffff", brightness: 1, labelTint: 0.12, selectionTint: 0.10,
  };
  const paper = branchVariables(branchPaletteById("paper"), "light", "#8a8f98", light);
  const photo = "#a6a6a6";
  const search = paper["--lane-7"];
  const label = paper["--plate-7"];
  assert.equal(search, "#443A2E");
  assert.ok(label && ratio(label, mix(photo, search, light.labelTint)) >= 4.5,
    "Paper must keep the search label readable over a black photo");

  const dark = {
    opacity: 0.50, windowColor: "#1e1e21", brightness: 0.55, labelTint: 0.10, selectionTint: 0.11,
  };
  const amber = branchVariables(branchPaletteById("blue-amber"), "dark", "#9ea3ab", dark);
  const lane = amber["--lane-4"];
  const caption = amber["--plate-4"];
  assert.ok(lane && caption);
  const selection = mix("#555557", lane, dark.selectionTint);
  assert.ok(ratio(caption, mix(selection, lane, dark.labelTint)) >= 4.5,
    "Blue & Amber must keep selected branch labels readable over a white photo");
});
