import { tick } from "svelte";
import { historyFileIndex, historyFilePosition, revealHistoryFile, type HistoryFileLocation, type HistoryFilesViewport } from "./historyFiles";
import { pressed } from "./shortcuts";
import { keyFocus } from "./tabs";

const rowButton = "button[data-file-focus]";

export function fileFocusOrigin(event: KeyboardEvent): HTMLButtonElement | null {
  const target = event.target;
  return target instanceof HTMLButtonElement && target.matches(rowButton) ? target : null;
}

export function fileFocusDirection(event: KeyboardEvent): 1 | -1 | 0 {
  return pressed("nextFile", event) ? 1 : pressed("previousFile", event) ? -1 : 0;
}

export function activateFile(event: KeyboardEvent, open: () => void, enter = false) {
  if (pressed("openFileDiff", event) || enter && plainEnter(event) && !fileFocusDirection(event)) {
    event.preventDefault();
    if (!event.repeat) open();
  } else if ((event.key === " " || event.key === "Enter") && !fileFocusDirection(event)) {
    // The row button's native activation must follow the configured shortcut.
    event.preventDefault();
  }
}

export function plainEnter(event: KeyboardEvent): boolean {
  return event.key === "Enter" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

export function focusFileRow(root: HTMLElement, key: string, from: HTMLElement, location?: HistoryFileLocation) {
  const selector = `${rowButton}[data-file-focus="${CSS.escape(key)}"]`;
  // The permanent headings have no position in the virtualized rows.
  const permanent = !location && root.querySelector(selector)?.closest(".history-file-rows") === null;
  if (!permanent) revealHistoryFile(root, key, location);
  const focus = () => {
    if (document.activeElement !== from) return true;
    const target = root.querySelector<HTMLButtonElement>(selector);
    if (!target) return false;
    keyFocus(target, !!location);
    return true;
  };
  if (!focus()) void tick().then(focus);
}

function fileSections(root: HTMLElement) {
  return [...root.querySelectorAll<HTMLElement>(`.history-file-rows, ${rowButton}`)]
    .filter((node) => !node.closest("[data-history-file-key]"));
}

function focusFileSection(root: HTMLElement, view: HistoryFilesViewport, section: HTMLElement, from: HTMLElement, by: 1 | -1) {
  const key = section.dataset.fileFocus;
  if (key !== undefined) {
    focusFileRow(root, key, from);
    return true;
  }
  const rows = view.lists.get(section)?.rows() ?? [];
  const index = by === 1 ? 0 : rows.length - 1;
  const row = rows[index];
  if (!row) return false;
  focusFileRow(root, row.key, from, { block: section, index });
  return true;
}

export function focusHistoryFileEdge(root: HTMLElement, view: HistoryFilesViewport, from: HTMLElement, by: 1 | -1) {
  const sections = fileSections(root);
  if (by === -1) sections.reverse();
  return sections.some((section) => focusFileSection(root, view, section, from, by));
}

/** History renders only a window of each file group. Navigate the complete rows of each
 * mounted group, with the permanent headings in their DOM order. */
export function moveHistoryFileFocus(event: KeyboardEvent, view: HistoryFilesViewport) {
  const target = event.target;
  if (!(target instanceof HTMLButtonElement) || event.defaultPrevented) return;
  // Compare's SHA button uses its own activation and shares the file row's arrow navigation.
  const from = fileFocusOrigin(event) ?? target.closest("[data-file-row]")?.querySelector<HTMLButtonElement>(rowButton);
  if (!from || (from !== target && (event.key === " " || event.key === "Enter"))) return;
  const by = fileFocusDirection(event);
  if (!by) return;
  event.preventDefault();
  const root = event.currentTarget as HTMLElement;
  const block = from.closest<HTMLElement>(".history-file-rows");
  if (block) {
    const rows = view.lists.get(block)?.rows() ?? [];
    const position = historyFilePosition(from);
    const i = position ? historyFileIndex(rows, position) : -1;
    const next = i === -1 ? undefined : rows[i + by];
    if (next) return focusFileRow(root, next.key, target, { block, index: i + by });
  }
  const sections = fileSections(root);
  const index = sections.indexOf(block ?? from);
  if (index < 0) return;
  for (let i = index + by; i >= 0 && i < sections.length; i += by) {
    if (focusFileSection(root, view, sections[i], target, by)) return;
  }
  view.onBoundary?.(by);
}
