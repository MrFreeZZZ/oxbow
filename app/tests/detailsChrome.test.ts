import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { resizeSplitter } from "../src/lib/resizeSplitter.ts";
import {
  applyDetailsChrome,
  clampSidebarWidth,
  CHANGES_EXPANDED_KEY,
  DETAILS_HIDDEN_KEY,
  DETAILS_PANEL_MIN,
  DETAILS_WIDTH_KEY,
  GRAPH_MIN,
  SIDEBAR_WIDTH_KEY,
  detailsChromeEqual,
  type DetailsChrome,
} from "../src/lib/detailsChrome.ts";

const fresh = (): DetailsChrome => ({ panelWidth: null, sidebarWidth: null, detailsHidden: false, changesExpanded: false });

test("the sidebar accepts finite widths, clamps both ends and resets independently", () => {
  const saved = applyDetailsChrome(fresh(), DETAILS_WIDTH_KEY, 480);
  const side = (value: unknown) => applyDetailsChrome(saved, SIDEBAR_WIDTH_KEY, value);
  assert.equal(side(200).sidebarWidth, 220);
  assert.equal(side(317.8).sidebarWidth, 318);
  assert.equal(side(900).sidebarWidth, 400);
  assert.equal(side(NaN), saved);
  assert.equal(side("300"), saved);
  assert.ok(!detailsChromeEqual(saved, side(310)));
  assert.deepEqual(applyDetailsChrome(side(310), SIDEBAR_WIDTH_KEY, null), saved);
});

test("one details panel is what every open repository tab reads", () => {
  let shared = fresh();
  const tabA = () => shared;
  const tabB = () => shared;
  shared = applyDetailsChrome(shared, DETAILS_WIDTH_KEY, 480);
  shared = applyDetailsChrome(shared, DETAILS_HIDDEN_KEY, true);
  assert.equal(tabA().panelWidth, 480);
  assert.equal(tabB().panelWidth, 480);
  assert.equal(tabA().detailsHidden, true);
  shared = applyDetailsChrome(shared, CHANGES_EXPANDED_KEY, true);
  assert.equal(tabB().changesExpanded, true);
  assert.equal(tabA().panelWidth, 480);
});

test("a later edit keeps the width a stale tab used to remember", () => {
  const saved = applyDetailsChrome(fresh(), DETAILS_WIDTH_KEY, 200);
  const fromDisk = applyDetailsChrome(fresh(), DETAILS_WIDTH_KEY, 510);
  assert.ok(saved.panelWidth !== null && saved.panelWidth >= DETAILS_PANEL_MIN);
  assert.equal(fromDisk.panelWidth, 510);
  assert.equal(applyDetailsChrome(fromDisk, "oxbow.fetch.auto", false).panelWidth, 510);
  assert.equal(applyDetailsChrome(fromDisk, DETAILS_WIDTH_KEY, null).panelWidth, null);
  assert.equal(applyDetailsChrome(fromDisk, DETAILS_HIDDEN_KEY, null).detailsHidden, false);
  assert.ok(!detailsChromeEqual(saved, fromDisk));
});

test("the repository window keeps a single details panel", () => {
  const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
  assert.match(app, /detailsChrome\.panelWidth/);
  assert.match(app, /detailsChrome\.detailsHidden/);
  assert.match(app, /detailsChrome\.changesExpanded/);
  assert.doesNotMatch(app, /let panelWidth = \$state/);
  assert.doesNotMatch(app, /let detailsHidden = \$state/);
  assert.doesNotMatch(app, /let changesExpanded = \$state/);
});

