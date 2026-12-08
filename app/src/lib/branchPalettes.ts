import { NO_BRANCH_COLOR } from "./format.ts";

// A preset supplies the production branch color. The graph surface, markers and labels
// use the same recipe in every preset, with slot IDs assigned by the core graph.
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

function rgb(hex: string): number[] {
  const width = hex.length === 4 ? 1 : 2;
  const max = width === 1 ? 15 : 255;
  return [1, 1 + width, 1 + 2 * width].map(i => Number.parseInt(hex.slice(i, i + width), 16) / max);
}

function hex(channels: number[]): string {
  return `#${channels.map(value => Math.round(value * 255).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

function luminance(channels: number[]): number {
  const [red, green, blue] = channels.map(rgbToLinear);
  return red * .2126 + green * .7152 + blue * .0722;
}

const contrast = (one: number, other: number) => (Math.max(one, other) + .05) / (Math.min(one, other) + .05);
const minTextContrast = 4.5;
const blend = (from: number[], to: number[], share: number) => from.map((value, i) => value * (1 - share) + to[i] * share);

function readableLane(color: string, surface: number, dark: boolean): string {
  const channels = rgb(color);
  if (contrast(luminance(channels), surface) >= minTextContrast) return color;
  const neutral = dark ? [1, 1, 1] : [0, 0, 0];
  for (let step = 1; step <= 100; step++) {
    const adjusted = hex(blend(channels, neutral, step / 100));
    if (contrast(luminance(rgb(adjusted)), surface) >= minTextContrast) return adjusted;
  }
  return hex(neutral);
}

function toOklch(channels: number[]) {
  const [red, green, blue] = channels.map(rgbToLinear);
  const l = Math.cbrt(.4122214708 * red + .5363325363 * green + .0514459929 * blue);
  const m = Math.cbrt(.2119034982 * red + .6806995451 * green + .1073969566 * blue);
  const s = Math.cbrt(.0883024619 * red + .2817188376 * green + .6299787005 * blue);
  const a = 1.9779984951 * l - 2.4285922050 * m + .4505937099 * s;
  const b = .0259040371 * l + .7827717662 * m - .8086757660 * s;
  return {
    lightness: .2104542553 * l + .7936177850 * m - .0040720468 * s,
    chroma: Math.hypot(a, b),
    hue: Math.atan2(b, a) * 180 / Math.PI,
  };
}

function fromOklch(lightness: number, chroma: number, hue: number): string {
  const angle = hue * Math.PI / 180;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  // Lower chroma to fit sRGB without clipping the hue.
  for (let c = chroma; c > 0; c -= .002) {
    const a = c * cosine;
    const b = c * sine;
    const l = (lightness + .3963377774 * a + .2158037573 * b) ** 3;
    const m = (lightness - .1055613458 * a - .0638541728 * b) ** 3;
    const s = (lightness - .0894841775 * a - 1.2914855480 * b) ** 3;
    const channels = [
      +4.0767416621 * l - 3.3077115913 * m + .2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - .3413193965 * s,
      -.0041960863 * l - .7034186147 * m + 1.7076147010 * s,
    ];
    if (channels.every(value => value >= 0 && value <= 1)) return hex(channels.map(linearToRgb));
  }
  const grey = linearToRgb(lightness ** 3);
  return hex([grey, grey, grey]);
}

function paletteLook(base: string, dark: boolean): Look {
  const channels = rgb(base);
  const seed = toOklch(channels);
  const bg = hex(blend(rgb(dark ? "#1E1E21" : "#FFFFFF"), channels, dark ? .13 : .06));
  const trunk = dark ? fromOklch(Math.min(.88, seed.lightness + .26), seed.chroma, seed.hue) : base;
  const lightness = Math.max(.46, Math.min(.54, seed.lightness));
  const chroma = Math.max(.06, Math.min(.135, seed.chroma));
  const hueShift = ((seed.hue - referenceHue + 540) % 360 - 180) / 24;
  const branches = branchSlots.map(slot => fromOklch(
    lightness + (dark ? slot.darkOffset : slot.lightOffset),
    chroma * slot.chromaScale,
    referenceHue + slot.hueOffset + hueShift,
  ));
  const surface = luminance(rgb(bg));
  const lines = [trunk, ...branches].map(color => readableLane(color, surface, dark));
  const text = rgb(dark ? "#F2F2F7" : "#1D1D1F");
  const plates = lines.map(color => hex(blend(rgb(color), text, .48)));
  return { bg, lines, plates };
}

export const BRANCH_PALETTES: BranchPalette[] = presets.map(preset => ({
  id: preset.id,
  name: preset.name,
  note: preset.note,
  light: paletteLook(preset.base, false),
  dark: paletteLook(preset.base, true),
}));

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
  light: { detached: "#8a8f98", windowColor: "#ffffff", brightness: 1, labelTint: .12, selectionTint: .10 },
  dark: { detached: "#9ea3ab", windowColor: "#1e1e21", brightness: .55, labelTint: .10, selectionTint: .11 },
} as const;

/** Use one lane color for markers and the clean status in History. */
export function branchVariables(palette: BranchPalette, look: "light" | "dark", detachedColor: string, photo?: PhotoBackdrop): Record<string, string | null> {
  const { bg, lines, plates } = palette[look];
  const dark = look === "dark";
  const extreme = dark ? Math.max : Math.min;
  const vars: Record<string, string | null> = { "--graph-bg": bg };
  let surface = luminance(rgb(bg));
  let selectedPaper: number[] | undefined;
  if (photo) {
    // Opaque white or black pixels bound the contrast of any image at its displayed opacity.
    const edge = dark ? photo.brightness : 0;
    const round = dark ? Math.ceil : Math.floor;
    const paper = blend(rgb(photo.windowColor), [edge, edge, edge], photo.opacity)
      .map(value => round(value * 255) / 255);
    surface = extreme(surface, luminance(paper));
    // Bound a selected row's tint even when its lane differs from the label's lane.
    const pole = dark ? 1 : 0;
    selectedPaper = blend(paper, [pole, pole, pole], photo.selectionTint);
  }
  for (const [i, color] of lines.entries()) {
    const lane = photo ? readableLane(color, surface, dark) : color;
    vars[`--lane-${i}`] = lane;
    const labelSurface = selectedPaper && photo
      ? extreme(luminance(selectedPaper), luminance(blend(selectedPaper, rgb(lane), photo.labelTint)))
      : undefined;
    vars[`--plate-${i}`] = labelSurface === undefined ? plates[i] : readableLane(plates[i], labelSurface, dark);
  }
  const detachedLane = readableLane(detachedColor, surface, dark);
  vars[`--lane-${NO_BRANCH_COLOR}`] = detachedLane === detachedColor ? null : detachedLane;
  return vars;
}
