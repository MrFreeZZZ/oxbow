<script lang="ts">
  let { ahead, behind }: { ahead: number; behind: number } = $props();
</script>

{#if ahead || behind}
  <span class="branch-counts mono" aria-hidden="true">
    {#if ahead}<span>↑{ahead}</span>{/if}
    {#if behind}<span>↓{behind}</span>{/if}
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
