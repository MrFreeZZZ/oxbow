import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DIFF_TOP_THRESHOLD,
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
