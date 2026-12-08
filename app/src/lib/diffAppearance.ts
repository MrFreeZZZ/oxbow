import { themedSyntaxStyle, themedTextFlag, type SyntaxRole } from "./browseCodeSyntax.ts";
import diffSyntaxColors from "./diffSyntaxColors.json" with { type: "json" };
import { themeVariables, type ThemePair } from "./themes.ts";

type Look = "light" | "dark";
export const diffToneIndex = { context: 0, added: 1, removed: 2, series: 3, "added-whole": 4, "removed-whole": 5 } as const;
export type DiffTone = keyof typeof diffToneIndex;
type Ink = { role?: SyntaxRole | null; style?: number; changed?: boolean; found?: boolean };

export const PLAIN: Readonly<Ink> = Object.freeze({});
const BLACK = 0x000000;
const WHITE = 0xFFFFFF;
const textMinimum = 4.5;
const numberMinimum = 3;
const fontMask = 15;

const linear = Float64Array.from({ length: 256 }, (_, value) => {
  const component = value / 255;
  return component <= .04045 ? component / 12.92 : ((component + .055) / 1.055) ** 2.4;
});

const rgb = (color: string) => Number.parseInt(color.slice(1, 7), 16);
const hex = (color: number) => "#" + color.toString(16).padStart(6, "0").toUpperCase();
function layer(value: string) {
  if (value.startsWith("rgba(")) {
    const [red, green, blue, opacity] = value.slice(5, -1).split(",").map(Number);
    return { color: (red << 16) | (green << 8) | blue, opacity };
  }
  return { color: rgb(value), opacity: value.length === 9 ? Number.parseInt(value.slice(7), 16) / 255 : 1 };
}

const red = (x: number) => (x >>> 16) & 255;
const green = (x: number) => (x >>> 8) & 255;
const blue = (x: number) => x & 255;

function blend(base: number, overlay: number, opacity: number) {
  if (opacity === 0) return base;
  if (opacity === 1) return overlay;
  const share = 1 - opacity;
  return (Math.round(red(base) * share + red(overlay) * opacity) << 16)
    | (Math.round(green(base) * share + green(overlay) * opacity) << 8)
    | Math.round(blue(base) * share + blue(overlay) * opacity);
}

const composite = (base: number, overlay: ReturnType<typeof layer>) => blend(base, overlay.color, overlay.opacity);
const luminance = (color: number) => .2126 * linear[red(color)] + .7152 * linear[green(color)] + .0722 * linear[blue(color)];
const ratio = (a: number, b: number) => (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
export const contrastRatio = (a: string, b: string) => ratio(luminance(rgb(a)), luminance(rgb(b)));

function readable(ink: number, low: number, high: number, minimum: number) {
  function worst(color: number) {
    const lightness = luminance(color);
    return ratio(lightness, Math.max(low, Math.min(high, lightness)));
  }

  if (worst(ink) >= minimum) return ink;
  const pole = worst(WHITE) >= worst(BLACK) ? WHITE : BLACK;
  let lo = 0;
  let hi = 100;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (worst(blend(ink, pole, mid / 100)) >= minimum) hi = mid;
    else lo = mid;
  }
  return blend(ink, pole, hi / 100);
}

const colorIndex = (style: number) => Math.floor((style & ~themedTextFlag) / themedSyntaxStyle) - 1;
export const themeInk = (style: number) => diffSyntaxColors[colorIndex(style)];
const tokenColors: ReturnType<typeof layer>[] = [];
function tokenLayer(style: number, fallback: ReturnType<typeof layer>) {
  const index = colorIndex(style);
  const color = diffSyntaxColors[index];
  return color === undefined ? fallback : tokenColors[index] ??= layer(color);
}

function surfaceKey(tone: DiffTone, ink: Ink, lit: boolean, solid: boolean) {
  return diffToneIndex[tone] * 16 + (ink.changed ? 1 : 0) + (ink.found ? 2 : 0) + (lit ? 4 : 0) + (solid ? 8 : 0);
}

export const wholeDiffTone = (tone: DiffTone, whole: boolean): DiffTone =>
  !whole ? tone : tone === "added" ? "added-whole" : tone === "removed" ? "removed-whole" : tone;

type Surface = { bounds: [number, number]; neutral: number; low: number; high: number };
const surfaceByTheme = new WeakMap<ThemePair, Partial<Record<Look, { opacity: number; resolve: ReturnType<typeof makeSurface> }>>>();

