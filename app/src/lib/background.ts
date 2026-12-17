/** Detect the supported raster formats before creating a Blob or decoding its pixels. */
export function backgroundType(data: Uint8Array, size: { width: number; height: number } | null, maxPixels: number): string {
  const starts = (at: number, bytes: number[]) => bytes.every((byte, i) => data[at + i] === byte);
  const type = starts(0, [137, 80, 78, 71, 13, 10, 26, 10]) ? "image/png"
    : starts(0, [255, 216, 255]) ? "image/jpeg"
    : starts(0, [82, 73, 70, 70]) && starts(8, [87, 69, 66, 80]) ? "image/webp" : null;
  if (!type) throw new Error("Choose a JPEG, PNG or WebP image.");
  if (!size || !size.width || !size.height) throw new Error("The background image has an unreadable size.");
  if (size.width * size.height > maxPixels) throw new Error("Choose an image with at most 50 million pixels.");
  return type;
}

export type BackgroundKind = "none" | "abstract" | "custom";

/** A perceptual scale keeps the default visible and the strongest setting readable. */
export function backgroundOpacity(intensity: number, dark: boolean): number {
  return Math.sqrt(Math.max(0, Math.min(100, intensity)) / 100) * (dark ? 0.5 : 0.35);
}

/** Procedural vector presets render full-range artwork, so they use a slightly richer opacity curve. */
export function abstractBackgroundOpacity(intensity: number, dark: boolean): number {
  return Math.sqrt(Math.max(0, Math.min(100, intensity)) / 100) * (dark ? 0.68 : 0.54);
}

export function effectiveBackgroundOpacity(kind: BackgroundKind, intensity: number, dark: boolean): number {
  if (kind === "none") return 0;
  return kind === "abstract" ? abstractBackgroundOpacity(intensity, dark) : backgroundOpacity(intensity, dark);
}

/** Branch contrast checks assume the bounded photo opacity range (<= 0.35 light, <= 0.5 dark). */
export function branchPhotoOpacity(kind: BackgroundKind, intensity: number, dark: boolean): number {
  if (kind === "none") return 0;
  if (kind === "abstract") return Math.min(dark ? 0.5 : 0.35, abstractBackgroundOpacity(intensity, dark));
  return backgroundOpacity(intensity, dark);
}

const clampPercent = (value: number) => Math.max(0, Math.min(100, value));

/** Map sidebar transparency (0% opaque .. 100% max glass) to background mix fill %. */
export function sidebarGlassFill(transparency: number, dark: boolean): number {
  const clamped = clampPercent(transparency);
  return dark ? Math.round(100 - clamped * 0.92) : Math.round(100 - clamped);
}

/** Narrow drawer stays slightly denser over scrolled content while preserving the glass feel. */
export function sidebarNarrowGlassFill(transparency: number): number {
  return Math.round(100 - clampPercent(transparency) * 0.54);
}
