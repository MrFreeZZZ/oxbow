import { themeVariables, type CodeTheme } from "./themes.ts";

export interface AbstractPreset {
  readonly id: "horizon" | "oxbow" | "dunes" | "contours" | "aurora" | "prism";
  readonly name: string;
  readonly blurb: string;
}

export const ABSTRACT_PRESETS: readonly AbstractPreset[] = [
  { id: "horizon", name: "Horizon", blurb: "Layered atmospheric ridges & mist" },
  { id: "oxbow", name: "Oxbow", blurb: "Sweeping river-meander ribbons" },
  { id: "dunes", name: "Dunes", blurb: "Sculpted diagonal tonal folds" },
  { id: "contours", name: "Contours", blurb: "Delicate topographic elevation lines" },
  { id: "aurora", name: "Aurora", blurb: "Weightless atmospheric color glow" },
  { id: "prism", name: "Prism", blurb: "Calm translucent light planes" },
];

export type AbstractBackgroundId = AbstractPreset["id"];

export const LEGACY_BACKGROUND_SOURCES = ["spring", "summer", "autumn", "winter"] as const;
export type LegacyBackgroundSource = (typeof LEGACY_BACKGROUND_SOURCES)[number];
export type BackgroundSource = "none" | AbstractBackgroundId | "custom";

const ABSTRACT_IDS = new Set<string>(ABSTRACT_PRESETS.map((preset) => preset.id));
const LEGACY_IDS = new Set<string>(LEGACY_BACKGROUND_SOURCES);

export function isAbstractBackground(value: unknown): value is AbstractBackgroundId {
  return typeof value === "string" && ABSTRACT_IDS.has(value);
}

export function isLegacyBackgroundSource(value: unknown): value is LegacyBackgroundSource {
  return typeof value === "string" && LEGACY_IDS.has(value);
}

/** Map legacy seasonal photo presets to Horizon so upgraded users keep an active background. */
export function resolveBackgroundSource(value: unknown): BackgroundSource {
  if (value === "custom" || isAbstractBackground(value)) return value;
  if (isLegacyBackgroundSource(value)) return "horizon";
  return "none";
}

export interface BackgroundSeed {
  raw: number;
  label: string;
  phase: number;
  shiftX: number;
  shiftY: number;
  tilt: number;
  glowX: number;
  glowY: number;
  flip: 1 | -1;
}

export interface AbstractPalette {
  bgTop: string;
  bgBottom: string;
  glow: string;
  layer1: string;
  layer2: string;
  layer3: string;
  accentLine: string;
  highlight: string;
  tagEcho: string | null;
}

