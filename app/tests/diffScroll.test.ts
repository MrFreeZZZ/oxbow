import assert from "node:assert/strict";
import fs from "node:fs";
import { test, type TestContext } from "node:test";
import {
  DIFF_TOP_THRESHOLD,
  cancelDiffEndAnchor,
  compensateScrollHeight,
  diffEndAnchor,
  diffScroll,
  diffTopBehavior,
  diffTopPlacement,
  dismissPreviewOnEscape,
  isFileHeaderStuck,
  placeDiffOverlay,
  shouldShowDiffTop,
  watchScrollPosition,
} from "../src/lib/diffScroll.ts";

test("Lazy height adjustments update the scroll listener without reporting a navigation", () => {
  const root = Object.assign(new EventTarget(), { scrollTop: 100 });
  let changes = 0;
  const stop = watchScrollPosition(root as unknown as Element, () => { changes++; });
  const adjust = (height: number) => compensateScrollHeight(root as unknown as Element, height);
  const scroll = () => root.dispatchEvent(new Event("scroll"));
  adjust(120);
  adjust(-20);
  scroll();
  assert.equal(changes, 0);
  assert.equal(root.scrollTop, 200);
  root.scrollTop += 30;
  adjust(10);
  scroll();
  assert.equal(changes, 1, "an earlier user scroll in the same frame is still reported");
  adjust(40);
  root.scrollTop -= 90;
  scroll();
  assert.equal(changes, 2, "a later user scroll in the same frame is still reported");
  scroll();
  assert.equal(changes, 2);
  stop();
});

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

