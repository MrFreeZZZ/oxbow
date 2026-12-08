import { onMount } from "svelte";
import { syntaxRoles, type SyntaxRole } from "./browseCodeSyntax.ts";
import { diffToneIndex, PLAIN, type DiffTone, type diffAppearance } from "./diffAppearance.ts";
import { syntaxThemeKey } from "./diffSyntaxThemes.ts";

type Appearance = ReturnType<typeof diffAppearance>;
type Ink = { role?: SyntaxRole | null; style?: number; changed?: boolean; found?: boolean };
type Token = { tone: DiffTone; ink: Ink; lit: boolean; faded: boolean };

const rowStates = (Object.keys(diffToneIndex) as DiffTone[]).flatMap(tone =>
  [false, true].flatMap(lit => [false, true].map(faded => ({ tone, lit, faded }))));
const fontClasses = Array.from({ length: 16 }, (_, flags) =>
  (flags & 1 ? " diff-font-italic" : "") +
  (flags & 2 ? " diff-font-bold" : "") +
  (flags >> 2 ? ` diff-font-decoration-${flags >> 2}` : ""));

export const diffInkRow = (tone: DiffTone, lit = false, faded = false) =>
  `diff-row-${tone}${lit ? "-lit" : ""}${faded ? "-faded" : ""}`;

export function diffInkTable(scope: string) {
  const tokens = new Map<number, Token>();
  let theme: string | undefined;
  let revision = 0;
  return {
    useTheme(value: string) {
      const key = syntaxThemeKey(value);
      if (key === theme) return;
      theme = key;
      tokens.clear();
      revision++;
    },
    get revision() { return revision; },
    token(tone: DiffTone, { role, style, changed, found }: Ink, lit = false, faded = false) {
      const flags = (style ?? 0) & 15;
      const code = style === undefined ? (role ? syntaxRoles.indexOf(role) + 1 : 0) : style & ~15;
      const key = (code * 8 + diffToneIndex[tone]) * 16 + (lit ? 8 : 0) + (faded ? 4 : 0) + (changed ? 2 : 0) + (found ? 1 : 0);
      if (!tokens.has(key)) {
        tokens.set(key, { tone, ink: { role, style: style === undefined ? undefined : code, changed, found }, lit, faded });
        revision++;
      }
      return `diff-token-${key}${role ? ` syn-${role}` : ""}${fontClasses[flags]}`;
    },
    css(colors: Appearance, solid: boolean) {
      let css = "";
      for (const { tone, lit, faded } of rowStates) {
        const layer = tone === "added-whole" ? "--diff-add-word" : tone === "removed-whole" ? "--diff-del-word" : "";
        const background = layer && !lit
          ? `;--whole-diff-layer:linear-gradient(var(${layer}),var(${layer}));--diff-found-bg:transparent` : "";
        css += `.${scope} .${diffInkRow(tone, lit, faded)}{--line-ink:${colors.color(tone, PLAIN, lit, solid, false, faded)};--line-no:${colors.number(tone, lit, solid, faded)}${background}}`;
      }
      for (const [id, { tone, ink, lit, faded }] of tokens) {
        css += `.${scope} .diff-token-${id}{color:${colors.color(tone, ink, lit, solid, false, faded)}}`;
      }
      return css;
    },
  };
}

let lastScope = 0;
let bandUsers = 0;
let stopBandMeasurement: (() => void) | undefined;

function measureDiffBands() {
  const root = document.documentElement;
  const properties = ["--code-font", "--code-size", "--code-line"];
  let typography: string | undefined;
  function measure() {
    const next = properties.map(name => root.style.getPropertyValue(name)).join("\n");
    if (next === typography) return;
    typography = next;

    // An inline background uses the font box, which can differ from the line box.
    const probe = document.createElement("div");
    const text = document.createElement("span");
    probe.className = "diff-fragment-probe";
    text.textContent = "M";
    probe.append(text);
    document.body.append(probe);
    const line = probe.getBoundingClientRect();
    const ink = text.getBoundingClientRect();
    probe.remove();
    root.style.setProperty("--diff-band-top", `${ink.top - line.top}px`);
    root.style.setProperty("--diff-band-bottom", `${line.bottom - ink.bottom}px`);
  }
  const observer = new MutationObserver(measure);
  observer.observe(root, { attributes: true, attributeFilter: ["style"] });
  measure();
  return () => observer.disconnect();
}

export function diffInk(appearance: () => Appearance, theme: () => string, solid = () => true) {
  const scope = `diff-paint-${++lastScope}`;
  const table = diffInkTable(scope);
  let sheet: HTMLStyleElement | undefined;
  let pending = false;
  let paintedRevision = -1;
  let paintedAppearance: Appearance | undefined;
  let paintedSolid = false;

  function refresh() {
    pending = false;
    if (!sheet) return;
    const colors = appearance();
    const opaque = solid();
    table.useTheme(theme());
    if (table.revision === paintedRevision && colors === paintedAppearance && opaque === paintedSolid) return;
    sheet.textContent = table.css(colors, opaque);
    paintedRevision = table.revision;
    paintedAppearance = colors;
    paintedSolid = opaque;
  }

  function schedule() {
    if (sheet && !pending) {
      pending = true;
      queueMicrotask(refresh);
    }
  }

  onMount(() => {
    if (bandUsers++ === 0) stopBandMeasurement = measureDiffBands();
    sheet = document.createElement("style");
    sheet.dataset.diffInkTable = scope;
    document.head.append(sheet);
    schedule();
    return () => {
      if (--bandUsers === 0) stopBandMeasurement?.();
      sheet?.remove();
      sheet = undefined;
    };
  });

  $effect(() => {
    appearance();
    solid();
    theme();
    schedule();
  });

  return {
    scope,
    token(tone: DiffTone, ink: Ink, lit = false, faded = false) {
      const revision = table.revision;
      table.useTheme(theme());
      const name = table.token(tone, ink, lit, faded);
      if (revision !== table.revision) schedule();
      return name;
    },
  };
}