/** FNV-1a 32-bit hash returning stable normalized variation parameters for a repository path. */
export function hashSeed(repoPath: string): BackgroundSeed {
  if (!repoPath) {
    return {
      raw: 0,
      label: "home (neutral)",
      phase: 0,
      shiftX: 0,
      shiftY: 0,
      tilt: 0,
      glowX: 0,
      glowY: 0,
      flip: 1,
    };
  }
  let h = 0x811c9dc5;
  for (let i = 0; i < repoPath.length; i++) {
    h ^= repoPath.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const unit = (shift: number) => ((h >>> shift) & 0xff) / 255 - 0.5;
  return {
    raw: h,
    label: `#${h.toString(16).padStart(8, "0").slice(0, 6)}`,
    phase: unit(0) * 2,
    shiftX: unit(8) * 2,
    shiftY: unit(16) * 2,
    tilt: unit(24) * 2,
    glowX: (((Math.imul(h, 2654435761) >>> 0) >>> 24) / 255 - 0.5) * 2,
    glowY: (((Math.imul(h, 2246822519) >>> 0) >>> 24) / 255 - 0.5) * 2,
    flip: (h & 1) === 0 ? 1 : -1,
  };
}

type Rgb = { r: number; g: number; b: number };
type Hsl = { h: number; s: number; l: number };

function parseHex(hex: unknown): Rgb | null {
  if (typeof hex !== "string") return null;
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(hex.trim());
  if (!match) return null;
  let body = match[1];
  if (body.length === 3) body = body[0] + body[0] + body[1] + body[1] + body[2] + body[2];
  else if (body.length === 8) body = body.slice(0, 6);
  const n = parseInt(body, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbToHex({ r, g, b }: Rgb): string {
  const ch = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${ch(r)}${ch(g)}${ch(b)}`;
}

function mixHex(hexA: string, hexB: string, t: number): string {
  const a = parseHex(hexA) ?? { r: 128, g: 128, b: 128 };
  const b = parseHex(hexB) ?? { r: 128, g: 128, b: 128 };
  return rgbToHex({
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  });
}

function rgbToHsl({ r, g, b }: Rgb): Hsl {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: h / 6, s, l };
}

function hslToRgb({ h, s, l }: Hsl): Rgb {
  const hue = ((h % 1) + 1) % 1;
  if (s === 0) {
    const v = Math.round(l * 255);
    return { r: v, g: v, b: v };
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const ch = (t: number) => {
    const k = ((t % 1) + 1) % 1;
    if (k < 1 / 6) return p + (q - p) * 6 * k;
    if (k < 1 / 2) return q;
    if (k < 2 / 3) return p + (q - p) * (2 / 3 - k) * 6;
    return p;
  };
  return { r: ch(hue + 1 / 3) * 255, g: ch(hue) * 255, b: ch(hue - 1 / 3) * 255 };
}

function shapeColor(hex: string, bounds: { minS: number; maxS: number; minL: number; maxL: number }): string {
  const rgb = parseHex(hex);
  if (!rgb) return "#5d7c99";
  const hsl = rgbToHsl(rgb);
  return rgbToHex(
    hslToRgb({
      h: hsl.h,
      s: Math.max(bounds.minS, Math.min(bounds.maxS, hsl.s)),
      l: Math.max(bounds.minL, Math.min(bounds.maxL, hsl.l)),
    }),
  );
}

function shiftHue(hex: string, deltaDeg: number, satScale = 1, lightShift = 0): string {
  const rgb = parseHex(hex);
  if (!rgb) return hex;
  const hsl = rgbToHsl(rgb);
  return rgbToHex(
    hslToRgb({
      h: hsl.h + deltaDeg / 360,
      s: Math.max(0.08, Math.min(0.75, hsl.s * satScale)),
      l: Math.max(0.08, Math.min(0.96, hsl.l + lightShift)),
    }),
  );
}

function hueDistanceDeg(hexA: string, hexB: string): number {
  const a = parseHex(hexA);
  const b = parseHex(hexB);
  if (!a || !b) return 180;
  const ha = rgbToHsl(a).h * 360;
  const hb = rgbToHsl(b).h * 360;
  const diff = Math.abs(ha - hb) % 360;
  return diff > 180 ? 360 - diff : diff;
}

/**
 * Derive a full-range atmospheric wallpaper palette from the active Oxbow theme
 * and optional repository tab / project tag color.
 */
export function deriveAbstractPalette(
  theme: CodeTheme,
  tagHex: string | null = null,
  tagEchoEnabled = true,
): AbstractPalette {
  const dark = theme.look === "dark";
  const vars = themeVariables(theme);
  const p = theme.palette;

  const primaryRaw =
    vars["--theme-button-bg"] ||
    vars["--theme-focus"] ||
    vars["--theme-link"] ||
    p.fn ||
    p.type ||
    (dark ? "#5d7c99" : "#4a6680");
  let secondaryRaw = p.type || p.str || p.kw || shiftHue(primaryRaw, 34);
  if (hueDistanceDeg(primaryRaw, secondaryRaw) < 22) {
    secondaryRaw = shiftHue(primaryRaw, 36);
  }

  const validTag = tagEchoEnabled && tagHex && parseHex(tagHex) ? tagHex : null;
  const clampedTag = validTag
    ? shapeColor(validTag, { minS: 0.34, maxS: 0.65, minL: 0.44, maxL: 0.62 })
    : null;

  const basePrimary = shapeColor(primaryRaw, { minS: 0.28, maxS: 0.56, minL: 0.42, maxL: 0.58 });
  const baseSecondary = shapeColor(secondaryRaw, { minS: 0.24, maxS: 0.52, minL: 0.38, maxL: 0.56 });

  const accentA = clampedTag ? mixHex(basePrimary, clampedTag, 0.38) : basePrimary;
  const accentB = clampedTag ? mixHex(baseSecondary, shiftHue(clampedTag, 24), 0.24) : baseSecondary;

  if (dark) {
    const bgTop = shapeColor(mixHex(accentA, "#0a1118", 0.55), { minS: 0.28, maxS: 0.44, minL: 0.14, maxL: 0.20 });
    const bgBottom = shapeColor(mixHex(accentB, "#152230", 0.40), { minS: 0.30, maxS: 0.48, minL: 0.24, maxL: 0.32 });
    const layer1 = shapeColor(accentA, { minS: 0.34, maxS: 0.52, minL: 0.36, maxL: 0.46 });
    const layer2 = shapeColor(accentB, { minS: 0.36, maxS: 0.56, minL: 0.48, maxL: 0.58 });
    const layer3 = shapeColor(mixHex(accentA, "#070c12", 0.52), { minS: 0.30, maxS: 0.46, minL: 0.16, maxL: 0.22 });
    const glow = shapeColor(clampedTag ? mixHex(clampedTag, "#eef5ff", 0.45) : mixHex(accentA, "#e8f2ff", 0.50), {
      minS: 0.42,
      maxS: 0.65,
      minL: 0.68,
      maxL: 0.80,
    });
    const accentLine = shapeColor(mixHex(accentA, "#ffffff", 0.42), { minS: 0.38, maxS: 0.58, minL: 0.66, maxL: 0.78 });
    const highlight = shapeColor(mixHex(glow, "#ffffff", 0.45), { minS: 0.30, maxS: 0.62, minL: 0.78, maxL: 0.90 });
    return { bgTop, bgBottom, glow, layer1, layer2, layer3, accentLine, highlight, tagEcho: clampedTag };
  }

  const bgTop = shapeColor(mixHex(accentA, "#d7e8f4", 0.52), { minS: 0.28, maxS: 0.44, minL: 0.72, maxL: 0.80 });
  const bgBottom = shapeColor(mixHex(accentB, "#b9cedc", 0.38), { minS: 0.28, maxS: 0.42, minL: 0.56, maxL: 0.66 });
  const layer1 = shapeColor(mixHex(accentA, "#527185", 0.42), { minS: 0.26, maxS: 0.42, minL: 0.44, maxL: 0.52 });
  const layer2 = shapeColor(mixHex(accentB, "#35535c", 0.46), { minS: 0.28, maxS: 0.44, minL: 0.30, maxL: 0.38 });
  const layer3 = shapeColor(mixHex(accentA, "#1f343c", 0.55), { minS: 0.26, maxS: 0.40, minL: 0.18, maxL: 0.26 });
  const glow = shapeColor(clampedTag ? mixHex(clampedTag, "#fffdf5", 0.72) : mixHex(accentA, "#fffdf5", 0.78), {
    minS: 0.30,
    maxS: 0.55,
    minL: 0.90,
    maxL: 0.97,
  });
  const accentLine = shapeColor(mixHex(accentA, "#243b4a", 0.45), { minS: 0.28, maxS: 0.45, minL: 0.24, maxL: 0.34 });
  const highlight = shapeColor(mixHex(glow, "#ffffff", 0.45), { minS: 0.20, maxS: 0.48, minL: 0.88, maxL: 0.96 });
  return { bgTop, bgBottom, glow, layer1, layer2, layer3, accentLine, highlight, tagEcho: clampedTag };
}

const f = (num: number) => Math.round(num * 10) / 10;

function buildHorizon(pal: AbstractPalette, seed: BackgroundSeed, uid: string): string {
  const sx = seed.shiftX * 60;
  const sy = seed.shiftY * 28;
  const gx = 0.72 + seed.glowX * 0.14;
  const gy = 0.22 + seed.glowY * 0.08;
  const p1 = seed.phase * 42;
  const p2 = seed.tilt * 36;

  return `
  <defs>
    <linearGradient id="${uid}-bg" x1="0" y1="0" x2="0.2" y2="1">
      <stop offset="0%" stop-color="${pal.bgTop}"/>
      <stop offset="52%" stop-color="${mixHex(pal.bgTop, pal.bgBottom, 0.55)}"/>
      <stop offset="100%" stop-color="${pal.highlight}"/>
    </linearGradient>
    <radialGradient id="${uid}-glow" cx="${f(gx)}" cy="${f(gy)}" r="0.38">
      <stop offset="0%" stop-color="${pal.highlight}" stop-opacity="0.92"/>
      <stop offset="45%" stop-color="${pal.glow}" stop-opacity="0.50"/>
      <stop offset="100%" stop-color="${pal.glow}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="${uid}-r1" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.layer1}"/>
      <stop offset="100%" stop-color="${pal.layer2}"/>
    </linearGradient>
    <linearGradient id="${uid}-r2" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.layer2}"/>
      <stop offset="100%" stop-color="${pal.layer3}"/>
    </linearGradient>
    <linearGradient id="${uid}-water" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.bgBottom}"/>
      <stop offset="50%" stop-color="${pal.layer1}"/>
      <stop offset="100%" stop-color="${pal.layer2}"/>
    </linearGradient>
  </defs>
  <rect width="1600" height="1000" fill="url(#${uid}-bg)"/>
  <rect width="1600" height="1000" fill="url(#${uid}-glow)"/>
  <path d="M-40 ${f(435 + sy)} Q${f(260 + sx)} ${f(295 + p1)}, ${f(540 + sx)} ${f(405 - p2)} T${f(1060 - sx * 0.5)} ${f(348 + sy)} T1640 ${f(415 + sy)} L1640 1020 L-40 1020 Z" fill="url(#${uid}-r1)" opacity="0.78"/>
  <path d="M-40 ${f(510 + sy * 0.8)} Q${f(220 - sx)} ${f(405 - p2)}, ${f(480 + sx)} ${f(490 + p1)} T${f(990 + sx * 0.5)} ${f(438 + sy)} T1640 ${f(480 + sy)} L1640 1020 L-40 1020 Z" fill="url(#${uid}-r2)" opacity="0.88"/>
  <rect y="${f(585 + sy * 0.4)}" width="1600" height="435" fill="url(#${uid}-water)" opacity="0.92"/>
  <path d="M-40 ${f(632 + sy * 0.4)} Q${f(420 + sx)} ${f(610 + p1 * 0.3)}, ${f(820 - sx)} ${f(636 - p2 * 0.3)} T1640 ${f(622 + sy * 0.4)} L1640 ${f(646 + sy * 0.4)} Q${f(1120 - sx)} ${f(660 + p2 * 0.3)}, ${f(760 + sx)} ${f(642 - p1 * 0.3)} T-40 ${f(650 + sy * 0.4)} Z" fill="${pal.highlight}" opacity="0.42"/>
  <path d="M-40 ${f(718 + sy * 0.5)} Q${f(480 - sx)} ${f(698 - p2 * 0.3)}, ${f(920 + sx)} ${f(724 + p1 * 0.3)} T1640 ${f(710 + sy * 0.5)} L1640 ${f(734 + sy * 0.5)} Q${f(1120 + sx)} ${f(748 - p1 * 0.3)}, ${f(740 - sx)} ${f(728 + p2 * 0.3)} T-40 ${f(738 + sy * 0.5)} Z" fill="${pal.highlight}" opacity="0.30"/>
  <path d="M-40 ${f(845 + sy * 0.6)} Q${f(300 + sx)} ${f(735 + p1)}, ${f(620 - sx)} ${f(840 - p2)} T${f(1240 + sx)} ${f(810 + sy)} T1640 ${f(858 + sy)} L1640 1020 L-40 1020 Z" fill="${pal.layer3}" opacity="0.82"/>`;
}

function buildOxbow(pal: AbstractPalette, seed: BackgroundSeed, uid: string): string {
  const sy = seed.shiftY * 45;
  const sx = seed.shiftX * 72;
  const p1 = seed.phase * 56;
  const p2 = seed.tilt * 50;
  const flip = seed.flip < 0;

  return `
  <defs>
    <linearGradient id="${uid}-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${pal.bgTop}"/>
      <stop offset="100%" stop-color="${pal.bgBottom}"/>
    </linearGradient>
    <radialGradient id="${uid}-glow" cx="${f(0.32 + seed.glowX * 0.16)}" cy="${f(0.32 + seed.glowY * 0.14)}" r="0.52">
      <stop offset="0%" stop-color="${pal.highlight}" stop-opacity="0.82"/>
      <stop offset="50%" stop-color="${pal.glow}" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="${pal.glow}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="${uid}-rib1" x1="0" y1="0" x2="1" y2="0.45">
      <stop offset="0%" stop-color="${pal.layer1}"/>
      <stop offset="55%" stop-color="${pal.layer2}"/>
      <stop offset="100%" stop-color="${pal.layer3}"/>
    </linearGradient>
    <linearGradient id="${uid}-rib2" x1="1" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.layer2}"/>
      <stop offset="100%" stop-color="${pal.layer3}"/>
    </linearGradient>
  </defs>
  <rect width="1600" height="1000" fill="url(#${uid}-bg)"/>
  <rect width="1600" height="1000" fill="url(#${uid}-glow)"/>
  <g transform="${flip ? "translate(1600,0) scale(-1,1)" : ""}">
    <path d="M-80 ${f(230 + sy)} C${f(340 + sx)} ${f(60 + p1)}, ${f(540 - sx)} ${f(560 - p2)}, ${f(980 + sx)} ${f(420 + sy)} C${f(1260 - sx)} ${f(330 + p2)}, ${f(1420 + sx)} ${f(540 - p1)}, 1680 ${f(440 + sy)} L1680 1040 L-80 1040 Z" fill="url(#${uid}-rib1)" opacity="0.78"/>
    <path d="M-80 ${f(550 - sy * 0.5)} C${f(310 - sx)} ${f(710 - p1)}, ${f(680 + sx)} ${f(260 + p2)}, ${f(1080 - sx)} ${f(520 - sy)} C${f(1320 + sx)} ${f(680 - p2)}, ${f(1470 - sx)} ${f(580 + p1)}, 1680 ${f(640 + sy)} L1680 1040 L-80 1040 Z" fill="url(#${uid}-rib2)" opacity="0.88"/>
    <path d="M-60 ${f(390 + sy * 0.6)} C${f(330 + sx)} ${f(220 + p1)}, ${f(590 - sx)} ${f(680 - p2)}, ${f(1020 + sx)} ${f(500 + sy)} C${f(1280 - sx)} ${f(390 + p2)}, ${f(1440 + sx)} ${f(610 - p1)}, 1660 ${f(520 + sy)}" fill="none" stroke="${pal.highlight}" stroke-width="115" stroke-linecap="round" opacity="0.38"/>
    <path d="M-60 ${f(390 + sy * 0.6)} C${f(330 + sx)} ${f(220 + p1)}, ${f(590 - sx)} ${f(680 - p2)}, ${f(1020 + sx)} ${f(500 + sy)} C${f(1280 - sx)} ${f(390 + p2)}, ${f(1440 + sx)} ${f(610 - p1)}, 1660 ${f(520 + sy)}" fill="none" stroke="${pal.highlight}" stroke-width="2.5" opacity="0.65"/>
  </g>`;
}

function buildDunes(pal: AbstractPalette, seed: BackgroundSeed, uid: string): string {
  const sx = seed.shiftX * 65;
  const sy = seed.shiftY * 35;
  const tilt = seed.tilt * 45;
  const p = seed.phase * 40;

  return `
  <defs>
    <linearGradient id="${uid}-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${pal.bgTop}"/>
      <stop offset="100%" stop-color="${pal.bgBottom}"/>
    </linearGradient>
    <radialGradient id="${uid}-sun" cx="${f(0.8 + seed.glowX * 0.1)}" cy="${f(0.16 + seed.glowY * 0.08)}" r="0.54">
      <stop offset="0%" stop-color="${pal.highlight}" stop-opacity="0.85"/>
      <stop offset="50%" stop-color="${pal.glow}" stop-opacity="0.38"/>
      <stop offset="100%" stop-color="${pal.glow}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="${uid}-d1" x1="0.2" y1="0" x2="0.8" y2="1">
      <stop offset="0%" stop-color="${pal.layer1}"/>
      <stop offset="100%" stop-color="${pal.layer2}"/>
    </linearGradient>
    <linearGradient id="${uid}-d2" x1="0" y1="0.2" x2="1" y2="0.9">
      <stop offset="0%" stop-color="${pal.layer2}"/>
      <stop offset="100%" stop-color="${pal.layer3}"/>
    </linearGradient>
  </defs>
  <rect width="1600" height="1000" fill="url(#${uid}-bg)"/>
  <rect width="1600" height="1000" fill="url(#${uid}-sun)"/>
  <path d="M-80 ${f(680 + sy)} C${f(380 + sx)} ${f(490 - tilt)}, ${f(780 + sx)} ${f(380 + p)}, ${f(1220 - sx)} ${f(220 + sy)} C${f(1420 + sx)} ${f(145 - p)}, 1540 ${f(135 + sy)}, 1680 ${f(115 + sy)} L1680 1040 L-80 1040 Z" fill="url(#${uid}-d1)" opacity="0.72"/>
  <path d="M-80 ${f(830 + sy)} C${f(320 - sx)} ${f(660 + p)}, ${f(740 + sx)} ${f(520 - tilt)}, ${f(1160 + sx)} ${f(430 + sy)} C${f(1390 - sx)} ${f(380 + p)}, 1520 ${f(350 + sy)}, 1680 ${f(335 + sy)} L1680 1040 L-80 1040 Z" fill="url(#${uid}-d2)" opacity="0.85"/>
  <path d="M-80 ${f(950 + sy)} C${f(340 + sx)} ${f(790 - p)}, ${f(720 - sx)} ${f(760 + tilt)}, ${f(1150 + sx)} ${f(670 + sy)} C${f(1400 - sx)} ${f(615 - p)}, 1530 ${f(590 + sy)}, 1680 ${f(585 + sy)} L1680 1040 L-80 1040 Z" fill="${pal.layer3}" opacity="0.94"/>
  <path d="M-80 ${f(830 + sy)} C${f(320 - sx)} ${f(660 + p)}, ${f(740 + sx)} ${f(520 - tilt)}, ${f(1160 + sx)} ${f(430 + sy)} C${f(1390 - sx)} ${f(380 + p)}, 1520 ${f(350 + sy)}, 1680 ${f(335 + sy)}" fill="none" stroke="${pal.highlight}" stroke-width="2.2" opacity="0.62"/>`;
}

function buildContours(pal: AbstractPalette, seed: BackgroundSeed, uid: string): string {
  const cx1 = 1120 + seed.shiftX * 140;
  const cy1 = 360 + seed.shiftY * 110;
  const cx2 = 340 - seed.shiftX * 110;
  const cy2 = 750 - seed.shiftY * 95;

  const ring = (cx: number, cy: number, rx: number, ry: number, rot: number, wobble: number) => {
    const k = 0.5522847498;
    const dx = rx * k;
    const dy = ry * k;
    return `<path transform="rotate(${f(rot)} ${f(cx)} ${f(cy)})" d="M ${f(cx - rx)} ${f(cy)} C ${f(cx - rx)} ${f(cy - dy - wobble)}, ${f(cx - dx + wobble)} ${f(cy - ry)}, ${f(cx)} ${f(cy - ry)} C ${f(cx + dx)} ${f(cy - ry)}, ${f(cx + rx + wobble * 0.5)} ${f(cy - dy)}, ${f(cx + rx)} ${f(cy)} C ${f(cx + rx)} ${f(cy + dy + wobble * 0.4)}, ${f(cx + dx)} ${f(cy + ry)}, ${f(cx)} ${f(cy + ry)} C ${f(cx - dx - wobble * 0.5)} ${f(cy + ry)}, ${f(cx - rx)} ${f(cy + dy)}, ${f(cx - rx)} ${f(cy)} Z"`;
  };

  const rings1 = [6, 5, 4, 3, 2, 1].map((i) => {
    const rx = 140 + i * 115;
    const ry = 92 + i * 82;
    const rot = -18 + seed.tilt * 14 + i * 2.2;
    const wob = (i % 2 === 0 ? 18 : -16) + seed.phase * 14;
    const fill = i % 2 === 1 ? pal.layer1 : pal.layer2;
    const fillOp = i <= 2 ? 0.30 : 0.22;
    const strokeOp = Math.max(0.50, 0.80 - i * 0.05);
    return `${ring(cx1, cy1, rx, ry, rot, wob)} fill="${fill}" fill-opacity="${fillOp}" stroke="${pal.accentLine}" stroke-width="2" stroke-opacity="${f(strokeOp)}"/>`;
  });

  const rings2 = [4, 3, 2, 1].map((i) => {
    const rx = 115 + i * 105;
    const ry = 78 + i * 74;
    const rot = 22 - seed.tilt * 12 - i * 2.5;
    const wob = (i % 2 === 0 ? -15 : 14) - seed.phase * 12;
    const fill = i % 2 === 0 ? pal.layer2 : pal.layer1;
    const strokeOp = Math.max(0.48, 0.74 - i * 0.06);
    return `${ring(cx2, cy2, rx, ry, rot, wob)} fill="${fill}" fill-opacity="0.24" stroke="${pal.accentLine}" stroke-width="1.9" stroke-opacity="${f(strokeOp)}"/>`;
  });

  return `
  <defs>
    <linearGradient id="${uid}-bg" x1="0" y1="0" x2="0.4" y2="1">
      <stop offset="0%" stop-color="${pal.bgTop}"/>
      <stop offset="100%" stop-color="${pal.bgBottom}"/>
    </linearGradient>
    <radialGradient id="${uid}-glow" cx="${f(cx1 / 1600)}" cy="${f(cy1 / 1000)}" r="0.52">
      <stop offset="0%" stop-color="${pal.highlight}" stop-opacity="0.72"/>
      <stop offset="100%" stop-color="${pal.glow}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1600" height="1000" fill="url(#${uid}-bg)"/>
  <rect width="1600" height="1000" fill="url(#${uid}-glow)"/>
  ${rings1.join("\n  ")}
  ${rings2.join("\n  ")}`;
}

function buildAurora(pal: AbstractPalette, seed: BackgroundSeed, uid: string): string {
  const c1x = 0.22 + seed.shiftX * 0.12;
  const c1y = 0.26 + seed.shiftY * 0.12;
  const c2x = 0.78 + seed.glowX * 0.12;
  const c2y = 0.34 + seed.glowY * 0.14;
  const c3x = 0.54 - seed.shiftX * 0.14;
  const c3y = 0.80 - seed.shiftY * 0.10;

  return `
  <defs>
    <linearGradient id="${uid}-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${pal.bgTop}"/>
      <stop offset="100%" stop-color="${pal.bgBottom}"/>
    </linearGradient>
    <radialGradient id="${uid}-a1" cx="${f(c1x)}" cy="${f(c1y)}" r="0.54">
      <stop offset="0%" stop-color="${pal.layer1}" stop-opacity="0.92"/>
      <stop offset="55%" stop-color="${pal.layer2}" stop-opacity="0.45"/>
      <stop offset="100%" stop-color="${pal.layer2}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="${uid}-a2" cx="${f(c2x)}" cy="${f(c2y)}" r="0.52">
      <stop offset="0%" stop-color="${pal.highlight}" stop-opacity="0.85"/>
      <stop offset="48%" stop-color="${pal.glow}" stop-opacity="0.46"/>
      <stop offset="100%" stop-color="${pal.glow}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="${uid}-a3" cx="${f(c3x)}" cy="${f(c3y)}" r="0.58">
      <stop offset="0%" stop-color="${pal.layer3}" stop-opacity="0.90"/>
      <stop offset="55%" stop-color="${pal.layer2}" stop-opacity="0.42"/>
      <stop offset="100%" stop-color="${pal.layer2}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1600" height="1000" fill="url(#${uid}-bg)"/>
  <rect width="1600" height="1000" fill="url(#${uid}-a1)"/>
  <rect width="1600" height="1000" fill="url(#${uid}-a2)"/>
  <rect width="1600" height="1000" fill="url(#${uid}-a3)"/>`;
}

function buildPrism(pal: AbstractPalette, seed: BackgroundSeed, uid: string): string {
  const sx = seed.shiftX * 70;
  const sy = seed.shiftY * 45;
  const tilt = seed.tilt * 36;

  return `
  <defs>
    <linearGradient id="${uid}-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${pal.bgTop}"/>
      <stop offset="100%" stop-color="${pal.bgBottom}"/>
    </linearGradient>
    <linearGradient id="${uid}-p1" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${pal.layer1}" stop-opacity="0.72"/>
      <stop offset="100%" stop-color="${pal.layer2}" stop-opacity="0.82"/>
    </linearGradient>
    <linearGradient id="${uid}-p2" x1="1" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.layer2}" stop-opacity="0.76"/>
      <stop offset="100%" stop-color="${pal.layer3}" stop-opacity="0.88"/>
    </linearGradient>
    <linearGradient id="${uid}-p3" x1="0.2" y1="0" x2="0.8" y2="1">
      <stop offset="0%" stop-color="${pal.highlight}" stop-opacity="0.72"/>
      <stop offset="100%" stop-color="${pal.glow}" stop-opacity="0.32"/>
    </linearGradient>
  </defs>
  <rect width="1600" height="1000" fill="url(#${uid}-bg)"/>
  <polygon points="-60,${f(140 + sy)} ${f(980 + sx)},-40 ${f(1380 + sx)},1040 -60,1040" fill="url(#${uid}-p1)"/>
  <polygon points="${f(620 + sx)},-40 1660,${f(180 - sy)} 1660,1040 ${f(220 - sx)},1040" fill="url(#${uid}-p2)"/>
  <polygon points="${f(840 - sx)},-40 ${f(1220 + sx)},-40 ${f(660 + tilt)},1040 ${f(340 - tilt)},1040" fill="url(#${uid}-p3)"/>
  <line x1="${f(980 + sx)}" y1="-40" x2="${f(1380 + sx)}" y2="1040" stroke="${pal.highlight}" stroke-width="2" opacity="0.60"/>
  <line x1="${f(620 + sx)}" y1="-40" x2="${f(220 - sx)}" y2="1040" stroke="${pal.accentLine}" stroke-width="2" opacity="0.54"/>`;
}

const builders: Record<AbstractBackgroundId, (pal: AbstractPalette, seed: BackgroundSeed, uid: string) => string> = {
  horizon: buildHorizon,
  oxbow: buildOxbow,
  dunes: buildDunes,
  contours: buildContours,
  aurora: buildAurora,
  prism: buildPrism,
};

/** Build a self-contained SVG data-URI for one abstract preset, adapted to theme, repo seed, and tag. */
export function renderAbstractSvgUrl(
  presetId: AbstractBackgroundId,
  options: { theme: CodeTheme; tagHex?: string | null; repoPath?: string; tagEcho?: boolean },
): { url: string; palette: AbstractPalette; seed: BackgroundSeed } {
  const builder = builders[presetId];
  const pal = deriveAbstractPalette(options.theme, options.tagHex ?? null, options.tagEcho ?? true);
  const seed = hashSeed(options.repoPath ?? "");
  const uid = `oxb_${presetId}_${(seed.raw >>> 0).toString(36)}`;
  const body = builder(pal, seed, uid);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice">${body}</svg>`;
  return {
    url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
    palette: pal,
    seed,
  };
}
