import { fileListDefaults, type FileFilterPolicy } from "./fileListSettings.ts";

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

export function showFileFilter(policy: FileFilterPolicy, total: number, state: FileFilterState, opened: boolean): boolean {
  return policy === "always" || opened || state.text.length > 0
    || !Number.isFinite(total) || total < 0 || total >= fileListDefaults.threshold;
}

export type FileListGroup<T> = { label: string; files: T[]; disabled?: boolean };

/** Keep the original groups and their permissions independent of the visible subset. */
export function filterFileGroups<T extends FileFilterTarget>(groups: FileListGroup<T>[], filter: FileFilterState) {
  const match = compileFileFilter(filter);
  const visible = fileFilterActive(filter) ? groups.map(group => ({ ...group, files: group.files.filter(match) })) : groups;
  return visible.filter(group => group.files.length);
}
