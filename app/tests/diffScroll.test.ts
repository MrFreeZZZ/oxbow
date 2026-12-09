import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import {
  DIFF_TOP_THRESHOLD,
  cancelDiffEndAnchor,
  diffEndAnchor,
  diffTopBehavior,
  diffTopPlacement,
  dismissPreviewOnEscape,
  isFileHeaderStuck,
  shouldShowDiffTop,
} from "../src/lib/diffScroll.ts";

function escapeAt(target: { tagName: string; isContentEditable?: boolean }) {
  const event = new Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "target", { value: target });
  return Object.assign(event, { key: "Escape" }) as KeyboardEvent;
}

test("the preview leaves Escape to focused fields and editors", () => {
  for (const target of [{ tagName: "INPUT" }, { tagName: "TEXTAREA" }, { tagName: "SPAN", isContentEditable: true }]) {
    const event = escapeAt(target);
    dismissPreviewOnEscape(event, () => assert.fail("The field owns Escape"));
    assert.equal(event.defaultPrevented, false);
    assert.equal(event.cancelBubble, false);
  }
});

test("Escape closes the preview and cannot reach the surrounding view", () => {
  const event = escapeAt({ tagName: "BUTTON" });
  let dismissed = false;
  dismissPreviewOnEscape(event, () => { dismissed = true; });
  assert.equal(dismissed, true);
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.cancelBubble, true);
});

test("diff Top button stays hidden up to the threshold and appears below it", () => {
  assert.equal(shouldShowDiffTop(0), false);
  assert.equal(shouldShowDiffTop(DIFF_TOP_THRESHOLD), false);
  assert.equal(shouldShowDiffTop(DIFF_TOP_THRESHOLD + 1), true);
  assert.equal(shouldShowDiffTop(600), true);
});

test("diff Top placement keeps a 16 px margin from the right and bottom edges", () => {
  assert.deepEqual(diffTopPlacement(400, 0), { top: 352, right: 16 });
  assert.deepEqual(diffTopPlacement(400, 12), { top: 352, right: 4 });
  assert.deepEqual(diffTopPlacement(400, 16), { top: 352, right: 0 });
  assert.deepEqual(diffTopPlacement(400, 24), { top: 352, right: 0 });
  assert.deepEqual(diffTopPlacement(20, 0), { top: 8, right: 16 });
});

test("diff Top scroll behavior respects reduced motion", () => {
  assert.equal(diffTopBehavior(false), "smooth");
  assert.equal(diffTopBehavior(true), "instant");
});

test("the diff restores the bottom after WebKit applies a stale limit", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = { clientHeight: 100, scrollHeight: 500, scrollTop: 400 };
  const anchor = diffEndAnchor(root as HTMLElement);
  anchor.sync();
  t.mock.timers.tick(200);
  root.scrollTop = 350;
  root.scrollHeight = 550;
  anchor.sync();
  assert.equal(root.scrollTop, 450);

  anchor.cancel();
  root.scrollTop = 400;
  anchor.sync();
  assert.equal(root.scrollTop, 400);
  anchor.sync(400);
  assert.equal(root.scrollTop, 450);
  t.mock.timers.tick(300);
  root.scrollTop = 400;
  anchor.sync();
  assert.equal(root.scrollTop, 400);
});

test("an explicit jump releases only its diff's bottom hold and can reach the end again", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = { clientHeight: 200, scrollHeight: 2400, scrollTop: 2200 };
  const other = { ...root };
  const anchor = diffEndAnchor(root as HTMLElement);
  const otherAnchor = diffEndAnchor(other as HTMLElement);
  anchor.sync();
  otherAnchor.sync();
  t.mock.timers.tick(100);

  cancelDiffEndAnchor(root as HTMLElement);
  root.scrollTop = 410;
  anchor.sync();
  other.scrollTop = 2100;
  otherAnchor.sync();
  t.mock.timers.tick(300);
  assert.equal(root.scrollTop, 410);
  assert.equal(other.scrollTop, 2200);

  root.scrollTop = 2200;
  anchor.sync();
  root.scrollTop = 2100;
  anchor.sync();
  assert.equal(root.scrollTop, 2200);
  anchor.cancel();
});

