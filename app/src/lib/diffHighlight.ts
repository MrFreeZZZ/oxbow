import { codeSyntaxWorker } from "./codeSyntaxWorker.ts";
import { nextSyntaxRun, samePartial, SYNTAX_BLOCK_LINES, syntaxLanguage, syntaxStalled } from "./browseCodeSyntax.ts";
import { isExternalSyntaxKey, sameSyntaxLook, syntaxThemeKey } from "./diffSyntaxThemes.ts";
import {
  appendDiffRanges, blobSyntaxKey, codeAt, codePath, codeRun, codeSource, decodeCode, diffPartial, matchesCodeRun, plainSyntaxSlot, type SyntaxSlot,
  EMPTY_RANGES, MAX_CODE_BYTES, packDiffRanges, patchCodeRuns, type CodeLimits, type CodeRanges, type CodeRun, type CodeSide,
} from "./diffSyntax.ts";
import type { FileDiff, Source } from "./types.ts";

const CACHE_BYTES = 24 * 1024 * 1024;
const CACHE_SIDES = 24;
const SIDE_TIME_MS = 2000;
const READ_BLOCKS = 4;
const INPUT_IDLE_MS = 150;
const RETAINED_INPUT_BYTES = 256 * 1024;
const RETAINED_INPUT_IDLE_MS = 10_000;
const SCROLL_INTERVAL_MS = 24;
const BACKGROUND_IDLE_MS = 100;
const SOURCE_READS = 2;
// Space for two maximum-sized UTF-16 inputs, including reservations for reads in flight.
const TRANSIENT_INPUT_BYTES = 2 * SOURCE_READS * MAX_CODE_BYTES;
const sides = ["right", "left"] as const;

type Key = string | symbol;
type CachedSide = {
  runs: SyntaxSlot<CodeRun[]>;
  bytes: number;
  input?: { parts: Parts; bytes: number; timer: ReturnType<typeof setTimeout> };
  unavailable?: boolean;
};
type Side = {
  key: Key;
  cache: SyntaxSlot<CachedSide>;
  unavailable?: boolean;
};
type LineRange = NonNullable<CodeLimits[CodeSide]>;
type Ranges = Record<CodeSide, LineRange[]>;
type Demand = { limits: Map<CodeLimits, () => boolean>; sorted?: Ranges };
type View = { sides: Record<CodeSide, Side>; demand: [Demand, Demand] };
type Watched = { diff: FileDiff; split: boolean; near: boolean };
type Wanted = { side: CodeSide; path: string; ranges: LineRange[]; state: Side };
type Job = { shown: Watched; desired: Wanted[]; visible: boolean; controller: AbortController; reading?: Wanted; window?: { side: CodeSide; lines: LineRange } };
type BudgetBlock = { visible: boolean } & (
  { reason: "side"; ranges: LineRange[] }
  | { reason: "sides"; pinned: ReadonlySet<Key> }
  | { reason: "bytes"; pinned: ReadonlySet<Key>; ranges: LineRange[]; onScreen?: ReadonlyMap<Key, LineRange[]> }
);
type Parts = ReturnType<typeof patchCodeRuns>;
type InputPart = { parts: Promise<Parts>; bytes: number; reading: boolean; users: number; retired?: boolean };
type Input = { parts: Partial<Record<CodeSide, InputPart>>; timer?: ReturnType<typeof setTimeout> };
type Options = {
  readSyntax?: typeof codeSyntaxWorker.read;
  mac?: boolean;
  cacheBytes?: number;
  delayMs?: number;
  retainedInputIdleMs?: number;
  slot?: typeof plainSyntaxSlot;
};

const blockOf = (line: number) => Math.floor(line / SYNTAX_BLOCK_LINES);
const PLAIN_BLOCK = packDiffRanges(new Uint32Array());
const intersects = ([first, last]: LineRange, [from, to]: LineRange) => first <= to && last >= from;
const sameRanges = (before: readonly LineRange[], after: readonly LineRange[]) =>
  before === after || (before.length === after.length && before.every(([from, to], i) => from === after[i][0] && to === after[i][1]));

