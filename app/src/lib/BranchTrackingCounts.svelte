<script lang="ts">
  let { ahead, behind, label, arrowAfterCount = false }: {
    ahead: number; behind: number; label?: string; arrowAfterCount?: boolean;
  } = $props();
</script>

{#if ahead || behind}
  <span class="branch-counts mono" role={label ? "img" : undefined} aria-label={label} aria-hidden={!label}>
    {#if ahead}<span>{arrowAfterCount ? `${ahead}↑` : `↑${ahead}`}</span>{/if}
    {#if behind}<span>{arrowAfterCount ? `${behind}↓` : `↓${behind}`}</span>{/if}
  </span>
{/if}

<style>
  .branch-counts {
    display: inline-flex;
    flex-shrink: 0;
    gap: 5px;
    white-space: nowrap;
    color: var(--text2);
    font-size: var(--text-caption);
  }
</style>
