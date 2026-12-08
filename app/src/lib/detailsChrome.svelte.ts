import { listen } from "@tauri-apps/api/event";
import { api, settings } from "./api";
import { applyDetailsChrome, detailsChromeEqual, type DetailsChrome } from "./detailsChrome";
import type { AllSettings } from "./types";
import { resizeSplitter } from "./resizeSplitter";

/** One copy for this window. Every repository tab reads and writes it. */
export const detailsChrome = $state<DetailsChrome>({
  panelWidth: null,
  detailsHidden: false,
  changesExpanded: false,
});

let epoch = 0;
let loading: Promise<void> | null = null;
let listening = false;
let editingWidth = false;
let widthTurn = 0;
// Events and write acknowledgements can arrive while a different width is being previewed.
let confirmedWidth: number | null = null;
let widthRevision = -1;

function readChrome(): DetailsChrome {
  return {
    panelWidth: detailsChrome.panelWidth,
    detailsHidden: detailsChrome.detailsHidden,
    changesExpanded: detailsChrome.changesExpanded,
  };
}

function writeChrome(next: DetailsChrome) {
  detailsChrome.panelWidth = next.panelWidth;
  detailsChrome.detailsHidden = next.detailsHidden;
  detailsChrome.changesExpanded = next.changesExpanded;
}

/** A drag or a toggle happened here, so a settings read already in flight must not put the old value back. */
export function noteDetailsChromeEdit() {
  epoch++;
}

function rememberWidth(value: unknown, revision: number) {
  if (revision <= widthRevision) return false;
  const before = { ...readChrome(), panelWidth: confirmedWidth };
  const after = applyDetailsChrome(before, settings.detailsWidth, value);
  if (before === after) return false;
  widthRevision = revision;
  confirmedWidth = after.panelWidth;
  return true;
}

export function resizeDetailsChrome(event: PointerEvent, widthFor: (delta: number) => number) {
  resizeSplitter(event, (delta) => {
    editingWidth = true;
    widthTurn++;
    noteDetailsChromeEdit();
    detailsChrome.panelWidth = widthFor(delta);
  }, () => {
    if (detailsChrome.panelWidth === null) return;
    const width = Math.round(detailsChrome.panelWidth);
    const mine = ++widthTurn;
    editingWidth = true;
    const settle = () => {
      if (mine !== widthTurn) return;
      editingWidth = false;
      detailsChrome.panelWidth = confirmedWidth;
    };
    void api.setSetting(settings.detailsWidth, width).then((revision) => {
      rememberWidth(width, revision);
      settle();
    }, settle);
  });
}

function followSettings() {
  if (listening) return;
  listening = true;
  listen<{ key: string; value: unknown; revision: number }>("settings-changed", ({ payload }) => {
    if (payload.key === settings.detailsWidth) {
      if (!rememberWidth(payload.value, payload.revision)) return;
      epoch++;
      if (!editingWidth) detailsChrome.panelWidth = confirmedWidth;
      return;
    }
    const next = applyDetailsChrome(readChrome(), payload.key, payload.value);
    if (detailsChromeEqual(readChrome(), next)) return;
    epoch++;
    writeChrome(next);
  }).catch(() => {
    listening = false;
  });
  listen<AllSettings>("settings-replaced", ({ payload: { values, revision } }) => {
    let next = readChrome();
    const width = values[settings.detailsWidth] ?? values[settings.changesWidth] ?? null;
    if (rememberWidth(width, revision) && !editingWidth) next.panelWidth = confirmedWidth;
    for (const key of [settings.detailsHidden, settings.changesExpanded]) {
      next = applyDetailsChrome(next, key, values[key] ?? null);
    }
    epoch++;
    if (!detailsChromeEqual(readChrome(), next)) writeChrome(next);
  }).catch(() => {});
}

/** Read the saved panel once. A later edit, here or in another window, wins over this read. */
export function loadDetailsChrome() {
  if (loading) return loading;
  followSettings();
  const mine = epoch;
  loading = Promise.all([
    api.getSetting<number>(settings.detailsWidth),
    api.getSetting<number>(settings.changesWidth),
    api.getSetting<boolean>(settings.detailsHidden),
    api.getSetting<boolean>(settings.changesExpanded),
  ]).then(([details, changes, hidden, expanded]) => {
    const width = typeof details === "number" ? details : changes;
    if (typeof width === "number") rememberWidth(width, 0);
    if (mine !== epoch) return;
    let next = { ...readChrome(), panelWidth: confirmedWidth };
    if (typeof hidden === "boolean") next = applyDetailsChrome(next, settings.detailsHidden, hidden);
    if (typeof expanded === "boolean") next = applyDetailsChrome(next, settings.changesExpanded, expanded);
    if (mine !== epoch) return;
    writeChrome(next);
  }).catch(() => {
    loading = null;
  });
  return loading;
}
