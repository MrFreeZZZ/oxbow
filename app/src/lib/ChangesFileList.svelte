<script lang="ts">
  import type { Snippet } from "svelte";
  import type { FileChange } from "./types";
  import type { ListKey } from "./changelists";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import FileTree from "./FileTree.svelte";
  import type { FileTreeFolder, FileTreeRow } from "./fileTree";
  import { historyFileKey, type HistoryFilesViewport } from "./historyFiles";

  let { files, group, view, limit, step, row: fileRow, onMore, tree }: {
    files: FileChange[];
    group: ListKey | "conflicted";
    view?: HistoryFilesViewport;
    limit: number;
    step: number;
    row: Snippet<[FileChange]>;
    onMore: () => void;
    tree?: {
      rows: FileTreeRow<FileChange>[];
      onToggle: (key: string) => void;
      onOpen: (file: FileChange) => void;
      onSelect?: (folder: FileTreeFolder<FileChange>) => void;
      onMenu?: (event: MouseEvent, folder: FileTreeFolder<FileChange>) => void;
      controls?: Snippet<[FileTreeFolder<FileChange>]>;
    };
  } = $props();

  const historyRows = $derived(view ? files.map((file) => ({ key: historyFileKey(group, file.path), file })) : []);
  const count = $derived(tree?.rows.length ?? files.length);
</script>

{#if tree}
  <FileTree {...tree} {view} {limit} row={fileRow} />
{:else if view}
  <HistoryFileRows rows={historyRows} {view}>
    {#snippet row(entry)}{@render fileRow(entry.file)}{/snippet}
  </HistoryFileRows>
{:else}
  {#each files.slice(0, limit) as file (file.path)}{@render fileRow(file)}{/each}
{/if}
{#if !view && count > limit}
  {@const more = Math.min(count - limit, step)}
  <button class="more-rows" onclick={onMore}>Show {more.toLocaleString()} more {tree ? "rows" : more === 1 ? "file" : "files"}</button>
{/if}

<style>
  .more-rows {
    display: block;
    width: 100%;
    height: 26px;
    border-radius: var(--radius-s);
    color: var(--text2);
    font-size: var(--text-small);
    text-align: center;
  }
  .more-rows:hover {
    background: var(--field);
  }
</style>
