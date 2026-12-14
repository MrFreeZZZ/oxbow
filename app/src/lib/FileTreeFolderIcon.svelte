<script lang="ts">
  import HistoryIcon from "./HistoryIcon.svelte";
  import LucideIcon from "./LucideIcon.svelte";

  let { path, open }: { path: string; open: boolean } = $props();
</script>

<span class="chevron"><LucideIcon name={open ? "chevron-down" : "chevron-right"} size={14} /></span>
<HistoryIcon {path} folderOpen={open} />

<style>
  .chevron {
    display: flex;
    flex: none;
    width: var(--tree-twistie);
    height: var(--tree-twistie);
    color: var(--text2);
    margin-inline-start: calc(-1 * var(--tree-twistie));
  }
</style>
