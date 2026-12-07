// Code overlays shared by Diff and Blame. Blame still uses highlight.js to color individual lines.

import type { HLJSApi, LanguageFn } from "highlight.js";
import { SvelteSet } from "svelte/reactivity";
import type { WordPart } from "./types";
import type { CodeRange } from "./browseCodeSyntax";

// Each grammar, and highlight.js itself, loads the first time a file in its language is shown:
// they are not part of what the window loads to start.
const LANGUAGES: Record<string, () => Promise<{ default: LanguageFn }>> = {
  bash: () => import("highlight.js/lib/languages/bash"),
  c: () => import("highlight.js/lib/languages/c"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  css: () => import("highlight.js/lib/languages/css"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  go: () => import("highlight.js/lib/languages/go"),
  ini: () => import("highlight.js/lib/languages/ini"),
  java: () => import("highlight.js/lib/languages/java"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  json: () => import("highlight.js/lib/languages/json"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  objectivec: () => import("highlight.js/lib/languages/objectivec"),
  php: () => import("highlight.js/lib/languages/php"),
  python: () => import("highlight.js/lib/languages/python"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  rust: () => import("highlight.js/lib/languages/rust"),
  scss: () => import("highlight.js/lib/languages/scss"),
  sql: () => import("highlight.js/lib/languages/sql"),
  swift: () => import("highlight.js/lib/languages/swift"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  xml: () => import("highlight.js/lib/languages/xml"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
};

let hljs: HLJSApi | null = null;
/** The languages ready to color; reading it makes a view draw again once one is. */
const ready = new SvelteSet<string>();
const loading = new Set<string>();

function load(language: string) {
  if (loading.has(language)) return;
  loading.add(language);
  Promise.all([import("highlight.js/lib/core"), LANGUAGES[language]()]).then(
    ([core, grammar]) => {
      hljs = core.default;
      hljs.registerLanguage(language, grammar.default);
      ready.add(language);
    },
    // Tried again the next time a file in it is shown.
    () => loading.delete(language),
  );
}

const BY_EXTENSION: Record<string, keyof typeof LANGUAGES> = {
  sh: "bash", bash: "bash", zsh: "bash",
  c: "c", h: "c",
  cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
  cs: "csharp",
  css: "css", scss: "scss", less: "scss",
  go: "go",
  toml: "ini", ini: "ini", cfg: "ini", conf: "ini",
  java: "java", kt: "kotlin", kts: "kotlin",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "typescript",
  json: "json", jsonc: "json",
  md: "markdown", markdown: "markdown",
  m: "objectivec", mm: "objectivec",
  php: "php", py: "python", rb: "ruby", rs: "rust", sql: "sql", swift: "swift",
  html: "xml", htm: "xml", xml: "xml", svg: "xml", svelte: "xml", vue: "xml", plist: "xml",
  yml: "yaml", yaml: "yaml",
};

const BY_NAME: Record<string, keyof typeof LANGUAGES> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  gemfile: "ruby",
  rakefile: "ruby",
};

/** The language of a file, from its name; `null` for plain text, and until its colors are loaded:
 *  the first call starts that, and the view draws again with them once they are. */
export function languageOf(path: string): string | null {
  const name = path.split("/").pop()!.toLowerCase();
  const dot = name.lastIndexOf(".");
  const ext = name.slice(dot + 1);
  // Own keys only: a file can be called `constructor`, or end in `.tostring`.
  const language = Object.hasOwn(BY_NAME, name) ? BY_NAME[name] : dot > 0 && Object.hasOwn(BY_EXTENSION, ext) ? BY_EXTENSION[ext] : null;
  if (!language || ready.has(language)) return language;
  load(language);
  return null;
}

/** What a piece of code is, as the theme colors it. */
export type Role = "kw" | "str" | "type" | "fn" | "num" | "com" | null;

/** A run of text with one color, whether it is a changed word of the line, and whether it is
 *  text being searched for. */
export interface Piece {
  text: string;
  role: Role;
  changed: boolean;
  found?: boolean;
  /** Which occurrence of the searched text in the line this piece belongs to. */
  hit?: number;
}

function roleOf(classes: string): Role {
  if (/hljs-(comment|quote|meta)\b/.test(classes)) return "com";
  if (/hljs-(string|regexp|symbol|char)\b/.test(classes)) return "str";
  if (/hljs-(number|literal)\b/.test(classes)) return "num";
  if (/hljs-title\b.*\bfunction_|hljs-function\b/.test(classes)) return "fn";
  if (/hljs-(type|title|class|built_in|attr|selector-tag|tag|name)\b/.test(classes)) return "type";
  if (/hljs-(keyword|selector-class|selector-id|variable language_|operator)\b/.test(classes)) return "kw";
  return null;
}

/** Lines longer than this are drawn without syntax colors: highlighting a minified line holds up
 *  the window, and colors would not make it readable anyway. */
const MAX_HIGHLIGHTED = 2000;
/** Characters of lines the cache keeps colored; the ones used longest ago go first. */
const CACHE_CHARS = 4_000_000;

/** Colored lines, the most recently used last. */
const cache = new Map<string, { text: string; role: Role }[]>();
let cachedChars = 0;

/** The line's text in runs of one color. */
function tokens(text: string, language: string): { text: string; role: Role }[] {
  if (text.length > MAX_HIGHLIGHTED || !hljs) return [{ text, role: null }];
  const key = `${language}\u0000${text}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const runs: { text: string; role: Role }[] = [];
  try {
    const html = hljs.highlight(text, { language, ignoreIllegals: true }).value;
    const box = document.createElement("template");
    box.innerHTML = html;
    const walk = (node: Node, role: Role) => {
      for (const child of node.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          const t = child.textContent ?? "";
          if (t) runs.push({ text: t, role });
        } else if (child instanceof Element) {
          walk(child, roleOf(child.className) ?? role);
        }
      }
    };
    walk(box.content, null);
  } catch {
    runs.length = 0;
    runs.push({ text, role: null });
  }
  cache.set(key, runs);
  cachedChars += key.length;
  for (const old of cache.keys()) {
    if (cachedChars <= CACHE_CHARS) break;
    cache.delete(old);
    cachedChars -= old.length;
  }
  return runs;
}

/** The line in pieces to draw: syntax colors from `language`, changed words from `words`, and
 *  `find` (searched code, matched as git's -S does: exact case) marked. */
export function paint(text: string, words: WordPart[] | null, language: string | null, find: string | null = null, matchCase = true): Piece[] {
  const runs = language ? tokens(text, language) : [{ text, role: null }];
  return withFind(withWords(runs, words), text, find, matchCase);
}

export function paintWithSyntax(text: string, words: WordPart[] | null, ranges: readonly CodeRange[], find: string | null, matchCase: boolean): Piece[] {
  if (!ranges.length && !words && !find) return [{ text, role: null, changed: false }];

  const pieces: Piece[] = [];
  let at = 0;
  for (const { from, to, role } of ranges) {
    if (at < from) pieces.push({ text: text.slice(at, from), role: null, changed: false });
    pieces.push({ text: text.slice(from, to), role, changed: false });
    at = to;
  }
  if (at < text.length || !pieces.length) pieces.push({ text: text.slice(at), role: null, changed: false });
  return withFind(words ? withWords(pieces, words) : pieces, text, find, matchCase);
}

function withFind(pieces: Piece[], text: string, find: string | null, matchCase: boolean) {
  if (!find) return pieces;
  const inside = occurrences(text, find, matchCase);
  return inside.length ? mark(pieces, text, inside) : pieces;
}

/** Where `find` is in `text`: start and end of each occurrence, left to right. */
export function occurrences(text: string, find: string, matchCase = true): [number, number][] {
  const hay = matchCase ? text : text.toLowerCase();
  const needle = matchCase ? find : find.toLowerCase();
  const out: [number, number][] = [];
  if (!needle) return out;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) out.push([at, at + needle.length]);
  return out;
}

/** Cut the pieces where the occurrences start and end, and flag the ones inside them with the
 *  occurrence's number. One pass over both: the occurrences are in order and don't overlap. */
function mark(pieces: Piece[], text: string, inside: [number, number][]): Piece[] {
  const out: Piece[] = [];
  let offset = 0;
  // The first occurrence that ends after where the walk is.
  let k = 0;
  for (const piece of pieces) {
    const end = offset + piece.text.length;
    if (end === offset) out.push({ ...piece, found: false, hit: undefined });
    for (let at = offset; at < end; ) {
      while (k < inside.length && inside[k][1] <= at) k++;
      const next = inside[k];
      const within = !!next && next[0] <= at;
      const stop = Math.min(end, within ? next[1] : next ? next[0] : end);
      out.push({ ...piece, text: text.slice(at, stop), found: within, hit: within ? k : undefined });
      at = stop;
    }
    offset = end;
  }
  return out;
}

function withWords(runs: readonly { text: string; role: Role }[], words: WordPart[] | null): Piece[] {
  if (!words) return runs.map((run) => ({ ...run, changed: false }));
  // Cut the colored runs where changed words start and end.
  const pieces: Piece[] = [];
  let r = 0;
  let used = 0;
  for (const word of words) {
    let left = word.text.length;
    while (left > 0 && r < runs.length) {
      const run = runs[r];
      const take = Math.min(left, run.text.length - used);
      pieces.push({ text: run.text.slice(used, used + take), role: run.role, changed: word.changed });
      left -= take;
      used += take;
      if (used === run.text.length) {
        r += 1;
        used = 0;
      }
    }
    // The words cover more than the runs (they should not): draw the rest uncolored.
    if (left > 0) pieces.push({ text: word.text.slice(word.text.length - left), role: null, changed: word.changed });
  }
  return pieces;
}
