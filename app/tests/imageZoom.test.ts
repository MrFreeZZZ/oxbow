import assert from "node:assert/strict";
import { test } from "node:test";
import { imageCanvas, imageFrame, middle, zoomStep, wheelZoomFactor } from "../src/lib/imageZoom.ts";

const picture = { width: 2720, height: 1680 };
const pane = { width: 1852, height: 377 };
const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} ≠ ${expected}`);

test("Automatic zoom keeps actual size until either dimension exceeds the pane", () => {
  const icon = { width: 256, height: 256 };
  for (const area of [pane, icon]) {
    const frame = imageFrame(icon, area, null, middle);
    assert.equal(frame.zoom, 1);
    assert.equal(frame.scale, 1);
  }
  for (const area of [{ width: 255, height: 400 }, { width: 400, height: 255 }]) {
    const frame = imageFrame(icon, area, null, middle);
    assert.equal(frame.zoom, "fit");
    close(frame.scale, 255 / 256);
    assert.equal(frame.canPan, false);
    assert.equal(imageFrame(icon, area, 1, middle).canPan, true);
  }
  close(imageFrame(icon, pane, "fit", middle).scale, pane.height / icon.height);
});

test("Automatic 2-Up zoom fits the larger side even when the other one fits at 100%", () => {
  const small = { width: 32, height: 32 };
  for (const canvas of [imageCanvas(picture, small, true), imageCanvas(small, picture, true)]) {
    const frame = imageFrame(canvas, pane, null, middle);
    assert.equal(frame.zoom, "fit");
    close(frame.scale, pane.height / picture.height);
  }
});

test("Fit uses all available height in a wide pane and all available width in a narrow pane", () => {
  const fit = imageFrame(picture, pane, "fit", middle);
  close(fit.visibleHeight, pane.height);
  close(fit.visibleWidth, pane.height * picture.width / picture.height);
  assert.equal(fit.canPan, false);
  const narrow = imageFrame(picture, { width: 411, height: 800 }, "fit", middle);
  close(narrow.visibleWidth, 411);
  close(narrow.visibleHeight, 411 * picture.height / picture.width);
});

test("Width preserves proportions and pans up to either edge without empty margins", () => {
  const frame = imageFrame(picture, pane, "width", middle);
  close(frame.width, pane.width);
  close(frame.height, pane.width * picture.height / picture.width);
  assert.equal(frame.canPan, true);
  const first = imageFrame(picture, pane, "width", frame.pan(-800, 2000));
  const last = imageFrame(picture, pane, "width", frame.pan(800, -2000));
  close(first.left, 0);
  close(first.top, 0);
  close(last.top + last.height, pane.height);
  close(last.left, 0);
});

test("Only Ctrl + vertical wheel zooms an image, leaving ordinary scrolling to the diff", () => {
  const wheel = { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, deltaY: 100, deltaMode: 0 };
  const ctrl = { ...wheel, ctrlKey: true };
  assert.equal(wheelZoomFactor(wheel, 400), null);
  for (const modifier of ["shiftKey", "altKey", "metaKey"]) {
    assert.equal(wheelZoomFactor({ ...ctrl, [modifier]: true }, 400), null);
  }
  assert.equal(wheelZoomFactor({ ...ctrl, deltaY: 0 }, 400), null);
  close(wheelZoomFactor(ctrl, 400)!, Math.exp(-0.25));
  close(wheelZoomFactor({ ...ctrl, deltaY: -5, deltaMode: 1 }, 400)!, Math.exp(0.2));
  close(wheelZoomFactor({ ...ctrl, deltaY: 1, deltaMode: 2 }, 400)!, Math.exp(-0.5));
});

test("Zooming from a top-aligned Fit into a crop keeps the pixel under the pointer", () => {
  const area = { width: 480, height: 360 };
  const fit = imageFrame(picture, area, "fit", middle);
  const pointerY = 120;
  const next = fit.zoomAt(0.25, 0, pointerY - fit.visibleHeight / 2);
  const enlarged = imageFrame(picture, area, next.scale, next.center);
  close((pointerY - enlarged.top) / enlarged.scale, pointerY / fit.scale);
  close(fit.zoomAt(0.25).center.y, 0.5);
});

test("Manual zoom anchors the pixel under the pointer and keeps it aligned after panning", () => {
  const original = imageFrame(picture, pane, 1, { x: 0.45, y: 0.6 });
  const next = original.zoomAt(2, 150, -90);
  const enlarged = imageFrame(picture, pane, next.scale, next.center);
  close(enlarged.left, original.left * 2 - (pane.width / 2 + 150));
  close(enlarged.top, original.top * 2 - (pane.height / 2 - 90));
  const moved = imageFrame(picture, pane, next.scale, enlarged.pan(-130, 120));
  close(moved.left, enlarged.left - 130);
  close(moved.top, enlarged.top + 120);
  assert.equal(moved.zoomAt(20).scale, 8);
  assert.equal(moved.zoomAt(0).scale, 0.01);
  assert.equal(zoomStep(1, 1), 1.25);
  assert.equal(zoomStep(1, -1), 0.75);
});

test("2-Up fits both different sizes at one scale, overlays use the new side, single sides keep their size", () => {
  const portrait = { width: 390, height: 2000 };
  assert.deepEqual(imageCanvas(picture, portrait, true), { width: 2720, height: 2000 });
  assert.deepEqual(imageCanvas(picture, portrait, false), portrait);
  assert.deepEqual(imageCanvas(picture, null, false), picture);
  assert.deepEqual(imageCanvas(null, portrait, false), portrait);
  const empty = imageCanvas(null, { width: 0, height: 0 }, false);
  assert.ok(Number.isFinite(imageFrame(empty, pane, "fit", middle).scale));
});
