<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";

  let { count }: { count: number } = $props();
</script>

<span aria-hidden="true">
  <LucideIcon name="sliders-horizontal" size={14} />{#if count}<b>{count}</b>{/if}
</span>

<style>
  span {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 4px;
    padding: 0 5px;
    pointer-events: none;
  }
  b { font-size: var(--text-small); font-variant-numeric: tabular-nums; }
</style>
