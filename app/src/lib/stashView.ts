import { compileFileFilter, fileFilterActive, type FileFilterState } from "./fileFilter.ts";
import type { FileChange, StashCheck, StashInfo } from "./types";

export interface StashFilesData {
  tracked: FileChange[];
  untracked: FileChange[];
}

export interface StashRow {
  key: string;
  stash: StashInfo;
  color: number;
  gone: boolean;
  files: StashFilesData | null;
  error: string | null;
  query: FileFilterState;
  shown: StashFilesData | null;
  checked: ReadonlySet<string>;
  conflicts: readonly string[];
}

export type StashTarget = { id: string; path: string | null };
export type StashMenuTarget = FileChange | { path: string; open: boolean; toggle: () => void };
export interface StashState {
  picked: string | null;
  expanded: ReadonlySet<string>;
  target: StashTarget | null;
}

export function initialStash(id: string | null): StashState {
  return { picked: id, expanded: new Set(id ? [id] : []), target: id ? { id, path: null } : null };
}

export function toggleStash(state: StashState, id: string, activate: boolean): StashState {
  const expanded = new Set(state.expanded);
  if (expanded.has(id)) expanded.delete(id);
  else expanded.add(id);
  return { ...state, expanded, picked: activate ? id : state.picked };
}

export function openStashTarget(state: StashState, target: StashTarget): StashState {
  return { ...state, picked: target.id, target };
}

/** A reflog can contain the same commit more than once. Keep its rows distinct. */
export function stashKeys(ids: string[]) {
  const unique = new Set<string>();
  const repeated = new Map<string, number>();
  for (const id of ids) {
    if (unique.has(id)) repeated.set(id, 0);
    unique.add(id);
  }
  return ids.map((id) => {
    const n = repeated.get(id);
    if (n === undefined) return id;
    repeated.set(id, n + 1);
    return id + ":" + n;
  });
}

/** Repeated SHAs have distinct reflog positions. A stale position must never select another SHA. */
export function stashPosition(entries: Pick<StashInfo, "id">[], id: string | null, index?: number) {
  return index !== undefined && entries[index]?.id === id ? index : entries.findIndex(entry => entry.id === id);
}

/** An explicit sidebar or Go To request opens the stash. A reload preserves the visible file. */
export function reconcileStashes(state: StashState, keys: string[], request: string | null): StashState {
  const live = new Set(keys);
  if (!keys.length) return initialStash(null);
  const expanded = new Set([...state.expanded].filter((id) => live.has(id)));
  if (request || !state.target || !live.has(state.target.id)) {
    const id = request && live.has(request) ? request : keys[0];
    expanded.add(id);
    return { picked: id, expanded, target: { id, path: null } };
  }
  return { picked: state.picked && live.has(state.picked) ? state.picked : state.target.id, target: state.target, expanded };
}

export function stashFiles(all: readonly FileChange[], untracked: readonly FileChange[]): StashFilesData {
  const third = new Set(untracked.map((file) => file.path));
  const tracked: FileChange[] = [], extra: FileChange[] = [];
  for (const file of all) (third.delete(file.path) ? extra : tracked).push(file);
  if (third.size) for (const file of untracked) if (third.has(file.path)) extra.push(file);
  return { tracked, untracked: extra };
}

/** Git records a stash's third parent as additions, but the list shows Untracked. */
export function untrackedFile(file: FileChange): FileChange {
  return file.status === "untracked" ? file : { ...file, status: "untracked" };
}

export function filteredFiles(files: StashFilesData, query: FileFilterState) {
  if (!fileFilterActive(query)) return files;
  const matches = compileFileFilter(query);
  return { tracked: files.tracked.filter(matches), untracked: files.untracked.filter(file => matches(untrackedFile(file))) };
}

export function selectablePaths(files: FileChange[]) {
  return files.filter(file => !file.submodule).map(file => file.path);
}

export function togglePaths(previous: ReadonlySet<string>, paths: string[]) {
  const next = new Set(previous);
  const clear = paths.every((path) => previous.has(path));
  for (const path of paths) {
    if (clear) next.delete(path);
    else next.add(path);
  }
  return next;
}

export function selectedLabel(n: number, action: "Apply" | "Export" | "Remove") {
  const files = n ? `${n} Selected File${n === 1 ? "" : "s"}` : "Selected Files";
  if (action === "Remove") return `Remove ${files} from Stash…`;
  return action === "Apply" ? `Apply ${files}…` : `Export ${files} as Patch…`;
}

export function stashStatus(check: StashCheck | null, checking: boolean, failed: boolean) {
  if (checking) return "checking";
  if (failed) return "error";
  if (check?.inTheWay.length) return "blocked";
  if (!check?.conflicts) return "unknown";
  return check.conflicts.length ? "conflicts" : "clean";
}

/** Replace the backlog as the active row changes without restarting reads already in flight.
 * The caller records successes and errors and supplies only missing IDs. */
export function detailQueue(read: (id: string, slot: number, signal: AbortSignal) => Promise<void>, limit = 3,
  stop?: (slot: number) => void) {
  const pending = new Map<number, { id: string; controller: AbortController }>();
  let queue = new Set<string>();
  function pump() {
    for (let slot = 0; slot < limit && queue.size; slot++) {
      if (pending.has(slot)) continue;
      const id = queue.values().next().value!;
      queue.delete(id);
      const controller = new AbortController();
      pending.set(slot, { id, controller });
      const done = () => {
        pending.delete(slot);
        pump();
      };
      void read(id, slot, controller.signal).then(done, done);
    }
  }
  return {
    update(ids: string[]) {
      queue = new Set(ids);
      for (const [slot, { id, controller }] of pending) {
        if (controller.signal.aborted) continue;
        if (!queue.delete(id) && stop) {
          controller.abort();
          stop(slot);
        }
      }
      pump();
    },
  };
}

/** A tracked addition and a third-parent file both have status "added". */
export function stashDiffGroups<T extends { file: FileChange }>(files: StashFilesData, diffs: T[]) {
  const third = new Set(files.untracked.map((f) => f.path));
  return [
    { title: "Tracked", count: files.tracked.length, diffs: diffs.filter((d) => !third.has(d.file.path)) },
    { title: "Untracked", count: files.untracked.length, diffs: diffs.filter((d) => third.has(d.file.path)) },
  ].filter((group) => group.count);
}

/** In a stash → disk comparison the source path belongs to the stash.
 * A reversed rename can be presented as a deletion and a separate addition. */
export function originalStashFile(files: StashFilesData, diff: FileChange) {
  const all = [...files.tracked, ...files.untracked];
  const saved = diff.status === "renamed" ? diff.oldPath ?? diff.path : diff.path;
  return all.find((f) => f.path === saved) ?? files.tracked.find((f) => f.status === "renamed" && f.oldPath === saved);
}

type Page<T> = { diffs: T[]; files: number; next: number | null };

/** A jump can leave an unread gap. Keep both cursors until the leading page catches up. */
export function mergeStashPages<T>(page: Page<T>, tail: (Page<T> & { start: number }) | null) {
  if (!tail || page.diffs.length < tail.start) return { page, tail };
  const overlap = page.diffs.length - tail.start;
  if (overlap >= tail.diffs.length) return { page, tail: null };
  return { page: { ...page, diffs: page.diffs.concat(tail.diffs.slice(overlap)), next: tail.next }, tail: null };
}

export function comparisonCounts(files: FileChange[], first: FileChange[], skip: number) {
  if (!skip) return files;
  const known = new Map(first.map(file => [file.path, file]));
  return files.map((file, i) => i < skip ? known.get(file.path) ?? file : file);
}
