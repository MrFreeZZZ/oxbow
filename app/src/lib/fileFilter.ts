import { fileListDefaults } from "./fileListSettings.ts";
import { fileExtension, generatedKind, imageType, isSourceCode } from "./fileKinds.ts";

export const filterGroups = ["show", "status", "type", "exclude"] as const;
export type FilterGroup = typeof filterGroups[number];
export type FileFilterState = { text: string } & Partial<Record<FilterGroup, readonly string[]>>;
export type FileFilterPath = { path: string; oldPath?: string | null; status?: string; binary?: boolean };
export type FileFilterTarget = FileFilterPath | { objectId: string };
export type FileFilterCounts = Record<FilterGroup, Map<string, number>>;
export type FileFilterSource = readonly (FileFilterPath | string)[] | FileFilterCounts;

export function optionCount(state: FileFilterState): number {
  return filterGroups.reduce((n, group) => n + (state[group]?.length ?? 0), 0);
}

export function fileFilterActive(state: FileFilterState): boolean {
  return !!state.text.trim() || optionCount(state) > 0;
}

/** Preserve even a whitespace-only input until the user clears it. */
export function hasFileFilter(state: FileFilterState): boolean {
  return !!state.text || optionCount(state) > 0;
}

export function toggleFilter(state: FileFilterState, group: FilterGroup, value: string, isolate = false): FileFilterState {
  const values = state[group] ?? [];
  const selected = isolate ? [value] : values.includes(value) ? values.filter(v => v !== value) : [...values, value];
  return { ...state, [group]: selected };
}

function categories(file: FileFilterPath, ext: string) {
  const result = [];
  if (!file.binary && isSourceCode(file.path, ext)) result.push("code");
  if (ext && imageType(file.path)) result.push("images");
  if (file.binary === true) result.push("binary");
  return result;
}

/** A path can occur on both sides of staging or in several versions or content hits.
 * Count it once per value, even when those rows have different statuses. */
export function fileFilterCounts(files: readonly (FileFilterPath | string)[]): FileFilterCounts {
  const counts: FileFilterCounts = { show: new Map(), type: new Map(), status: new Map(), exclude: new Map() };
  const seen = new Map<string, Set<string>>();
  function add(group: FilterGroup, value: string, path: string) {
    const key = group + ":" + value;
    let paths = seen.get(key);
    if (!paths) seen.set(key, paths = new Set());
    paths.add(path);
    counts[group].set(value, paths.size);
  }
  for (const row of files) {
    const file = typeof row === "string" ? { path: row } : row;
    const { path, status } = file;
    const ext = fileExtension(path);
    add("type", ext, path);
    if (status) add("status", status, path);
    for (const kind of categories(file, ext)) add("show", kind, path);
    const kind = generatedKind(path);
    if (kind) add("exclude", kind, path);
  }
  return counts;
}

/** Quick Open and Browse own their text ranking. Apply only the extra conditions there. */
export function compileFileOptions(state: FileFilterState): (file: FileFilterPath) => boolean {
  const { status, type, show, exclude } = state;
  const extensions = type?.length ? new Set(type) : null;
  return file => {
    if (status?.length && (!file.status || !status.includes(file.status))) return false;
    const ext = extensions || show?.length ? fileExtension(file.path) : "";
    if (extensions && !extensions.has(ext)) return false;
    if (show?.length && !categories(file, ext).some(kind => show.includes(kind))) return false;
    if (exclude?.length) {
      const kind = generatedKind(file.path);
      if (kind && exclude.includes(kind)) return false;
    }
    return true;
  };
}

export function compileFileFilter(state: FileFilterState): (file: FileFilterTarget) => boolean {
  const needle = state.text.trim().toLowerCase();
  const options = optionCount(state) ? compileFileOptions(state) : null;
  if (!needle && !options) return () => true;
  return file => {
    if ("objectId" in file) return file.objectId.toLowerCase().includes(needle);
    if (options && !options(file)) return false;
    return !needle || file.path.toLowerCase().includes(needle) || !!file.oldPath?.toLowerCase().includes(needle);
  };
}

/** Count distinct source paths only until we know the filter belongs on screen. */
export function fileFilterCount(rows: readonly { path: string }[]): number {
  const paths = new Set<string>();
  for (const { path } of rows) {
    paths.add(path);
    if (paths.size >= fileListDefaults.threshold) break;
  }
  return paths.size;
}

export function showFileFilter(total: number, state: FileFilterState, keepVisible: boolean): boolean {
  return keepVisible || hasFileFilter(state) || total >= fileListDefaults.threshold;
}

export type FileListGroup<T> = { label: string; files: T[]; disabled?: boolean };

/** Keep the original groups and their permissions independent of the visible subset. */
export function filterFileGroups<T extends FileFilterTarget>(groups: FileListGroup<T>[], filter: FileFilterState) {
  const match = compileFileFilter(filter);
  const visible = fileFilterActive(filter) ? groups.map(group => ({ ...group, files: group.files.filter(match) })) : groups;
  return visible.filter(group => group.files.length);
}
