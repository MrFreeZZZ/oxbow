import { syntaxPalette } from "./syntaxPalette.ts";
import { sameSyntaxLook } from "./diffSyntaxThemes.ts";
import { EMPTY_RANGES, MAX_CODE_LINES, SYNTAX_BLOCK_LINES, nextSyntaxRun, syntaxRanges, syntaxStalled } from "./browseCodeSyntax.ts";
import { codeSyntaxWorker } from "./codeSyntaxWorker.ts";
import { plainSyntaxSlot } from "./diffSyntax.ts";
import type { Blame } from "./types.ts";

const READ_BUDGET_MS = 2000;
const CACHED_BLOCKS = 32;
const blockOf = (line: number) => Math.floor((line - 1) / SYNTAX_BLOCK_LINES);

/** Drawn Blame ranges request whole syntax blocks. Earlier text can rebuild the grammar state. */
export function blameHighlight(
  source: Blame,
  colored: (block: number) => void,
  { read = codeSyntaxWorker.read, slot = plainSyntaxSlot, theme = undefined as string | undefined } = {},
) {
  const count = Math.min(source.lines.length, MAX_CODE_LINES);
  const blocks = Array.from({ length: Math.ceil(count / SYNTAX_BLOCK_LINES) }, () => slot<Uint32Array>());
  const offsets = new Uint32Array(count + 1);
  const wanted = new Map<number, number>();
  const cached = new Set<number>();
  const retryAt = new Map<number, { block: number; generation?: number }>();
  const failed = new Set<number>();
  const stale = new Set<number>();
  const resume = nextSyntaxRun();
  let text = "";
  let indexed = 0;
  let enabled = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: { first: number; last: number; controller: AbortController } | undefined;

  function prefix(to: number) {
    if (to > indexed) {
      const lines = new Array<string>(to - indexed + 1);
      const from = indexed;
      for (; indexed < to; indexed++) {
        const line = source.lines[indexed].text;
        lines[indexed - from] = line;
        offsets[indexed + 1] = offsets[indexed] + line.length + 1;
      }
      lines[lines.length - 1] = "";
      text += lines.join("\n");
    }
    return to === indexed ? text : text.slice(0, offsets[to]);
  }

  const missing = (block: number) => wanted.has(block) && (blocks[block].value === undefined || stale.has(block)) && !failed.has(block);
  function nextBlock() {
    let first: number | undefined;
    for (const block of wanted.keys()) {
      if (missing(block) && (first === undefined || block < first)) first = block;
    }
    return first;
  }

  function schedule() {
    if (!enabled || active || timer !== undefined || nextBlock() === undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void load();
    }, 0);
  }

  async function load() {
    const first = nextBlock();
    if (first === undefined) return;
    let last = first;
    while (last < first + 3 && missing(last + 1)) last++;
    const controller = new AbortController();
    const { signal } = controller;
    active = { first, last, controller };
    let progress = -1;
    let generation: number | undefined;
    const maxLine = Math.min(count, (last + 1) * SYNTAX_BLOCK_LINES);
    const done = await read(source.path, prefix(maxLine), ({ block, ranges }) => {
      if (signal.aborted) return;
      progress = block;
      if (block < first) return;
      stale.delete(block);
      blocks[block].value = ranges;
      cached.add(block);
      if (ranges.length) colored(block);
    }, {
      signal, budgetMs: READ_BUDGET_MS, maxLine, fromBlock: first, resume, theme,
      onGeneration: (next) => { generation = next; },
    });
    active = undefined;
    if (!signal.aborted && missing(first)) {
      const previous = retryAt.get(first);
      // A time slice can stop while replaying the unseen prefix. Keep going while it advances.
      if (done || syntaxStalled(previous, progress, generation)) {
        failed.add(first);
        if (stale.delete(first)) {
          cached.delete(first);
          blocks[first].value = undefined;
        }
      } else retryAt.set(first, { block: progress, generation });
    } else {
      retryAt.delete(first);
    }
    prune();
    schedule();
  }

  function prune() {
    for (const block of cached) {
      if (cached.size <= CACHED_BLOCKS) break;
      if (wanted.has(block)) continue;
      blocks[block].value = undefined;
      cached.delete(block);
      stale.delete(block);
    }
  }

  function invalidate(keep = false) {
    active?.controller.abort();
    stale.clear();
    if (keep) {
      for (const block of cached) stale.add(block);
    } else {
      for (const block of cached) blocks[block].value = undefined;
      cached.clear();
    }
    retryAt.clear();
    failed.clear();
    schedule();
  }
  const unsubscribe = syntaxPalette.onReset(invalidate);

  return {
    ranges(line: number, length: number) {
      if (line > count) return EMPTY_RANGES;
      const ranges = blocks[blockOf(line)]?.value;
      return ranges?.length ? syntaxRanges(ranges, offsets[line - 1], offsets[line - 1] + length) : EMPTY_RANGES;
    },
    enable() {
      if (disposed) return;
      enabled = true;
      schedule();
    },
    setTheme(next: string) {
      if (disposed || next === theme) return;
      const keep = sameSyntaxLook(theme, next);
      theme = next;
      invalidate(keep);
    },
    draw(from: number, length: number) {
      return () => {
        if (disposed) return;
        const first = blockOf(from);
        const last = Math.min(blocks.length - 1, blockOf(from + length - 1));
        for (let block = first; block <= last; block++) {
          wanted.set(block, (wanted.get(block) ?? 0) + 1);
          if (cached.delete(block)) cached.add(block);
        }
        schedule();
        return () => {
          if (disposed) return;
          for (let block = first; block <= last; block++) {
            const remaining = wanted.get(block)! - 1;
            if (remaining) wanted.set(block, remaining);
            else {
              wanted.delete(block);
              retryAt.delete(block);
              failed.delete(block);
            }
          }
          if (active && ![...wanted.keys()].some((block) => block >= active!.first && block <= active!.last)) {
            active.controller.abort();
          }
          prune();
        };
      };
    },
    dispose() {
      unsubscribe();
      stale.clear();
      disposed = true;
      enabled = false;
      clearTimeout(timer);
      active?.controller.abort();
      text = "";
      for (const block of cached) blocks[block].value = undefined;
      wanted.clear();
      cached.clear();
      retryAt.clear();
      failed.clear();
    },
  };
}
