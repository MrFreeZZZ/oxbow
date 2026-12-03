export type NotificationPosition = "bottomCenter" | "bottomRight" | "topRight" | "topCenter";
export type NotificationStyle = "softGraphite" | "softSteel" | "smoky" | "classic";

export const NOTIFICATION_POSITIONS = [
  { value: "bottomCenter", label: "Bottom center" },
  { value: "bottomRight", label: "Bottom right" },
  { value: "topRight", label: "Top right" },
  { value: "topCenter", label: "Top center" },
] as const satisfies readonly { value: NotificationPosition; label: string }[];

export const NOTIFICATION_STYLES = [
  { value: "softGraphite", label: "Soft graphite" },
  { value: "softSteel", label: "Soft steel" },
  { value: "smoky", label: "Smoky" },
  { value: "classic", label: "Classic" },
] as const satisfies readonly { value: NotificationStyle; label: string }[];

/** Human-readable label for a notification position value. */
export function notificationPositionLabel(value: NotificationPosition): string {
  return NOTIFICATION_POSITIONS.find((item) => item.value === value)?.label ?? value;
}

/** Human-readable label for a notification style value. */
export function notificationStyleLabel(value: NotificationStyle): string {
  return NOTIFICATION_STYLES.find((item) => item.value === value)?.label ?? value;
}

/** Preview message shown when changing notification appearance settings. */
export function notificationPreviewText(position: NotificationPosition, style: NotificationStyle): string {
  return `${notificationPositionLabel(position)} · ${notificationStyleLabel(style)}.`;
}

/** Horizontal center (in viewport px) for a top-center toast aligned to the search bar,
 *  clamped so the toast keeps at least `margin` px from both edges of the window. */
export function clampToastCenter(targetCenter: number, toastWidth: number, viewportWidth: number, margin = 16): number {
  const half = toastWidth / 2;
  const min = half + margin;
  const max = viewportWidth - half - margin;
  if (min >= max) return Math.round(viewportWidth / 2);
  return Math.round(Math.min(max, Math.max(min, targetCenter)));
}
