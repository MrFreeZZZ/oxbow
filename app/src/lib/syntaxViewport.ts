import { syntaxPalette } from "./syntaxPalette.ts";
import { sameSyntaxLook } from "./diffSyntaxThemes.ts";
import { EMPTY_RANGES, MAX_CODE_BYTES, MAX_CODE_LINES, SYNTAX_BLOCK_LINES, nextSyntaxRun, syntaxLanguage, syntaxRanges, syntaxStalled, type CodeRange, type SyntaxCheckpoint } from "./browseCodeSyntax.ts";
import { codeSyntaxWorker } from "./codeSyntaxWorker.ts";

const CACHED_BLOCKS = 32;
const READ_BLOCKS = 4;
const READ_BUDGET_MS = 750;
const EMPTY_BLOCK = new Uint32Array();

export const syntaxBlockOf = (line: number) => Math.floor((line - 1) / SYNTAX_BLOCK_LINES);

type Source = { lines: number; prefix: (lines: number) => string };
type IndexedSource = Source & { text: string; offsets: readonly number[] };

export function indexedSyntaxText(text: string): IndexedSource | undefined {
  if (text.length > MAX_CODE_BYTES) return;
  const offsets = [0];
  for (let from = 0; from < text.length; ) {
    if (offsets.length > MAX_CODE_LINES) return;
    const newline = text.indexOf("\n", from);
    from = newline === -1 ? text.length + 1 : newline + 1;
    offsets.push(from);
  }
  return { text, offsets, lines: offsets.length - 1, prefix: (count) => text.slice(0, offsets[count]) };
}

/** Result lines already live in chunks. Assemble just the prefix the worker requests. */
export function indexedSyntaxLines(parts: readonly (readonly string[])[]): IndexedSource | undefined {
  const lines = parts.reduce((count, part) => count + part.length, 0);
  if (lines > MAX_CODE_LINES) return;
  const offsets = [0];
  let text = "";
  let part = 0;
  let within = 0;
  let oversized = false;
  function prefix(count: number) {
    if (count < offsets.length) return text.slice(0, offsets[count]);
    if (oversized) return "";
    const added = [];
    while (offsets.length <= count) {
      if (within === parts[part].length) {
        part++;
        within = 0;
        continue;
      }
      const line = parts[part][within++];
      const end = offsets[offsets.length - 1] + line.length + 1;
      if (end > MAX_CODE_BYTES) {
        oversized = true;
        break;
      }
      added.push(line);
      offsets.push(end);
    }
    if (added.length) text += added.join("\n") + "\n";
    return oversized ? "" : text;
  }
  return { get text() { return text; }, offsets, lines, prefix };
}

export function lineSyntaxRanges(
  source: IndexedSource, ranges: Uint32Array, line: number, shown: string, dedented = false,
) {
  if (!shown || line < 1 || line >= source.offsets.length) return EMPTY_RANGES;
  const start = source.offsets[line - 1];
  const end = source.offsets[line] - 1;
  const hidden = end - start - shown.length;
  if (hidden < 0 || (!dedented && hidden) || source.text.slice(start + hidden, end) !== shown
    || (hidden && source.text.slice(start, start + hidden).trim())) return EMPTY_RANGES;
  return syntaxRanges(ranges, start + hidden, end);
}

export type SyntaxLineRanges = (line: number) => readonly CodeRange[];

/** Keep packed token blocks and index their lines once. Materialize only the requested rows. */
export function readSyntaxLines(
  path: string, lines: readonly string[], signal: AbortSignal, budgetMs: number,
  accept: (block: number, ranges: SyntaxLineRanges) => boolean | void,
  read = codeSyntaxWorker.read, theme?: string, skipBrackets = false,
) {
  if (signal.aborted || !lines.length || lines.length > MAX_CODE_LINES || !syntaxLanguage(path)) return Promise.resolve(false);
  const offsets = new Uint32Array(lines.length + 1);
  for (let i = 0; i < lines.length; i++) {
    const end = offsets[i] + lines[i].length + 1;
    if (end > MAX_CODE_BYTES) return Promise.resolve(false);
    offsets[i + 1] = end;
  }
  const generation = syntaxPalette.generation;
  return read(path, lines.join("\n") + "\n", ({ block, ranges }) => {
    if (signal.aborted || generation !== syntaxPalette.generation) return false;
    if (!ranges.length || !Number.isInteger(block) || block < 0) return;
    const first = block * SYNTAX_BLOCK_LINES;
    const end = Math.min(first + SYNTAX_BLOCK_LINES, offsets.length - 1);
    if (first >= end) return;
    const starts = new Uint32Array(end - first);
    let token = 0;
    for (let line = first; line < end; line++) {
      while (token < ranges.length && ranges[token + 1] <= offsets[line]) token += 3;
      starts[line - first] = token;
    }
    return accept(block, (line) => {
      if (generation !== syntaxPalette.generation || line < first || line >= end) return EMPTY_RANGES;
      const start = offsets[line];
      const stop = offsets[line + 1] - 1;
      return start === stop ? EMPTY_RANGES : syntaxRanges(ranges, start, stop, starts[line - first]);
    });
  }, { signal, budgetMs, ...(theme && { theme, skipBrackets }) });
}

