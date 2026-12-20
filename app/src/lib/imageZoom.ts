import type { Size } from "./pictures";

export type ImageZoom = "fit" | "width" | number;
export type Point = { x: number; y: number };
export const middle = { x: 0.5, y: 0.5 };

const levels = [0.01, 0.025, 0.05, 0.1, 0.125, 1 / 6, 0.2, 0.25, 1 / 3, 0.4, 0.5, 2 / 3, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8];

export function zoomStep(scale: number, direction: number): number {
  return direction > 0
    ? levels.find(k => k > scale + 1e-6) ?? scale * 2
    : [...levels].reverse().find(k => k < scale - 1e-6) ?? scale / 2;
}

export function wheelZoomFactor(
  event: Pick<WheelEvent, "ctrlKey" | "shiftKey" | "metaKey" | "altKey" | "deltaY" | "deltaMode">,
  pageHeight: number,
) {
  if (!event.ctrlKey || event.shiftKey || event.metaKey || event.altKey || !event.deltaY) return null;
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pageHeight : 1;
  const delta = Math.min(200, Math.max(-200, event.deltaY * unit));
  return Math.exp(-delta * 0.0025);
}

/** One canvas for both panes. Overlays use the new picture's proportions. */
export function imageCanvas(before: Size | null, after: Size | null, pair: boolean): Size {
  const reference = after ?? before;
  return {
    width: Math.max(1, reference?.width ?? 0, pair ? before?.width ?? 0 : 0),
    height: Math.max(1, reference?.height ?? 0, pair ? before?.height ?? 0 : 0),
  };
}

/** Center is a fraction of the image, so resizing the pane keeps the same detail in view. */
export function imageFrame(canvas: Size, viewport: Size, manualZoom: ImageZoom | null, center: Point) {
  const widthScale = Math.max(1, viewport.width) / canvas.width;
  const fit = Math.min(widthScale, Math.max(1, viewport.height) / canvas.height);
  const zoom = manualZoom ?? (fit >= 1 ? 1 : "fit");
  const scale = zoom === "fit" ? fit : zoom === "width" ? widthScale : zoom;
  const width = canvas.width * scale;
  const height = canvas.height * scale;
  const visibleWidth = Math.min(width, viewport.width);
  const visibleHeight = Math.min(height, viewport.height);
  const limit = (value: number, radius: number) => Math.max(radius, Math.min(1 - radius, value));
  const bound = (point: Point, next: number) => ({
    x: limit(point.x, Math.min(0.5, viewport.width / (2 * canvas.width * next))),
    y: limit(point.y, Math.min(0.5, viewport.height / (2 * canvas.height * next))),
  });
  const focus = bound(center, scale);
  const min = Math.min(0.01, fit);
  const max = Math.max(8, widthScale);
  return {
    zoom, scale, min, max, width, height, visibleWidth, visibleHeight,
    left: visibleWidth / 2 - focus.x * width,
    top: visibleHeight / 2 - focus.y * height,
    canPan: width - visibleWidth > 0.01 || height - visibleHeight > 0.01,
    pan(dx: number, dy: number) {
      return bound({ x: focus.x - dx / width, y: focus.y - dy / height }, scale);
    },
    // Keep the pixel under the pointer in place until the edge of the picture is reached.
    zoomAt(target: number, dx = 0, dy?: number) {
      const next = Math.max(min, Math.min(max, target));
      const shift = 1 / scale - 1 / next;
      // The top stays fixed as the visible area grows. Toolbar zoom keeps the center.
      const nextHeight = Math.min(canvas.height * next, viewport.height);
      const y = dy === undefined ? focus.y
        : focus.y + (dy * shift + (nextHeight - visibleHeight) / (2 * next)) / canvas.height;
      return {
        scale: next,
        center: bound({ x: focus.x + dx * shift / canvas.width, y }, next),
      };
    },
  };
}
