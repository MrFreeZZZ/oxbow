import type { RefInfo } from "./types";

type SidebarRef = Pick<RefInfo, "name" | "kind">;

export function sameSidebarRef(ref: SidebarRef, focused: SidebarRef | null): boolean {
  return ref.name === focused?.name && ref.kind === focused.kind;
}

export const SIDEBAR_INITIAL_LIMIT = 10;

export function nextSidebarLimit(limit: number, total: number): number {
  return Math.min(limit + 25, total);
}

/** The selected ref stays visible even when its place in the list is past the limit. */
export function shownSidebarRefs<T extends { ref: SidebarRef }>(
  items: T[],
  limit: number,
  focused: SidebarRef | null,
): T[] {
  if (items.length <= limit) return items;
  const head = items.slice(0, limit);
  if (!focused) return head;
  const index = items.findIndex((item) => sameSidebarRef(item.ref, focused));
  return index < limit ? head : [...head, items[index]];
}
