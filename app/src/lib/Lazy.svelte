<script lang="ts" module>
  import { scrollerOf } from "./diffRows";

  // Rows of a long diff or blame are drawn only near the visible part of the list they scroll
  // in: farther away a block keeps its place with an empty box of its height. Blocks of 64 lines
  // keep the boxes few and the drawing cheap.

  /** Lines a block holds. */
  export const BLOCK = 64;

  /** How far beyond the visible part blocks are drawn, so a scroll doesn't show them empty. */
  const AHEAD = 1200;

  type NearListener = (near: boolean) => void;
  type NearObserver = { observer: IntersectionObserver; listeners: WeakMap<Element, Set<NearListener>> };
  const observers = new WeakMap<Element, Map<number, NearObserver>>();
  const windowObservers = new Map<number, NearObserver>();
  /** Height of a line in each scrolling list, for the boxes of blocks not drawn yet. */
  const lineHeights = new WeakMap<Element, number>();

  export { scrollerOf };

  function observerOf(root: Element | null, ahead: number): NearObserver {
    const byMargin = root ? observers.get(root) ?? new Map<number, NearObserver>() : windowObservers;
    if (root) observers.set(root, byMargin);
    let entry = byMargin.get(ahead);
    if (!entry) {
      const listeners = new WeakMap<Element, Set<NearListener>>();
      const observer = new IntersectionObserver(
        (entries) => {
          for (const item of entries) {
            for (const notify of listeners.get(item.target) ?? []) notify(item.isIntersecting);
          }
        },
        { root, rootMargin: `${ahead}px 0px` },
      );
      entry = { observer, listeners };
      byMargin.set(ahead, entry);
    }
    return entry;
  }

  /** Whether `el` is within reach of the visible part of `root`, measured now. */
  export function nearNow(el: Element, root: Element | null, ahead = AHEAD): boolean {
    const box = el.getBoundingClientRect();
    const view = root ? root.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    if (view.top === view.bottom || (!box.height && (!ahead || !el.getClientRects().length))) return false;
    return box.bottom >= view.top - ahead && box.top <= view.bottom + ahead;
  }

  export function observeNear(el: Element, root: Element | null, onNear: (near: boolean) => void, ahead = AHEAD) {
    const { observer, listeners } = observerOf(root, ahead);
    const callbacks = listeners.get(el) ?? new Set<NearListener>();
    const notify = (near: boolean) => onNear(near);
    if (!callbacks.size) {
      listeners.set(el, callbacks);
      observer.observe(el);
    }
    callbacks.add(notify);
    return () => {
      if (!callbacks.delete(notify) || callbacks.size) return;
      observer.unobserve(el);
      listeners.delete(el);
    };
  }

  /** Blocks with matches of Find in file, in order, and how many each has. */
  export type FindHits = { key: string; count: number }[];

  /** Which block the `at`th match is in, and which of its matches it is. */
  export function placeOf(hits: FindHits, at: number): { key: string; nth: number } | null {
    for (const hit of hits) {
      if (at < hit.count) return { key: hit.key, nth: at };
      at -= hit.count;
    }
    return null;
  }

  export { matchesIn } from "./diffRows";

  /** Whether the user has text selected inside `el`: its lines stay, or copying would lose them. */
  function holdsSelection(el: Element): boolean {
    const selection = document.getSelection();
    return !!selection && !selection.isCollapsed && selection.containsNode(el, true);
  }
</script>

<script lang="ts">
  import { tick, untrack, type Snippet } from "svelte";
  import { registerChangeBlock } from "./diffRows";
  import { compensateScrollHeight } from "./diffScroll";

  let {
    lines,
    of = lines,
    force = false,
    name,
    marks = [],
    onDraw,
    children,
  }: {
    /** Lines in the block, for its height before it is drawn. */
    lines: number;
    /** A change invalidates the last measured height. Defaults to the line count. */
    of?: unknown;
    /** Draw the block wherever it is, e.g. as Find in file is on one of its matches. */
    force?: boolean;
    /** Name of the block, for Find in file to find it on the page. */
    name?: string;
    /** Rows of the block where a change starts, for Next Change to step to them drawn or not. */
    marks?: number[];
    onDraw?: (node: HTMLElement) => void | (() => void);
    children: Snippet;
  } = $props();

  let box = $state<HTMLDivElement>();
  let near = $state(false);
  let lineHeight = $state(18);
  /** Height the block had when last drawn. */
  let height = $state<number | null>(null);
  const live = $derived(near || force);
  $effect(() => {
    const node = box;
    const draw = onDraw;
    if (live && node && draw) return untrack(() => draw(node));
  });

  // Lines about to go: their height keeps their place.
  let drawn = false;
  $effect.pre(() => {
    const now = live;
    if (drawn && !now && box) {
      const measured = box.offsetHeight;
      // A hidden repository tab has no layout. Keep the last height or the line estimate.
      if (measured > 0) {
        // Flush the reserved height before removing rows so WebKit cannot clamp scrolling.
        box.style.height = `${measured}px`;
        box.getBoundingClientRect();
        height = measured;
      }
    }
    drawn = now;
  });

  // Keep the measured height through refreshes until the block needs a new estimate.
  $effect(() => {
    of;
    height = null;
  });

  $effect(() => {
    const el = box!;
    const root = scrollerOf(el);
    if (root) {
      $effect(() => {
        if (marks.length) return registerChangeBlock(root, el, marks);
      });
      if (!lineHeights.has(root)) {
        const line = parseFloat(getComputedStyle(el).lineHeight);
        lineHeights.set(root, Number.isFinite(line) && line > 0 ? line : 18);
      }
      lineHeight = lineHeights.get(root)!;
    }
    // Measured at once, so the first frame already has the lines on screen.
    near = nearNow(el, root);
    const release = () => {
      if (holdsSelection(el)) return;
      document.removeEventListener("selectionchange", release);
      near = false;
    };
    const stop = observeNear(el, root, (now) => {
      if (now) document.removeEventListener("selectionchange", release);
      if (now === near) return;
      if (!now) {
        if (holdsSelection(el)) document.addEventListener("selectionchange", release);
        else release();
        return;
      }
      const before = el.offsetHeight;
      near = true;
      // Drawn above the visible part, the block grows or shrinks from its estimated height:
      // the list scrolls by as much, so the code on screen stays where it is.
      tick().then(() => {
        const grew = el.offsetHeight - before;
        if (grew && root && !(root instanceof HTMLElement && root.dataset.scrollingToTop === "1") && el.getBoundingClientRect().top < root.getBoundingClientRect().top) {
          compensateScrollHeight(root, grew);
        }
      });
    });
    return () => {
      stop();
      document.removeEventListener("selectionchange", release);
    };
  });

  const estimate = $derived(lines * lineHeight);
</script>

<div bind:this={box} class="lazy" data-block={name} data-change-block={marks.length ? "" : undefined} style:height={live ? undefined : `${height ?? estimate}px`}>
  {#if live}{@render children()}{/if}
</div>

<style>
  .lazy {
    overflow-anchor: none;
  }
</style>
