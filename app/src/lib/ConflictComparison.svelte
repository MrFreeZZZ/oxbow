<script lang="ts">
  import { tick } from "svelte";
  import DiffView from "./DiffView.svelte";
  import { analysisDiff, comparisonRows, type LineRange } from "./conflictAnalysis";
  import type { Hunk } from "./types";

  let { hunks, path, before = null, after = null, focus, lineMarker, empty = "No changes in this range." }: {
    hunks: Hunk[];
    path: string;
    before?: LineRange | null;
    after?: LineRange | null;
    focus?: { first: number; last: number } | null;
    lineMarker?: (line: number) => { color: string; title: string; origin: string } | undefined;
    empty?: string;
  } = $props();

  let pane: HTMLDivElement;
  const diffs = $derived([analysisDiff(path, hunks)]);
  const comparison = $derived(focus ?? (hunks.length && (before || after) ? comparisonRows(hunks[0], before, after) : null));

  // DiffView mounts the target even when it is outside the virtual viewport.
  // Wrapping and syntax decorations can refine the heights of nearby rows.
  $effect(() => {
    if (!comparison) return;
    const reviewing = focus !== undefined;
    let frame = 0;
    let live = true;
    let remaining = 5;
    let previous: number | undefined;
    function center() {
      if (!live || !pane || (previous !== undefined && Math.abs(pane.scrollTop - previous) > 1)) return;
      const selected = pane.querySelectorAll(".compared");
      if (selected.length) {
        const first = selected[0].getBoundingClientRect().top;
        const height = selected[selected.length - 1].getBoundingClientRect().bottom - first;
        const padding = Math.max(20, (pane.clientHeight - height) / 2);
        const offset = first - pane.getBoundingClientRect().top;
        if (!reviewing || offset < 0 || offset + height > pane.clientHeight)
          pane.scrollTop += offset - padding;
        previous = pane.scrollTop;
      }
      if (--remaining > 0) frame = requestAnimationFrame(center);
    }
    void tick().then(center);
    return () => { live = false; cancelAnimationFrame(frame); };
  });
</script>

<div class={["comparison", { reviewing: focus !== undefined }]} bind:this={pane}>
  {#if hunks.length}
    <DiffView {lineMarker} {diffs} {comparison} color={0} whole onToggleWhole={() => {}} history={false}
      tools={false} openable={false} alignReplacements lineBudget={Infinity} />
  {:else}
    <p>{empty}</p>
  {/if}
</div>

<style>
  .comparison {
    overflow: auto;
    min-height: 0;
    flex: 1;
    background: var(--text-diff-surface);
    overscroll-behavior: contain;
  }
  .comparison :global(.file) { margin: 0; padding: 0; border: none; border-radius: 0; }
  .comparison :global(.compared) { position: relative; }
  .comparison :global(.compared::after) {
    content: "";
    position: absolute;
    inset: 0;
    pointer-events: none;
    border-inline: 3px solid var(--orange);
  }
  .reviewing { padding: 2px 9px 24px; }
  .reviewing :global(.compared::after) { border-inline-width: 2px; }
  p { text-align: center; margin: 20px; }
</style>
