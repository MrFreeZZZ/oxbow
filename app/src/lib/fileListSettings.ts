const defaults = {
  height: 24, previewHeight: 20, icon: 15, font: 13, gap: 6, radius: 7, capsuleRadius: 9,
  inset: 23, rightInset: 8, indent: 8, guideX: 10, guideWidth: 8, bottomGap: 0, badgeSize: 16,
  filterPaddingTop: 3, filterPaddingBottom: 1, threshold: 5,
  trimZero: true, folders: true, rail: true,
};
export const fileListDefaults = Object.freeze(defaults);

// Grouping, counts and available actions depend on the data supplied by the owner.
const threshold = { filter: "threshold" } as const;
const always = { filter: "always" } as const;

export const fileListVariants = {
  history: threshold,
  worktree: always,
  amend: threshold,
  stash: always,
  compare: threshold,
  reflog: threshold,
  lost: threshold,
  series: threshold,
  commit: threshold,
  working: threshold,
  snapshot: threshold,
  changes: threshold,
  now: threshold,
  pull: threshold,
  split: threshold,
  conflicts: always,
  browse: always,
  saved: always,
  content: always,
  local: always,
  quick: always,
  summary: threshold,
  deep: { ...always, pageSize: 60 },
};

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

// Install before mounting so the graph, outer capsules and rows inherit the same sizes.
export function applyFileListVariables() {
  const { style } = document.documentElement;
  for (const [name, value] of Object.entries(fileListVariables())) style.setProperty(name, value);
}
