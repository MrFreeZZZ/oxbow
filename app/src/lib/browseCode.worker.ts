import { codeToTokensBase, createShikiPrimitiveAsync, getLastGrammarState } from "@shikijs/primitive";
import { createJavaScriptRegexEngine } from "@shikijs/engine-javascript";
import { SYNTAX_BLOCK_LINES, syntaxRoles, type SyntaxBlock, type SyntaxRequest } from "./browseCodeSyntax.ts";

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
const extensions: Record<string, Language> = {
  sh: "shellscript", bash: "shellscript", zsh: "shellscript",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", cs: "csharp",
  css: "css", scss: "scss", less: "less", go: "go", toml: "toml", ini: "ini", cfg: "ini", conf: "ini",
  java: "java", kt: "kotlin", kts: "kotlin",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  json: "json", jsonc: "jsonc", md: "markdown", markdown: "markdown",
  m: "objectivec", mm: "objectivecpp", php: "php", py: "python", rb: "ruby", rs: "rust", sql: "sql", swift: "swift",
  html: "html", htm: "html", xml: "xml", svg: "xml", svelte: "svelte", vue: "vue", plist: "xml",
  yml: "yaml", yaml: "yaml",
};
const filenames: Record<string, Language> = {
  dockerfile: "dockerfile", makefile: "makefile", gnumakefile: "makefile", gemfile: "ruby", rakefile: "ruby",
};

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

function languageOf(path: string): Language | undefined {
  const name = path.split("/").at(-1)!.toLowerCase();
  const dot = name.lastIndexOf(".");
  const ext = name.slice(dot + 1);
  if (Object.hasOwn(filenames, name)) return filenames[name];
  if (dot > 0 && Object.hasOwn(extensions, ext)) return extensions[ext];
}

let latest = 0;
self.onmessage = ({ data }: MessageEvent<SyntaxRequest>) => {
  latest = data.id;
  if ("cancel" in data) return;
  const language = languageOf(data.path);
  if (language) void highlight(data.id, language, data.text).catch(() => {
    // Plain text remains readable if a grammar cannot run in this WebView.
  });
};

async function highlight(id: number, language: Language, text: string) {
  const shiki = await highlighter;
  const grammar = (await grammars[language]()).default;
  if (id !== latest) return;
  const lang = grammar.at(-1)!.name;
  if (!shiki.getLoadedLanguages().includes(lang)) shiki.loadLanguageSync(grammar);

  const lines = text.split("\n");
  let grammarState: ReturnType<typeof getLastGrammarState> | undefined;
  let offset = 0;
  for (let start = 0; start < lines.length && id === latest; start += SYNTAX_BLOCK_LINES) {
    const source = lines.slice(start, start + SYNTAX_BLOCK_LINES).join("\n");
    const tokens = codeToTokensBase(shiki, source, { lang, theme, grammarState, tokenizeMaxLineLength: 2000, tokenizeTimeLimit: 50 });
    grammarState = getLastGrammarState(shiki, tokens);
    const ranges: number[] = [];
    for (const line of tokens) {
      for (const token of line) {
        const role = token.color === undefined ? undefined : colors.get(token.color);
        if (role === undefined || !token.content.length) continue;
        const from = offset + token.offset;
        ranges.push(from, from + token.content.length, role);
      }
    }
    if (ranges.length) {
      const block: SyntaxBlock = { id, block: start / SYNTAX_BLOCK_LINES, ranges: new Uint32Array(ranges) };
      self.postMessage(block, { transfer: [block.ranges.buffer] });
    }
    offset += source.length + 1;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}
