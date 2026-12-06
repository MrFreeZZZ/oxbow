<script lang="ts" generics="Row extends HistoryFileRow">
  import type { Snippet } from "svelte";
  import { HISTORY_FILE_ROW, historyListTop, type HistoryFileRow, type HistoryFilesViewport } from "./historyFiles";

  let { rows, view, row }: { rows: readonly Row[]; view: HistoryFilesViewport; row: Snippet<[Row]> } = $props();
  let block = $state<HTMLDivElement>();
  let focused = $state<string | null>(null);
  const overscan = 8;

  const start = $derived.by(() => {
    // Sections above this one can resize on a fold, on a filter or while Git is reading.
    view.layout;
    view.top;
    rows.length;
    return block ? historyListTop(view, block) : 0;
  });
  const first = $derived(Math.min(rows.length, Math.max(0, Math.floor((view.top - start) / HISTORY_FILE_ROW) - overscan)));
  const last = $derived(Math.max(first, Math.min(rows.length, Math.ceil((view.top + view.height - start) / HISTORY_FILE_ROW) + overscan)));
  const visible = $derived.by(() => {
    const found = rows.slice(first, last).map((value, i) => ({ value, index: first + i }));
    const pinned = focused === null ? -1 : rows.findIndex(({ key }) => key === focused);
    if (pinned !== -1 && (pinned < first || pinned >= last)) {
      const item = { value: rows[pinned], index: pinned };
      if (pinned < first) found.unshift(item);
      else found.push(item);
    }
    return found;
  });
  $effect(() => {
    const node = block;
    if (!node) return;
    view.lists.set(node, () => rows);
    return () => { view.lists.delete(node); };
  });

  function focusIn(event: FocusEvent) {
    const target = event.target as HTMLElement;
    focused = target.closest<HTMLElement>("[data-history-file-key]")?.dataset.historyFileKey ?? null;
  }
  function focusOut(event: FocusEvent) {
    if (!block?.contains(event.relatedTarget as Node | null)) focused = null;
  }
</script>

<div class="history-file-rows" bind:this={block} style:height={`${rows.length * HISTORY_FILE_ROW}px`} onfocusin={focusIn} onfocusout={focusOut}>
  {#each visible as { value, index } (value.key)}
    <div class="row" data-history-file-key={value.key} data-last-history-file={index === rows.length - 1 ? "" : undefined}
      style:top={`${index * HISTORY_FILE_ROW}px`} style:height={`${HISTORY_FILE_ROW}px`}>
      {@render row(value)}
    </div>
  {/each}
</div>

<style>
  .history-file-rows { position: relative; }
  .row { position: absolute; inset-inline: 0; }
  .row > :global(*) { height: 100%; }
</style>
