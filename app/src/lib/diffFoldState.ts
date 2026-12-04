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

export type DiffSectionKey = DiffSectionTitle | `cl:${string}`;

/** The visible section to review when opening Commit or changing its target. */
export function commitReviewSection(compact: boolean, changelist: string | null, visible: readonly DiffSectionKey[]): DiffSectionKey | null {
  const section = changelist === null ? "Staged" : `cl:${changelist}` as const;
  return compact && visible.includes(section) ? section : null;
}

/** Fold the other sections to bars and expand the one being reviewed. */
export function commitReviewFolds(visible: readonly DiffSectionKey[], target: DiffSectionKey): Partial<Record<DiffSectionKey, boolean>> {
  return Object.fromEntries(visible.map((key) => [key, key !== target]));
}

/** Whether the section should be scrolled into view after expanding Commit…. */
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
