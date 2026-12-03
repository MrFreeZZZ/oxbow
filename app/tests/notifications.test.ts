import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  NOTIFICATION_POSITIONS,
  NOTIFICATION_STYLES,
  clampToastCenter,
  notificationPositionLabel,
  notificationPreviewText,
  notificationStyleLabel,
} from "../src/lib/notifications.ts";

test("notification position and style options match expected defaults and labels", () => {
  assert.deepEqual(
    NOTIFICATION_POSITIONS.map((item) => item.value),
    ["bottomCenter", "bottomRight", "topRight", "topCenter"],
  );
  assert.deepEqual(
    NOTIFICATION_STYLES.map((item) => item.value),
    ["softGraphite", "softSteel", "smoky", "classic"],
  );
  assert.equal(notificationPositionLabel("topCenter"), "Top center");
  assert.equal(notificationStyleLabel("softGraphite"), "Soft graphite");
  assert.equal(notificationPreviewText("bottomRight", "classic"), "Bottom right · Classic.");
});

test("clampToastCenter keeps top-center toast aligned with search and inside viewport bounds", () => {
  assert.equal(clampToastCenter(610, 320, 1400), 610);
  assert.equal(clampToastCenter(100, 320, 1400), 176);
  assert.equal(clampToastCenter(1350, 320, 1400), 1224);
  assert.equal(clampToastCenter(100, 380, 400), 200);
  assert.equal(clampToastCenter(120, 368, 400), 200);
  assert.equal(clampToastCenter(10, 100, 400, 24), 74);
  assert.equal(clampToastCenter(390, 100, 400, 24), 326);
});

test("high-contrast toast tokens keep smoky and classic surfaces intact", () => {
  const css = fs.readFileSync(new URL("../src/app.css", import.meta.url), "utf8");
  const baseContrast = css.match(/:root\[data-contrast="more"\]\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.ok(baseContrast.length > 0);
  assert.doesNotMatch(baseContrast, /--toast-(?:bg|border|text2):/);

  const darkContrast = css.match(/:root\[data-contrast="more"\]\[data-theme="dark"\]\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.ok(darkContrast.length > 0);
  assert.doesNotMatch(darkContrast, /--toast-(?:bg|border|text2):/);

  assert.match(css, /:root\[data-contrast="more"\]:not\(\[data-toast-style\]\),\s*:root\[data-contrast="more"\]\[data-toast-style="softGraphite"\]\s*\{[^}]*--toast-bg:/);
  assert.match(css, /:root\[data-contrast="more"\]\[data-theme="dark"\]:not\(\[data-toast-style\]\),\s*:root\[data-contrast="more"\]\[data-theme="dark"\]\[data-toast-style="softGraphite"\]\s*\{[^}]*--toast-bg:/);
});

test("centered toast placement measures only the search control, not an empty .center spacer", () => {
  const sheet = fs.readFileSync(new URL("../src/lib/ConfirmSheet.svelte", import.meta.url), "utf8");
  assert.match(sheet, /const target = toastAnchor\?\.firstElementChild as HTMLElement \| null;/);
  assert.doesNotMatch(sheet, /toastAnchor\?\.firstElementChild[^;]*\?\?\s*toastAnchor/);
});
