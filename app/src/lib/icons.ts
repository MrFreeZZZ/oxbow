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

// 16×16 paths for the remaining inline SVGs and the two-tone tag swatches.
export const menuPaths = {
  rebase: "M4.5 14V7M4.5 7c0-3 7-1 7-5M11.5 2v12M9.5 4 11.5 2l2 2",
  patch: "M4 1.5h5.5l3 3v10h-8.5zM9.5 1.5v3h3M8.3 6.2v5.2M6.2 9.4l2.1 2.1 2.1-2.1",
  cherry: "M3 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0M9 11a2 2 0 1 0 4 0a2 2 0 1 0-4 0M5 10c.5-4 3-6.5 6-8M11 9c-.5-2.5-.5-5 0-7",
  revert: "M12.5 8a4.5 4.5 0 1 1-1.3-3.2M11.5 2v3h-3",
  stash: "M2.5 3.5h11v3h-11zM3.5 6.5v6h9v-6M6.5 9h3",
  tag: "M2.5 2.5h5l6 6-5 5-6-6zM5.5 4.7a.8.8 0 1 0 0 1.6a.8.8 0 1 0 0-1.6",
  good: "M3 8.5 6.5 12 13 4.5",
};

export const actionIcons = {
  bisect: "M7 2.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0-9M10.3 10.3 14 14M7 4.5v4.5M5 7h4",
};
