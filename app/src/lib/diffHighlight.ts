import { codeSyntaxWorker } from "./codeSyntaxWorker.ts";
import { SYNTAX_BLOCK_LINES, syntaxLanguage } from "./browseCodeSyntax.ts";
import { syntaxThemeKey } from "./diffSyntaxThemes.ts";
import {
  blobSyntaxKey, codeAt, codePath, codeRun, codeSource, decodeCode, matchesCodeRun, plainSyntaxSlot, type SyntaxSlot,
  EMPTY_RANGES, MAX_CODE_BYTES, packDiffRanges, patchCodeRuns, type CodeLimits, type CodeRanges, type CodeRun, type CodeSide,
} from "./diffSyntax.ts";
import type { FileDiff, Source } from "./types.ts";

const CACHE_BYTES = 24 * 1024 * 1024;
const CACHE_SIDES = 24;
const SIDE_TIME_MS = 2000;
const INPUT_IDLE_MS = 150;
const RETAINED_INPUT_BYTES = 256 * 1024;
const RETAINED_INPUT_IDLE_MS = 1000;
const SCROLL_IDLE_MS = 80;
const sides = ["right", "left"] as const;

type Key = string | symbol;
type CachedSide = {
  runs: SyntaxSlot<CodeRun[]>;
  bytes: number;
  tokenBytes: number;
  input?: { parts: Parts; bytes: number; timer: ReturnType<typeof setTimeout> };
  through: number;
};
type Side = {
  key: Key;
  cache: SyntaxSlot<CachedSide>;
  attempted: number;
};
type View = { sides: Record<CodeSide, Side>; limits: [Set<CodeLimits>, Set<CodeLimits>] };
type Watched = { diff: FileDiff; split: boolean; near: boolean };
type Job = { shown: Watched; controller: AbortController };
type Parts = ReturnType<typeof patchCodeRuns>;
type Options = {
  readSyntax?: typeof codeSyntaxWorker.read;
  cacheBytes?: number;
  delayMs?: number;
  slot?: typeof plainSyntaxSlot;
};

const rounded = (line: number) => Math.ceil(line / SYNTAX_BLOCK_LINES) * SYNTAX_BLOCK_LINES;

