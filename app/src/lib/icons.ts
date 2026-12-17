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
