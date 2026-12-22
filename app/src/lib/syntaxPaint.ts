import { themedSyntaxStyle, type SyntaxRole } from "./browseCodeSyntax.ts";
import { syntaxPalette } from "./syntaxPalette.ts";

const colorIndex = (style: number) => Math.floor(style / themedSyntaxStyle) - 1;
export const themeInk = (style: number) => syntaxPalette.colors[colorIndex(style)];

const fontClasses = Array.from({ length: 16 }, (_, flags) =>
  (flags & 1 ? " diff-font-italic" : "") +
  (flags & 2 ? " diff-font-bold" : "") +
  (flags >> 2 ? ` diff-font-decoration-${flags >> 2}` : ""));

let sheet: CSSStyleSheet | undefined;
const registered = new Set<number>();

syntaxPalette.onReset(() => {
  sheet?.ownerNode?.remove();
  sheet = undefined;
  registered.clear();
});

function colorClass(index: number) {
  const name = `diff-ink-${syntaxPalette.generation}-${index}`;
  if (!registered.has(index)) {
    if (!sheet) {
      const style = document.createElement("style");
      style.dataset.syntaxInk = "";
      document.head.append(style);
      sheet = style.sheet!;
    }
    sheet.insertRule(`.${name}{--syntax-color:${syntaxPalette.colors[index]}}`, sheet.cssRules.length);
    registered.add(index);
  }
  return name;
}

/** One rule per palette entry used in this window. Row state and theme variables are inherited. */
export function syntaxClass({ role, style }: { role?: SyntaxRole | null; style?: number }) {
  if (style === undefined) return role ? `syntax-token syn-${role}` : undefined;
  const index = colorIndex(style);
  if (!syntaxPalette.colors[index]) return;
  return `syntax-token ${colorClass(index)}${fontClasses[style & 15]}`;
}

/** Build classes directly in the token loop without an array and an object per span. */
export function tokenClass(color: string | undefined, found: boolean | undefined, counted = true) {
  if (!found) return color;
  const hit = counted ? "found" : "twin";
  return color ? color + " " + hit : hit;
}
