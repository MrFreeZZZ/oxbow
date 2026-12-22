<script lang="ts">
  import { matchOffsets, matchParts, type Highlight } from "./consoleView";

  let { text, pattern, active = -1, marks = [], offset = 0 }: {
    text: string; pattern?: RegExp; active?: number; marks?: Highlight[]; offset?: number;
  } = $props();

  // Log previews show only the context of one hit. Details use the entry's bounded highlights.
  const offsets = $derived.by(() => {
    if (!pattern) return [];
    if (active >= 0) return matchOffsets(text, pattern);
    const first = new RegExp(pattern).exec(text);
    return first ? [first.index, first.index + first[0].length] : [];
  });
  const parts = $derived.by(() => {
    if (!pattern) return matchParts(text, marks, offset);
    const index = 2 * Math.max(0, active);
    const start = offsets[index], end = offsets[index + 1];
    if (start === undefined) return [];
    const from = Math.max(0, start - 12);
    return [
      { text: (from ? "…" : "") + text.slice(from, start) },
      { text: text.slice(start, end), current: active >= 0 },
      { text: text.slice(end, end + 100) },
    ];
  });
</script>

{#each parts as part}{#if part.current === undefined}{part.text}{:else}<mark class={{ current: part.current }}>{part.text}</mark>{/if}{/each}

<style>
  mark { color: inherit; background: var(--orange-soft); border-radius: var(--radius-xs); }
  mark.current { color: var(--term-git); background: color-mix(in srgb, var(--accent) 45%, transparent); }
</style>