test("expanding context at the bottom preserves the viewport until the new end is reached", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = { clientHeight: 100, scrollHeight: 500, scrollTop: 400 } as HTMLElement;
  const anchor = diffEndAnchor(root);
  anchor.sync();
  cancelDiffEndAnchor(root, true);
  Object.assign(root, { scrollHeight: 900 });
  anchor.sync(400);
  t.mock.timers.tick(350);
  assert.equal(root.scrollTop, 400);
  root.scrollTop = 800;
  anchor.sync();
  root.scrollTop = 700;
  anchor.sync();
  assert.equal(root.scrollTop, 800);
  anchor.destroy();
});

test("isFileHeaderStuck tracks when an expanded file header is pinned inside its range", () => {
  assert.equal(isFileHeaderStuck(0, 100, 500, 37), false);
  assert.equal(isFileHeaderStuck(100, 100, 500, 37), false);
  assert.equal(isFileHeaderStuck(101, 100, 500, 37), false);
  assert.equal(isFileHeaderStuck(102, 100, 500, 37), true);
  assert.equal(isFileHeaderStuck(462, 100, 500, 37), true);
  assert.equal(isFileHeaderStuck(463, 100, 500, 37), false);
  assert.equal(isFileHeaderStuck(520, 100, 500, 37), false);
  assert.equal(isFileHeaderStuck(120, 100, 500, 0), false);
  assert.equal(isFileHeaderStuck(105, 100, 135, 35), false);
});

test("Graph and Diff scroll-to-top buttons are quiet Steel icon-only circles, subdued at rest", () => {
  const css = fs.readFileSync(new URL("../src/app.css", import.meta.url), "utf8");
  const topBlock = css.match(/button\.top\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.ok(topBlock.length > 0);
  assert.match(topBlock, /width:\s*32px;/);
  assert.match(topBlock, /height:\s*32px;/);
  assert.match(topBlock, /border-radius:\s*var\(--radius-pill\);/);
  assert.match(topBlock, /background:\s*var\(--top-bg\);/);
  assert.match(topBlock, /border:\s*1px solid var\(--top-border\);/);
  assert.match(topBlock, /box-shadow:\s*var\(--top-shadow\);/);
  assert.match(topBlock, /color:\s*var\(--top-icon\);/);
  assert.match(topBlock, /opacity:\s*var\(--top-opacity\);/);
  assert.match(topBlock, /transition:\s*opacity 140ms ease;/);
  assert.doesNotMatch(topBlock, /--toast-/);
  assert.doesNotMatch(css, /--top-text/);

  assert.match(css, /button\.top:hover,\s*button\.top:active,\s*button\.top:focus-visible,\s*button\.top\.key-focus\s*\{[^}]*opacity:\s*1;/);
  assert.match(css, /:root\[data-transparency="reduce"\]\s*\{[^}]*--top-opacity:\s*1;/);
  assert.match(css, /:root\[data-contrast="more"\]\s*\{[^}]*--top-opacity:\s*1;/);

  const history = fs.readFileSync(new URL("../src/lib/HistoryList.svelte", import.meta.url), "utf8");
  assert.match(history, /<button class="top"[^>]*aria-label="Go to the newest commit"/);
  assert.doesNotMatch(history, /<span>Top<\/span>/);
  const historyTop = history.match(/\.top\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.ok(historyTop.length > 0);
  assert.doesNotMatch(historyTop, /var\(--sheet\)|var\(--toast-bg\)|backdrop-filter/);

  const diffScrollTs = fs.readFileSync(new URL("../src/lib/diffScroll.ts", import.meta.url), "utf8");
  assert.match(diffScrollTs, /button\.setAttribute\("aria-label",\s*"Go to the top of the diff"\)/);
  assert.doesNotMatch(diffScrollTs, /textContent\s*=\s*"Top"/);

  const diffScrollCss = fs.readFileSync(new URL("../src/diff-scroll.css", import.meta.url), "utf8");
  const diffTop = diffScrollCss.match(/\.diff-top\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.ok(diffTop.length > 0);
  assert.doesNotMatch(diffTop, /var\(--sheet\)|var\(--toast-bg\)|backdrop-filter/);
});