class ScrollNode extends EventTarget {
  parentElement: ScrollNode | null = null;
  children: ScrollNode[] = [];
  classes = new Set<string>();
  classList = {
    add: (...names: string[]) => names.forEach(name => this.classes.add(name)),
    remove: (...names: string[]) => names.forEach(name => this.classes.delete(name)),
    toggle: (name: string, value: boolean) => value ? this.classes.add(name) : this.classes.delete(name),
    contains: (name: string) => this.classes.has(name),
  };
  dataset: Record<string, string> = {};
  style = { setProperty() {}, removeProperty() {} };
  attributes = new Map<string, string>();
  ownerDocument!: Document;
  box = { top: 0, height: 0 };
  boxReads = 0;
  queries = 0;
  moves = 0;
  ariaWrites = 0;
  scrollTop = 0;
  scrollHeight = 500;
  clientHeight = 100;
  get offsetTop(): number { throw new Error("Rail button position should be calculated"); }
  get offsetHeight(): number { throw new Error("Rail height should be calculated"); }
  get parentNode() { return this.parentElement; }
  get firstChild() { return this.children[0] ?? null; }
  get nextElementSibling() {
    const siblings = this.parentElement?.children;
    return siblings?.[siblings.indexOf(this) + 1] ?? null;
  }
  readonly tag: string;
  constructor(tag = "") { super(); this.tag = tag; }
  set className(value: string) { this.classes = new Set(value.split(" ")); }
  get className() { return [...this.classes].join(" "); }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === "aria-label") this.ariaWrites++;
  }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string) { this.attributes.delete(name); }
  getBoundingClientRect() {
    this.boxReads++;
    const scrollTop = this.parentElement?.closest(".diff-scroll")?.scrollTop ?? 0;
    return { top: this.box.top - scrollTop, height: this.box.height };
  }
  scrollTo({ top }: ScrollToOptions) { this.scrollTop = top ?? this.scrollTop; }
  remove() {
    const siblings = this.parentElement?.children;
    siblings?.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }
  insertBefore(node: ScrollNode, anchor: ScrollNode | null) {
    node.remove();
    this.children.splice(anchor ? this.children.indexOf(anchor) : this.children.length, 0, node);
    node.parentElement = this;
    node.moves++;
  }
  prepend(node: ScrollNode) { this.insertBefore(node, this.firstChild); }
  append(...nodes: ScrollNode[]) { for (const node of nodes) this.insertBefore(node, null); }
  after(node: ScrollNode) { this.parentElement?.insertBefore(node, this.nextElementSibling); }
  matches(selector: string): boolean {
    if (selector.includes(",")) return selector.split(",").some(part => this.matches(part.trim()));
    if (selector === "section.file:not(.shut)") return this.matches("section.file") && !this.classes.has("shut");
    if (selector === "section.file") return this.tag === "section" && this.classes.has("file");
    if (selector === "[data-diff-change]") return this.dataset.diffChange !== undefined;
    return selector === this.tag || (selector.startsWith(".") && this.classes.has(selector.slice(1)));
  }
  contains(node: ScrollNode | null): boolean {
    return !!node && (node === this || this.children.some(child => child.contains(node)));
  }
  closest(selector: string): ScrollNode | null {
    return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null;
  }
  querySelectorAll(selector: string): ScrollNode[] {
    this.queries++;
    const found: ScrollNode[] = [];
    for (const child of this.children) {
      if (child.matches(selector)) found.push(child);
      found.push(...child.querySelectorAll(selector));
    }
    return found;
  }
  querySelector(selector: string) {
    if (selector === ":scope > header") return this.children.find(child => child.tag === "header") ?? null;
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

test("diff overlays move outside paint containment and clean up independently", () => {
  const document = { activeElement: null };
  const parent = new ScrollNode();
  const contained = new ScrollNode();
  const nested = new ScrollNode();
  const ordinary = new ScrollNode();
  parent.append(contained, ordinary);
  contained.append(nested);
  contained.className = nested.className = "diff-paint-contained";
  const catcher = new ScrollNode();
  const menu = new ScrollNode();
  catcher.ownerDocument = menu.ownerDocument = document as unknown as Document;
  nested.append(catcher, menu);

  const first = placeDiffOverlay(catcher as unknown as HTMLElement);
  const second = placeDiffOverlay(menu as unknown as HTMLElement);
  assert.equal(ordinary.parentElement, parent);
  assert.equal(placeDiffOverlay(ordinary as unknown as HTMLElement), undefined);
  assert.ok(first && second, "moved nodes need their own cleanup");
  assert.equal(catcher.parentElement, parent);
  assert.equal(menu.parentElement, parent);
  first.destroy();
  assert.equal(catcher.parentElement, null);
  assert.equal(menu.parentElement, parent);
  second.destroy();
  assert.equal(menu.parentElement, null);
  assert.deepEqual(parent.children, [contained, ordinary]);
});

test("the Text menu escapes file headers with and without paint containment", () => {
  for (const className of ["diff-scroll", "diff-paint-contained"]) {
    const parent = new ScrollNode();
    const scroll = new ScrollNode();
    const header = new ScrollNode();
    const overlay = new ScrollNode();
    scroll.className = className;
    overlay.ownerDocument = { activeElement: null } as unknown as Document;
    parent.append(scroll);
    scroll.append(header);
    header.append(overlay);
    const moved = placeDiffOverlay(overlay as unknown as HTMLElement, true);
    assert.equal(overlay.parentElement, parent);
    moved!.destroy();
    assert.deepEqual(parent.children, [scroll]);
  }
});

function diffScrollFixture(t: TestContext) {
  const frame = new Map<number, () => void>();
  let nextFrame = 0;
  const flush = () => {
    const pending = [...frame.values()];
    frame.clear();
    pending.forEach(callback => callback());
  };
  const createElement = (tag: string) => {
    const node = new ScrollNode(tag);
    node.ownerDocument = doc as unknown as Document;
    return node;
  };
  const doc = Object.assign(new EventTarget(), {
    createElement,
    createElementNS: (_namespace: string, tag: string) => createElement(tag),
    activeElement: null as ScrollNode | null,
  });
  let resize = (_entries: { target: ScrollNode }[]) => {};
  let mutate = (_records: { type: string; target: ScrollNode; addedNodes?: ScrollNode[]; removedNodes?: ScrollNode[] }[]) => {};
  const observed = new Set<ScrollNode>();
  const globals = {
    document: doc,
    window: new EventTarget(),
    Element: ScrollNode,
    getComputedStyle: () => ({ paddingRight: "0" }),
    ResizeObserver: class {
      constructor(callback: typeof resize) { resize = callback; }
      observe(node: ScrollNode) { observed.add(node); }
      unobserve(node: ScrollNode) { observed.delete(node); }
      disconnect() { observed.clear(); }
    },
    MutationObserver: class {
      constructor(callback: typeof mutate) { mutate = callback; }
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (callback: () => void) => { frame.set(++nextFrame, callback); return nextFrame; },
    cancelAnimationFrame: (id: number) => frame.delete(id),
  };
  const restore = Object.entries(globals).map(([key, value]) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    return () => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key);
  });
  let destroy = () => {};
  t.after(() => { destroy(); restore.forEach(restoreGlobal => restoreGlobal()); });
  const owner = new ScrollNode();
  const root = new ScrollNode();
  root.className = "diff-paint-contained";
  owner.append(root);
  return {
    root, owner, doc, observed, flush,
    start() { destroy = diffScroll(root as unknown as HTMLElement, 0).destroy; flush(); },
    stop() { destroy(); destroy = () => {}; },
    resize(...targets: ScrollNode[]) { resize(targets.map(target => ({ target }))); flush(); },
    mutate(target: ScrollNode, addedNodes: ScrollNode[] = [], removedNodes: ScrollNode[] = []) {
      mutate([{ type: "childList", target, addedNodes, removedNodes }]);
      flush();
    },
    changeAttribute(target: ScrollNode) { mutate([{ type: "attributes", target }]); flush(); },
  };
}

