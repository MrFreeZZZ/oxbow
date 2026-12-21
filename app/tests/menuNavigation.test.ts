import assert from "node:assert/strict";
import test from "node:test";
import { anchoredMenuPosition, nextMenuIndex } from "../src/lib/menuNavigation.ts";

test("an overflowing menu opens into the larger space beside its live anchor", () => {
  const menu = { width: 260, height: 683 };
  assert.deepEqual(
    anchoredMenuPosition({ right: 865, top: 350, bottom: 376 }, menu, { width: 940, height: 750 }),
    { left: 605, top: 380, maxHeight: 362 },
  );
  assert.deepEqual(
    anchoredMenuPosition({ right: 570, top: 360, bottom: 386 }, menu, { width: 600, height: 520 }),
    { left: 310, top: 8, maxHeight: 348 },
  );
});

test("menu placement clamps anchors at both viewport edges", () => {
  const menu = { width: 260, height: 90 };
  const viewport = { width: 400, height: 300 };
  assert.deepEqual(anchoredMenuPosition({ right: 20, top: -30, bottom: -4 }, menu, viewport),
    { left: 8, top: 8, maxHeight: 284 });
  assert.deepEqual(anchoredMenuPosition({ right: 410, top: 300, bottom: 326 }, menu, viewport),
    { left: 132, top: 202, maxHeight: 284 });
  assert.deepEqual(anchoredMenuPosition({ right: 410, top: 9, bottom: 291 }, menu, viewport),
    { left: 132, top: 292, maxHeight: 0 });
});

test("menu keyboard navigation handles missing focus, empty menus, and wrapping", () => {
  assert.equal(nextMenuIndex("ArrowUp", -1, 4), 3);
  assert.equal(nextMenuIndex("ArrowDown", -1, 4), 0);
  assert.equal(nextMenuIndex("ArrowUp", -1, 0), -1);
  assert.equal(nextMenuIndex("End", -1, 0), -1);
  assert.equal(nextMenuIndex("ArrowUp", 0, 4), 3);
  assert.equal(nextMenuIndex("ArrowDown", 3, 4), 0);
  assert.equal(nextMenuIndex("Home", 2, 4), 0);
  assert.equal(nextMenuIndex("End", 1, 4), 3);
});

test("entering a swatch group focuses the checked color or the first choice", async () => {
  const { readFileSync } = await import("node:fs");
  const ts = await import("./transpile.ts");
  const source = readFileSync(new URL("../src/lib/Menu.svelte", import.meta.url), "utf8");
  const behavior = source.slice(source.indexOf("      const checkedSwatch ="), source.indexOf("      (checkedSwatch || item)?.focus();") + "      (checkedSwatch || item)?.focus();".length);
  const focus = Function("item", ts.transpile(behavior));
  for (const checked of [false, true]) {
    let selected = "";
    focus({
      classList: { contains: () => true },
      querySelector: (query: string) => query === "button" || checked ? { focus: () => selected = query } : null,
    });
    assert.equal(selected, checked ? 'button[aria-checked="true"]' : "button");
  }
});

test("Show More keeps an upward menu above its anchor when only height changes", async () => {
  const { readFileSync } = await import("node:fs");
  const ts = await import("./transpile.ts");
  const source = readFileSync(new URL("../src/lib/Menu.svelte", import.meta.url), "utf8");
  const behavior = source.slice(source.indexOf("const element = box;"), source.indexOf("observer.observe(element"));
  const mount = Function("box", "anchor", "window", "ResizeObserver", "anchoredMenuPosition",
    "let left, top;" + ts.transpile(behavior));
  let resize!: ResizeObserverCallback;
  class Observer {
    constructor(callback: ResizeObserverCallback) { resize = callback; }
  }
  const box = {
    style: { top: "" }, scrollHeight: 320, offsetHeight: 320, clientHeight: 320,
    getBoundingClientRect() { return { width: 230, height: this.offsetHeight }; },
  };
  mount(box, { getBoundingClientRect: () => ({ top: 600, bottom: 624, right: 320 }) },
    { innerWidth: 800, innerHeight: 700 }, Observer, anchoredMenuPosition);
  assert.equal(box.style.top, "276px");
  box.scrollHeight = box.offsetHeight = box.clientHeight = 500;
  resize([{ borderBoxSize: [{ inlineSize: 230, blockSize: 500 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver);
  assert.equal(box.style.top, "96px");
});
