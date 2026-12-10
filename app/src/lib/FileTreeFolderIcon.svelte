<script lang="ts">
  import HistoryIcon from "./HistoryIcon.svelte";

  let { path, open }: { path: string; open: boolean } = $props();
</script>

<svg class="icon chevron" class:closed={!open} viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6 8 9.5 11.5 6" /></svg>
<HistoryIcon {path} folderOpen={open} />

<style>
  .chevron {
    flex: none;
    width: var(--tree-twistie);
    height: var(--tree-twistie);
    color: var(--text2);
    margin-inline-start: calc(-1 * var(--tree-twistie));
  }
  .chevron.closed { transform: rotate(-90deg); }
</style>
