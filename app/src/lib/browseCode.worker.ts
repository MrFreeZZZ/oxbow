import { createShikiPrimitiveAsync, type Grammar } from "@shikijs/primitive";
import { EncodedTokenMetadata, INITIAL } from "@shikijs/primitive/textmate";
import { samePartial, saveSyntaxBoundary, SYNTAX_BLOCK_LINES, syntaxLanguage, syntaxResumeKey, syntaxRoles, themedSyntaxStyle, trimSyntaxBoundaries, type PartialBoundary, type SyntaxBlock, type SyntaxJob, type SyntaxMessage, type SyntaxWorkerInput } from "./browseCodeSyntax.ts";
import { defaultBracketInk, isExternalSyntaxKey, isImportedSyntaxTheme, syntaxThemeKey, unexpectedBracketInk, type DiffSyntaxTheme, type ExternalSyntaxTheme } from "./diffSyntaxThemes.ts";

const grammars = {
  bat: () => import("@shikijs/langs/bat"),
  c: () => import("@shikijs/langs/c"),
  codeowners: () => import("@shikijs/langs/codeowners"),
  cpp: () => import("@shikijs/langs/cpp"),
  csharp: () => import("@shikijs/langs/csharp"),
  css: () => import("@shikijs/langs/css"),
  dockerfile: () => import("@shikijs/langs/dockerfile"),
  fish: () => import("@shikijs/langs/fish"),
  go: () => import("@shikijs/langs/go"),
  html: () => import("@shikijs/langs/html"),
  ini: () => import("@shikijs/langs/ini"),
  java: () => import("@shikijs/langs/java"),
  javascript: () => import("@shikijs/langs/javascript"),
  json: () => import("@shikijs/langs/json"),
  jsonc: () => import("@shikijs/langs/jsonc"),
  jsx: () => import("@shikijs/langs/jsx"),
  kotlin: () => import("@shikijs/langs/kotlin"),
  less: () => import("@shikijs/langs/less"),
  makefile: () => import("@shikijs/langs/makefile"),
  markdown: () => import("@shikijs/langs/markdown"),
  nushell: () => import("@shikijs/langs/nushell"),
  objectivec: () => import("@shikijs/langs/objective-c"),
  objectivecpp: () => import("@shikijs/langs/objective-cpp"),
  php: () => import("@shikijs/langs/php"),
  python: () => import("@shikijs/langs/python"),
  ruby: () => import("@shikijs/langs/ruby"),
  rust: () => import("@shikijs/langs/rust"),
  scss: () => import("@shikijs/langs/scss"),
  shellscript: () => import("@shikijs/langs/shellscript"),
  sql: () => import("@shikijs/langs/sql"),
  svelte: () => import("@shikijs/langs/svelte"),
  swift: () => import("@shikijs/langs/swift"),
  toml: () => import("@shikijs/langs/toml"),
  tsx: () => import("@shikijs/langs/tsx"),
  typescript: () => import("@shikijs/langs/typescript"),
  vue: () => import("@shikijs/langs/vue"),
  xml: () => import("@shikijs/langs/xml"),
  yaml: () => import("@shikijs/langs/yaml"),
};
type Language = keyof typeof grammars;
type GrammarModule = Awaited<ReturnType<typeof grammars[Language]>>;

const theme = "oxbow";
const scopes = [
  "keyword storage constant.language",
  "string",
  "entity.name.type support.type support.class entity.name.tag entity.other.attribute-name support.type.property-name variable.other.key",
  "entity.name.function support.function",
  "constant.numeric constant.language.boolean",
  "comment",
];
const colors = new Map(syntaxRoles.map((_, index) => [`#00000${index + 1}`, index]));
async function oniguruma() {
  const [{ createOnigurumaEngine }, { default: load }] = await Promise.all([
    import("@shikijs/engine-oniguruma"),
    import("@shikijs/engine-oniguruma/wasm-inlined"),
  ]);
  return createOnigurumaEngine(load);
}

