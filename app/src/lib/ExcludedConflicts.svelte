<script lang="ts">
  import { SvelteSet } from "svelte/reactivity";
  import { compileFileFilter, type FileFilterState } from "./fileFilter";
  import { fileTree } from "./fileTree";
  import { listView } from "./listView.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import FileTree from "./FileTree.svelte";

  let { paths }: { paths: string[] } = $props();
  let open = $state(false);
  let filter = $state<FileFilterState>({ text: "" });
  const closed = new SvelteSet<string>();
  const files = $derived(paths.map(path => ({ path, status: "conflicted" })));
  const visible = $derived(files.filter(compileFileFilter(filter)));
</script>

<div class="excluded">
  <button class="warning" aria-expanded={open} onclick={() => open = !open}>
    <LucideIcon name="triangle-alert" size={14} color="var(--orange)" />
    {paths.length} conflicted {paths.length === 1 ? "file" : "files"} excluded
    <LucideIcon name={open ? "chevron-down" : "chevron-right"} size={13} />
  </button>
  {#if open}
    {#snippet row(file: { path: string })}
      <FileListRow fileKey={file.path} target={file} disabled />
    {/snippet}
    <div class="scroll">
      <FileList variant="compare" total={paths.length} source={files} {filter} onFilter={v => filter = v} noMatches={!visible.length}>
        {#if !visible.length}
          <div role="status">No matching files</div>
        {:else if listView.tree}
          <FileTree rows={fileTree(visible, "excluded", closed)} {row}
            onToggle={key => { if (!closed.delete(key)) closed.add(key); }} />
        {:else}
          {#each visible as file (file.path)}{@render row(file)}{/each}
        {/if}
      </FileList>
    </div>
  {/if}
</div>

<style>
  .excluded { border-bottom: 1px solid var(--sep); }
  .warning { display: flex; align-items: center; gap: 6px; padding: 7px 12px; font-size: var(--text-small); }
  .warning:hover { background: var(--side-sel); }
  .scroll { max-height: 25vh; overflow-y: auto; }
</style>
