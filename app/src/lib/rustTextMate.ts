import { loadWASM } from "vscode-textmate/wasm";
import type { DiffSyntaxTheme } from "./diffSyntaxThemes.ts";

type Theme = Omit<DiffSyntaxTheme, "brackets"> & { name: string };

/** A worker owns one WASM instance. Terminating it releases the registry, grammars and stacks together. */
export async function createRustTextMate(bytes: ArrayBuffer, invalidate: () => void) {
  const tm = await loadWASM({ data: bytes });
  const scopes = new Map<string, string>();
  const registry = new tm.Registry({
    async loadGrammar(scope) {
      const source = scopes.get(scope);
      return source ? tm.parseRawGrammar(source, scope + ".json") : null;
    },
  });
  const themes = new Map<string, Theme>();
  let current: Theme | undefined;
  let colorMap: string[] = [];
  return {
    initial: tm.INITIAL,
    loadThemeSync(data: Theme) { themes.set(data.name, data); },
    setTheme(name: string) {
      const next = themes.get(name);
      if (!next) throw new Error("Missing TextMate theme");
      // A new external revision can reuse the same registry name.
      if (current !== next) {
        const { fg, bg, settings } = next;
        registry.setTheme({ settings: [{ settings: { foreground: fg, background: bg } }, ...settings] });
        invalidate();
        current = next;
        colorMap = registry.getColorMap();
      }
      return { colorMap };
    },
    async grammar(languages: readonly { scopeName: string }[]) {
      for (const language of languages) {
        if (!scopes.has(language.scopeName)) scopes.set(language.scopeName, JSON.stringify(language));
      }
      const grammar = await registry.loadGrammarWithConfiguration(languages.at(-1)!.scopeName, 1, {
        balancedBracketSelectors: ["*"],
      });
      if (!grammar) throw new Error("Missing TextMate grammar");
      return grammar;
    },
  };
}