/** Multiple views can share one worker without keeping a file's offscreen token buffers. */
export function syntaxViewport(
  path: string, source: Source, changed: (block: number) => void,
  { read = codeSyntaxWorker.read, delay = 0, inherit, onSettled, theme }: {
    read?: typeof codeSyntaxWorker.read; delay?: number; inherit?: SyntaxCheckpoint; onSettled?: () => void; theme?: string;
  } = {},
) {
  const resume = nextSyntaxRun();
  const cached = new Map<number, Uint32Array>();
  const drawn = new Map<number, number>();
  const progressByBlock = new Map<number, { block: number; generation?: number }>();
  const failed = new Set<number>();
  const stale = new Set<number>();
  const limit = Math.ceil(source.lines / SYNTAX_BLOCK_LINES);
  let wanted = new Set<number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: { first: number; last: number; request: AbortController } | undefined;
  let hasCheckpoint = false;
  let stopped = false;

  const missing = (block: number) => wanted.has(block) && (!cached.has(block) || stale.has(block)) && !failed.has(block);
  const settled = () => ![...wanted].some(missing);
  function prune() {
    for (const block of cached.keys()) {
      if (cached.size <= CACHED_BLOCKS) break;
      if (!wanted.has(block)) {
        cached.delete(block);
        stale.delete(block);
        changed(block);
      }
    }
  }

  function schedule() {
    if (stopped || active || timer !== undefined) return;
    if (settled()) {
      onSettled?.();
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      delay = 0;
      void load();
    }, delay);
  }

  function fail(block: number) {
    stale.delete(block);
    cached.delete(block);
    failed.add(block);
    changed(block);
  }

  async function load() {
    const first = [...wanted].filter(missing).sort((a, b) => a - b)[0];
    if (first === undefined) {
      onSettled?.();
      return;
    }
    let last = first;
    while (last < first + READ_BLOCKS - 1 && missing(last + 1)) last++;
    const maxLine = Math.min(source.lines, (last + 1) * SYNTAX_BLOCK_LINES);
    const text = source.prefix(maxLine);
    if (!text || text.length > MAX_CODE_BYTES) {
      for (let block = first; block <= last; block++) fail(block);
      schedule();
      return;
    }
    const request = new AbortController();
    const { signal } = request;
    active = { first, last, request };
    let progress = -1;
    let generation: number | undefined;
    const done = await read(path, text, ({ block, ranges }) => {
      if (signal.aborted) return;
      hasCheckpoint = true;
      progress = Math.max(progress, block);
      if (block < first || block > last) return;
      stale.delete(block);
      cached.set(block, ranges);
      changed(block);
    }, {
      signal, budgetMs: READ_BUDGET_MS, maxLine, fromBlock: first, resume, inherit, theme,
      onGeneration: (next) => { generation = next; },
    });
    active = undefined;
    if (!signal.aborted && missing(first)) {
      const previous = progressByBlock.get(first);
      if (done || syntaxStalled(previous, progress, generation)) {
        fail(first);
      } else {
        progressByBlock.set(first, { block: progress, generation });
      }
    } else {
      progressByBlock.delete(first);
    }
    prune();
    schedule();
  }

  function show(blocks: Iterable<number>) {
    if (stopped) return;
    wanted = new Set([...blocks].filter((block) => block >= 0 && block < limit));
    for (const block of progressByBlock.keys()) if (!wanted.has(block)) progressByBlock.delete(block);
    for (const block of failed) if (!wanted.has(block)) failed.delete(block);
    for (const block of wanted) {
      const ranges = cached.get(block);
      if (ranges) {
        cached.delete(block);
        cached.set(block, ranges);
      }
    }
    if (active && ![...wanted].some((block) => block >= active!.first && block <= active!.last)) active.request.abort();
    prune();
    schedule();
  }

  function invalidate(keep = false) {
    active?.request.abort();
    clearTimeout(timer);
    timer = undefined;
    delay = 0;
    inherit = undefined;
    hasCheckpoint = false;
    const affected = [...cached.keys(), ...failed];
    stale.clear();
    if (keep) {
      for (const block of cached.keys()) stale.add(block);
    } else cached.clear();
    failed.clear();
    progressByBlock.clear();
    for (const block of affected) changed(block);
    schedule();
  }
  const unsubscribe = syntaxPalette.onReset(invalidate);

  return {
    show,
    settled,
    setTheme(next: string) {
      if (stopped || next === theme) return;
      const keep = sameSyntaxLook(theme, next);
      theme = next;
      invalidate(keep);
    },
    draw(blocks: readonly number[]) {
      if (stopped) return;
      for (const block of blocks) drawn.set(block, (drawn.get(block) ?? 0) + 1);
      show(drawn.keys());
      return () => {
        for (const block of blocks) {
          const count = drawn.get(block);
          if (count && count > 1) drawn.set(block, count - 1);
          else drawn.delete(block);
        }
        show(drawn.keys());
      };
    },
    // A block that finished without tokens replaces any old decorations with plain text.
    ranges: (block: number) => failed.has(block) ? EMPTY_BLOCK : cached.get(block),
    snapshot() {
      if (cached.size === 0) return;
      const generation = syntaxPalette.generation;
      const blocks = new Map(cached);
      return (block: number) => generation === syntaxPalette.generation ? blocks.get(block) : undefined;
    },
    checkpoint(through: number): SyntaxCheckpoint | undefined {
      if (hasCheckpoint) return { id: resume, through };
      if (inherit) return { id: inherit.id, through: Math.min(through, inherit.through) };
    },
    dispose() {
      unsubscribe();
      stale.clear();
      stopped = true;
      clearTimeout(timer);
      active?.request.abort();
      wanted.clear();
      drawn.clear();
      progressByBlock.clear();
      failed.clear();
      cached.clear();
    },
  };
}
