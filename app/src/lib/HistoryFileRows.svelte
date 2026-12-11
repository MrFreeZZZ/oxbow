<script lang="ts" generics="Row extends HistoryFileRow">
  import type { Snippet } from "svelte";
  import { HISTORY_FILE_ROW, historyFileIndex, historyFilePosition, historyListTop, type HistoryFilePosition, type HistoryFileRow, type HistoryFilesViewport } from "./historyFiles";

  let { rows, view, row }: { rows: readonly Row[]; view: HistoryFilesViewport; row: Snippet<[Row]> } = $props();
  let block = $state<HTMLDivElement>();
  let focused = $state.raw<HistoryFilePosition | null>(null);
  let start = $state(0);
  const overscan = 8;
  const batchSize = 8;

  $effect(() => {
    // Measure after History has moved this list in response to a layout change.
    view.layout;
    if (view.scrollPadding === undefined) view.top;
    rows.length;
    start = block ? historyListTop(view, block) : 0;
  });
  const rowHeight = $derived(view.rowHeight ?? HISTORY_FILE_ROW);
  // Keep the mounted window stable through several consecutive row steps.
  const first = $derived(Math.min(rows.length, Math.max(0, Math.floor(((view.top - start) / rowHeight - overscan) / batchSize) * batchSize)));
  const last = $derived(Math.max(first, Math.min(rows.length, Math.ceil(((view.top + view.height - start) / rowHeight + overscan) / batchSize) * batchSize)));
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
    view.lists.set(node, { rows: () => rows, top: () => start });
    return () => { view.lists.delete(node); };
  });

  function focusIn(event: FocusEvent) {
    focused = historyFilePosition(event.target as HTMLElement);
  }
  function focusOut(event: FocusEvent) {
    if (!block?.contains(event.relatedTarget as Node | null)) focused = null;
  }
</script>

<div class="history-file-rows" bind:this={block} style:height={`${rows.length * rowHeight}px`} onfocusin={focusIn} onfocusout={focusOut}>
  {#each visible as { value, index } (value.key)}
    <div class="row" data-history-file-key={value.key} data-history-file-index={index} data-last-history-file={index === rows.length - 1 ? "" : undefined}
      style:top={`${index * rowHeight}px`} style:height={`${rowHeight}px`}>
      {@render row(value)}
    </div>
  {/each}
</div>

<style>
  .history-file-rows { position: relative; }
  .row { position: absolute; inset-inline: 0; }
  .row > :global(*) { height: 100%; }
</style>
