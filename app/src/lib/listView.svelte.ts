// The view and width of file lists are shared by commits and the working copy.

import { emit, listen } from "@tauri-apps/api/event";
import { resizeSplitter } from "./resizeSplitter";

const WIDTH_KEY = "oxbow.changes.filesWidth";
const TREE_KEY = "oxbow.changes.folders";

/** The files column is never narrower than this, and leaves the diff at least `DIFF_MIN`. */
export const FILES_MIN = 200;
const FILES_WIDTH = 268;
const DIFF_MIN = 360;

export const listView = $state({ tree: readTree(), width: readWidth() });

function readTree(): boolean {
  try {
    return localStorage.getItem(TREE_KEY) === "true";
  } catch {
    return false;
  }
}

// Auxiliary WebViews need not share the repository window's local storage.
let ownsStorage = true;
export function followFileListMode(summary: boolean) {
  ownsStorage = !summary;
  const ready = listen<boolean>("file-list-mode", ({ payload }) => {
    if (typeof payload !== "boolean" || listView.tree === payload) return;
    listView.tree = payload;
    if (ownsStorage) saveTree(payload);
  });
  if (summary) {
    void ready.then(() => emit("file-list-mode-request")).catch(() => {});
  } else {
    void ready.then(() => listen("file-list-mode-request", () => {
      void emit("file-list-mode", listView.tree).catch(() => {});
    })).catch(() => {});
  }
}

export function setTree(on: boolean) {
  listView.tree = on;
  if (ownsStorage) saveTree(on);
  void emit("file-list-mode", on).catch(() => {});
}

function saveTree(on: boolean) {
  try {
    if (localStorage.getItem(TREE_KEY) !== String(on)) localStorage.setItem(TREE_KEY, String(on));
  } catch {
    // Lasts until the app quits.
  }
}

function readWidth(): number {
  try {
    const value = Number(localStorage.getItem(WIDTH_KEY));
    return localStorage.getItem(WIDTH_KEY) !== null && Number.isFinite(value) && value >= FILES_MIN ? value : FILES_WIDTH;
  } catch {
    return FILES_WIDTH;
  }
}

/** The width the files column takes in a body this wide: the one kept, cut down while the diff would get too little. */
export function filesWidth(body: number): number {
  if (body <= 0) return Math.round(listView.width);
  return Math.round(Math.max(Math.min(listView.width, body - DIFF_MIN), FILES_MIN));
}

/** Drags the border between the files and the diff; the width is kept once it is let go. */
export function resizeFiles(event: PointerEvent, body: number) {
  // From the width it shows, which a narrow panel may have cut down from the one kept.
  const from = filesWidth(body);
  resizeSplitter(event, (delta) => {
    listView.width = Math.max(Math.min(from + delta, body - DIFF_MIN), FILES_MIN);
  }, () => {
    try {
      localStorage.setItem(WIDTH_KEY, String(Math.round(listView.width)));
    } catch {
      // Lasts until the app quits.
    }
  });
}
