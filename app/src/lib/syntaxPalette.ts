import initial from "./diffSyntaxColors.json" with { type: "json" };
import { themeHex } from "./workbenchTheme.ts";
import type { ExternalSyntaxTheme } from "./diffSyntaxThemes.ts";

const MAX_COLORS = 65_536;

function hex(color: string) {
  const value = themeHex(color);
  if (!value) throw new Error("Invalid syntax color");
  return value;
}

/** Keep indices stable until every consumer has discarded the preceding generation. */
export function createSyntaxPalette(limit = MAX_COLORS) {
  let colors = initial;
  const indices = new Map(initial.map((color, index) => [color, index]));
  const reset = new Set<() => void>();
  let generation = 0;
  let active: string[] = [];

  function add(values: string[], retained = active, speculative = false) {
    const missing = new Set(values.filter(color => !indices.has(color)));
    if (indices.size + missing.size > limit) {
      if (speculative) return false;
      const next = new Set([...initial, ...retained, ...values]);
      if (next.size > limit) throw new Error("Syntax palette too large");
      generation++;
      for (const clear of [...reset]) clear();
      colors = [...next];
      indices.clear();
      colors.forEach((color, index) => indices.set(color, index));
    } else if (missing.size) {
      if (colors === initial) colors = initial.slice();
      for (const color of missing) {
        indices.set(color, colors.length);
        colors.push(color);
      }
    }
    return true;
  }

  return {
    get colors(): readonly string[] { return colors; },
    get generation() { return generation; },
    onReset(clear: () => void) {
      reset.add(clear);
      return () => { reset.delete(clear); };
    },
    register(input: readonly string[]): number[] {
      const values = input.map(hex);
      add(values);
      return values.map(color => indices.get(color)!);
    },
    prepare({ key, syntax }: ExternalSyntaxTheme, speculative = false): ExternalSyntaxTheme | undefined {
      const fg = hex(syntax.fg);
      const bg = hex(syntax.bg);
      const brackets = syntax.brackets.map(color => color === null ? null : hex(color));
      const textColors = new Set([fg, bg]);
      const settings = syntax.settings.map(({ scope, settings: { foreground, fontStyle } }) => {
        if (foreground !== undefined) {
          foreground = hex(foreground);
          textColors.add(foreground);
        }
        return { scope: Array.isArray(scope) ? scope.slice() : scope, settings: { foreground, fontStyle } };
      });
      // tokenizeLine2 encodes the theme-local foreground in nine bits, with zero reserved.
      if (textColors.size > 511) throw new Error("TextMate supports up to 511 distinct colors per theme");
      const values = [fg, bg, ...brackets.filter(color => color !== null), ...textColors];
      if (!add(values, [], speculative)) return;
      if (!speculative) active = [...new Set(values)];
      return { key, syntax: { fg, bg, brackets, settings } };
    },
    release() { active = []; },
  };
}

export const syntaxPalette = createSyntaxPalette();
export const registerSyntaxColors = syntaxPalette.register;
