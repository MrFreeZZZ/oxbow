import { fileListDefaults } from "./fileListSettings.ts";

export type FileFilterState = { text: string };
export type FileFilterTarget = { path: string; oldPath?: string | null } | { objectId: string };

export function fileFilterActive(state: FileFilterState): boolean {
  return !!state.text.trim();
}

export function compileFileFilter(state: FileFilterState): (file: FileFilterTarget) => boolean {
  const needle = state.text.trim().toLowerCase();
  if (!needle) return () => true;
  return (file) => {
    if ("objectId" in file) return file.objectId.toLowerCase().includes(needle);
    return file.path.toLowerCase().includes(needle) || !!file.oldPath?.toLowerCase().includes(needle);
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
  return keepVisible || state.text.length > 0 || total >= fileListDefaults.threshold;
}

export type FileListGroup<T> = { label: string; files: T[]; disabled?: boolean };

/** Keep the original groups and their permissions independent of the visible subset. */
export function filterFileGroups<T extends FileFilterTarget>(groups: FileListGroup<T>[], filter: FileFilterState) {
  const match = compileFileFilter(filter);
  const visible = fileFilterActive(filter) ? groups.map(group => ({ ...group, files: group.files.filter(match) })) : groups;
  return visible.filter(group => group.files.length);
}
