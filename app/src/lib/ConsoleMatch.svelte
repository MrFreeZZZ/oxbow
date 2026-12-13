<script lang="ts">
  import { matchParts, type Highlight } from "./consoleView";

  let { text, pattern, active = -1, marks = [], offset = 0 }: {
    text: string; pattern?: RegExp; active?: number; marks?: Highlight[]; offset?: number;
  } = $props();

  // Log previews show only the context of one hit. Details use the entry's bounded highlights.
  const parts = $derived.by(() => {
    if (!pattern) return matchParts(text, marks, offset);
    let index = 0;
    for (const match of text.matchAll(pattern)) {
      if (index++ < active) continue;
      const from = Math.max(0, match.index - 12);
      const end = match.index + match[0].length;
      return [
        { text: (from ? "…" : "") + text.slice(from, match.index) },
        { text: match[0], current: active >= 0 },
        { text: text.slice(end, end + 100) },
      ];
    }
    return [];
  });
</script>

{#each parts as part}{#if part.current === undefined}{part.text}{:else}<mark class:current={part.current}>{part.text}</mark>{/if}{/each}

<style>
  mark { color: inherit; background: var(--orange-soft); border-radius: var(--radius-xs); }
  mark.current { color: var(--term-git); background: color-mix(in srgb, var(--accent) 45%, transparent); }
</style>
