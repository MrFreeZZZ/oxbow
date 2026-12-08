import { EMPTY_RANGES, MAX_CODE_BYTES, MAX_CODE_LINES, SYNTAX_BLOCK_LINES, syntaxLanguage } from "./browseCodeSyntax.ts";
import { plainSyntaxSlot, type SyntaxSlot } from "./diffSyntax.ts";
import { seriesCodeRuns, type seriesSyntaxPaths } from "./series.ts";
import { readSyntaxLines, type SyntaxLineRanges } from "./syntaxViewport.ts";
import type { InterLine } from "./types.ts";

const SIDE_TIME_MS = 2000;
const sides = ["new", "old"] as const;
type Side = typeof sides[number];
type Location = { block: SyntaxSlot<SyntaxLineRanges>; index: number };
type Run = {
  path: string;
  lines: InterLine[];
  blocks: SyntaxSlot<SyntaxLineRanges>[];
  done: boolean;
};

export function seriesHighlight(
  lines: readonly InterLine[], paths: ReturnType<typeof seriesSyntaxPaths>, slot = plainSyntaxSlot,
  { read = readSyntaxLines, now = () => performance.now(), theme }: { read?: typeof readSyntaxLines; now?: () => number; theme?: string } = {},
) {
  const locations = { new: new Map<InterLine, Location>(), old: new Map<InterLine, Location>() };
  const shared = { result: new Map<InterLine, Run>(), parent: new Map<InterLine, Run>() };
  const jobs = { new: [] as Run[], old: [] as Run[] };
  for (const side of sides) {
    let bytes = 0;
    let count = 0;
    for (const fragment of seriesCodeRuns(lines, side)) {
      const path = paths[side][fragment.removed ? "parent" : "result"];
      const language = syntaxLanguage(path);
      if (!language) continue;
      bytes += fragment.lines.reduce((length, line) => length + line.text.length + 1, 0);
      count += fragment.lines.length;
      if (bytes > MAX_CODE_BYTES || count > MAX_CODE_LINES) break;

      const equivalents = fragment.removed ? shared.parent : shared.result;
      const first = fragment.lines[0];
      // Sharing a line is insufficient. Both versions need the same grammar and entire fragment.
      const candidate = fragment.shared && side === "old" ? equivalents.get(first) : undefined;
      const run = candidate && syntaxLanguage(candidate.path) === language && candidate.lines.length === fragment.lines.length &&
        candidate.lines.every((line, index) => line === fragment.lines[index]) ? candidate : {
          path,
          lines: fragment.lines,
          blocks: Array.from({ length: Math.ceil(fragment.lines.length / SYNTAX_BLOCK_LINES) }, () => slot<SyntaxLineRanges>()),
          done: false,
        };
      if (fragment.shared && side === "new") equivalents.set(first, run);
      jobs[side].push(run);
      for (let index = 0; index < run.lines.length; index++) {
        const line = run.lines[index];
        if (!fragment.removed || line.inner === "removed") {
          locations[side].set(line, { block: run.blocks[Math.floor(index / SYNTAX_BLOCK_LINES)], index });
        }
      }
    }
  }
  shared.parent.clear();
  shared.result.clear();

  return {
    ranges(line: InterLine, side: Side) {
      const loc = locations[side].get(line);
      return loc?.block.value?.(loc.index) ?? EMPTY_RANGES;
    },
    async load(signal: AbortSignal) {
      try {
        for (const side of sides) {
          const deadline = now() + SIDE_TIME_MS;
          for (const run of jobs[side]) {
            if (signal.aborted) return;
            if (run.done) continue;
            const remaining = deadline - now();
            if (remaining <= 0) break;
            run.done = await read(run.path, run.lines.map((line) => line.text), signal, remaining, (index, ranges) => {
              if (signal.aborted) return false;
              run.blocks[index].value = ranges;
            }, undefined, theme, true);
          }
        }
      } finally {
        jobs.new.length = 0;
        jobs.old.length = 0;
      }
    },
  };
}