// Vite removes the unselected WASM import. Node tests use the injected worker name.
const wasm = (import.meta.env ? import.meta.env.VITE_DIFF_WASM : self.name) === "rust" ? "rust" : "oniguruma";
const engine = self.name === "rust" || self.name === "oniguruma" ? wasm : "javascript";
const baseTheme = {
  name: theme,
  fg: "#000000",
  bg: "#ffffff",
  // Theme colors carry role indices so the viewer follows Oxbow's palette without re-tokenizing.
  settings: [...colors.keys()].map((foreground, index) => ({ scope: scopes[index].split(" "), settings: { foreground } })),
};

async function createHighlighter() {
  if (engine === "javascript") {
    const { createJavaScriptRegexEngine } = await import("@shikijs/engine-javascript");
    return createShikiPrimitiveAsync({ engine: createJavaScriptRegexEngine(), langs: [], themes: [baseTheme] });
  }
  if (wasm === "rust") {
    const [{ createRustTextMate }, { default: url }] = await Promise.all([
      import("./rustTextMate.ts"), import("vscode-textmate/release/wasm/vscode-textmate.wasm?url"),
    ]);
    const response = await fetch(url);
    if (!response.ok) throw new Error("TextMate WASM unavailable");
    const rust = await createRustTextMate(await response.arrayBuffer(), () => positions.clear());
    rust.loadThemeSync(baseTheme);
    return rust;
  }
  return createShikiPrimitiveAsync({ engine: oniguruma(), langs: [], themes: [baseTheme] });
}

const highlighter = createHighlighter();
const roleCodes = highlighter.then((shiki) => Int32Array.from(shiki.setTheme(theme).colorMap, (color) => colors.get(color) ?? -1));
// A failed WASM import is reported by drain when it awaits the highlighter.
void roleCodes.catch(() => {});
const inkCodes = new Map<string, number>();
type ThemeColors = { name: string; styles: Int32Array; plain?: number; bracketColors: number[] };
const themeColors = new Map<string | undefined, ThemeColors>();
let activeTheme: ExternalSyntaxTheme | undefined;
// Reuse registry names as well as bounding the prepared style tables.
const externalSlots = new Map<string, string>();
function externalSlot(key: string) {
  let name = "external-" + externalSlots.size;
  if (externalSlots.size === 4) {
    const oldest = externalSlots.keys().next().value!;
    name = externalSlots.get(oldest)!;
    externalSlots.delete(oldest);
    themeColors.delete(oldest);
    if (speculativeTheme === oldest) speculativeTheme = undefined;
    for (const id of positions.keys()) if (id.includes(`\0${oldest}\0`)) positions.delete(id);
  }
  externalSlots.set(key, name);
  return name;
}

const bracketLanguages = new Set(["c", "cpp", "csharp", "css", "go", "java", "javascript", "json", "jsonc", "jsx", "kotlin", "less", "php", "python", "ruby", "rust", "scss", "swift", "tsx", "typescript"]);
let unexpectedBracket = -1;
const otherToken = 0;

async function importedTheme(themeKey: string) {
  const file = themeKey.replace("/", "-");
  return (await import(`./diffSyntaxThemes/${file}.json`, { with: { type: "json" } })).default as DiffSyntaxTheme;
}

function prepareColors(shiki: Awaited<typeof highlighter>, roles: Int32Array, themeKey?: string, imported?: DiffSyntaxTheme) {
  let name = imported ? themeKey! : theme;
  if (imported && isExternalSyntaxKey(themeKey)) {
    name = externalSlot(themeKey!);
    // Shiki skips setTheme when the preceding name is unchanged.
    if (!("grammar" in shiki)) shiki.setTheme(theme);
  }
  if (imported) shiki.loadThemeSync({ name, fg: imported.fg, bg: imported.bg, settings: imported.settings.slice() });
  const styles = imported ? Int32Array.from(shiki.setTheme(name).colorMap, (color) => inkCodes.get(color) ?? -1) : roles;
  const defaults = defaultBracketInk[themeKey?.endsWith("/light") ? "light" : "dark"];
  const bracketColors: number[] = [];
  if (themeKey) {
    for (let index = 0; index < 6; index++) {
      const color = imported?.brackets[index] ?? defaults[index];
      const value = color && color !== "#00000000" ? inkCodes.get(color) : undefined;
      if (value !== undefined) bracketColors.push(value);
    }
  }
  const resolved = { name, styles, plain: imported ? inkCodes.get(imported.fg) : undefined, bracketColors };
  themeColors.set(themeKey, resolved);
  return resolved;
}

