/** Whether any loaded file in the diff view is currently expanded. */
export function hasExpandedFile(
  paths: readonly string[],
  folded: Record<string, boolean>,
  foldable: boolean,
): boolean {
  if (!foldable || paths.length === 0) return false;
  return paths.some((path) => !Object.hasOwn(folded, path) || !folded[path]);
}

/** Target `fold` argument for `setAll` when toggling a section heading. */
export function nextFoldAll(expanded: boolean): boolean {
  return expanded;
}

export type DiffSectionTitle = "Conflicted" | "Unstaged" | "Untracked" | "Staged";

/** Whether opening Commit… in compact mode should collapse other sections and focus STAGED. */
export function shouldFocusStagedOnCommit(params: {
  compact: boolean;
  hasChangelistTarget: boolean;
  visible: readonly DiffSectionTitle[];
}): boolean {
  return params.compact && !params.hasChangelistTarget && params.visible.includes("Staged");
}

/** Fold target for each visible section when focusing STAGED on Commit…: collapse others to bars, expand STAGED. */
export function stagedCommitFolds(
  visible: readonly DiffSectionTitle[],
): Partial<Record<DiffSectionTitle, boolean>> {
  const next: Partial<Record<DiffSectionTitle, boolean>> = {};
  for (const title of visible) next[title] = title !== "Staged";
  return next;
}

/** Whether the STAGED section should be scrolled into view after expanding Commit…. */
export function needsScrollToSection(
  headRect: { top: number; bottom: number },
  sectionRect: { top: number; bottom: number },
  containerRect: { top: number; bottom: number },
  minVisibleBody = 120,
): boolean {
  if (headRect.top < containerRect.top || headRect.bottom > containerRect.bottom) return true;
  const available = containerRect.bottom - headRect.top;
  const needed = Math.min(sectionRect.bottom - headRect.top, minVisibleBody);
  return available < needed;
}
