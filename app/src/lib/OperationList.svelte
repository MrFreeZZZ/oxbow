<script lang="ts" generics="T">
  import type { Snippet } from "svelte";
  // Compact Undo lists. Warnings and expanded previews can make a row taller.
  let { items, keyOf, children, empty, viewport = $bindable() }: {
    items: T[];
    keyOf: (item: T) => string;
    children: Snippet<[T, number]>;
    empty?: Snippet;
    viewport?: HTMLDivElement;
  } = $props();

  let top = $state(0);
  const gap = 2, estimate = 46 + gap;
  const heights = new Map<string, number>();
  const keys = $derived(items.map(keyOf));
  $effect.pre(() => {
    const present = new Set(keys);
    for (const key of heights.keys()) if (!present.has(key)) heights.delete(key);
  });
  let revision = $state(0);
  const measured = new WeakMap<Element, string>();
  let observer: ResizeObserver | undefined;
  function resized(entries: ResizeObserverEntry[]) {
    let changed = false;
    for (const { target } of entries) {
      const key = measured.get(target);
      if (key === undefined) continue;
      const height = (target as HTMLDivElement).offsetHeight + gap;
      if (height <= gap || height === (heights.get(key) ?? estimate)) continue;
      heights.set(key, height);
      changed = true;
    }
    if (changed) revision++;
  }
  function measure(node: HTMLDivElement, key: string) {
    observer ??= new ResizeObserver(resized);
    measured.set(node, key);
    observer.observe(node);
    return () => {
      observer?.unobserve(node);
      measured.delete(node);
    };
  }
  const offsets = $derived.by(() => {
    revision;
    const offsets = [0];
    for (const key of keys) offsets.push(offsets[offsets.length - 1] + (heights.get(key) ?? estimate));
    return offsets;
  });
  const start = $derived.by(() => {
    let lo = 0, hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (offsets[mid + 1] <= top) lo = mid + 1;
      else hi = mid;
    }
    return Math.max(0, lo - 6);
  });
  const end = $derived(Math.min(items.length, start + 24));
</script>

<div class="list" bind:this={viewport} onscroll={e => top = e.currentTarget.scrollTop}>
  <div style:padding-top={offsets[start] + "px"} style:padding-bottom={offsets[items.length] - offsets[end] + "px"}>
    {#each items.slice(start, end) as item, i (keyOf(item))}
      <div class="item" {@attach node => measure(node, keyOf(item))}>{@render children(item, start + i)}</div>
    {:else}
      {@render empty?.()}
    {/each}
  </div>
</div>

<style>
  .list { max-height: 400px; overflow-y: auto; }
  .item { display: flex; flex-direction: column; gap: 2px; }
  .item + .item { margin-top: 2px; }
</style>
