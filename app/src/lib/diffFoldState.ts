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
