import { NO_BRANCH_COLOR } from "./format.ts";

// Each preset seeds the branch colors. The active theme supplies the rendered surface.
const presets = [
  { id: "mineral", name: "Mineral", base: "#286499", note: "Steel blue production" },
  { id: "paper", name: "Paper", base: "#716358", note: "Warm taupe production" },
  { id: "signal", name: "Signal", base: "#007B90", note: "Cyan production" },
  // Keep the ID of the renamed Winter preset for saved settings.
  { id: "winter", name: "Oxbow", base: "#18315E", note: "Navy production" },
  { id: "violet", name: "Violet", base: "#7639A6", note: "Amethyst production" },
  { id: "walnut", name: "Walnut", base: "#714830", note: "Walnut production" },
  { id: "moss", name: "Moss", base: "#28583F", note: "Forest green production" },
  { id: "blue-amber", name: "Blue & Amber", base: "#9D6400", note: "Amber production" },
  { id: "sage-brass", name: "Sage & Brass", base: "#657238", note: "Olive production" },
  { id: "teal-copper", name: "Teal & Copper", base: "#A8492C", note: "Copper production" },
  { id: "berry-coral", name: "Berry & Coral", base: "#AC2D59", note: "Raspberry production" },
  { id: "iris-gold", name: "Iris & Gold", base: "#4D42C4", note: "Blue violet production" },
  { id: "slate-pink", name: "Slate & Pink", base: "#925C83", note: "Dusty rose production" },
] as const;

interface Look {
  bg: string;
  lines: string[];
  plates: string[];
}

interface BranchPalette {
  id: typeof presets[number]["id"];
  name: string;
  note: string;
  light: Look;
  dark: Look;
}

// OKLCH swatches are anchored near the reference steel hue. A small shift follows the
// seed's hue while keeping the side colors clear of the colors used for tags and diff status.
const referenceHue = 248.45;
const branchSlots = [
  { hueOffset: 53, chromaScale: .91, lightOffset: .022, darkOffset: .30 },
  { hueOffset: -61, chromaScale: .78, lightOffset: .035, darkOffset: .27 },
  { hueOffset: 155, chromaScale: 1.02, lightOffset: -.035, darkOffset: .18 },
  { hueOffset: 9, chromaScale: .12, lightOffset: -.095, darkOffset: .36 },
  { hueOffset: -19, chromaScale: .40, lightOffset: .072, darkOffset: .22 },
  { hueOffset: 25, chromaScale: 1.17, lightOffset: -.070, darkOffset: .20 },
  { hueOffset: 174, chromaScale: .69, lightOffset: .042, darkOffset: .30 },
];

const rgbToLinear = (value: number) => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
const linearToRgb = (value: number) => value <= .0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - .055;

const linear = Float64Array.from({ length: 256 }, (_, value) => rgbToLinear(value / 255));
const red = (color: number) => color >>> 16;
const green = (color: number) => (color >>> 8) & 255;
const blue = (color: number) => color & 255;
const packed = (red: number, green: number, blue: number) => (red << 16) | (green << 8) | blue;

function rgb(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  return hex.length === 4 ? packed((value >>> 8) * 17, ((value >>> 4) & 15) * 17, (value & 15) * 17) : value;
}

const hex = (color: number) => "#" + color.toString(16).padStart(6, "0").toUpperCase();
const luminance = (color: number) => linear[red(color)] * .2126 + linear[green(color)] * .7152 + linear[blue(color)] * .0722;
const contrast = (one: number, other: number) => (Math.max(one, other) + .05) / (Math.min(one, other) + .05);
const minTextContrast = 4.5;
const blendChannel = (base: number, tint: number, share: number, round: (value: number) => number) =>
  round((base / 255 * (1 - share) + tint / 255 * share) * 255);

