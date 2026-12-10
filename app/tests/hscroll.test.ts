import assert from "node:assert/strict";
import { test } from "node:test";
import { hscroll } from "../src/lib/hscroll.ts";

type ResizeEntry = { target: object; contentRect: { width: number } };

class FixtureResizeObserver {
  static watched = new Map<object, FixtureResizeObserver>();
  private readonly targets = new Set<object>();
  readonly notify: (entries: ResizeEntry[]) => void;

  constructor(callback: (entries: ResizeEntry[]) => void) { this.notify = callback; }
  observe(target: object) {
    this.targets.add(target);
    FixtureResizeObserver.watched.set(target, this);
  }
  unobserve(target: object) {
    this.targets.delete(target);
    FixtureResizeObserver.watched.delete(target);
  }
  disconnect() {
    for (const target of this.targets) this.unobserve(target);
  }
}

// A DOM fixture counts geometry reads: timing a mock cannot establish real scrolling speed.
function fixture() {
  let reads = 0;
  let rowQueries = 0;
  let barQueries = 0;
  let offsetsRead = 0;
  let mutation!: (records: unknown[]) => void;
  const frames = new Map<number, () => void>();
  let seq = 0;
  class Text {
    nodeType = 1;
    private left = 0;
    width = 400;
    extent = 1200;
    classList = { contains: (name: string) => name === "text" };
    matches(name: string) { return name === ".text"; }
    closest(name: string) { return this.matches(name) ? this : null; }
    querySelectorAll() { return []; }
    get scrollWidth() { reads++; return this.extent; }
    get clientWidth() { reads++; return this.width; }
    get scrollLeft() { offsetsRead++; return this.left; }
    set scrollLeft(value: number) { this.left = value; }
  }
  let texts = Array.from({ length: 256 }, () => new Text());
  let barWidth = "";
  const listeners = new Map<string, (event: any) => void>();
  const code = {
    contains: (text: Text) => texts.includes(text),
    querySelector: () => { barQueries++; return bar; },
    querySelectorAll: () => { rowQueries++; return texts; },
    addEventListener: (name: string, callback: (event: any) => void) => listeners.set(name, callback),
    removeEventListener: (name: string) => listeners.delete(name),
  };
  function makeBar() {
    return {
      parentElement: code as typeof code | null, hidden: false, scrollLeft: 0, clientWidth: 400,
      classList: { contains: (name: string) => name === "hbar" },
      firstElementChild: { style: { setProperty(_key: string, value: string) { barWidth = value; } } },
    };
  }
  let bar = makeBar();
  const saved = Object.fromEntries(["Element", "HTMLElement", "MutationObserver", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame"].map((key) => [key, (globalThis as any)[key]]));
  Object.assign(globalThis, {
    Element: Text,
    HTMLElement: Text,
    MutationObserver: class { constructor(callback: typeof mutation) { mutation = callback; } observe() {} disconnect() {} },
    ResizeObserver: FixtureResizeObserver,
    requestAnimationFrame: (callback: () => void) => { frames.set(++seq, callback); return seq; },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  });
  const action = hscroll(code as unknown as HTMLElement);
  const flush = () => { const pending = [...frames.values()]; frames.clear(); pending.forEach((callback) => callback()); };
  return {
    action, flush, code, listeners,
    get texts() { return texts; },
    get bar() { return bar; },
    get reads() { return reads; },
    get rowQueries() { return rowQueries; },
    get barQueries() { return barQueries; },
    get offsetsRead() { return offsetsRead; },
    get barWidth() { return barWidth; },
    get pending() { return frames.size; },
    get observer() { return FixtureResizeObserver.watched.get(code); },
    replaceBar() { bar.parentElement = null; bar = makeBar(); },
    add() { const text = new Text(); texts.push(text); mutation([{ addedNodes: [text] }]); return text; },
    paint(text: Text) { mutation([{ target: text, addedNodes: [new Text()] }]); },
    remove(text: Text) { texts = texts.filter((item) => item !== text); mutation([{ addedNodes: [], removedNodes: [text] }]); },
    resize(width: number) {
      texts.forEach((text) => text.width = width);
      this.observer?.notify([{ target: code, contentRect: { width } }]);
    },
    restore() { action.destroy(); Object.assign(globalThis, saved); },
  };
}

test("No Wrap measures added lines once and keeps the offset when blocks leave", () => {
  const f = fixture();
  try {
    f.flush();
    const initial = f.reads;
    f.paint(f.texts[0]);
    assert.equal(f.pending, 0, "syntax tokens do not schedule geometry reads");
    f.listeners.get("wheel")!({ deltaX: 300, deltaY: 0, preventDefault() {} });
    const added = f.add();
    f.add();
    f.flush();
    assert.equal(added.scrollLeft, 300);
    assert.equal(f.reads - initial, 4, "only two new lines need geometry reads");
    added.extent = 1600;
    f.action.update();
    f.flush();
    assert.equal(f.barWidth, "1600px");
    f.listeners.get("wheel")!({ deltaX: 2000, deltaY: 0, preventDefault() {} });
    f.remove(added);
    f.flush();
    assert.equal(f.bar.scrollLeft, 1200, "unmounting the widest line preserves the range");
    f.resize(800);
    f.flush();
    assert.equal(f.bar.scrollLeft, 400, "a full resize clamps to the new range");
    f.texts.forEach((text) => { text.extent = 300; });
    f.action.update();
    f.flush();
    assert.equal(f.bar.hidden, true);
    assert.equal(f.bar.scrollLeft, 0);
    assert.ok(f.texts.every((text) => text.scrollLeft === 0));
    f.add();
    assert.ok(f.pending);
    f.action.destroy();
    assert.equal(f.pending, 0);
    assert.equal(f.listeners.size, 0);
  } finally { f.restore(); }
});

test("No Wrap visits only newly drawn lines when measuring a Lazy block", () => {
  const f = fixture();
  try {
    f.flush();
    const rowQueries = f.rowQueries;
    const offsetsRead = f.offsetsRead;
    f.add();
    f.flush();
    assert.equal(f.rowQueries, rowQueries, "zero offset needs no full row query");
    assert.equal(f.offsetsRead, offsetsRead, "new rows already start at zero");

    f.listeners.get("wheel")!({ deltaX: 300, deltaY: 0, preventDefault() {} });
    const movedRowQueries = f.rowQueries;
    const movedOffsetsRead = f.offsetsRead;
    const added = f.add();
    f.flush();
    assert.equal(f.rowQueries, movedRowQueries, "a nonzero offset needs no full row query");
    assert.equal(f.offsetsRead - movedOffsetsRead, 1, "only the newly drawn row needs synchronizing");
    assert.equal(added.scrollLeft, 300);
  } finally { f.restore(); }
});

test("No Wrap keeps the scrollbar lookup across measurements and refreshes it when replaced", () => {
  const f = fixture();
  try {
    f.flush();
    const barQueries = f.barQueries;
    f.listeners.get("wheel")!({ deltaX: 300, deltaY: 0, preventDefault() {} });
    const oldBar = f.bar;
    assert.equal(oldBar.scrollLeft, 300);
    f.add();
    f.flush();
    assert.equal(f.barQueries, barQueries);

    f.replaceBar();
    f.add();
    f.flush();
    assert.equal(f.bar.scrollLeft, 300);
    assert.equal(f.barWidth, "1200px");
    f.listeners.get("wheel")!({ deltaX: 50, deltaY: 0, preventDefault() {} });
    assert.equal(f.bar.scrollLeft, 350);
    assert.equal(oldBar.scrollLeft, 300);
  } finally { f.restore(); }
});

test("No Wrap shares width observation across files and unregisters a closed file", () => {
  const f = fixture();
  const second = { ...f.code, querySelector: () => null, querySelectorAll: () => [] };
  const secondAction = hscroll(second as unknown as HTMLElement);
  try {
    f.flush();
    const observer = f.observer;
    assert.ok(observer);
    assert.equal(FixtureResizeObserver.watched.get(second), observer);
    f.resize(800);
    assert.equal(f.pending, 1);
    f.flush();
    f.resize(800);
    assert.equal(f.pending, 0, "height-only changes keep the current measurement");

    f.action.destroy();
    assert.equal(f.observer, undefined);
    observer.notify([
      { target: f.code, contentRect: { width: 900 } },
      { target: second, contentRect: { width: 900 } },
    ]);
    assert.equal(f.pending, 1, "only the remaining file responds to width changes");
  } finally {
    secondAction.destroy();
    f.restore();
  }
});

test("No Wrap propagates a Find scroll and a scrollbar drag to all mounted rows", () => {
  const f = fixture();
  try {
    f.flush();
    const match = f.texts[0];
    match.scrollLeft = 650;
    f.listeners.get("scroll")!({ target: match });
    assert.equal(f.bar.scrollLeft, 650);
    assert.ok(f.texts.every((line) => line.scrollLeft === 650));

    f.bar.scrollLeft = 0;
    f.listeners.get("scroll")!({ target: f.bar });
    assert.ok(f.texts.every((line) => line.scrollLeft === 0));
  } finally { f.restore(); }
});
