import type { LucideName } from "./LucideIcon.svelte";
import type { ObjectKind } from "./objects";
import type { Icon } from "./confirm.svelte";

// Lucide 0.468.0, shared by LucideIcon and the DOM button in diffScroll.
export const lucideArrowUp = "m5 12 7-7 7 7M12 19V5";

export const actionIconNames: Record<Icon, LucideName> = {
  stage: "square-check",
  unstage: "square-minus",
  discard: "trash-2",
  commit: "git-commit-horizontal",
  fetch: "refresh-cw",
  pull: "arrow-down",
  push: "arrow-up",
  warn: "triangle-alert",
  key: "key-round",
  offline: "cloud-off",
  hook: "webhook",
  checkout: "arrow-right-to-line",
  branch: "git-branch",
  edit: "pencil",
  drop: "trash-2",
  merge: "git-merge",
  rebase: "git-graph",
  cherry: "cherry",
  undo: "undo-2",
  revert: "rotate-ccw",
  reset: "history",
  stash: "archive",
  pop: "archive-restore",
  remote: "globe",
  tag: "tag",
  box: "box",
  ignore: "eye-off",
  lines: "align-left",
  bisect: "search-code",
  worktree: "folder-git-2",
  fix: "life-buoy",
  patch: "file-down",
  lfs: "database",
  download: "download",
  pullRequest: "git-pull-request",
};

export const objectIconNames: Record<ObjectKind, LucideName> = {
  branches: "git-branch",
  tags: "tag",
  stashes: "archive",
  worktrees: "folder-git-2",
  submodules: "box",
};

// 16×16 paths for the tag picker and its two-tone swatches.
export const menuPaths = {
  tag: "M2.5 2.5h5l6 6-5 5-6-6zM5.5 4.7a.8.8 0 1 0 0 1.6a.8.8 0 1 0 0-1.6",
  good: "M3 8.5 6.5 12 13 4.5",
};
