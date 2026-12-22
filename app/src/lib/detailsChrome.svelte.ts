import { listen } from "@tauri-apps/api/event";
import { api, settings } from "./api";
import { applyDetailsChrome, detailsChromeEqual, DETAILS_PANEL_MIN, GRAPH_MIN, type DetailsChrome } from "./detailsChrome";
import type { AllSettings } from "./types";
import { resizeSplitter } from "./resizeSplitter";

/** One copy for this window. Every repository tab reads and writes it. */
export const detailsChrome = $state<DetailsChrome>({
  panelWidth: null,
  sidebarWidth: null,
  detailsHidden: false,
  changesExpanded: false,
});

let epoch = 0;
let loading: Promise<void> | null = null;
let followingChanges = false, followingReplacements = false;

/** A local toggle wins over a settings read already in flight. */
export function noteDetailsChromeEdit() {
  epoch++;
}

// Each splitter tracks its own drag, pending writes and settings revisions.
function savedWidth(field: "panelWidth" | "sidebarWidth", key: string) {
  let editing = false;
  let turn = 0;
  let confirmed: number | null = null;
  let revision = -1;

  function receive(value: unknown, nextRevision: number) {
    if (nextRevision <= revision) return;
    const next = applyDetailsChrome(detailsChrome, key, value);
    if (next === detailsChrome) return;
    revision = nextRevision;
    confirmed = next[field];
    if (!editing) detailsChrome[field] = confirmed;
  }

  function set(width: number) {
    editing = true;
    turn++;
    detailsChrome[field] = width;
  }

  function save(width: number) {
    const value = Math.round(width);
    const mine = turn;
    const settle = () => {
      if (mine !== turn) return;
      editing = false;
      detailsChrome[field] = confirmed;
    };
    void api.setSetting(key, value).then(({ revision }) => {
      receive(value, revision);
      settle();
    }, settle);
  }

  return { receive, set, save };
}

const panel = savedWidth("panelWidth", settings.detailsWidth);
const sidebar = savedWidth("sidebarWidth", settings.sidebarWidth);

type Split = { sidebarWidth: number; contentWidth: number; panelWidth: number };
// Keep the original fraction across arrow presses and drags, even at a pane's minimum.
let lastSplit: (Split & { share: number }) | null = null;

export function resizeDetailsChrome(event: PointerEvent, widthFor: (delta: number) => number) {
  let width: number | undefined;
  resizeSplitter(event, (delta) => {
    lastSplit = null;
    width = widthFor(delta);
    panel.set(width);
  }, () => {
    if (width !== undefined) panel.save(width);
  });
}

export function setPanelWidth(width: number) {
  lastSplit = null;
  panel.set(width);
  panel.save(width);
}

function panelShare(split: Split) {
  if (lastSplit && lastSplit.sidebarWidth === split.sidebarWidth &&
    lastSplit.contentWidth === split.contentWidth && lastSplit.panelWidth === split.panelWidth) {
    return lastSplit.share;
  }
  return split.panelWidth / split.contentWidth;
}

function sidebarEdit(split: Split | null) {
  const docked = split && { ...split, share: panelShare(split) };
  let side: number | undefined, diff: number | undefined;

  function set(width: number) {
    if (width === (side ?? docked?.sidebarWidth)) return;
    side = width;
    sidebar.set(width);
    if (!docked) return;
    const { share } = docked;
    const contentWidth = docked.contentWidth + docked.sidebarWidth - width;
    const panelWidth = Math.max(DETAILS_PANEL_MIN, Math.min(Math.round(contentWidth * share), contentWidth - GRAPH_MIN));
    lastSplit = { sidebarWidth: width, contentWidth, panelWidth, share };
    if (panelWidth !== (diff ?? docked.panelWidth)) {
      diff = panelWidth;
      panel.set(panelWidth);
    }
  }

  function save() {
    if (side !== undefined) sidebar.save(side);
    if (diff !== undefined) panel.save(diff);
  }

  return { set, save };
}

export function resizeSidebar(event: PointerEvent, widthFor: (delta: number) => number, split: Split | null) {
  const edit = sidebarEdit(split);
  resizeSplitter(event, (delta) => edit.set(widthFor(delta)), edit.save);
}

export function setSidebarWidth(width: number, split: Split | null) {
  const edit = sidebarEdit(split);
  edit.set(width);
  edit.save();
}

function followSettings() {
  if (!followingChanges) {
    followingChanges = true;
    listen<{ key: string; value: unknown; revision: number }>("settings-changed", ({ payload }) => {
      if (payload.key === settings.detailsWidth) return panel.receive(payload.value, payload.revision);
      if (payload.key === settings.sidebarWidth) return sidebar.receive(payload.value, payload.revision);
      const next = applyDetailsChrome(detailsChrome, payload.key, payload.value);
      if (detailsChromeEqual(detailsChrome, next)) return;
      epoch++;
      Object.assign(detailsChrome, next);
    }).catch(() => {
      followingChanges = false;
    });
  }
  if (!followingReplacements) {
    followingReplacements = true;
    listen<AllSettings>("settings-replaced", ({ payload: { values, revision } }) => {
      panel.receive(values[settings.detailsWidth] ?? values[settings.changesWidth] ?? null, revision);
      sidebar.receive(values[settings.sidebarWidth] ?? null, revision);
      let next = { ...detailsChrome };
      for (const key of [settings.detailsHidden, settings.changesExpanded]) {
        next = applyDetailsChrome(next, key, values[key] ?? null);
      }
      epoch++;
      if (!detailsChromeEqual(detailsChrome, next)) Object.assign(detailsChrome, next);
    }).catch(() => { followingReplacements = false; });
  }
}

/** Read the saved layout once. A later edit, here or in another window, wins over this read. */
export function loadDetailsChrome() {
  followSettings();
  if (loading) return loading;
  const mine = epoch;
  loading = Promise.all([
    api.getSetting<number>(settings.detailsWidth),
    api.getSetting<number>(settings.changesWidth),
    api.getSetting<number>(settings.sidebarWidth),
    api.getSetting<boolean>(settings.detailsHidden),
    api.getSetting<boolean>(settings.changesExpanded),
  ]).then(([details, changes, side, hidden, expanded]) => {
    const width = typeof details === "number" ? details : changes;
    panel.receive(width, 0);
    sidebar.receive(side, 0);
    if (mine !== epoch) return;
    let next = { ...detailsChrome };
    if (typeof hidden === "boolean") next = applyDetailsChrome(next, settings.detailsHidden, hidden);
    if (typeof expanded === "boolean") next = applyDetailsChrome(next, settings.changesExpanded, expanded);
    Object.assign(detailsChrome, next);
  }).catch(() => {
    loading = null;
  });
  return loading;
}