test("diff rail skips collapsed files and remeasures geometry without rebuilding on resize", (t) => {
  const { root, owner, doc, observed, flush, start, stop, resize, mutate, changeAttribute } = diffScrollFixture(t);
  const closed = new ScrollNode("section");
  const closedHeader = new ScrollNode("header");
  const open = new ScrollNode("section");
  const openHeader = new ScrollNode("header");
  const mark = new ScrollNode();
  closed.className = "file shut";
  open.className = "file";
  open.box = { top: 40, height: 400 };
  openHeader.box = { top: 40, height: 34 };
  mark.box = { top: 90, height: 60 };
  mark.dataset.diffChange = "file · Change";
  closed.append(closedHeader);
  open.append(openHeader, mark);
  root.append(closed, open);

  start();
  assert.equal(observed.has(closed), false);
  assert.equal(closedHeader.boxReads, 0);
  assert.equal(observed.has(open), true);
  const rail = root.querySelector(".diff-rail")!;
  const button = rail.children[0];
  const queries = root.queries;
  const geometryReads = mark.boxReads;
  assert.equal(button.ariaWrites, 1);
  assert.equal(button.classList.contains("visible"), true);

  mark.box.top = 200;
  resize(mark);
  assert.equal(root.queries, queries);
  assert.equal(mark.boxReads, geometryReads + 1);
  assert.equal(button.ariaWrites, 1);
  assert.equal(button.classList.contains("visible"), false);

  root.scrollTop = 120;
  root.dispatchEvent(new Event("scroll"));
  flush();
  assert.equal(open.dataset.stuck, "");
  assert.equal(closed.dataset.stuck, undefined);
  assert.equal(mark.boxReads, geometryReads + 1);

  const hunk = new ScrollNode();
  hunk.className = "hunk";
  mark.append(hunk);
  mutate(mark, [hunk]);
  const action = new ScrollNode("button");
  hunk.append(action);
  mutate(hunk, [action]);
  const fold = new ScrollNode();
  open.append(fold);
  mutate(open, [fold]);
  assert.equal(root.queries, queries, "inline controls do not rebuild the rail");

  const extra = new ScrollNode();
  extra.dataset.diffChange = "file · Another change";
  open.append(extra);
  mutate(open, [extra]);
  doc.activeElement = button;
  const moves = button.moves;
  open.append(mark);
  mutate(open, [mark], [mark]);
  assert.equal(rail.children[1], button);
  assert.equal(button.moves, moves, "the active button stays connected during reordering");
  assert.equal(button.tabIndex, 0);

  open.classList.add("shut");
  mark.remove();
  extra.remove();
  changeAttribute(open);
  assert.equal(observed.has(open), false);
  assert.equal(open.dataset.stuck, undefined);
  assert.equal(rail.children.length, 0);

  const preview = owner.children[1];
  assert.equal(preview.className, "diff-preview");
  stop();
  assert.deepEqual(owner.children, [root]);
});