async function colorsFor(id: number, themeKey: string | undefined) {
  const cached = themeColors.get(themeKey);
  if (cached) return cached;
  const [shiki, roles, builtin] = await Promise.all([
    highlighter, roleCodes, isImportedSyntaxTheme(themeKey) ? importedTheme(themeKey) : undefined,
  ]);
  if (id !== latest) return;
  const imported = builtin ?? (activeTheme && activeTheme.key === themeKey ? activeTheme.syntax : undefined);
  if (!imported && isExternalSyntaxKey(themeKey)) throw new Error("Missing external syntax theme");
  return prepareColors(shiki, roles, themeKey, imported);
}

function append(ranges: number[], from: number, to: number, code: number) {
  if (from >= to || code < 0) return;
  const at = ranges.length;
  if (ranges[at - 2] === from && ranges[at - 1] === code) ranges[at - 2] = to;
  else ranges.push(from, to, code);
}

function appendBrackets(ranges: number[], text: string, baseOffset: number, from: number, to: number, code: number, stack: number[], palette: number[], emit = true) {
  let start = from;
  for (let at = from; at < to; at++) {
    const character = text.charCodeAt(at - baseOffset);
    const close = character === 40 ? 41 : character === 91 ? 93 : character === 123 ? 125 : 0;
    if (!close && character !== 41 && character !== 93 && character !== 125) continue;
    let style = unexpectedBracket;
    if (close) {
      style = palette[stack.length % palette.length];
      // shortcut: bound checkpoint memory for malformed files with extreme nesting.
      if (stack.length < 2048) stack.push(close);
    } else if (stack[stack.length - 1] === character) {
      stack.pop();
      style = palette[stack.length % palette.length];
    }
    if (emit) {
      append(ranges, start, at, code);
      append(ranges, at, at + 1, style);
      start = at + 1;
    }
  }
  if (emit) append(ranges, start, to, code);
}

type Position = PartialBoundary & { state: typeof INITIAL; brackets: Uint8Array | undefined };
type Positions = { full: Position[]; partial?: Position };
const positions = new Map<string, Positions>();
const loaded = new Map<Language, Pick<Grammar, "tokenizeLine2">>();
const turns = typeof self.MessageChannel === "function" ? new self.MessageChannel() : undefined;
let idle: number | undefined;

function yieldTurn() {
  return new Promise<void>((resolve) => {
    if (!turns) return void setTimeout(resolve, 0);
    turns.port1.onmessage = () => resolve();
    turns.port2.postMessage(null);
  });
}

function releasePositionsLater() {
  idle = self.setTimeout?.(() => positions.clear(), 120_000);
}

let latest = 0;
let pending: SyntaxJob | undefined;
let speculativeTheme: string | undefined;
let finishWarmup: (() => void) | undefined;
let running = false;
self.onmessage = ({ data }: MessageEvent<SyntaxWorkerInput>) => {
  if ("ink" in data) {
    // Both sides use the same style IDs without bundling the palette in the worker.
    data.ink.forEach((color, index) => inkCodes.set(color, ((data.start ?? 0) + index + 1) * themedSyntaxStyle));
    unexpectedBracket = inkCodes.get(unexpectedBracketInk) ?? -1;
    return;
  }
  if ("activeTheme" in data) {
    if (isExternalSyntaxKey(data.activeTheme.key)) activeTheme = data.activeTheme;
    return;
  }
  if ("warmupTheme" in data) {
    const target = data.warmupTheme;
    const key = typeof target === "string" ? target : target.key;
    if (speculativeTheme || themeColors.has(key)) return;
    if (typeof target === "string" ? !isImportedSyntaxTheme(key) : !isExternalSyntaxKey(key)) return;
    // At most one unselected theme may stay in Shiki's registry until the worker is reaped.
    speculativeTheme = key;
    const rules = typeof target === "string" ? importedTheme(key) : target.syntax;
    void Promise.all([highlighter, roleCodes, rules]).then(([shiki, roles, imported]) => {
      if (speculativeTheme !== key || themeColors.has(key)) return;
      finishWarmup = () => {
        finishWarmup = undefined;
        try { prepareColors(shiki, roles, key, imported); }
        catch { speculativeTheme = undefined; }
      };
      if (!running) finishWarmup();
    }, () => { if (speculativeTheme === key) speculativeTheme = undefined; });
    return;
  }
  self.clearTimeout?.(idle);
  latest = data.id;
  if ("cancel" in data) {
    pending = undefined;
    self.postMessage({ id: data.id, done: true } satisfies SyntaxMessage);
    if (!running) releasePositionsLater();
    return;
  }
  pending = data;
  if (!running) void drain();
};

