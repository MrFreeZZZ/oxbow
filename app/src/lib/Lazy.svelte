<script lang="ts" module>
  // Rows of a long diff or blame are drawn only near the visible part of the list they scroll
  // in: farther away a block keeps its place with an empty box of its height. Blocks of 64 lines
  // keep the boxes few and the drawing cheap.

  /** Lines a block holds. */
  export const BLOCK = 64;

  /** How far beyond the visible part blocks are drawn, so a scroll doesn't show them empty. */
  const AHEAD = 1200;

  /** Each block's call for whether it is near the visible part. */
  const watchers = new WeakMap<Element, Map<number, (near: boolean) => void>>();
  const observers = new WeakMap<Element, Map<number, IntersectionObserver>>();
  const windowObservers = new Map<number, IntersectionObserver>();
  /** Height of a line in each scrolling list, for the boxes of blocks not drawn yet. */
  const lineHeights = new WeakMap<Element, number>();

  /** The element `el` scrolls in, or null for the window. */
  export function scrollerOf(el: Element): Element | null {
    for (let up = el.parentElement; up; up = up.parentElement) {
      const overflow = getComputedStyle(up).overflowY;
      if (overflow === "auto" || overflow === "scroll") return up;
    }
    return null;
  }

  function observerOf(root: Element | null, ahead: number): IntersectionObserver {
    const byMargin = root ? observers.get(root) ?? new Map<number, IntersectionObserver>() : windowObservers;
    if (root) observers.set(root, byMargin);
    let observer = byMargin.get(ahead);
    if (!observer) {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) watchers.get(entry.target)?.get(ahead)?.(entry.isIntersecting);
        },
        { root, rootMargin: `${ahead}px 0px` },
      );
      byMargin.set(ahead, observer);
      // A block that sat at the top of the list must not move the code on screen when it is drawn.
      if (root instanceof HTMLElement) root.style.overflowAnchor = "none";
    }
    return observer;
  }

  /** Whether `el` is within reach of the visible part of `root`, measured now. */
  export function nearNow(el: Element, root: Element | null, ahead = AHEAD): boolean {
    const box = el.getBoundingClientRect();
    const view = root ? root.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    if (!ahead && (view.top === view.bottom || !box.height)) return false;
    return box.bottom >= view.top - ahead && box.top <= view.bottom + ahead;
  }

  export function observeNear(el: Element, root: Element | null, onNear: (near: boolean) => void, ahead = AHEAD) {
    const observer = observerOf(root, ahead);
    const callbacks = watchers.get(el) ?? new Map();
    callbacks.set(ahead, onNear);
    watchers.set(el, callbacks);
    observer.observe(el);
    return () => {
      observer.unobserve(el);
      callbacks.delete(ahead);
      if (!callbacks.size) watchers.delete(el);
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
  let root: Element | null = null;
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
    root = scrollerOf(el);
    if (root) {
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

<div bind:this={box} class="lazy" data-block={name} data-marks={marks.length ? marks.join(",") : undefined} style:height={live ? undefined : `${height ?? estimate}px`}>
  {#if live}{@render children()}{/if}
</div>

<style>
  .lazy {
    overflow-anchor: none;
  }
</style>
