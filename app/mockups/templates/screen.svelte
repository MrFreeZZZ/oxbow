<script>
  import Frame from "@preview/Frame.svelte";
  import { diffs } from "@preview/fixtures.js";
  import FileFilter from "@lib/FileFilter.svelte";
  import { compileFileFilter } from "@lib/fileFilter";
  import DiffView from "@lib/DiffView.svelte";

  let { state: mode } = $props();
  let filter = $state({ text: "" });
  const matches = $derived(compileFileFilter(filter));
  let whole = $state(false);
  const visible = $derived(diffs.filter(d => matches(d.file)));
</script>

<Frame title="Changes" state={mode}>
  <FileFilter {filter} onFilter={next => filter = next} />
  {#if visible.length}
    <DiffView diffs={visible} color={0} {whole} onToggleWhole={() => whole = !whole} foldable tools openable={false} />
  {:else}
    <p role="status">No matching files</p>
  {/if}
</Frame>
