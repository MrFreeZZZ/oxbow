import { createShikiPrimitiveAsync } from "@shikijs/primitive";
import { EncodedTokenMetadata, INITIAL } from "@shikijs/primitive/textmate";
import { createJavaScriptRegexEngine } from "@shikijs/engine-javascript";
import { SYNTAX_BLOCK_LINES, syntaxLanguage, syntaxRoles, themedSyntaxStyle, themedTextFlag, type SyntaxBlock, type SyntaxJob, type SyntaxMessage, type SyntaxWorkerInput } from "./browseCodeSyntax.ts";
import { defaultBracketInk, isImportedSyntaxTheme, syntaxThemeKey, unexpectedBracketInk, type DiffSyntaxTheme } from "./diffSyntaxThemes.ts";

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
const highlighter = createShikiPrimitiveAsync({
  engine: createJavaScriptRegexEngine(),
  langs: [],
  themes: [{
    name: theme,
    fg: "#000000",
    bg: "#ffffff",
    // Theme colors carry role indices so the viewer follows Oxbow's palette without re-tokenizing.
    settings: [...colors.keys()].map((foreground, index) => ({ scope: scopes[index].split(" "), settings: { foreground } })),
  }],
});

const roleCodes = highlighter.then((shiki) => Int16Array.from(shiki.setTheme(theme).colorMap, (color) => colors.get(color) ?? -1));
const inkCodes = new Map<string, number>();
type ThemeColors = { name: string; styles: Int16Array; plain?: number; bracketColors: number[] };
const themeColors = new Map<string | undefined, ThemeColors>();
const bracketLanguages = new Set(["c", "cpp", "csharp", "css", "go", "java", "javascript", "json", "jsonc", "jsx", "kotlin", "less", "php", "python", "ruby", "rust", "scss", "swift", "tsx", "typescript"]);
let unexpectedBracket = -1;
const commentToken = 1;
const otherToken = 0;

async function colorsFor(themeKey: string | undefined) {
  const cached = themeColors.get(themeKey);
  if (cached) return cached;

  const shiki = await highlighter;
  const roles = await roleCodes;
  let imported: DiffSyntaxTheme | undefined;
  if (isImportedSyntaxTheme(themeKey)) {
    const file = themeKey.replace("/", "-");
    imported = (await import(`./diffSyntaxThemes/${file}.json`, { with: { type: "json" } })).default;
  }
  const name = imported ? themeKey! : theme;
  if (imported) shiki.loadThemeSync({ name, fg: imported.fg, bg: imported.bg, settings: imported.settings });
  const styles = imported ? Int16Array.from(shiki.setTheme(name).colorMap, (color) => inkCodes.get(color) ?? -1) : roles;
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

type Position = { block: number; line: number; offset: number; state: typeof INITIAL; brackets: number[] | undefined; theme?: string; skipBrackets?: boolean };
const positions = new Map<number, Position[]>();
const loaded = new Map<Language, ReturnType<Awaited<typeof highlighter>["getLanguage"]>>();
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
  idle = self.setTimeout?.(() => positions.clear(), 20_000);
}

let latest = 0;
let pending: SyntaxJob | undefined;
let running = false;
self.onmessage = ({ data }: MessageEvent<SyntaxWorkerInput>) => {
  if ("ink" in data) {
    // Both sides use the same style IDs without bundling the palette in the worker.
    data.ink.forEach((color, index) => inkCodes.set(color, (index + 1) * themedSyntaxStyle));
    unexpectedBracket = inkCodes.get(unexpectedBracketInk) ?? -1;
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
        const prepared = await colorsFor(themeKey);
        if (job.id !== latest) continue;
        if (!await highlight(job, language, themeKey, prepared)) {
          if (job.id === latest) self.postMessage({ id: job.id, restart: true } satisfies SyntaxMessage);
          continue;
        }
      } catch {
        // A fresh worker can retry even if this worker's module map cached an import failure.
        if (job.id === latest) self.postMessage({ id: job.id, failed: true } satisfies SyntaxMessage);
        continue;
      }
    }
    if (job.id === latest) self.postMessage({ id: job.id, done: true } satisfies SyntaxMessage);
  }
  running = false;
  releasePositionsLater();
}

