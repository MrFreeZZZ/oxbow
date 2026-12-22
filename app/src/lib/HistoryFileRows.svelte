<script lang="ts" generics="Row extends HistoryFileRow">
  import type { Snippet } from "svelte";
  import { fileRenderKey, historyFileHeight, historyFileStep, historyFileCoordinate, historyFileOffsets, historyFileIndex, historyFilePosition, historyListTop, type HistoryFilePosition, type HistoryFileRow, type HistoryFilesViewport } from "./historyFiles";

  let { rows, view, row, heightOf }: {
    rows: readonly Row[];
    view: HistoryFilesViewport;
    row: Snippet<[Row]>;
    heightOf?: (value: Row) => number;
  } = $props();
  let block = $state<HTMLDivElement>();
  let focused = $state.raw<HistoryFilePosition | null>(null);
  let start = $state(0);
  const overscan = 8;
  const batchSize = 8;

  $effect(() => {
    // Measure after History has moved this list in response to a layout change.
    view.layout;
    view.height;
    rows.length;
    start = block ? historyListTop(view, block) : 0;
  });
  const step = $derived(historyFileStep(view));
  const offsets = $derived(heightOf ? historyFileOffsets(rows, heightOf) : undefined);
  const offset = (index: number) => offsets?.[index] ?? index * step;
  const coordinate = (top: number) => historyFileCoordinate(top - start, step, offsets);
  // Keep the mounted window stable through several consecutive row steps.
  const first = $derived(Math.min(rows.length, Math.max(0, Math.floor((coordinate(view.top) - overscan) / batchSize) * batchSize)));
  const last = $derived(Math.max(first, Math.min(rows.length, Math.ceil((coordinate(view.top + view.height) + overscan) / batchSize) * batchSize)));
  const pinned = $derived(focused ? historyFileIndex(rows, focused) : -1);
  const outside = $derived(pinned < first || pinned >= last ? pinned : -1);
  const visible = $derived.by(() => {
    const found = rows.slice(first, last).map((value, i) => ({ value, index: first + i }));
    if (outside !== -1) {
      const item = { value: rows[outside], index: outside };
      if (outside < first) found.unshift(item);
      else found.push(item);
    }
    return found;
  });
  $effect(() => {
    const node = block;
    if (!node) return;
    view.lists.set(node, { rows: () => rows, top: () => start, offsets: () => offsets });
    return () => { view.lists.delete(node); };
  });

  function focusIn(event: FocusEvent) {
    focused = historyFilePosition(event.target as HTMLElement);
  }
  function focusOut(event: FocusEvent) {
    if (!block?.contains(event.relatedTarget as Node | null)) focused = null;
  }
</script>

<div class="history-file-rows" bind:this={block} style:height={`${historyFileHeight(rows.length, step, offsets)}px`} onfocusin={focusIn} onfocusout={focusOut}>
  {#each visible as { value, index } (fileRenderKey(value.key, index))}
    <div class="row" data-history-file-key={value.key} data-history-file-index={index} data-last-history-file={index === rows.length - 1 ? "" : undefined}
      style:top={`${offset(index)}px`} style:height={`${historyFileHeight(index + 1, step, offsets) - offset(index)}px`}>
      {@render row(value)}
    </div>
  {/each}
</div>

<style>
  .history-file-rows { position: relative; }
  .row { position: absolute; inset-inline: 0; }
  .row > :global(*) { height: 100%; }
</style>
