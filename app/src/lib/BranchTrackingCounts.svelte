<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";

  let { ahead, behind, label, separated = false }: {
    ahead: number; behind: number; label?: string; separated?: boolean;
  } = $props();

  const description = $derived(label ?? [ahead && `${ahead} ahead`, behind && `${behind} behind`].filter(Boolean).join(", "));
</script>

{#if ahead || behind}
  <span class="branch-counts mono" role="img" aria-label={description}>
    {#if ahead}<span>{ahead}<LucideIcon name="arrow-up" size={12} /></span>{/if}
    {#if separated && ahead && behind}·{/if}
    {#if behind}<span>{behind}<LucideIcon name="arrow-down" size={12} /></span>{/if}
  </span>
{/if}

<style>
  .branch-counts > span { display: inline-flex; align-items: center; gap: 1px; }
  .branch-counts {
    align-items: center;
    vertical-align: middle;
    display: inline-flex;
    flex-shrink: 0;
    gap: 5px;
    white-space: nowrap;
    color: var(--text2);
    font-size: var(--text-caption);
  }
</style>
