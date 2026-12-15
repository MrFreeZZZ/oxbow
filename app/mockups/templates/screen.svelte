<script>
  import Frame from "@preview/Frame.svelte";
  import { diffs } from "@preview/fixtures.js";
  import FileFilter from "@lib/FileFilter.svelte";
  import DiffView from "@lib/DiffView.svelte";

  let { state: mode } = $props();
  let query = $state("");
  let whole = $state(false);
  const visible = $derived(diffs.filter(d => d.file.path.toLowerCase().includes(query.toLowerCase())));
</script>

<Frame title="Changes" state={mode}>
  <FileFilter bind:value={query} />
  {#if visible.length}
    <DiffView diffs={visible} color={0} {whole} onToggleWhole={() => whole = !whole} foldable tools openable={false} />
  {:else}
    <p role="status">No matching files</p>
  {/if}
</Frame>
