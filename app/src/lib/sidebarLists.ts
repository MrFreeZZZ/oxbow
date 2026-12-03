export const SIDEBAR_INITIAL_LIMIT = 10;

export function nextSidebarLimit(limit: number, total: number): number {
  return Math.min(limit + 25, total);
}

/** The selected ref stays visible even when its place in the list is past the limit. */
export function shownSidebarRefs<T extends { ref: { name: string } }>(
  items: T[],
  limit: number,
  focused: string | null,
): T[] {
  if (items.length <= limit) return items;
  const head = items.slice(0, limit);
  if (!focused) return head;
  const index = items.findIndex((item) => item.ref.name === focused);
  return index < limit ? head : [...head, items[index]];
}
