const edge = 8;
const gap = 4;

type Size = { width: number; height: number };

export function anchoredMenuPosition(anchor: Pick<DOMRect, "right" | "top" | "bottom">, menu: Size, viewport: Size) {
  const left = Math.max(edge, Math.min(anchor.right - menu.width, viewport.width - menu.width - edge));
  const bottom = Math.max(edge, viewport.height - edge);
  const aboveAnchor = Math.max(edge, Math.min(anchor.top - gap, bottom));
  const belowAnchor = Math.max(edge, Math.min(anchor.bottom + gap, bottom));
  const above = aboveAnchor - edge;
  const below = bottom - belowAnchor;
  return menu.height > below && above > below
    ? { left, top: aboveAnchor - Math.min(menu.height, above), maxHeight: above }
    : { left, top: belowAnchor, maxHeight: below };
}

export function nextMenuIndex(key: "ArrowUp" | "ArrowDown" | "Home" | "End", current: number, count: number) {
  if (!count) return -1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (current < 0) return key === "ArrowDown" ? 0 : count - 1;
  const step = key === "ArrowDown" ? 1 : -1;
  return (current + step + count) % count;
}
