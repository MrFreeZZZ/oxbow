import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import {
  ABSTRACT_PRESETS,
  LEGACY_BACKGROUND_SOURCES,
  deriveAbstractPalette,
  hashSeed,
  renderAbstractSvgUrl,
  resolveBackgroundSource,
} from "../src/lib/abstractBackgrounds.ts";
import {
  abstractBackgroundOpacity,
  backgroundOpacity,
  branchPhotoOpacity,
  effectiveBackgroundOpacity,
  sidebarGlassFill,
  sidebarNarrowGlassFill,
} from "../src/lib/background.ts";
import { CODE_THEMES } from "../src/lib/themes.ts";

test("README background examples use available presets and a matching screenshot pair", () => {
  const readme = fs.readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  for (const id of LEGACY_BACKGROUND_SOURCES) {
    assert.doesNotMatch(readme, new RegExp(`\\b${id} background|docs/images/${id}-`, "i"));
  }
  const preset = ABSTRACT_PRESETS.find(p => readme.includes(`the ${p.name} background`));
  assert.ok(preset);
  for (const look of ["light", "dark"]) {
    const path = `docs/images/${preset.id}-${look}.png`;
    assert.ok(readme.includes(path) && fs.existsSync(new URL("../../" + path, import.meta.url)), path);
  }
});

test("all 6 abstract presets render valid SVG data URLs across all 20 built-in themes", () => {
  assert.equal(ABSTRACT_PRESETS.length, 6);
  for (const theme of CODE_THEMES) {
    for (const preset of ABSTRACT_PRESETS) {
      const { url, palette } = renderAbstractSvgUrl(preset.id, { theme, repoPath: "/Demo/oxbow" });
      assert.ok(url.startsWith("data:image/svg+xml;charset=utf-8,"), `${preset.id} on ${theme.id}`);
      const svg = decodeURIComponent(url.slice("data:image/svg+xml;charset=utf-8,".length));
      assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>"), `${preset.id} on ${theme.id}`);
      assert.match(palette.bgTop, /^#[\da-f]{6}$/i);
      assert.match(palette.layer2, /^#[\da-f]{6}$/i);
    }
  }
});

test("hashSeed returns a neutral seed for empty path and distinct stable seeds per repository", () => {
  const home = hashSeed("");
  assert.equal(home.raw, 0);
  assert.equal(home.shiftX, 0);
  assert.equal(home.shiftY, 0);
  assert.equal(home.phase, 0);

  const a1 = hashSeed("/Users/demo/acme-api");
  const a2 = hashSeed("/Users/demo/acme-api");
  const b = hashSeed("/Users/demo/fintaxi");
  assert.deepEqual(a1, a2);
  assert.notEqual(a1.raw, b.raw);
});

test("tagEcho harmonizes palette and SVG when enabled and ignores tagHex when disabled", () => {
  const light = CODE_THEMES.find((t) => t.id === "vscode-2026/light")!;
  const plain = renderAbstractSvgUrl("horizon", { theme: light, repoPath: "/Demo/acme-api", tagHex: null, tagEcho: true });
  const echoed = renderAbstractSvgUrl("horizon", { theme: light, repoPath: "/Demo/acme-api", tagHex: "#fc871e", tagEcho: true });
  const muted = renderAbstractSvgUrl("horizon", { theme: light, repoPath: "/Demo/acme-api", tagHex: "#fc871e", tagEcho: false });

  assert.notEqual(echoed.url, plain.url);
  assert.notEqual(echoed.palette.glow, plain.palette.glow);
  assert.equal(muted.url, plain.url);
  assert.equal(muted.palette.tagEcho, null);
  assert.ok(deriveAbstractPalette(light, "#007bed", true).tagEcho);
});

test("resolveBackgroundSource migrates legacy seasonal presets to horizon and rejects unknown values", () => {
  for (const legacy of LEGACY_BACKGROUND_SOURCES) {
    assert.equal(resolveBackgroundSource(legacy), "horizon");
  }
  for (const preset of ABSTRACT_PRESETS) {
    assert.equal(resolveBackgroundSource(preset.id), preset.id);
  }
  assert.equal(resolveBackgroundSource("custom"), "custom");
  assert.equal(resolveBackgroundSource("none"), "none");
  assert.equal(resolveBackgroundSource("unknown-preset"), "none");
  assert.equal(resolveBackgroundSource(null), "none");
});

test("abstract and branch opacity curves stay bounded and zero at intensity 0", () => {
  for (const dark of [false, true]) {
    assert.equal(abstractBackgroundOpacity(0, dark), 0);
    assert.equal(effectiveBackgroundOpacity("none", 80, dark), 0);
    assert.equal(effectiveBackgroundOpacity("custom", 40, dark), backgroundOpacity(40, dark));
    assert.equal(effectiveBackgroundOpacity("abstract", 200, dark), abstractBackgroundOpacity(100, dark));
    assert.ok(branchPhotoOpacity("abstract", 100, dark) <= (dark ? 0.5 : 0.35));
    assert.ok(abstractBackgroundOpacity(20, dark) > backgroundOpacity(20, dark));
  }
});

test("sidebarGlassFill and sidebarNarrowGlassFill clamp percentages and map light/dark defaults", () => {
  assert.equal(sidebarGlassFill(0, false), 100);
  assert.equal(sidebarGlassFill(0, true), 100);
  assert.equal(sidebarGlassFill(70, false), 30);
  assert.equal(sidebarGlassFill(70, true), 36);
  assert.equal(sidebarGlassFill(100, false), 0);
  assert.equal(sidebarGlassFill(100, true), 8);
  assert.equal(sidebarGlassFill(-20, false), 100);
  assert.equal(sidebarGlassFill(200, false), 0);

  assert.equal(sidebarNarrowGlassFill(0), 100);
  assert.equal(sidebarNarrowGlassFill(70), 62);
  assert.equal(sidebarNarrowGlassFill(100), 46);
});

test("Sidebar applies frosted-glass translucency under data-background while honoring accessibility guards", () => {
  const sidebar = fs.readFileSync(new URL("../src/lib/Sidebar.svelte", import.meta.url), "utf8");
  assert.match(
    sidebar,
    /:global\(:root\[data-background="on"\]:not\(\[data-transparency="reduce"\],\s*\[data-contrast="more"\]\)\s*\.window:not\(\.narrow\)\)\s*nav\s*\{[\s\S]*var\(--sidebar-glass-fill,\s*30%\)[\s\S]*backdrop-filter:\s*var\(--sidebar-glass-backdrop,\s*blur\(24px\)\s*saturate\(175%\)\)/,
  );
  const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
  assert.match(
    app,
    /:global\(:root\[data-background="on"\]:not\(\[data-transparency="reduce"\],\s*\[data-contrast="more"\]\)\)\s*\.window\.narrow\s*>\s*:global\(nav\)\s*\{[\s\S]*var\(--sidebar-glass-narrow-fill,\s*62%\)[\s\S]*backdrop-filter:\s*var\(--sidebar-glass-backdrop,\s*blur\(24px\)\s*saturate\(175%\)\)/,
  );
});
