import type { HistoryFileSelection } from "./backStack";

export const HISTORY_FILE_ROW = 24;
export type HistoryFileRow = { key: string };
export type HistoryFilePosition = { key: string; index: number };
export type HistoryFileLocation = { block: HTMLElement; index: number };
type HistoryFileBlock = { rows(): readonly HistoryFileRow[]; top(): number };
export type HistoryFilesViewport = {
  node: HTMLDivElement | undefined;
  top: number;
  height: number;
  layout: unknown;
  rowHeight?: number;
  scrollPadding?: number;
  scrollTo(top: number): void;
  lists: Map<HTMLElement, HistoryFileBlock>;
};

export function shouldCloseHistoryFiles(isSelected: boolean, isOpen: boolean, file: HistoryFileSelection | null): boolean {
  const hasDiffSelection = file && ("path" in file || "shown" in file && (file.shown !== null || file.amend !== null));
  return isSelected && isOpen && !hasDiffSelection;
}

export const historyFileKey = (group: string, value: string) => JSON.stringify([group, value]);

export function historyFilePosition(node: HTMLElement): HistoryFilePosition | null {
  const row = node.closest<HTMLElement>("[data-history-file-key]");
  const key = row?.dataset.historyFileKey;
  return key === undefined ? null : { key, index: Number(row?.dataset.historyFileIndex) };
}

export function historyFileIndex(rows: readonly HistoryFileRow[], position: HistoryFilePosition): number {
  return rows[position.index]?.key === position.key ? position.index : rows.findIndex(({ key }) => key === position.key);
}

export function historyListTop(view: HistoryFilesViewport, node: HTMLElement): number {
  const scroller = view.node;
  return scroller ? node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop : 0;
}

export function historyFileAt(view: HistoryFilesViewport, top: number): { key: string; top: number } | undefined {
  const height = view.rowHeight ?? HISTORY_FILE_ROW;
  for (const [node, block] of view.lists) {
    const start = historyListTop(view, node);
    const i = Math.floor((top - start) / height);
    const row = block.rows()[i];
    if (row) return { key: row.key, top: start + i * height };
  }
}

export function historyFileTop(view: HistoryFilesViewport, key: string, location?: HistoryFileLocation): number | undefined {
  const height = view.rowHeight ?? HISTORY_FILE_ROW;
  const known = location && view.lists.get(location.block);
  if (known && known.rows()[location.index]?.key === key) {
    return known.top() + location.index * height;
  }
  for (const [node, block] of view.lists) {
    const i = block.rows().findIndex((row) => row.key === key);
    if (i !== -1) return historyListTop(view, node) + i * height;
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

export function revealHistoryFile(node: HTMLElement | undefined, key: string, location?: HistoryFileLocation): void {
  if (!node) return;
  const view = fileViews.get(node);
  if (!view?.node) return;
  const top = historyFileTop(view, key, location);
  if (top === undefined) return;
  // Leave the same room for the pinned title as the viewport's scroll padding.
  const revealTop = top - (view.scrollPadding ?? HISTORY_FILE_ROW);
  const height = view.rowHeight ?? HISTORY_FILE_ROW;
  const scrollTop = location ? view.top : view.node.scrollTop;
  if (revealTop < scrollTop) view.scrollTo(revealTop);
  else if (top + height > scrollTop + view.height) view.scrollTo(top + height - view.height);
}
