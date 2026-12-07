import { createShikiPrimitiveAsync } from "@shikijs/primitive";
import { EncodedTokenMetadata, INITIAL } from "@shikijs/primitive/textmate";
import { createJavaScriptRegexEngine } from "@shikijs/engine-javascript";
import { SYNTAX_BLOCK_LINES, syntaxLanguage, syntaxRoles, type SyntaxBlock, type SyntaxJob, type SyntaxMessage, type SyntaxRequest } from "./browseCodeSyntax.ts";

const grammars = {
  c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"),
  csharp: () => import("@shikijs/langs/csharp"),
  css: () => import("@shikijs/langs/css"),
  dockerfile: () => import("@shikijs/langs/dockerfile"),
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

const engine = highlighter.then((shiki) => ({
  shiki,
  roles: Int8Array.from(shiki.setTheme(theme).colorMap, (color) => colors.get(color) ?? -1),
}));

type Position = { block: number; line: number; offset: number; state: typeof INITIAL };
const positions = new Map<number, Position[]>();

let latest = 0;
let pending: SyntaxJob | undefined;
let running = false;
self.onmessage = ({ data }: MessageEvent<SyntaxRequest>) => {
  latest = data.id;
  pending = "cancel" in data ? undefined : data;
  if (!running && pending) void drain();
};

async function drain() {
  running = true;
  while (pending) {
    const job = pending;
    pending = undefined;
    const language = syntaxLanguage(job.path);
    try {
      if (language) await highlight(job, language);
    } catch {
      // A grammar that cannot be loaded leaves its source readable.
    }
    if (job.id === latest) self.postMessage({ id: job.id, done: true } satisfies SyntaxMessage);
  }
  running = false;
}

async function highlight({ id, text, maxLine = Infinity, fromBlock = 0, resume }: SyntaxJob, language: Language) {
  const { shiki, roles } = await engine;
  if (id !== latest || !text) return;
  const grammarsForLanguage = (await grammars[language]()).default;
  if (id !== latest) return;
  const lang = grammarsForLanguage.at(-1)!.name;
  if (!shiki.getLoadedLanguages().includes(lang)) shiki.loadLanguageSync(grammarsForLanguage);
  const grammar = shiki.getLanguage(lang);

  const saved = resume === undefined ? [] : positions.get(resume) ?? [];
  const position = saved.find(({ block }) => block === fromBlock);
  if (resume !== undefined) {
    positions.delete(resume);
    positions.set(resume, saved);
    if (positions.size > 16) positions.delete(positions.keys().next().value!);
  }
  let state = position?.state ?? INITIAL;
  let offset = position?.offset ?? 0;
  let line = position?.line ?? 0;
  for (let block = position?.block ?? 0; offset < text.length && line < maxLine && id === latest; block++) {
    const ranges: number[] = [];
    const limit = Math.min(maxLine, (block + 1) * SYNTAX_BLOCK_LINES);
    while (line < limit && offset < text.length) {
      const newline = text.indexOf("\n", offset);
      const end = newline === -1 ? text.length : newline;
      const length = end - offset;
      if (length > 0 && length < 2000) {
        const { tokens, ruleStack } = grammar.tokenizeLine2(text.slice(offset, end), state, 200);
        state = ruleStack;
        if (block >= fromBlock) {
          for (let i = 0; i < tokens.length; i += 2) {
            const from = offset + tokens[i];
            const to = i + 2 < tokens.length ? offset + tokens[i + 2] : end;
            const role = roles[EncodedTokenMetadata.getForeground(tokens[i + 1])];
            if (from >= to || role < 0 || role === undefined) continue;
            const at = ranges.length;
            if (ranges[at - 2] === from && ranges[at - 1] === role) ranges[at - 2] = to;
            else ranges.push(from, to, role);
          }
        }
      }
      offset = end + 1;
      line++;
    }
    // Keep only recent block boundaries. After worker eviction a read rebuilds its grammar state.
    if (resume !== undefined && block >= fromBlock && line % SYNTAX_BLOCK_LINES === 0) {
      saved.push({ block: block + 1, line, offset, state });
      if (saved.length > 2) saved.shift();
    }
    // Even an empty block reports progress and marks its rows as processed.
    const result: SyntaxBlock = { id, block, ranges: new Uint32Array(ranges) };
    self.postMessage(result, { transfer: [result.ranges.buffer] });
    if (offset < text.length && line < maxLine) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}
