import type { ExternalSyntaxTheme } from "./diffSyntaxThemes.ts";

export const SYNTAX_BLOCK_LINES = 256;
export const MAX_CODE_LINES = 100_000;
export const MAX_CODE_BYTES = 8 * 1024 * 1024;
export const syntaxRoles = ["kw", "str", "type", "fn", "num", "com"] as const;

export type SyntaxCheckpoint = { id: number; through: number };
export type SyntaxBoundary = { block: number; offset: number };
export type PartialBoundary = SyntaxBoundary & { throughLine: number };
export type SyntaxJob = {
  id: number; path: string; text: string; maxLine?: number; fromBlock?: number; resume?: number;
  inherit?: SyntaxCheckpoint; theme?: string; skipBrackets?: boolean; checkpoint?: SyntaxBoundary;
  partial?: PartialBoundary; savePartial?: boolean;
};
export type SyntaxRequest = SyntaxJob | { id: number; cancel: true };
export type SyntaxWorkerInput = SyntaxRequest | { ink: readonly string[]; start?: number }
  | { activeTheme: ExternalSyntaxTheme } | { warmupTheme: string | ExternalSyntaxTheme };
/** Absolute from, to and role index for each colored run in the block. */
export type SyntaxBlock = {
  id: number; block: number; ranges: Uint32Array; checkpoints?: SyntaxBoundary[];
  partial?: PartialBoundary; appendFrom?: PartialBoundary;
  engine?: "javascript" | "oniguruma" | "rust";
};

export type SyntaxMessage = SyntaxBlock | { id: number; done: true; tokenized?: boolean }
  | { id: number; incomplete: true; line: number } | { id: number; failed: true } | { id: number; restart: true };
type SyntaxProgress = { block: number; generation?: number };

export const syntaxResumeKey = (id: number, path: string, theme?: string, skipBrackets?: boolean) =>
  `${id}\0${path}\0${theme ?? ""}\0${skipBrackets ? 1 : 0}`;

export function samePartial(a: PartialBoundary | undefined, b: PartialBoundary) {
  return a?.block === b.block && a.offset === b.offset && a.throughLine === b.throughLine;
}

// Keep the first and last boundaries and thin out the densest part of a long file.
export function trimSyntaxBoundaries(boundaries: SyntaxBoundary[], partial: boolean) {
  if (boundaries.length <= (partial ? 23 : 24)) return;
  const span = (i: number) => boundaries[i + 1].block - boundaries[i - 1].block;
  let remove = 1;
  for (let i = 2; i < boundaries.length - 1; i++) if (span(i) < span(remove)) remove = i;
  boundaries.splice(remove, 1);
  return remove;
}

export function saveSyntaxBoundary<T extends SyntaxBoundary>(boundaries: T[], block: number, create: () => T, partial = false) {
  const index = boundaries.findIndex((entry) => entry.block >= block);
  if (index >= 0 && boundaries[index].block === block) return false;
  const at = index < 0 ? boundaries.length : index;
  boundaries.splice(at, 0, create());
  return trimSyntaxBoundaries(boundaries, partial) !== at;
}

/** A restarted grammar can replay earlier blocks, but two silent attempts cannot make progress. */
export function syntaxStalled(previous: SyntaxProgress | undefined, block: number, generation?: number) {
  return previous !== undefined && block <= previous.block &&
    (generation === previous.generation || (block < 0 && previous.block < 0));
}

export type SyntaxRole = typeof syntaxRoles[number];
export type CodeRange = { from: number; to: number; role?: SyntaxRole; style?: number };
// Low nibble stores TextMate font flags. Values 0–5 are the legacy syntax roles.
export const themedSyntaxStyle = 16;

const extensions = {
  sh: "shellscript", bash: "shellscript", zsh: "shellscript", bat: "bat", cmd: "bat", fish: "fish", nu: "nushell",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", cs: "csharp",
  css: "css", scss: "scss", less: "less", go: "go", toml: "toml", ini: "ini", cfg: "ini", conf: "ini",
  java: "java", kt: "kotlin", kts: "kotlin",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  json: "json", jsonc: "jsonc", md: "markdown", markdown: "markdown",
  m: "objectivec", mm: "objectivecpp", php: "php", py: "python", rb: "ruby", rs: "rust", sql: "sql", swift: "swift",
  html: "html", htm: "html", xml: "xml", svg: "xml", svelte: "svelte", vue: "vue", plist: "xml",
  yml: "yaml", yaml: "yaml",
} as const;
const filenames = {
  dockerfile: "dockerfile", makefile: "makefile", gnumakefile: "makefile", gemfile: "ruby", rakefile: "ruby",
  codeowners: "codeowners", ".editorconfig": "ini", ".gitmodules": "ini", ".lfsconfig": "ini",
} as const;

type Language = typeof extensions[keyof typeof extensions] | typeof filenames[keyof typeof filenames];

export function syntaxLanguage(path: string): Language | undefined {
  const name = path.split("/").at(-1)!.toLowerCase();
  const dot = name.lastIndexOf(".");
  const ext = name.slice(dot + 1);
  if (Object.hasOwn(filenames, name)) return filenames[name as keyof typeof filenames];
  if (dot > 0 && Object.hasOwn(extensions, ext)) return extensions[ext as keyof typeof extensions];
}

export function shellSyntaxPath(shell: string): string {
  switch (shell) {
    case "sh": case "bash": case "zsh": case "dash": case "ash": case "ksh": return "script.sh";
    case "cmd": case "cmd.exe": return "script.bat";
    case "fish": return "script.fish";
    case "nu": return "script.nu";
    default: return "";
  }
}

export const EMPTY_RANGES: readonly CodeRange[] = [];
let lastRun = 0;
export const nextSyntaxRun = () => ++lastRun;

export function firstSyntaxRange(ranges: Uint32Array, start: number): number {
  let left = 0;
  let right = ranges.length / 3;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (ranges[mid * 3 + 1] <= start) left = mid + 1;
    else right = mid;
  }
  return left * 3;
}

export function syntaxRange(from: number, to: number, style: number): CodeRange {
  return style >= themedSyntaxStyle ? { from, to, style } : { from, to, role: syntaxRoles[style] };
}

export function syntaxRanges(ranges: Uint32Array, start: number, end: number, first = firstSyntaxRange(ranges, start)): readonly CodeRange[] {
  const out: CodeRange[] = [];
  for (let i = first; i < ranges.length && ranges[i] < end; i += 3) {
    const from = Math.max(start, ranges[i]) - start;
    const to = Math.min(end, ranges[i + 1]) - start;
    out.push(syntaxRange(from, to, ranges[i + 2]));
  }
  return out.length ? out : EMPTY_RANGES;
}