async function highlight(
  { id, text, maxLine = Infinity, fromBlock = 0, resume, inherit, skipBrackets, checkpoint }: SyntaxJob, language: Language,
  themeKey: string | undefined, { name, styles, plain, bracketColors }: ThemeColors,
) {
  const shiki = await highlighter;
  if (id !== latest) return true;
  shiki.setTheme(name);
  const imported = name !== theme;
  let grammar = loaded.get(language);
  if (!grammar) {
    const grammarsForLanguage = (await grammars[language]()).default;
    if (id !== latest) return true;
    const lang = grammarsForLanguage.at(-1)!.name;
    if (!shiki.getLoadedLanguages().includes(lang)) shiki.loadLanguageSync(grammarsForLanguage);
    grammar = shiki.getLanguage(lang);
    loaded.set(language, grammar);
  }

  let saved = resume === undefined ? [] : (positions.get(resume)
    ?? (inherit ? positions.get(inherit.id)?.filter((entry) => entry.block <= inherit.through) : undefined)
    ?? []);
  if (saved.length && (saved[0].theme !== themeKey || saved[0].skipBrackets !== skipBrackets)) saved = [];
  let position: Position | undefined;
  for (const boundary of saved) {
    if (boundary.block > fromBlock || boundary.line > maxLine) break;
    if (!checkpoint || (boundary.block === checkpoint.block && boundary.offset === checkpoint.offset)) position = boundary;
  }
  if (checkpoint && !position) return false;
  const baseOffset = checkpoint?.offset ?? 0;
  const endOffset = baseOffset + text.length;
  if (resume !== undefined) {
    positions.delete(resume);
    positions.set(resume, saved);
    if (positions.size > 16) positions.delete(positions.keys().next().value!);
  }
  let state = position?.state ?? INITIAL;
  let brackets = !skipBrackets && bracketColors.length && bracketLanguages.has(language)
    ? (position ? position.brackets?.slice() : [])
    : undefined;
  let offset = position?.offset ?? 0;
  let line = position?.line ?? 0;
  let reported = performance.now();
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
        const { tokens, ruleStack, stoppedEarly } = grammar.tokenizeLine2(text.slice(offset - baseOffset, end - baseOffset), state, 200);
        state = ruleStack;
        if (stoppedEarly) brackets = undefined;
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
            const comment = imported && type === commentToken ? themedTextFlag : 0;
            const code = foreground < 0 || (foreground === plain && !flags && !comment) ? -1 : foreground | flags | comment;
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
        if (id !== latest) return true;
        slice = performance.now();
      }
    }
    // Keep recent boundaries across the viewport, including the start of most edits there.
    if (resume !== undefined && line % SYNTAX_BLOCK_LINES === 0) {
      const boundary = { block: block + 1, line, offset, state, brackets: brackets?.slice(), theme: themeKey, skipBrackets };
      if (!saved.some((entry) => entry.block === boundary.block)) {
        const ahead = saved.findIndex((entry) => entry.block > boundary.block);
        if (ahead !== -1) saved.splice(ahead);
        saved.push(boundary);
        if (saved.length > 8) saved.shift();
      }
    }
    const now = performance.now();
    if (block >= fromBlock || now - reported >= 40) {
      const result: SyntaxBlock = { id, block, ranges: new Uint32Array(ranges) };
      if (resume !== undefined && line % SYNTAX_BLOCK_LINES === 0) result.checkpoint = { block: block + 1, offset };
      self.postMessage(result, { transfer: [result.ranges.buffer] });
      reported = now;
    }
    if (offset < endOffset && line < maxLine) await yieldTurn();
  }
  return true;
}