function blend(from: number, to: number, share: number, round = Math.round): number {
  return packed(
    blendChannel(red(from), red(to), share, round),
    blendChannel(green(from), green(to), share, round),
    blendChannel(blue(from), blue(to), share, round),
  );
}

function readableLane(color: number, surface: number, dark: boolean): number {
  if (contrast(luminance(color), surface) >= minTextContrast) return color;
  const neutral = dark ? 0xFFFFFF : 0;
  let low = 0;
  let high = 100;
  while (high - low > 1) {
    const mid = (low + high) >>> 1;
    const adjusted = blend(color, neutral, mid / 100);
    if (contrast(luminance(adjusted), surface) >= minTextContrast) high = mid;
    else low = mid;
  }
  return blend(color, neutral, high / 100);
}

function toOklch(color: number) {
  const r = linear[red(color)];
  const g = linear[green(color)];
  const b0 = linear[blue(color)];
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b0);
  const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b0);
  const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b0);
  const a = 1.9779984951 * l - 2.4285922050 * m + .4505937099 * s;
  const b = .0259040371 * l + .7827717662 * m - .8086757660 * s;
  return {
    lightness: .2104542553 * l + .7936177850 * m - .0040720468 * s,
    chroma: Math.hypot(a, b),
    hue: Math.atan2(b, a) * 180 / Math.PI,
  };
}

function fromOklch(lightness: number, chroma: number, hue: number): number {
  const angle = hue * Math.PI / 180;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  function at(c: number) {
    const a = c * cosine;
    const b = c * sine;
    const l = (lightness + .3963377774 * a + .2158037573 * b) ** 3;
    const m = (lightness - .1055613458 * a - .0638541728 * b) ** 3;
    const s = (lightness - .0894841775 * a - 1.2914855480 * b) ** 3;
    const r = +4.0767416621 * l - 3.3077115913 * m + .2309699292 * s;
    const g = -1.2684380046 * l + 2.6097574011 * m - .3413193965 * s;
    const b0 = -.0041960863 * l - .7034186147 * m + 1.7076147010 * s;
    if (r < 0 || r > 1 || g < 0 || g > 1 || b0 < 0 || b0 > 1) return -1;
    return packed(Math.round(linearToRgb(r) * 255), Math.round(linearToRgb(g) * 255), Math.round(linearToRgb(b0) * 255));
  }

  // Search the original chroma steps to keep the palette swatches stable.
  const full = at(chroma);
  if (full >= 0) return full;
  let low = 0;
  let high = Math.ceil(chroma / .002);
  let result = at(0);
  while (high - low > 1) {
    const mid = (low + high) >>> 1;
    const candidate = at(chroma - mid * .002);
    if (candidate < 0) low = mid;
    else {
      high = mid;
      result = candidate;
    }
  }
  return result;
}

function paletteLook(base: string, dark: boolean): Look {
  const seedColor = rgb(base);
  const seed = toOklch(seedColor);
  const bg = blend(dark ? 0x1E1E21 : 0xFFFFFF, seedColor, dark ? .13 : .06);
  const trunk = dark ? fromOklch(Math.min(.88, seed.lightness + .26), seed.chroma, seed.hue) : seedColor;
  const lightness = Math.max(.46, Math.min(.54, seed.lightness));
  const chroma = Math.max(.06, Math.min(.135, seed.chroma));
  const hueShift = ((seed.hue - referenceHue + 540) % 360 - 180) / 24;
  const branches = branchSlots.map(slot => fromOklch(
    lightness + (dark ? slot.darkOffset : slot.lightOffset),
    chroma * slot.chromaScale,
    referenceHue + slot.hueOffset + hueShift,
  ));
  const surface = luminance(bg);
  const lines = [trunk, ...branches].map(color => readableLane(color, surface, dark));
  const text = dark ? 0xF2F2F7 : 0x1D1D1F;
  const plates = lines.map(color => hex(blend(color, text, .48)));
  return { bg: hex(bg), lines: lines.map(hex), plates };
}

