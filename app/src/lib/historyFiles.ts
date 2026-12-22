import type { Snippet } from "svelte";
import { fileListDefaults, fileRowHeight } from "./fileListSettings.ts";

export type HistoryFileTitle = Snippet<[filterCount: number]>;
export type HistoryFilePane = Snippet<[HistoryFilesViewport, HistoryFileTitle]>;

export const HISTORY_FILE_ROW = fileRowHeight("file");
export const HISTORY_TITLE_GAP = 13;

// Pin when the filter button reaches its final position below the day divider.
export function historyTitleVisible(top: number, bottom: number, visibleTop: number) {
  const titleTop = visibleTop + HISTORY_TITLE_GAP;
  return titleTop >= top + fileListDefaults.filterPaddingTop && titleTop < bottom;
}

// The mockup starts at the capsule edge. Offset the rail by the commit lane,
// but clear every passing lane with the list itself.
export function historyFileGeometry(firstLane: number, lane: number, outerLane: number, edge: number, settings = fileListDefaults) {
  return {
    inset: settings.inset + outerLane - firstLane,
    guideLeft: edge + settings.guideX + lane - firstLane,
    guideWidth: settings.guideWidth,
  };
}

export type HistoryFileRow = { key: string };
export type HistoryFilePosition = { key: string; index: number };
export type HistoryFileLocation = { block: HTMLElement; index: number };
type HistoryFileBlock = { rows(): readonly HistoryFileRow[]; top(): number; offsets?(): readonly number[] | undefined };

// Only mixed blocks need a table. Each step includes the gap before the next row.
export function historyFileOffsets<T>(rows: readonly T[], height: (row: T) => number) {
  const offsets = [0];
  for (const row of rows) offsets.push(offsets[offsets.length - 1] + height(row) + fileListDefaults.rowGap);
  return offsets;
}

// Fractional row coordinates let both ends of a viewport round outwards.
export function historyFileCoordinate(y: number, height: number, offsets?: readonly number[]) {
  if (!offsets || y < 0) return y / height;
  let low = 0, high = offsets.length - 1;
  if (y >= offsets[high]) return high;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (offsets[mid] <= y) low = mid;
    else high = mid;
  }
  return low + (y - offsets[low]) / (offsets[high] - offsets[low]);
}

export type HistoryFilesViewport = {
  node: HTMLDivElement | undefined;
  top: number;
  height: number;
  layout: unknown;
  rowHeight?: number;
  scrollPadding?: number;
  scrollTo(top: number): void;
  lists: Map<HTMLElement, HistoryFileBlock>;
  onBoundary?: (direction: 1 | -1) => void;
};

export function historyFileStep(view: HistoryFilesViewport) {
  return (view.rowHeight ?? HISTORY_FILE_ROW) + fileListDefaults.rowGap;
}

// Include gaps between rows, never after the final row.
export function historyFileHeight(count: number, step: number, offsets?: readonly number[]) {
  return count ? (offsets?.[count] ?? count * step) - fileListDefaults.rowGap : 0;
}

export const historyFileKey = (group: string, value: string) => JSON.stringify([group, value]);

// Distinct Git names can decode to the same text. Use a separate numeric key
// space for those rows only. Never pass a render key to a Git action.
export const fileRenderKey = (key: string, index: number) => key.includes("\ufffd") ? index : key;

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

export function historyFileAt(view: HistoryFilesViewport, top: number, nearest = false) {
  const step = historyFileStep(view);
  type Hit = { key: string; top: number; location: HistoryFileLocation };
  let closest: Hit | undefined;
  for (const [node, block] of view.lists) {
    const start = block.top();
    const rows = block.rows();
    const offsets = block.offsets?.();
    if (!nearest && top >= start + historyFileHeight(rows.length, step, offsets)) continue;
    const at = Math.floor(historyFileCoordinate(top - start, step, offsets));
    const index = nearest ? Math.max(0, Math.min(at, rows.length - 1)) : at;
    const row = rows[index];
    if (!row) continue;
    const hit = { key: row.key, top: start + (offsets?.[index] ?? index * step), location: { block: node, index } };
    if (index === at) return hit;
    if (!closest || Math.abs(hit.top - top) < Math.abs(closest.top - top)) closest = hit;
  }
  return closest;
}

function historyFileBounds(view: HistoryFilesViewport, key: string, location?: HistoryFileLocation) {
  function bounds(block: HistoryFileBlock, index: number, start: number) {
    const offsets = block.offsets?.();
    return {
      top: start + (offsets?.[index] ?? index * step),
      bottom: start + historyFileHeight(index + 1, step, offsets),
    };
  }
  const step = historyFileStep(view);
  const known = location && view.lists.get(location.block);
  if (known && known.rows()[location.index]?.key === key) {
    return bounds(known, location.index, known.top());
  }
  for (const [node, block] of view.lists) {
    const i = block.rows().findIndex((row) => row.key === key);
    if (i !== -1) return bounds(block, i, historyListTop(view, node));
  }
}

export function historyFileTop(view: HistoryFilesViewport, key: string, location?: HistoryFileLocation): number | undefined {
  return historyFileBounds(view, key, location)?.top;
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
  const bounds = historyFileBounds(view, key, location);
  if (!bounds) return;
  // Leave the same room for the pinned title as the viewport's scroll padding.
  const revealTop = bounds.top - (view.scrollPadding ?? HISTORY_FILE_ROW);
  const scrollTop = location ? view.top : view.node.scrollTop;
  if (revealTop < scrollTop) view.scrollTo(revealTop);
  else if (bounds.bottom > scrollTop + view.height) view.scrollTo(bounds.bottom - view.height);
}