test("expanding the Amend list updates rail positions without rescanning the files", (t) => {
  const { root, start, mutate } = diffScrollFixture(t);
  const amend = new ScrollNode();
  const list = new ScrollNode();
  const file = new ScrollNode("section");
  file.className = "file";
  file.box = { top: 20, height: 300 };
  const header = new ScrollNode("header");
  header.box = { top: 20, height: 34 };
  const mark = new ScrollNode();
  mark.box = { top: 70, height: 20 };
  mark.dataset.diffChange = "file · Change";
  file.append(header, mark);
  root.append(amend, file);
  root.scrollTop = 40;
  start();
  const button = root.querySelector(".diff-rail")!.children[0];
  const queries = root.queries;
  assert.equal(file.dataset.stuck, "");
  assert.equal(button.classList.contains("visible"), true);

  amend.append(list);
  for (const node of [file, header, mark]) node.box.top += 140;
  mutate(amend, [list]);
  assert.equal(root.queries, queries);
  assert.equal(file.dataset.stuck, undefined);
  assert.equal(button.classList.contains("visible"), false);

  list.remove();
  for (const node of [file, header, mark]) node.box.top -= 140;
  mutate(amend, [], [list]);
  assert.equal(root.queries, queries);
  assert.equal(file.dataset.stuck, "");
  assert.equal(button.classList.contains("visible"), true);
});

test("diff rail tracks downstream files without rereading their marks after a local resize", (t) => {
  const { root, flush, start, resize } = diffScrollFixture(t);
  const first = new ScrollNode("section");
  const second = new ScrollNode("section");
  const firstHeader = new ScrollNode("header");
  const secondHeader = new ScrollNode("header");
  const firstMark = new ScrollNode();
  const secondMark = new ScrollNode();
  first.className = second.className = "file";
  first.box = { top: 10, height: 110 };
  second.box = { top: 120, height: 200 };
  firstHeader.box = { top: 10, height: 34 };
  secondHeader.box = { top: 120, height: 32 };
  firstMark.box = { top: 50, height: 20 };
  secondMark.box = { top: 155, height: 40 };
  firstMark.dataset.diffChange = "first · Change";
  secondMark.dataset.diffChange = "second · Change";
  first.append(firstHeader, firstMark);
  second.append(secondHeader, secondMark);
  root.append(first, second);

  start();
  const [firstButton, secondButton] = root.querySelector(".diff-rail")!.children;
  const firstMarkReads = firstMark.boxReads;
  const secondMarkReads = secondMark.boxReads;
  const secondHeaderReads = secondHeader.boxReads;
  const scroll = (top: number) => {
    root.scrollTop = top;
    root.dispatchEvent(new Event("scroll"));
    flush();
  };
  scroll(145);
  assert.equal(second.dataset.stuck, "");
  assert.equal(secondButton.classList.contains("visible"), true);

  first.box.height += 150;
  firstMark.box = { top: 180, height: 65 };
  second.box.top += 150;
  secondMark.box.top += 150;
  resize(first, firstMark);
  assert.equal(first.dataset.stuck, "");
  assert.equal(second.dataset.stuck, undefined);
  assert.equal(firstButton.classList.contains("visible"), true);
  assert.equal(secondButton.classList.contains("visible"), false);
  assert.equal(firstMark.boxReads, firstMarkReads + 1);
  assert.equal(secondMark.boxReads, secondMarkReads);
  assert.equal(secondHeader.boxReads, secondHeaderReads);

  secondButton.dispatchEvent(new Event("click"));
  assert.equal(root.scrollTop, 273);
  scroll(root.scrollTop);
  assert.equal(second.dataset.stuck, "");
  assert.equal(secondButton.classList.contains("visible"), true);

  const readsAfterJump = secondMark.boxReads;
  root.clientHeight = 120;
  secondMark.box.top = 400;
  resize(firstMark, root);
  assert.equal(secondMark.boxReads, readsAfterJump + 1);
  assert.equal(secondHeader.boxReads, secondHeaderReads + 1);
  assert.equal(secondButton.classList.contains("visible"), false);
});

test("paint containment, sticky expanded headers and preview layer remain in place", () => {
  const css = fs.readFileSync(new URL("../src/diff-scroll.css", import.meta.url), "utf8");
  assert.match(css, /\.diff-paint-contained\s*\{[^}]*contain:\s*paint;/);
  const layer = Number(css.match(/\.diff-preview\s*\{[^}]*z-index:\s*(\d+);/)?.[1]);
  assert.ok(layer > 3 && layer < 19);
  const view = fs.readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8");
  assert.match(view, /^\s*header\s*\{[^}]*position:\s*sticky;/m);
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