export const BRANCH_PALETTES: BranchPalette[] = presets.map(({ id, name, note, base }) => {
  let light: Look | undefined;
  let dark: Look | undefined;
  return {
    id, name, note,
    get light() { return light ??= paletteLook(base, false); },
    get dark() { return dark ??= paletteLook(base, true); },
  };
});

export const DEFAULT_BRANCH_PALETTE = BRANCH_PALETTES.find(palette => palette.id === "mineral")!;
export const branchPaletteById = (id: string): BranchPalette => BRANCH_PALETTES.find(palette => palette.id === id) ?? DEFAULT_BRANCH_PALETTE;

interface PhotoBackdrop {
  opacity: number;
  windowColor: string;
  brightness: number;
  labelTint: number;
  selectionTint: number;
}

// Keep these in step with the root tokens in app.css so photo contrast needs no style read.
export const branchBackdrop = {
  light: { detached: "#8a8f98", windowColor: "#ffffff", brightness: 1, labelTint: .12, photoLabelTint: .12, selectionTint: .10 },
  dark: { detached: "#9ea3ab", windowColor: "#1e1e21", brightness: .55, labelTint: .18, photoLabelTint: .10, selectionTint: .11 },
} as const;

type BranchVariables = Readonly<Record<string, string | null>>;
const variablesByPalette = new WeakMap<BranchPalette, Map<string, BranchVariables>>();

/** Keep the palette readable on the theme's graph surface and on the photo behind it. */
export function branchVariables(
  palette: BranchPalette, look: "light" | "dark", detachedColor: string, photo?: PhotoBackdrop, bg = palette[look].bg,
): BranchVariables {
  let cache = variablesByPalette.get(palette);
  if (!cache) variablesByPalette.set(palette, cache = new Map());
  // Round up so the cached color is safe at every opacity in the bucket.
  const opacity = photo ? Math.ceil(photo.opacity * 100) / 100 : 0;
  const labelTint = photo?.labelTint ?? branchBackdrop[look].labelTint;
  const selectionTint = photo?.selectionTint ?? branchBackdrop[look].selectionTint;
  const key = `${look}/${detachedColor}/${bg}/${opacity}/${photo?.windowColor}/${photo?.brightness}/${labelTint}/${selectionTint}`;
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }

  const { lines, plates } = palette[look];
  const dark = look === "dark";
  const extreme = dark ? Math.max : Math.min;
  const round = dark ? Math.ceil : Math.floor;
  const vars: Record<string, string | null> = { "--graph-bg": bg };
  const graphPaper = rgb(bg);
  let paper = graphPaper;
  if (photo) {
    // Opaque white or black pixels bound the contrast of any image at its displayed opacity.
    const edge = dark ? Math.ceil(photo.brightness * 255) : 0;
    paper = blend(rgb(photo.windowColor), packed(edge, edge, edge), opacity, round);
  }
  const surface = extreme(luminance(graphPaper), luminance(paper));
  // The selected row can come from a different branch than the label.
  const selected = blend(paper, dark ? 0xFFFFFF : 0, selectionTint, round);
  const selectedSurface = luminance(selected);
  for (const [i, color] of lines.entries()) {
    const lane = readableLane(rgb(color), surface, dark);
    vars[`--lane-${i}`] = hex(lane);
    const labelSurface = extreme(surface, selectedSurface, luminance(blend(selected, lane, labelTint, round)));
    vars[`--plate-${i}`] = hex(readableLane(rgb(plates[i]), labelSurface, dark));
  }
  const detached = rgb(detachedColor);
  const detachedLane = readableLane(detached, surface, dark);
  vars[`--lane-${NO_BRANCH_COLOR}`] = detachedLane === detached ? null : hex(detachedLane);
  cache.set(key, vars);
  if (cache.size > 128) cache.delete(cache.keys().next().value!);
  return vars;
}