/** Owns the cached sides of a repository tab. Only mounted or immutable sources have cache keys. */
export function createDiffHighlight(
  readSource: (source: Source, maxBytes: number) => Promise<Uint8Array>,
  { readSyntax = codeSyntaxWorker.read, mac = false, cacheBytes = CACHE_BYTES, delayMs = 0, retainedInputIdleMs = RETAINED_INPUT_IDLE_MS, slot = plainSyntaxSlot }: Options = {},
) {
  const cache = new Map<Key, CachedSide>();
  const watched = new Map<object, Watched>();
  const budgetBlocked = new Map<Key, BudgetBlock[]>();
  const viewport = new Map<Demand, Ranges>();
  const mounting = new Set<Demand>();
  let protectedKeys: [Set<Key>?, Set<Key>?] = [];
  let visibleRanges: Map<Key, LineRange[]> | undefined;
  const views = new WeakMap<FileDiff, View>();
  const checkedWorktree = new WeakMap<Parts, CodeRun>();
  let total = 0;
  let enabled = false;
  const activeTheme = slot<string>();
  let active: Job | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  let backgroundTimer: ReturnType<typeof setTimeout> | undefined;
  let reads = 0;
  let transientBytes = 0;
  const capacityWaiters = new Set<() => void>();
  const inputs = new Map<FileDiff, Input>();
  let prefetching: FileDiff | undefined;

  function viewOf(diff: FileDiff) {
    let view = views.get(diff);
    if (!view) {
      const sideOf = (side: CodeSide): Side => ({
        key: blobSyntaxKey(diff, side) ?? Symbol(),
        cache: slot(),
      });
      view = {
        sides: { left: sideOf("left"), right: sideOf("right") },
        demand: [{ limits: new Map() }, { limits: new Map() }],
      };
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
  }

  function releaseInput(saved: CachedSide, expired = false) {
    const retained = saved.input;
    if (!retained) return;
    clearTimeout(retained.timer);
    saved.bytes -= retained.bytes;
    total -= retained.bytes;
    saved.input = undefined;
    if (expired && freeBudget("bytes", saved)) wake();
  }

  function freeBudget(kind: "bytes" | "sides", side?: CachedSide) {
    let freed = false;
    for (const [key, blocks] of budgetBlocked) {
      if (!blocks.some(block => block.reason === kind || (block.reason === "side" && side && cache.get(key) === side))) continue;
      budgetBlocked.delete(key);
      freed = true;
    }
    return freed;
  }

  function retainInput(saved: CachedSide, parts: Parts) {
    if (saved.input) {
      clearTimeout(saved.input.timer);
      saved.input.timer = setTimeout(() => releaseInput(saved, true), retainedInputIdleMs);
      return;
    }
    const bytes = parts.reduce((sum, part) => sum + part.text.length * 2, 0);
    if (bytes > RETAINED_INPUT_BYTES || saved.bytes + bytes > cacheBytes / 4 || total + bytes > cacheBytes) return;
    saved.input = { parts, bytes, timer: setTimeout(() => releaseInput(saved, true), retainedInputIdleMs) };
    saved.bytes += bytes;
    total += bytes;
  }

  function touch(side: Side) {
    const saved = cache.get(side.key);
    if (side.cache.value !== saved) {
      side.cache.value = saved;
      side.unavailable = false;
    }
    if (!saved) return;
    cache.delete(side.key);
    cache.set(side.key, saved);
  }

  function blockBudget(key: Key, block: BudgetBlock) {
    // The same blob can be mounted in several windows. Keep each refusal while that demand is live.
    const others = (budgetBlocked.get(key) ?? []).filter(previous =>
      previous.visible === block.visible && previous.reason !== "sides" && block.reason !== "sides"
      && !sameRanges(previous.ranges, block.ranges) && isKeyWatched(key, previous.ranges, previous.visible));
    budgetBlocked.set(key, [...others, block]);
  }

  function reserve({ state: side, ranges }: Wanted, saved: CachedSide, bytes: number, visible: boolean) {
    if (cache.get(side.key) !== saved) return false;
    const before = total;
    let onScreen: Map<Key, LineRange[]> | undefined;
    if (saved.bytes + bytes > cacheBytes / 2) {
      onScreen = visibleRangesByKey();
      discardStaleBlocks(saved, ranges.concat(onScreen.get(side.key) ?? []), saved.bytes + bytes - cacheBytes / 2);
      if (saved.bytes + bytes > cacheBytes / 2) {
        if (total < before) freeBudget("bytes");
        blockBudget(side.key, { reason: "side", ranges, visible });
        return false;
      }
    }
    if (total + bytes > cacheBytes || cache.size > CACHE_SIDES) {
      const pinned = demandedKeys(visible);
      for (const key of cache.keys()) {
        if (total + bytes <= cacheBytes && cache.size <= CACHE_SIDES) break;
        if (key !== side.key && !pinned.has(key)) drop(key);
      }
      if (cache.size <= CACHE_SIDES && total + bytes > cacheBytes) {
        onScreen ??= visibleRangesByKey();
        discardStaleBlocks(saved, ranges.concat(onScreen.get(side.key) ?? []), total + bytes - cacheBytes);
        // A visible side can still hold old tokens for rows well outside the viewport.
        if (visible) for (const [key, donor] of cache) {
          if (total + bytes <= cacheBytes) break;
          if (key === side.key) continue;
          const freed = discardStaleBlocks(donor, onScreen.get(key) ?? [], total + bytes - cacheBytes);
          if (freed && budgetBlocked.get(key)?.some(block => block.reason === "side")) budgetBlocked.delete(key);
        }
      }
      if (total + bytes > cacheBytes || cache.size > CACHE_SIDES) {
        if (total < before) freeBudget("bytes");
        blockBudget(side.key, cache.size > CACHE_SIDES
          ? { reason: "sides", pinned, visible }
          : { reason: "bytes", pinned, visible, ranges, onScreen: visible ? onScreen : undefined });
        return false;
      }
    }
    total += bytes;
    saved.bytes += bytes;
    if (total < before) freeBudget("bytes", saved);
    return true;
  }

  function cancelFrame() {
    if (frame === undefined) return;
    cancelAnimationFrame(frame);
    frame = undefined;
    clearTimeout(timer);
    timer = undefined;
  }

  function cancel(keepInput = false) {
    mounting.clear();
    cancelFrame();
    clearTimeout(backgroundTimer);
    const diff = active?.shown.diff;
    active?.controller.abort();
    active = undefined;
    if (keepInput) {
      if (diff) expireInput(diff);
    } else {
      for (const current of inputs.keys()) clearInput(current);
    }
  }

  function expireInput(diff: FileDiff) {
    const input = inputs.get(diff);
    if (input) {
      clearTimeout(input.timer);
      input.timer = setTimeout(() => clearInput(diff), INPUT_IDLE_MS);
    }
  }

  function clearInput(diff: FileDiff) {
    const input = inputs.get(diff);
    clearTimeout(input?.timer);
    if (input) for (const part of Object.values(input.parts)) retirePart(part);
    inputs.delete(diff);
    if (prefetching === diff) prefetching = undefined;
  }

  function isWatched(diff: FileDiff, nearby: boolean, split?: boolean) {
    for (const shown of watched.values()) {
      if (shown.diff === diff && (!nearby || shown.near) && (split === undefined || shown.split === split)) return true;
    }
    return false;
  }

  function isKeyWatched(key: Key, ranges?: LineRange[], visible = false) {
    for (const { diff, split, near } of watched.values()) {
      const view = viewOf(diff);
      for (const side of sides) {
        if (view.sides[side].key !== key) continue;
        if (!ranges || (near && sameRanges(ranges, rangesOf(view.demand[Number(split)], visible)[side]))) return true;
      }
    }
    return false;
  }

  function wake() {
    cancelFrame();
    clearTimeout(backgroundTimer);
    if (active && (!enabled || !isWatched(active.shown.diff, true, active.shown.split))) cancel();
    // A worker can reply before the next scroll tick. Stop accepting its hidden rows now.
    else if (mac && active?.visible && !stillVisible(active)) cancel(true);
    for (const diff of inputs.keys()) if (!isWatched(diff, true)) clearInput(diff);
    if (enabled && timer === undefined && scrollTimer === undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        start(false, mounting.size > 0);
        mounting.clear();
      }, delayMs);
    }
  }

  function pick(visible: boolean, exclude?: FileDiff, checkMount = false) {
    let restored: FileDiff | undefined;
    for (const shown of watched.values()) {
      const { diff, split, near } = shown;
      if (!near || diff === exclude) continue;
      const view = viewOf(diff);
      const demand = view.demand[Number(split)];
      const ranges = rangesOf(demand, visible);
      const desired = sides.flatMap((side) => {
        const path = codePath(diff, side);
        return syntaxLanguage(path) && needed(view.sides[side], ranges[side], visible)
          ? [{ side, path, ranges: ranges[side], state: view.sides[side] }] : [];
      });
      if (desired.length) return { shown, desired, visible, afterRestore: !!restored && restored !== diff };
      if (checkMount && mounting.has(demand) && sides.some(side =>
        ranges[side].length && view.sides[side].cache.value?.runs.value?.length)) restored = diff;
    }
  }

  function start(background = false, checkMount = false) {
    if (!enabled || scrollTimer !== undefined) return;
    if (active && stillVisible(active)) return;
    const visible = pick(true, undefined, checkMount);
    if (active) {
      if (!visible && (!mac || !active.visible)) return;
      cancel(true);
    }
    const candidate = visible ?? pick(false);
    if (!candidate) {
      if (prefetching) clearInput(prefetching);
      return;
    }
    // Let quick returns remount cached rows before offscreen files add tokens to render.
    if (mac && !visible && !background) {
      clearTimeout(backgroundTimer);
      backgroundTimer = setTimeout(() => start(true), BACKGROUND_IDLE_MS);
      return;
    }
    // Let WebKit present restored colors before starting a different visible file.
    // Recheck demand on the frame, or on the scroll interval if frames stop.
    if (visible?.afterRestore && typeof requestAnimationFrame === "function" && !document.hidden) {
      const resume = () => {
        cancelFrame();
        invalidateViewport();
        start();
      };
      timer = setTimeout(resume, SCROLL_INTERVAL_MS);
      frame = requestAnimationFrame(resume);
      return;
    }
    const job = { ...candidate, controller: new AbortController() };
    const { diff } = job.shown;
    if (prefetching === diff) prefetching = undefined;
    for (const key of inputs.keys()) if (key !== diff && key !== prefetching) clearInput(key);
    clearTimeout(inputs.get(diff)?.timer);
    active = job;
    void load(job).finally(() => {
      if (active !== job) return;
      active = undefined;
      expireInput(diff);
      start(!job.visible);
    });
  }

  function stillVisible({ shown: { diff, split }, window, reading }: Job) {
    const demand = viewOf(diff).demand[Number(split)];
    const ranges = rangesOf(demand, true);
    if (window) return ranges[window.side].some((range) => intersects(range, window.lines));
    if (!reading) return false;
    // A cached prefix can still be on screen while the hidden tail waits for source bytes.
    const runs = cache.get(reading.state.key)?.runs.value;
    return ranges[reading.side].some(([from, to]) => reading.ranges.some(([start, end]) => {
      if (end < from || start > to) return false;
      return !runs || runs.some(run => nextBlocks(run, [[Math.max(start, from), Math.min(end, to)]]));
    }));
  }

  function readyForTheme(run: CodeRun, block: number, maxLine: number) {
    const value = run.blocks[block].value;
    return value !== undefined && value.theme === activeTheme.value
      && (value.stalled || (!value.stale && (value.throughLine === undefined || value.throughLine >= maxLine)));
  }

  function nextBlocks(run: CodeRun, ranges: readonly LineRange[]) {
    let window: { first: number; last: number; maxLine: number } | undefined;
    for (const [from, to] of ranges) {
      const end = Math.min(run.hashes.length, to - run.start + 1);
      for (let block = Math.max(0, blockOf(from - run.start)); block * SYNTAX_BLOCK_LINES < end; block++) {
        if (window && (block > window.last + 1 || block >= window.first + READ_BLOCKS)) return window;
        const maxLine = Math.min(end, (block + 1) * SYNTAX_BLOCK_LINES);
        if (readyForTheme(run, block, maxLine)) continue;
        if (!window) window = { first: block, last: block, maxLine };
        else {
          window.last = block;
          window.maxLine = maxLine;
        }
      }
    }
    return window;
  }

  function demandRanges({ limits }: Demand, visible = false) {
    const ranges: Ranges = { left: [], right: [] };
    for (const [limit, onScreen] of limits) {
      if (visible && !onScreen()) continue;
      for (const side of sides) if (limit[side]) ranges[side].push(limit[side]);
    }
    for (const side of sides) {
      const merged: LineRange[] = [];
      for (const [first, last] of ranges[side].sort((a, b) => a[0] - b[0])) {
        const previous = merged.at(-1);
        if (previous && first <= previous[1] + 1) previous[1] = Math.max(last, previous[1]);
        else merged.push([first, last]);
      }
      ranges[side] = merged;
    }
    return ranges;
  }

  function rangesOf(demand: Demand, visible: boolean) {
    if (!visible) return demand.sorted ??= demandRanges(demand);
    let ranges = viewport.get(demand);
    if (!ranges) viewport.set(demand, ranges = demandRanges(demand, true));
    return ranges;
  }

  function invalidateViewport() {
    viewport.clear();
    protectedKeys = [];
    visibleRanges = undefined;
  }

  function budgetStillBlocked(key: Key, blocked: BudgetBlock, ranges: readonly LineRange[], visible: boolean) {
    if (blocked.visible !== visible) return blocked.visible && (blocked.reason === "sides" || isKeyWatched(key, blocked.ranges, true));
    if (blocked.reason === "side") return sameRanges(blocked.ranges, ranges);

    const pinned = demandedKeys(visible);
    for (const key of blocked.pinned) if (!pinned.has(key)) return false;
    if (blocked.reason === "sides") return true;
    // Another block can fit in the same free space. A visible donor can also have newly offscreen tokens.
    if (!sameRanges(blocked.ranges, ranges)) return false;
    if (!blocked.onScreen) return true;
    const onScreen = visibleRangesByKey();
    if (blocked.onScreen === onScreen) return true;
    for (const [key, before] of blocked.onScreen) if (!sameRanges(before, onScreen.get(key) ?? [])) return false;
    return true;
  }

  function needed(state: Side, ranges: readonly LineRange[], visible: boolean) {
    const saved = cache.get(state.key);
    // A different mounted view can finish the same immutable side after this one attached.
    if (saved && state.cache.value !== saved) state.cache.value = saved;
    if (state.unavailable && saved?.input) state.unavailable = false;
    if (!ranges.length || state.unavailable || saved?.unavailable) return;
    const runs = saved?.runs.value;
    if (runs && !runs.some((run) => nextBlocks(run, ranges))) return;
    if (budgetBlocked.get(state.key)?.some(block => budgetStillBlocked(state.key, block, ranges, visible))) return;
    return true;
  }

  function demandedKeys(visible: boolean) {
    const priority = Number(visible) as 0 | 1;
    const currentKeys = protectedKeys[priority];
    if (currentKeys) return currentKeys;
    const keys = new Set<Key>();
    for (const { diff, split, near } of watched.values()) if (near) {
      const current = viewOf(diff);
      const demand = current.demand[Number(split)];
      const ranges = rangesOf(demand, visible);
      for (const side of sides) if (ranges[side].length) keys.add(current.sides[side].key);
    }
    return protectedKeys[priority] = keys;
  }

  function visibleRangesByKey() {
    if (visibleRanges) return visibleRanges;
    const visible = new Map<Key, LineRange[]>();
    for (const { diff, split, near } of watched.values()) if (near) {
      const view = viewOf(diff);
      const shown = rangesOf(view.demand[Number(split)], true);
      for (const side of sides) {
        if (!shown[side].length) continue;
        const key = view.sides[side].key;
        const ranges = visible.get(key);
        if (ranges) ranges.push(...shown[side]);
        else visible.set(key, shown[side].slice());
      }
    }
    return visibleRanges = visible;
  }

  function discardStaleBlocks(saved: CachedSide, keep: readonly LineRange[], needed: number) {
    const theme = activeTheme.value;
    let freed = 0;
    runs: for (const run of saved.runs.value ?? []) for (const [index, slot] of run.blocks.entries()) {
      const block = slot.value;
      if (!block || (!block.stale && (!block.ranges.byteLength || block.theme === theme))) continue;
      const start = run.start + index * SYNTAX_BLOCK_LINES;
      if (keep.some((range) => intersects(range, [start, start + SYNTAX_BLOCK_LINES - 1]))) continue;
      slot.value = undefined;
      freed += block.ranges.byteLength;
      if (freed >= needed) break runs;
    }
    saved.bytes -= freed;
    total -= freed;
    return freed;
  }

  function prepare(diff: FileDiff, { side, state }: Wanted) {
    const cached = cache.get(state.key)?.input?.parts;
    if (cached) return { parts: Promise.resolve(cached), bytes: 0, reading: false, users: 0, retired: true } satisfies InputPart;
    let input = inputs.get(diff);
    const pending = input?.parts[side];
    if (pending) return pending;
    const source = codeSource(diff, side);
    const size = side === "left" ? diff.file.oldSize : diff.file.newSize;
    if (source && size !== undefined && size > MAX_CODE_BYTES) {
      return { parts: Promise.resolve([]), bytes: 0, reading: false, users: 0, retired: true } satisfies InputPart;
    }
    // Immutable blob sizes can tighten the reservation. A worktree file can grow before the read.
    const limit = source?.kind === "blob" ? size ?? MAX_CODE_BYTES : MAX_CODE_BYTES;
    const bytes = 2 * limit;
    if (transientBytes + bytes > TRANSIENT_INPUT_BYTES || (source && reads >= SOURCE_READS)) return;
    if (!input) inputs.set(diff, input = { parts: {} });
    const entry: InputPart = {
      parts: source ? fetch(source, limit) : Promise.resolve(patchCodeRuns(diff, side)),
      bytes, reading: true, users: 0,
    };
    transientBytes += bytes;
    if (source) reads++;
    entry.parts = entry.parts.then((parts) => {
      if (source) reads--;
      entry.reading = false;
      const actual = parts.reduce((sum, part) => sum + part.text.length * 2, 0);
      transientBytes += actual - entry.bytes;
      entry.bytes = actual;
      releasePart(entry);
      for (const ready of capacityWaiters) ready();
      if (active?.window) prefetch(active);
      return parts;
    });
    return input.parts[side] = entry;
  }

  function releasePart(entry: InputPart) {
    if (!entry.retired || entry.reading || entry.users || !entry.bytes) return;
    transientBytes -= entry.bytes;
    entry.bytes = 0;
    for (const ready of capacityWaiters) ready();
  }

  function retirePart(entry: InputPart) {
    entry.retired = true;
    releasePart(entry);
  }

  function waitForCapacity(signal: AbortSignal) {
    return new Promise<void>((resolve) => {
      const ready = () => {
        capacityWaiters.delete(ready);
        signal.removeEventListener("abort", ready);
        resolve();
      };
      capacityWaiters.add(ready);
      signal.addEventListener("abort", ready, { once: true });
    });
  }

  async function fetch(source: Source, limit: number): Promise<Parts> {
    try {
      const data = await readSource(source, limit);
      const text = data.byteLength <= limit ? decodeCode(data) : "";
      return text ? [{ start: 1, text }] : [];
    } catch {
      return [];
    }
  }

  function prefetch(job: Job) {
    for (const wanted of job.desired) {
      if (needed(wanted.state, wanted.ranges, job.visible) && !prepare(job.shown.diff, wanted)) return;
    }
    if (reads >= SOURCE_READS) return;
    const next = pick(true, job.shown.diff);
    if (!next) return;
    if (prefetching && next.shown.diff !== prefetching) clearInput(prefetching);
    prefetching = next.shown.diff;
    for (const wanted of next.desired) {
      if (codeSource(prefetching, wanted.side)) prepare(prefetching, wanted);
    }
  }

  function needsInput({ shown: { diff }, visible }: Job, { side, state, ranges }: Wanted) {
    if (codeSource(diff, side)?.kind !== "worktree") return needed(state, ranges, visible);
    // Rereading resets all worktree blocks. A background refusal cannot veto a visible
    // replay, and finishing one visible slice doesn't end demand for the other slices.
    for (const shown of watched.values()) {
      if (shown.diff !== diff || !shown.near) continue;
      const demand = viewOf(diff).demand[Number(shown.split)];
      if (needed(state, rangesOf(demand, true)[side], true) || needed(state, rangesOf(demand, false)[side], false)) return true;
    }
    return false;
  }

  async function load(job: Job) {
    const { shown: { diff }, controller: { signal }, desired } = job;
    // Both current sides have first use of the two read slots.
    for (const wanted of desired) prepare(diff, wanted);
    for (const wanted of desired) {
      if (signal.aborted || (!job.visible && pick(true))) return;
      job.reading = wanted;
      let entry = prepare(diff, wanted);
      while (!entry && !signal.aborted) {
        if (prefetching && prefetching !== diff) clearInput(prefetching);
        entry = prepare(diff, wanted);
        if (!entry) await waitForCapacity(signal);
      }
      if (!entry) return;
      entry.users++;
      try {
        const parts = await entry.parts;
        // Theme changes share reads, so only the consumer checks cancellation.
        if (!signal.aborted) await paint(job, wanted, parts);
      } finally {
        job.window = undefined;
        entry.users--;
        const input = inputs.get(diff);
        if (input?.parts[wanted.side] === entry && entry.bytes > RETAINED_INPUT_BYTES && !needsInput(job, wanted)) {
          delete input.parts[wanted.side];
          retirePart(entry);
        }
        releasePart(entry);
      }
    }
  }

  async function paint(job: Job, wanted: Wanted, parts: Parts) {
    const { shown: { diff }, controller: { signal }, visible } = job;
    const { side, state, path, ranges } = wanted;
    const theme = activeTheme.value;
    const plain = { ...PLAIN_BLOCK, theme };
    let saved = cache.get(state.key);
    if (saved && !parts.length) {
      // Stop retries in this view. A reopened or separate view may still extend the shared prefix.
      state.unavailable = true;
      return;
    }
    const worktree = codeSource(diff, side)?.kind === "worktree";
    const previous = worktree ? saved?.runs.value?.[0] : undefined;
    if (saved && previous && checkedWorktree.get(parts) !== previous) {
      if (matchesCodeRun(previous, parts[0].text)) {
        // Even equal line hashes can hide a changed comment opener. Replay from scratch,
        // keeping visible colors only until their replacement arrives.
        previous.id = nextSyntaxRun();
        previous.retry = undefined;
        for (const block of previous.blocks) {
          if (block.value) block.value = { ...block.value, stale: true, stalled: false };
        }
        if (discardStaleBlocks(saved, visibleRangesByKey().get(state.key) ?? [], Infinity)) freeBudget("bytes", saved);
      } else {
        drop(state.key);
        saved = undefined;
      }
    }
    if (!saved) {
      saved = { runs: slot(), bytes: 0 };
      cache.set(state.key, saved);
      if (!reserve(wanted, saved, 0, visible)) {
        drop(state.key);
        state.unavailable = !budgetBlocked.has(state.key);
        return;
      }
    }
    state.cache.value = saved;
    if (!saved.runs.value) {
      const runs = parts.map((part) => codeRun(part, slot));
      if (runs.some((run) => !run)) {
        saved.unavailable = true;
        return;
      }
      const usable = runs.filter((run) => run !== undefined);
      if (!reserve(wanted, saved, usable.reduce((bytes, run) => bytes + run.bytes, 0), visible)) {
        saved.unavailable = !budgetBlocked.has(state.key);
        return;
      }
      saved.runs.value = usable;
      if (!usable.length) saved.unavailable = true;
    }

    const runs = saved.runs.value;
    if (worktree && runs[0]) checkedWorktree.set(parts, runs[0]);
    if (!worktree && runs.length) retainInput(saved, parts);
    const deadline = performance.now() + SIDE_TIME_MS;
    for (let j = 0; j < runs.length; j++) {
      const run = runs[j];
      const window = nextBlocks(run, ranges);
      if (!window || !parts[j]) continue;
      const remaining = deadline - performance.now();
      if (remaining <= 0 || signal.aborted) break;
      const { first, last, maxLine } = window;
      const throughLine = maxLine < Math.min(run.hashes.length, (last + 1) * SYNTAX_BLOCK_LINES) ? maxLine : undefined;
      const current = saved;
      let refused = false;
      const replaceBlock = (block: number, value: NonNullable<typeof run.blocks[number]["value"]>) => {
        const bytes = value.ranges.byteLength - (run.blocks[block].value?.ranges.byteLength ?? 0);
        if (!reserve(wanted, current, bytes, visible)) {
          refused = true;
          current.unavailable = !budgetBlocked.has(state.key);
          return false;
        }
        run.blocks[block].value = value;
        return true;
      };
      let progress = -1;
      let generation: number | undefined;
      const previous = run.retry?.first === first ? run.retry : undefined;
      let budgetMs = Math.min(remaining, previous?.budgetMs ?? remaining);
      let started: number | undefined;
      const prefix = run.blocks[first].value;
      const partial = diffPartial(run, first, theme);
      job.window = { side, lines: [run.start + (partial?.throughLine ?? first * SYNTAX_BLOCK_LINES), run.start + maxLine - 1] };
      prefetch(job);
      const done = await readSyntax(path, parts[j].text, ({ block, ranges, appendFrom }) => {
        if (signal.aborted) return false;
        if (block >= first && block <= last && !readyForTheme(run, block, maxLine)) {
          if (appendFrom && (block !== first || prefix !== run.blocks[first].value
            || !samePartial(diffPartial(run, first, theme), appendFrom))) return false;
          const value = appendFrom
            ? appendDiffRanges(prefix!, ranges, appendFrom.offset, run.offsets[Math.min(maxLine, (block + 1) * SYNTAX_BLOCK_LINES)] - 1)
            : packDiffRanges(ranges);
          if (!value || !replaceBlock(block, { ...value, theme, throughLine: block === last ? throughLine : undefined })) return false;
        }
        progress = Math.max(progress, block);
      }, {
        signal, diff: { run, mac }, partial, budgetMs, maxLine, endOffset: run.offsets[maxLine], fromBlock: first, resume: run.id,
        theme, skipBrackets: run.start > 1, onGeneration: (next, allowance) => {
          // A fallback starts with a reduced budget after its queue wait. A checkpoint replay keeps the clock.
          if (allowance !== undefined) budgetMs = allowance;
          if (started === undefined || allowance !== undefined) started = performance.now();
          generation = next;
        },
      });
      job.window = undefined;
      if (signal.aborted || refused) break;
      // Queue time is outside the worker's budget. A deep prefix can span multiple slices.
      const left = started === undefined ? budgetMs : budgetMs - (performance.now() - started);
      if (done) {
        for (let block = first; block <= last; block++) {
          if (readyForTheme(run, block, maxLine)) continue;
          const existing = run.blocks[block].value;
          if (existing && existing.theme === theme) replaceBlock(block, { ...existing, stalled: true });
          else replaceBlock(block, block === last ? { ...plain, throughLine } : plain);
        }
        run.retry = undefined;
      } else if (syntaxStalled(previous, progress, generation) || (left <= 0 && progress < 0)) {
        const fallback = run.blocks[first].value;
        // Never relabel a previous external revision as the newly selected one.
        const keep = fallback && (fallback.theme === theme || (fallback.throughLine === undefined
          && !isExternalSyntaxKey(fallback.theme) && !isExternalSyntaxKey(theme) && sameSyntaxLook(fallback.theme, theme)));
        replaceBlock(first, { ...(keep ? fallback : plain), theme, stalled: true });
        run.retry = undefined;
      } else {
        run.retry = { first: Math.max(first, progress + 1), block: progress, generation, budgetMs: left > 0 ? left : undefined };
      }
    }
  }

  function keepDemandedBlocks() {
    const visible = new Map<Key, LineRange[]>();
    for (const { diff, split, near } of watched.values()) {
      const view = viewOf(diff);
      const demand = view.demand[Number(split)];
      const ranges = demand.sorted ??= demandRanges(demand);
      for (const side of sides) {
        const state = view.sides[side];
        state.unavailable = false;
        if (!near || !ranges[side].length) continue;
        const existing = visible.get(state.key);
        if (existing) existing.push(...ranges[side]);
        else visible.set(state.key, ranges[side].slice());
      }
    }
    for (const [key, saved] of cache) {
      const ranges = visible.get(key);
      if (!ranges) {
        drop(key);
        continue;
      }
      releaseInput(saved);
      saved.unavailable = false;
      let retained = false;
      let freed = 0;
      for (const run of saved.runs.value ?? []) {
        run.retry = undefined;
        const keep = new Uint8Array(run.blocks.length);
        for (const [from, to] of ranges) {
          if (to < run.start || from >= run.start + run.hashes.length) continue;
          keep.fill(1, Math.max(0, blockOf(from - run.start)), blockOf(to - run.start) + 1);
        }
        for (const [index, block] of run.blocks.entries()) {
          const value = block.value;
          if (!value) continue;
          if (keep[index] && (!value.stalled || value.throughLine !== undefined)) {
            if (value.stalled) block.value = { ...value, stalled: false };
            // A confirmed blob prefix can consist entirely of blank lines.
            retained ||= value.ranges.length > 0 || (typeof key === "string" && value.theme === activeTheme.value);
            continue;
          }
          freed += value.ranges.byteLength;
          block.value = undefined;
        }
      }
      saved.bytes -= freed;
      total -= freed;
      if (!retained) drop(key);
    }
  }

  return {
    resetPalette() {
      cancel(true);
      budgetBlocked.clear();
      for (const key of cache.keys()) drop(key);
      for (const { diff } of watched.values()) {
        for (const side of Object.values(viewOf(diff).sides)) side.unavailable = false;
      }
      wake();
    },
    theme(value: string) {
      const key = syntaxThemeKey(value);
      if (activeTheme.value === key) return;
      cancel(enabled);
      budgetBlocked.clear();
      for (const [id, saved] of cache) {
        if (!enabled) {
          drop(id);
          continue;
        }
        for (const run of saved.runs.value ?? []) run.retry = undefined;
        saved.unavailable = false;
      }
      for (const { diff } of watched.values()) {
        for (const side of Object.values(viewOf(diff).sides)) side.unavailable = false;
      }
      activeTheme.value = key;
      wake();
    },
    active(value: boolean) {
      if (enabled === value) return;
      enabled = value;
      if (!value) {
        cancel();
        budgetBlocked.clear();
        clearTimeout(timer);
        timer = undefined;
        clearTimeout(scrollTimer);
        scrollTimer = undefined;
        keepDemandedBlocks();
      }
      wake();
    },
    scrolled() {
      if (!enabled || scrollTimer !== undefined) return;
      mounting.clear();
      cancelFrame();
      clearTimeout(backgroundTimer);
      clearTimeout(timer);
      timer = undefined;
      scrollTimer = setTimeout(() => {
        scrollTimer = undefined;
        invalidateViewport();
        start();
      }, SCROLL_INTERVAL_MS);
    },
    visibilityChanged() {
      invalidateViewport();
      wake();
    },
    reset() {
      cancel();
      budgetBlocked.clear();
      clearTimeout(timer);
      timer = undefined;
      clearTimeout(scrollTimer);
      scrollTimer = undefined;
      invalidateViewport();
      for (const key of cache.keys()) drop(key);
      for (const record of watched.values()) {
        record.near = false;
        for (const side of Object.values(viewOf(record.diff).sides)) side.unavailable = false;
      }
    },
    attach(node: object, shown?: Watched) {
      const previous = watched.get(node);
      invalidateViewport();
      watched.delete(node);
      if (shown) watched.set(node, shown);
      if (previous && previous.diff !== shown?.diff && !isWatched(previous.diff, false)) {
        const view = viewOf(previous.diff);
        for (const side of Object.values(view.sides)) {
          if (budgetBlocked.has(side.key) && !isKeyWatched(side.key)) budgetBlocked.delete(side.key);
          if (typeof side.key === "symbol" && cache.has(side.key)) {
            drop(side.key);
            freeBudget("sides");
            freeBudget("bytes");
          }
          side.unavailable = false;
        }
      }
      if (shown?.near) for (const side of Object.values(viewOf(shown.diff).sides)) touch(side);
      wake();
    },
    need(diff: FileDiff, split: boolean, limits: CodeLimits, visible = () => true) {
      const view = viewOf(diff);
      const demand = view.demand[Number(split)];
      if (!demand.limits.has(limits)) {
        if (mac && !demand.limits.size && scrollTimer === undefined) mounting.add(demand);
        demand.limits.set(limits, visible);
        demand.sorted = undefined;
        invalidateViewport();
      }
      for (const side of sides) {
        if (limits[side]) touch(view.sides[side]);
      }
      wake();
      return () => {
        if (demand.limits.delete(limits)) {
          if (!demand.limits.size) mounting.delete(demand);
          demand.sorted = undefined;
          invalidateViewport();
          wake();
        }
      };
    },
    refresh() {
      if (active && sides.some((side) => codeSource(active!.shown.diff, side)?.kind === "worktree")) cancel();
      for (const diff of inputs.keys()) {
        if (sides.some((side) => codeSource(diff, side)?.kind === "worktree")) clearInput(diff);
      }
      for (const { diff } of watched.values()) {
        for (const side of sides) {
          if (codeSource(diff, side)?.kind !== "worktree") continue;
          const state = viewOf(diff).sides[side];
          if (cache.has(state.key)) {
            drop(state.key);
            freeBudget("sides");
            freeBudget("bytes");
          }
          budgetBlocked.delete(state.key);
          state.unavailable = false;
        }
      }
      wake();
    },
    rangesFor(diff: FileDiff, requestedTheme?: () => string): CodeRanges {
      // Allocate the side slots before the row reactions subscribe to them.
      const { sides } = viewOf(diff);
      return (line, side, text) => {
        const runs = sides[side].cache.value?.runs.value;
        const theme = requestedTheme ? syntaxThemeKey(requestedTheme()) : activeTheme.value;
        return runs ? codeAt(runs, side === "left" ? line.oldLine : line.newLine, text, theme) : EMPTY_RANGES;
      };
    },
  };
}