function makeSurface(theme: ThemePair, look: Look, photoOpacity: number) {
  const layers = themeVariables(theme, look);
  const dark = look === "dark";
  const window = dark ? 0x1E1E21 : WHITE;
  const accent = dark ? 0x94B2CC : 0x4A6680;
  const note = layer(dark ? "#94B2CC29" : "#4A668024");
  const match = layer(dark ? "#EBEBF524" : "#3C3C431A");
  const added = layer(layers["--diff-add"]);
  const removed = layer(layers["--diff-del"]);
  const addedWord = layer(layers["--diff-add-word"]);
  const removedWord = layer(layers["--diff-del-word"]);
  const bg = rgb(theme[look].bg);
  const surfaces = new Map<number, Surface>();
  // WindowBackground limits a dark photo's brightness to 55%. Bound both ends instead of sampling the image.
  const darkest = photoOpacity ? blend(blend(window, BLACK, photoOpacity), bg, .6) : bg;
  const brightest = photoOpacity ? blend(blend(window, dark ? 0x8C8C8C : WHITE, photoOpacity), bg, .6) : bg;

  function surface(key: number, tone: DiffTone, ink: Ink, lit: boolean, solid: boolean) {
    const saved = surfaces.get(key);
    if (saved) return saved;
    const whole = tone === "added-whole" || tone === "removed-whole";
    const add = tone === "added" || tone === "added-whole";
    const remove = tone === "removed" || tone === "removed-whole";
    const fill = lit ? note : add ? added : remove ? removed : undefined;
    const word = add ? addedWord : remove ? removedWord : undefined;
    const paint = (base: number) => {
      let row = tone === "series" ? blend(base, accent, .08) : fill ? composite(base, fill) : base;
      if (whole && word && !lit) row = composite(row, word);
      if (ink.changed && tone === "series") return blend(row, accent, .22);
      return ink.changed && word ? composite(row, word) : ink.found && (!whole || lit) ? composite(row, match) : row;
    };
    const neutral = paint(bg);
    const low = solid || !photoOpacity ? neutral : paint(darkest);
    const high = solid || !photoOpacity ? neutral : paint(brightest);
    const result = { bounds: [luminance(low), luminance(high)] as Surface["bounds"], neutral, low, high };
    surfaces.set(key, result);
    return result;
  }

  return surface;
}

function surfaceFor(theme: ThemePair, look: Look, photoOpacity: number) {
  let views = surfaceByTheme.get(theme);
  if (!views) surfaceByTheme.set(theme, views = {});
  const current = views[look];
  if (current?.opacity === photoOpacity) return current.resolve;
  const resolve = makeSurface(theme, look, photoOpacity);
  views[look] = { opacity: photoOpacity, resolve };
  return resolve;
}

export function diffAppearance(theme: ThemePair, look: Look, contrast: number, photoOpacity: number) {
  const palette = theme[look];
  const pole = look === "dark" ? WHITE : BLACK;
  const surface = surfaceFor(theme, look, photoOpacity);
  const numbers = layer(themeVariables(theme, look)["--diff-number"]);
  const fg = layer(palette.fg);
  const roles = {
    kw: layer(palette.kw), str: layer(palette.str), type: layer(palette.type),
    fn: layer(palette.fn), num: layer(palette.num), com: layer(palette.com),
  };
  const amount = Math.max(0, Math.min(100, contrast - 100));
  const strength = amount / (1 + amount * .01);
  const textLift = strength * .015;
  const syntaxLift = strength * .0096;
  const colors = new Map<number, Map<string | number, string>>();

  function colorAt(tone: DiffTone, ink: Ink, key: number, lit: boolean, solid: boolean, gutter: boolean, faded: boolean) {
    const cacheKey = key * 4 + (gutter ? 1 : 0) + (faded ? 2 : 0);
    let values = colors.get(cacheKey);
    if (!values) {
      values = new Map();
      colors.set(cacheKey, values);
    }
    const token = ink.style === undefined ? ink.role ?? "" : ink.style & ~fontMask;
    const saved = values.get(token);
    if (saved !== undefined) return saved;
    const { bounds, neutral } = surface(key, tone, ink, lit, solid);
    const raw = gutter ? numbers : typeof token === "number" ? tokenLayer(token, fg) : token ? roles[token] : fg;
    const plain = typeof token === "number" ? !!(token & themedTextFlag) || raw.color === fg.color && raw.opacity === 1
      : token === "com" || !token;
    const lift = gutter ? 0 : plain ? textLift : syntaxLift;
    const raised = blend(composite(neutral, raw), pole, lift);
    const result = hex(readable(faded ? blend(raised, neutral, .3) : raised, ...bounds, gutter ? numberMinimum : textMinimum));
    values.set(token, result);
    return result;
  }

  function color(tone: DiffTone, ink: Ink = PLAIN, lit = false, solid = false, gutter = false, faded = false) {
    return colorAt(tone, ink, surfaceKey(tone, ink, lit, solid), lit, solid, gutter, faded);
  }

  return {
    themeKey: `${theme.id}/${look}`,
    surface(tone: DiffTone, changed = false, found = false, lit = false, solid = false, high = false) {
      const ink = { changed, found };
      const colors = surface(surfaceKey(tone, ink, lit, solid), tone, ink, lit, solid);
      return hex(high ? colors.high : colors.low);
    },
    color,
    number: (tone: DiffTone, lit = false, solid = false, faded = false) => color(tone, PLAIN, lit, solid, true, faded),
  };
}
