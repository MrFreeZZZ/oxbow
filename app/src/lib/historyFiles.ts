import type { HistoryFileSelection } from "./backStack";

export const HISTORY_FILE_ROW = 24;
export const HISTORY_FILE_FILTER_MIN = 5;
export type HistoryFileRow = { key: string };
export type HistoryFilesViewport = {
  node: HTMLDivElement | undefined;
  top: number;
  height: number;
  layout: unknown;
  lists: Map<HTMLElement, () => readonly HistoryFileRow[]>;
};

export function shouldCloseHistoryFiles(isSelected: boolean, isOpen: boolean, file: HistoryFileSelection | null): boolean {
  const hasDiffSelection = file && ("path" in file || "shown" in file && (file.shown !== null || file.amend !== null));
  return isSelected && isOpen && !hasDiffSelection;
}

export const historyFileKey = (group: string, value: string) => JSON.stringify([group, value]);

export function historyListTop(view: HistoryFilesViewport, node: HTMLElement): number {
  const scroller = view.node;
  return scroller ? node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop : 0;
}

export function historyFileAt(view: HistoryFilesViewport, top: number): { key: string; top: number } | undefined {
  for (const [node, rows] of view.lists) {
    const start = historyListTop(view, node);
    const i = Math.floor((top - start) / HISTORY_FILE_ROW);
    const row = rows()[i];
    if (row) return { key: row.key, top: start + i * HISTORY_FILE_ROW };
  }
}

export function historyFileTop(view: HistoryFilesViewport, key: string): number | undefined {
  for (const [node, rows] of view.lists) {
    const i = rows().findIndex((row) => row.key === key);
    if (i !== -1) return historyListTop(view, node) + i * HISTORY_FILE_ROW;
  }
}

const fileViews = new WeakMap<HTMLElement, HistoryFilesViewport>();

export function registerHistoryFiles(node: HTMLElement, view: HistoryFilesViewport | undefined) {
  function update(next: HistoryFilesViewport | undefined) {
    if (next) fileViews.set(node, next);
    else fileViews.delete(node);
  }
  update(view);
  return { update, destroy: () => { fileViews.delete(node); } };
}

export function revealHistoryFile(node: HTMLElement | undefined, key: string): void {
  if (!node) return;
  const view = fileViews.get(node);
  if (!view?.node) return;
  const top = historyFileTop(view, key);
  if (top === undefined) return;
  // Leave the same room for the pinned title as the viewport's scroll padding.
  const revealTop = top - HISTORY_FILE_ROW;
  const scrollTop = view.node.scrollTop;
  if (revealTop < scrollTop) view.node.scrollTop = revealTop;
  else if (top + HISTORY_FILE_ROW > scrollTop + view.height) view.node.scrollTop = top + HISTORY_FILE_ROW - view.height;
}