async function resizeFixture() {
  const script = fs.readFileSync(new URL("../src/lib/detailsChrome.svelte.ts", import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  const js = compileModule(ts.transpile(script, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), {
    filename: "detailsChrome.svelte.js", generate: "client",
  }).js.code.replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  const writes: { key: string; value: unknown; result: ReturnType<typeof Promise.withResolvers<{ revision: number }>> }[] = [];
  const settings = { detailsWidth: DETAILS_WIDTH_KEY, sidebarWidth: SIDEBAR_WIDTH_KEY, detailsHidden: DETAILS_HIDDEN_KEY, changesExpanded: CHANGES_EXPANDED_KEY };
  const api = {
    getSetting: async (key: string) => key === DETAILS_WIDTH_KEY ? 420 : key === SIDEBAR_WIDTH_KEY ? 310 : null,
    setSetting: (key: string, value: unknown) => {
      const result = Promise.withResolvers<{ revision: number }>();
      writes.push({ key, value, result });
      return result.promise;
    },
  };
  const load = Function("$", "api", "settings", "listen", "applyDetailsChrome", "detailsChromeEqual", "resizeSplitter", "DETAILS_PANEL_MIN", "GRAPH_MIN",
    `${js}; return { detailsChrome, loadDetailsChrome, resizeDetailsChrome, resizeSidebar, setSidebarWidth };`)(
    runtime, api, settings, async (event: string, handler: (event: { payload: unknown }) => void) => listeners.set(event, handler),
    applyDetailsChrome, detailsChromeEqual, resizeSplitter, DETAILS_PANEL_MIN, GRAPH_MIN,
  );
  await load.loadDetailsChrome();
  assert.equal(load.detailsChrome.panelWidth, 420);

  const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
  const from = app.indexOf("  function startResize(");
  const resize = ts.transpile(app.slice(from, app.indexOf("  $effect", from)), { target: ts.ScriptTarget.ES2022 });
  const start = Function("shownPanelWidth", "PANEL_MIN", "panelMax", "panelBonus", "resizeDetailsChrome", `${resize}; return startResize;`)(
    420, DETAILS_PANEL_MIN, 600, 0, load.resizeDetailsChrome,
  );
  const target = Object.assign(new EventTarget(), {
    ownerDocument: new EventTarget(),
    setPointerCapture() {}, setAttribute() {}, removeAttribute() {},
  });
  const emit = (event: string, clientX = 0) => {
    target.dispatchEvent(Object.assign(new Event(event), { pointerId: 1, clientX }));
  };
  const snapshot = (width: number, revision: number, side?: number) => listeners.get("settings-replaced")!({
    payload: { values: { [DETAILS_WIDTH_KEY]: width, [SIDEBAR_WIDTH_KEY]: side, [CHANGES_EXPANDED_KEY]: true }, revision, problem: null },
  });

  const changed = (width: number | null, revision: number) => listeners.get("settings-changed")!({
    payload: { key: DETAILS_WIDTH_KEY, value: width, revision },
  });
  const drag = (clientX: number) => {
    start({ button: 0, isPrimary: true, clientX: 100, currentTarget: target, pointerId: 1 });
    emit("pointermove", clientX);
  };
  const split = (windowWidth: number) => {
    const sidebarWidth = load.detailsChrome.sidebarWidth;
    const contentWidth = windowWidth - sidebarWidth;
    const max = contentWidth - GRAPH_MIN;
    return { sidebarWidth, contentWidth, panelWidth: Math.min(load.detailsChrome.panelWidth ?? max, max) };
  };
  const step = (delta: number, windowWidth: number) => {
    const current = split(windowWidth);
    load.setSidebarWidth(clampSidebarWidth(current.sidebarWidth + delta), current);
  };
  const dragSidebar = (delta: number, windowWidth?: number) => {
    const from = load.detailsChrome.sidebarWidth;
    load.resizeSidebar({ button: 0, isPrimary: true, clientX: from, currentTarget: target, pointerId: 1 },
      (dx: number) => clampSidebarWidth(from + dx), windowWidth ? split(windowWidth) : null);
    emit("pointermove", from + delta);
    return (dx: number) => emit("pointermove", from + dx);
  };
  return { chrome: load.detailsChrome as DetailsChrome, drag, dragSidebar, step, split, snapshot, changed, release: () => emit("pointerup"), writes };
}

test("the docked sidebar preserves the displayed proportions and saves both widths on release", async () => {
  const panel = await resizeFixture();
  const move = panel.dragSidebar(50, 1360);
  assert.deepEqual(panel.split(1360), { sidebarWidth: 360, contentWidth: 1000, panelWidth: 400 });
  move(-60);
  assert.deepEqual(panel.split(1360), { sidebarWidth: 250, contentWidth: 1110, panelWidth: 444 });
  assert.equal(panel.writes.length, 0);
  panel.release();
  assert.deepEqual(panel.writes.map(({ key, value }) => [key, value]), [[SIDEBAR_WIDTH_KEY, 250], [DETAILS_WIDTH_KEY, 444]]);
  for (const [i, write] of panel.writes.entries()) write.result.resolve({ revision: i + 1 });
  await Promise.resolve();
  panel.step(16, 1360);
  assert.equal(panel.chrome.panelWidth, 438);
  panel.step(16, 1360);
  assert.equal(panel.chrome.panelWidth, 431, "round only the final width");
});

test("the sidebar restores the split after either pane reaches its minimum", async () => {
  const panel = await resizeFixture();
  for (const [start, minimum] of [[325, 320], [505, 420]]) {
    panel.snapshot(start, start, 310);
    panel.dragSidebar(90, 1180);
    assert.equal(panel.chrome.panelWidth, minimum);
    panel.release();
    panel.dragSidebar(-90, 1180);
    assert.equal(panel.chrome.panelWidth, start);
    panel.release();
    for (const write of panel.writes.splice(0)) write.result.resolve({ revision: start + 1 });
    await Promise.resolve();
  }
});

test("a clamped or default panel scales from its visible width when the sidebar shrinks", async () => {
  for (const width of [null, 1000]) {
    const panel = await resizeFixture();
    panel.changed(width, 1);
    panel.dragSidebar(-90, 1180);
    assert.equal(panel.chrome.panelWidth, 563);
  }
});

test("an overlay sidebar drag saves on release while the details panel keeps receiving its own width", async () => {
  const panel = await resizeFixture();
  assert.equal(panel.chrome.sidebarWidth, 310);
  panel.dragSidebar(36);
  panel.snapshot(540, 2, 230);
  assert.equal(panel.chrome.sidebarWidth, 346);
  assert.equal(panel.chrome.panelWidth, 540);
  assert.equal(panel.writes.length, 0);
  panel.release();
  assert.equal(panel.writes[0].key, SIDEBAR_WIDTH_KEY);
  assert.equal(panel.writes[0].value, 346);
  panel.writes[0].result.resolve({ revision: 3 });
  await Promise.resolve();
  panel.snapshot(540, 2, 230);
  assert.equal(panel.chrome.sidebarWidth, 346);
  panel.snapshot(500, 4);
  assert.equal(panel.chrome.sidebarWidth, null);
  assert.equal(panel.chrome.panelWidth, 500);
});

test("a settings snapshot during dragging keeps the details width that release saves", async () => {
  const panel = await resizeFixture();
  panel.drag(40);
  assert.equal(panel.chrome.panelWidth, 480);
  panel.snapshot(420, 1);
  assert.equal(panel.chrome.panelWidth, 480);
  assert.equal(panel.chrome.changesExpanded, true);
  panel.release();
  assert.equal(panel.writes[0].key, DETAILS_WIDTH_KEY);
  assert.equal(panel.writes[0].value, 480);
  panel.writes[0].result.resolve({ revision: 2 });
  await Promise.resolve();
  panel.snapshot(520, 3);
  assert.equal(panel.chrome.panelWidth, 520, "snapshots still apply after the drag ends");
});

test("a rejected width restores the newest confirmed width that arrived during the drag", async () => {
  const panel = await resizeFixture();
  panel.drag(40);
  panel.changed(430, 2);
  panel.snapshot(420, 1);
  assert.equal(panel.chrome.panelWidth, 480);
  panel.release();
  panel.writes[0].result.reject(new Error("Disk full"));
  await Promise.resolve();
  assert.equal(panel.chrome.panelWidth, 430);
});

test("failed width writes cannot undo a later drag or a later confirmed width", async () => {
  const panel = await resizeFixture();
  panel.drag(40);
  panel.changed(430, 1);
  panel.release();

  panel.drag(10);
  panel.writes[0].result.reject(new Error("First write failed"));
  await Promise.resolve();
  assert.equal(panel.chrome.panelWidth, 510);
  panel.release();

  panel.changed(460, 2);
  panel.writes[1].result.reject(new Error("Second write failed"));
  await Promise.resolve();
  assert.equal(panel.chrome.panelWidth, 460);
});

test("a failed second drag can restore the first write acknowledged without a settings event", async () => {
  const panel = await resizeFixture();
  panel.drag(40);
  panel.release();
  panel.drag(10);
  panel.release();

  panel.writes[0].result.resolve({ revision: 1 });
  await Promise.resolve();
  assert.equal(panel.chrome.panelWidth, 510);
  panel.writes[1].result.reject(new Error("Second write failed"));
  await Promise.resolve();
  assert.equal(panel.chrome.panelWidth, 480);
});