async function drain() {
  running = true;
  while (pending) {
    const job = pending;
    pending = undefined;
    const language = syntaxLanguage(job.path);
    if (language && (job.text || job.checkpoint)) {
      try {
        const themeKey = syntaxThemeKey(job.theme);
        // Start fetching the requested grammar while the engine and theme load.
        const [prepared, module] = await Promise.all([
          colorsFor(job.id, themeKey),
          engine === "rust" && !loaded.has(language) ? grammars[language]() : undefined,
        ]);
        if (!prepared || job.id !== latest) continue;
        if (speculativeTheme === themeKey) {
          speculativeTheme = undefined;
          finishWarmup = undefined;
        }
        const result = await highlight(job, language, themeKey, prepared, module);
        if (result && job.id === latest) self.postMessage(result);
        continue;
      } catch {
        // A fresh worker can retry even if this worker's module map cached an import failure.
        if (job.id === latest) self.postMessage({ id: job.id, failed: true } satisfies SyntaxMessage);
        continue;
      }
    }
    if (job.id === latest) self.postMessage({ id: job.id, done: true } satisfies SyntaxMessage);
  }
  running = false;
  finishWarmup?.();
  releasePositionsLater();
}

async function highlight(
  { id, path, text, maxLine = Infinity, fromBlock = 0, resume, inherit, skipBrackets, checkpoint, partial, savePartial }: SyntaxJob, language: Language,
  themeKey: string | undefined, { name, styles, plain, bracketColors }: ThemeColors, module?: GrammarModule,
): Promise<SyntaxMessage | undefined> {
  const shiki = await highlighter;
  if (id !== latest) return;
  shiki.setTheme(name);
  const imported = name !== theme;
  let grammar = loaded.get(language);
  if (!grammar) {
    const grammarsForLanguage = (module ?? await grammars[language]()).default;
    if (id !== latest) return;
    if ("grammar" in shiki) {
      grammar = await shiki.grammar(grammarsForLanguage);
      if (id !== latest) return;
    } else {
      const lang = grammarsForLanguage.at(-1)!.name;
      if (!shiki.getLoadedLanguages().includes(lang)) shiki.loadLanguageSync(grammarsForLanguage);
      grammar = shiki.getLanguage(lang);
    }
    loaded.set(language, grammar);
  }

  const key = resume === undefined ? undefined : syntaxResumeKey(resume, path, themeKey, skipBrackets);
  const saved: Positions = (key && positions.get(key)) || {
    full: inherit && key ? positions.get(syntaxResumeKey(inherit.id, path, themeKey, skipBrackets))
      ?.full.filter((entry) => entry.block <= inherit.through) ?? [] : [],
  };
  let position: Position | undefined;
  if (partial) {
    if (partial.block !== fromBlock || partial.throughLine >= maxLine || !samePartial(saved.partial, partial)) {
      return { id, restart: true };
    }
    position = saved.partial;
  } else for (const boundary of saved.full) {
    if (boundary.block > fromBlock || boundary.throughLine > maxLine) break;
    if (!checkpoint || (boundary.block === checkpoint.block && boundary.offset === checkpoint.offset)) position = boundary;
  }
  if (checkpoint && !position) return { id, restart: true };
  const baseOffset = partial?.offset ?? checkpoint?.offset ?? 0;
  const endOffset = baseOffset + text.length;
  if (key !== undefined) {
    positions.delete(key);
    positions.set(key, saved);
    if (positions.size > 16) positions.delete(positions.keys().next().value!);
  }
  let state = position?.state ?? ("initial" in shiki ? shiki.initial : INITIAL);
  let brackets = !skipBrackets && bracketColors.length && bracketLanguages.has(language)
    ? (position ? position.brackets && Array.from(position.brackets) : [])
    : undefined;
  let offset = position?.offset ?? 0;
  let line = position?.throughLine ?? 0;
  let reported = performance.now();
  let checkpointsChanged = saved.full.length > 0 || !!saved.partial;
  let tokenized = false;
  for (let block = position?.block ?? 0; offset < endOffset && line < maxLine && id === latest; block++) {
    const ranges: number[] = [];
    const emit = block >= fromBlock;
    const limit = Math.min(maxLine, (block + 1) * SYNTAX_BLOCK_LINES);
    let slice = performance.now();
    while (line < limit && offset < endOffset) {
      const newline = text.indexOf("\n", offset - baseOffset);
      const end = newline === -1 ? endOffset : newline + baseOffset;
      const length = end - offset;
      if (length > 0 && length < 2000) {
        const source = text.slice(offset - baseOffset, end - baseOffset);
        let result = grammar.tokenizeLine2(source, state, 200);
        // A later line may compile new regexes too. Never advance with a partial stack.
        if (result.stoppedEarly) {
          await yieldTurn();
          if (id !== latest) return;
          slice = performance.now();
          result = grammar.tokenizeLine2(source, state, 200);
          if (result.stoppedEarly) return { id, incomplete: true, line: line + 1 };
        }
        tokenized = true;
        const { tokens, ruleStack } = result;
        state = ruleStack;
        if (emit || brackets) {
          for (let i = 0; i < tokens.length; i += 2) {
            const from = offset + tokens[i];
            const to = i + 2 < tokens.length ? offset + tokens[i + 2] : end;
            const metadata = tokens[i + 1];
            const type = EncodedTokenMetadata.getTokenType(metadata);
            const scan = type === otherToken && EncodedTokenMetadata.containsBalancedBrackets(metadata) ? brackets : undefined;
            if (!emit) {
              if (scan) appendBrackets(ranges, text, baseOffset, from, to, -1, scan, bracketColors, false);
              continue;
            }
            const foreground = styles[EncodedTokenMetadata.getForeground(metadata)] ?? -1;
            const flags = imported ? EncodedTokenMetadata.getFontStyle(metadata) : 0;
            const code = foreground < 0 || (foreground === plain && !flags) ? -1 : foreground | flags;
            if (scan) appendBrackets(ranges, text, baseOffset, from, to, code, scan, bracketColors);
            else append(ranges, from, to, code);
          }
        }
      } else if (length >= 2000) brackets = undefined;
      offset = end + 1;
      line++;
      // A slow grammar can consume a full budget before it finishes a single block.
      if (line < limit && offset < endOffset && performance.now() - slice >= 24) {
        await yieldTurn();
        if (id !== latest) return;
        slice = performance.now();
      }
    }
    if (key !== undefined && state.depth <= 256) {
      // Avoid retaining arbitrarily deep TextMate stacks. Bracket kinds fit in one byte each.
      const snapshot = (block: number): Position => ({
        block, throughLine: line, offset, state, brackets: brackets && Uint8Array.from(brackets),
      });
      if (line % SYNTAX_BLOCK_LINES === 0) {
        if (saved.partial?.block === block) saved.partial = undefined;
        if (saveSyntaxBoundary(saved.full, block + 1, () => snapshot(block + 1), !!saved.partial)) checkpointsChanged = true;
      } else if (savePartial && emit && line === maxLine && offset === endOffset) {
        saved.partial = snapshot(block);
        trimSyntaxBoundaries(saved.full, true);
        checkpointsChanged = true;
      }
    }
    const now = performance.now();
    if (emit || now - reported >= 40) {
      const result: SyntaxBlock = { id, block, ranges: new Uint32Array(ranges), engine };
      if (partial?.block === block) result.appendFrom = partial;
      if (checkpointsChanged) {
        result.checkpoints = saved.full.map(({ block, offset }) => ({ block, offset }));
        if (saved.partial) {
          const { block, throughLine, offset } = saved.partial;
          result.partial = { block, throughLine, offset };
        }
        checkpointsChanged = false;
      }
      self.postMessage(result, { transfer: [result.ranges.buffer] });
      reported = now;
    }
    if (offset < endOffset && line < maxLine) await yieldTurn();
  }
  return { id, done: true, tokenized };
}
