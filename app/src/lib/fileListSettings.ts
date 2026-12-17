const defaults = {
  height: 24, previewHeight: 20, icon: 15, font: 13, gap: 6, radius: 7, capsuleRadius: 9,
  inset: 23, rightInset: 8, indent: 8, guideX: 10, guideWidth: 8, bottomGap: 0, badgeSize: 16,
  filterPaddingTop: 3, filterPaddingBottom: 1, threshold: 5,
  trimZero: true, folders: true, rail: true,
};
export const fileListDefaults = Object.freeze(defaults);

const diff = { filter: "threshold", counts: true, all: true, check: false, grouped: false } as const;
const checked = { ...diff, check: true, all: false } as const;
const checkableDiff = { ...diff, check: true, filter: "always" } as const;
const files = { ...diff, filter: "always", counts: false, all: false } as const;
const grouped = { ...files, grouped: true } as const;

export const fileListVariants = {
  history: diff,
  worktree: checkableDiff,
  amend: { ...files, filter: "threshold" },
  stash: checkableDiff,
  compare: diff,
  reflog: diff,
  lost: diff,
  series: diff,
  commit: diff,
  working: diff,
  snapshot: diff,
  changes: diff,
  now: diff,
  pull: checked,
  split: checked,
  conflicts: grouped,
  browse: files,
  saved: files,
  content: files,
  local: grouped,
  quick: grouped,
  summary: { ...diff, grouped: true, all: false },
  deep: files,
} as const;

export type FileListVariant = keyof typeof fileListVariants;
export type FileFilterPolicy = (typeof fileListVariants)[FileListVariant]["filter"];

export function fileRowHeight(kind: "file" | "match", settings = fileListDefaults): number {
  return settings.height + (kind === "match" ? settings.previewHeight : 0);
}

export function fileListVariables(settings = fileListDefaults) {
  return {
    "--history-file-row-height": fileRowHeight("file", settings) + "px",
    "--fl-match-height": fileRowHeight("match", settings) + "px",
    "--fl-preview-height": settings.previewHeight + "px",
    "--fl-icon": settings.icon + "px",
    "--fl-font": settings.font + "px",
    "--fl-gap": settings.gap + "px",
    "--fl-radius": settings.radius + "px",
    "--fl-capsule-radius": settings.capsuleRadius + "px",
    "--file-list-inset": settings.inset + "px",
    "--fl-right-inset": settings.rightInset + "px",
    "--tree-indent": settings.indent + "px",
    "--fl-guide-x": settings.guideX + "px",
    "--fl-guide-width": settings.guideWidth + "px",
    "--file-list-gap": settings.bottomGap + "px",
    "--diff-list-badge-size": settings.badgeSize + "px",
    "--fl-filter-padding-top": settings.filterPaddingTop + "px",
    "--fl-filter-padding-bottom": settings.filterPaddingBottom + "px",
  };
}

export const fileListStyle = Object.entries(fileListVariables()).map(([key, value]) => `${key}:${value}`).join(";");
