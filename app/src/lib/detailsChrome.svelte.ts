import { listen } from "@tauri-apps/api/event";
import { api, settings } from "./api";
import { applyDetailsChrome, detailsChromeEqual, type DetailsChrome } from "./detailsChrome";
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
let listening = false;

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

  function resize(event: PointerEvent, widthFor: (delta: number) => number) {
    let moved = false;
    resizeSplitter(event, (delta) => {
      moved = true;
      editing = true;
      turn++;
      detailsChrome[field] = widthFor(delta);
    }, () => {
      const width = detailsChrome[field];
      if (!moved || width === null) return;
      const value = Math.round(width);
      const mine = turn;
      const settle = () => {
        if (mine !== turn) return;
        editing = false;
        detailsChrome[field] = confirmed;
      };
      void api.setSetting(key, value).then((revision) => {
        receive(value, revision);
        settle();
      }, settle);
    });
  }

  return { receive, resize };
}

const panel = savedWidth("panelWidth", settings.detailsWidth);
const sidebar = savedWidth("sidebarWidth", settings.sidebarWidth);
export const resizeDetailsChrome = panel.resize;
export const resizeSidebar = sidebar.resize;

function followSettings() {
  if (listening) return;
  listening = true;
  listen<{ key: string; value: unknown; revision: number }>("settings-changed", ({ payload }) => {
    if (payload.key === settings.detailsWidth) return panel.receive(payload.value, payload.revision);
    if (payload.key === settings.sidebarWidth) return sidebar.receive(payload.value, payload.revision);
    const next = applyDetailsChrome(detailsChrome, payload.key, payload.value);
    if (detailsChromeEqual(detailsChrome, next)) return;
    epoch++;
    Object.assign(detailsChrome, next);
  }).catch(() => {
    listening = false;
  });
  listen<AllSettings>("settings-replaced", ({ payload: { values, revision } }) => {
    panel.receive(values[settings.detailsWidth] ?? values[settings.changesWidth] ?? null, revision);
    sidebar.receive(values[settings.sidebarWidth] ?? null, revision);
    let next = { ...detailsChrome };
    for (const key of [settings.detailsHidden, settings.changesExpanded]) {
      next = applyDetailsChrome(next, key, values[key] ?? null);
    }
    epoch++;
    if (!detailsChromeEqual(detailsChrome, next)) Object.assign(detailsChrome, next);
  }).catch(() => {});
}

/** Read the saved layout once. A later edit, here or in another window, wins over this read. */
export function loadDetailsChrome() {
  if (loading) return loading;
  followSettings();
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