/** Owns the cached sides for one diff pane. Only mounted or immutable sources have cache keys. */
export function createDiffHighlight(
  readSource: (source: Source, maxBytes: number) => Promise<Uint8Array>,
  { readSyntax = codeSyntaxWorker.read, cacheBytes = CACHE_BYTES, delayMs = 32, slot = plainSyntaxSlot }: Options = {},
) {
  const cache = new Map<Key, CachedSide>();
  const watched = new Map<object, Watched>();
  const views = new WeakMap<FileDiff, View>();
  const checkedWorktree = new WeakMap<Parts, CodeRun>();
  let total = 0;
  let enabled = false;
  const activeTheme = slot<string>();
  let started = false;
  let active: Job | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  let reads = 0;
  let input: { diff: FileDiff; parts: Partial<Record<CodeSide, Promise<Parts>>> } | undefined;
  let inputTimer: ReturnType<typeof setTimeout> | undefined;

  function viewOf(diff: FileDiff) {
    let view = views.get(diff);
    if (!view) {
      const sideOf = (side: CodeSide): Side => ({
        key: blobSyntaxKey(diff, side) ?? Symbol(),
        cache: slot(),
        attempted: 0,
      });
      view = { sides: { left: sideOf("left"), right: sideOf("right") }, limits: [new Set(), new Set()] };
      views.set(diff, view);
    }
    return view;
  }

  function drop(key: Key) {
    const saved = cache.get(key);
    if (!saved) return;
    cache.delete(key);
    releaseInput(saved);
    total -= saved.bytes;
    saved.runs.value = undefined;
    saved.bytes = 0;
    saved.tokenBytes = 0;
    saved.through = 0;
  }

  function releaseInput(saved: CachedSide) {
    const retained = saved.input;
    if (!retained) return;
    clearTimeout(retained.timer);
    saved.bytes -= retained.bytes;
    total -= retained.bytes;
    saved.input = undefined;
  }

  function retainInput(saved: CachedSide, parts: Parts) {
    if (saved.input) {
      clearTimeout(saved.input.timer);
      saved.input.timer = setTimeout(() => releaseInput(saved), RETAINED_INPUT_IDLE_MS);
      return;
    }
    const bytes = parts.reduce((sum, part) => sum + part.text.length * 2, 0);
    if (bytes > RETAINED_INPUT_BYTES || saved.bytes + bytes > cacheBytes / 4 || total + bytes > cacheBytes) return;
    saved.input = { parts, bytes, timer: setTimeout(() => releaseInput(saved), RETAINED_INPUT_IDLE_MS) };
    saved.bytes += bytes;
    total += bytes;
  }

  function touch(side: Side) {
    const saved = cache.get(side.key);
    if (side.cache.value !== saved) {
      side.cache.value = saved;
      side.attempted = 0;
    }
    if (!saved) return;
    cache.delete(side.key);
    cache.set(side.key, saved);
  }

  function reserve(side: Side, saved: CachedSide, bytes: number, pinned: readonly Key[]) {
    if (cache.get(side.key) !== saved || saved.bytes + bytes > cacheBytes / 2) return false;
    for (const key of cache.keys()) {
      if (total + bytes <= cacheBytes && cache.size <= CACHE_SIDES) break;
      if (!pinned.includes(key)) drop(key);
    }
    if (total + bytes > cacheBytes || cache.size > CACHE_SIDES) return false;
    total += bytes;
    saved.bytes += bytes;
    return true;
  }

  function cancel(keepInput = false) {
    active?.controller.abort();
    active = undefined;
    if (!keepInput) clearInput();
  }

  function clearInput() {
    clearTimeout(inputTimer);
    input = undefined;
  }

  function wake() {
    if (active && (!enabled || ![...watched.values()].some(({ diff, split, near }) =>
      near && diff === active!.shown.diff && split === active!.shown.split))) cancel();
    if (input && ![...watched.values()].some(({ diff, near }) => near && diff === input!.diff)) clearInput();
    if (enabled && !active && timer === undefined && scrollTimer === undefined && reads <= 2) {
      timer = setTimeout(() => {
        timer = undefined;
        if (enabled && !active) start();
      }, started ? delayMs : 0);
    }
  }

  function start() {
    const shown = [...watched.values()].reverse().find(({ diff, split, near }) => {
      if (!near) return false;
      const view = viewOf(diff);
      return sides.some((side) => needed(view, split, side) && syntaxLanguage(codePath(diff, side)));
    });
    if (!shown) return;
    started = true;
    const job = { shown, controller: new AbortController() };
    active = job;
    void load(job).finally(() => {
      if (active === job) active = undefined;
      wake();
    });
  }

  function needed(view: View, split: boolean, side: CodeSide) {
    const state = view.sides[side];
    let last = 0;
    for (const limit of view.limits[Number(split)]) last = Math.max(last, limit[side]);
    const wanted = rounded(last);
    return wanted > Math.max(cache.get(state.key)?.through ?? 0, state.attempted) ? wanted : 0;
  }

  async function load({ shown: { diff, split }, controller }: Job) {
    const view = viewOf(diff);
    const { signal } = controller;
    const theme = activeTheme.value;
    const desired = sides.flatMap((side) => {
      const path = codePath(diff, side);
      const target = needed(view, split, side);
      return target && syntaxLanguage(path) ? [{ side, path, target, state: view.sides[side] }] : [];
    });
    const pinned = Object.values(view.sides).map(({ key }) => key);
    clearTimeout(inputTimer);
    const currentInput: NonNullable<typeof input> = input?.diff === diff ? input : { diff, parts: {} };
    input = currentInput;
    const prepare = async ({ side }: typeof desired[number]) => {
      const source = codeSource(diff, side);
      if (!source) return patchCodeRuns(diff, side);
      const size = side === "left" ? diff.file.oldSize : diff.file.newSize;
      if (size !== undefined && size > MAX_CODE_BYTES) return [];
      reads++;
      try {
        const data = await readSource(source, MAX_CODE_BYTES);
        const text = decodeCode(data);
        return text ? [{ start: 1, text }] : [];
      } catch {
        return [];
      } finally {
        reads--;
        if (!active) wake();
      }
    };
    // Initiate both bounded reads before handing either side to the shared tokenizer.
    const sources = desired.map((wanted) => {
      const cached = cache.get(wanted.state.key)?.input?.parts;
      return cached ? Promise.resolve(cached) : currentInput.parts[wanted.side] ??= prepare(wanted);
    });
    // Consecutive viewport blocks can share a mutable or oversized input briefly.
    inputTimer = setTimeout(clearInput, INPUT_IDLE_MS);
    for (let sideIndex = 0; sideIndex < desired.length; sideIndex++) {
      if (signal.aborted) return;
      const { side, state, path, target } = desired[sideIndex];
      const parts = await sources.shift()!;
      // Theme changes share reads, so only the consumer checks cancellation.
      if (signal.aborted) return;
      let saved = cache.get(state.key);
      const worktree = codeSource(diff, side)?.kind === "worktree";
      const previous = worktree ? saved?.runs.value?.[0] : undefined;
      if (previous && checkedWorktree.get(parts) !== previous && !matchesCodeRun(previous, parts[0]?.text ?? "")) {
        drop(state.key);
        saved = undefined;
      }
      if (!saved) {
        saved = { runs: slot(), bytes: 0, tokenBytes: 0, through: 0 };
        cache.set(state.key, saved);
        if (!reserve(state, saved, 0, pinned)) {
          drop(state.key);
          state.attempted = target;
          continue;
        }
      }
      state.cache.value = saved;
      if (!saved.runs.value) {
        const runs = parts.map((part) => codeRun(part, slot));
        if (runs.some((run) => !run)) {
          saved.through = Infinity;
          continue;
        }
        const usable = runs.filter((run) => run !== undefined);
        if (!reserve(state, saved, usable.reduce((bytes, run) => bytes + run.bytes, 0), pinned)) {
          saved.through = Infinity;
          continue;
        }
        saved.runs.value = usable;
        if (!usable.length) saved.through = Infinity;
      }

      const runs = saved.runs.value;
      if (worktree && runs[0]) checkedWorktree.set(parts, runs[0]);
      if (!worktree && runs.length) retainInput(saved, parts);
      const deadline = performance.now() + SIDE_TIME_MS;
      let full = true;
      for (let j = 0; j < runs.length; j++) {
        const run = runs[j];
        const maxLine = Math.min(run.hashes.length, rounded(Math.max(0, target - run.start + 1)));
        if (maxLine <= run.ready * SYNTAX_BLOCK_LINES || !parts[j]) continue;
        const remaining = deadline - performance.now();
        if (remaining <= 0 || signal.aborted) {
          full = false;
          break;
        }
        const current = saved;
        const text = parts[j].text.slice(0, run.offsets[maxLine]);
        const done = await readSyntax(path, text, ({ block, ranges }) => {
          if (signal.aborted) return false;
          if (block < run.ready) return;
          const value = packDiffRanges(ranges);
          if (!reserve(state, current, value.ranges.byteLength, pinned)) {
            current.through = Infinity;
            return false;
          }
          current.tokenBytes += value.ranges.byteLength;
          run.blocks[block].value = value;
          run.ready = block + 1;
        }, { signal, budgetMs: remaining, maxLine, fromBlock: run.ready, resume: run.id, theme, skipBrackets: run.start > 1 });
        if (!done) {
          full = false;
          break;
        }
      }
      if (signal.aborted) return;
      state.attempted = target;
      if (full) saved.through = Math.max(saved.through, target);
    }
  }

  return {
    theme(value: string) {
      const key = syntaxThemeKey(value);
      if (activeTheme.value === key) return;
      cancel(true);
      for (const saved of cache.values()) {
        for (const run of saved.runs.value ?? []) {
          for (let block = 0; block < run.ready; block++) run.blocks[block].value = undefined;
          run.ready = 0;
        }
        saved.bytes -= saved.tokenBytes;
        total -= saved.tokenBytes;
        saved.tokenBytes = 0;
        saved.through = 0;
      }
      for (const { diff } of watched.values()) {
        for (const side of Object.values(viewOf(diff).sides)) side.attempted = 0;
      }
      activeTheme.value = key;
      wake();
    },
    active(value: boolean) {
      if (enabled === value) return;
      enabled = value;
      if (!value) {
        cancel();
        started = false;
        clearTimeout(timer);
        timer = undefined;
        clearTimeout(scrollTimer);
        scrollTimer = undefined;
        for (const key of cache.keys()) drop(key);
        for (const { diff } of watched.values()) {
          for (const side of Object.values(viewOf(diff).sides)) side.attempted = 0;
        }
      }
      wake();
    },
    scrolled() {
      if (!enabled) return;
      clearTimeout(timer);
      timer = undefined;
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        scrollTimer = undefined;
        wake();
      }, SCROLL_IDLE_MS);
      if (active) cancel();
    },
    reset() {
      cancel();
      started = false;
      for (const key of cache.keys()) drop(key);
      for (const record of watched.values()) {
        record.near = false;
        for (const side of Object.values(viewOf(record.diff).sides)) side.attempted = 0;
      }
    },
    attach(node: object, shown?: Watched) {
      const previous = watched.get(node);
      watched.delete(node);
      if (previous && previous.diff !== shown?.diff && ![...watched.values()].some(({ diff }) => diff === previous.diff)) {
        const view = viewOf(previous.diff);
        for (const side of Object.values(view.sides)) {
          if (typeof side.key === "symbol") drop(side.key);
          side.attempted = 0;
        }
      }
      if (shown) {
        watched.set(node, shown);
        if (shown.near) for (const side of Object.values(viewOf(shown.diff).sides)) touch(side);
      }
      wake();
    },
    need(diff: FileDiff, split: boolean, limits: CodeLimits) {
      const view = viewOf(diff);
      const demand = view.limits[Number(split)];
      demand.add(limits);
      for (const side of sides) {
        if (limits[side] > 0) touch(view.sides[side]);
      }
      wake();
      return () => { demand.delete(limits); };
    },
    refresh() {
      if (active && sides.some((side) => codeSource(active!.shown.diff, side)?.kind === "worktree")) cancel();
      if (input && sides.some((side) => codeSource(input!.diff, side)?.kind === "worktree")) clearInput();
      for (const { diff } of watched.values()) {
        for (const side of sides) {
          if (codeSource(diff, side)?.kind !== "worktree") continue;
          const state = viewOf(diff).sides[side];
          drop(state.key);
          state.attempted = 0;
        }
      }
      wake();
    },
    rangesFor(diff: FileDiff, requestedTheme?: () => string): CodeRanges {
      // Allocate the side slots before the row reactions subscribe to them.
      const { sides } = viewOf(diff);
      return (line, side, text) => {
        // Markup can react to the requested theme before the effect invalidates the old blocks.
        if (requestedTheme && syntaxThemeKey(requestedTheme()) !== activeTheme.value) return EMPTY_RANGES;
        const runs = sides[side].cache.value?.runs.value;
        return runs ? codeAt(runs, side === "left" ? line.oldLine : line.newLine, text) : EMPTY_RANGES;
      };
    },
  };
}
