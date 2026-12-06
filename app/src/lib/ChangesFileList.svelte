<script lang="ts">
  import type { Snippet } from "svelte";
  import type { FileChange } from "./types";
  import type { ListKey } from "./changelists";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import FileTree from "./FileTree.svelte";
  import type { FileTreeFolder, FileTreeRow } from "./fileTree";
  import { historyFileKey, type HistoryFilesViewport } from "./historyFiles";

  let { files, group, view, row: fileRow, tree }: {
    files: FileChange[];
    group: ListKey | "conflicted";
    view: HistoryFilesViewport;
    row: Snippet<[FileChange]>;
    tree?: {
      rows: FileTreeRow<FileChange>[];
      onToggle: (key: string) => void;
      onOpen: (file: FileChange) => void;
      onSelect?: (folder: FileTreeFolder<FileChange>) => void;
      onMenu?: (event: MouseEvent, folder: FileTreeFolder<FileChange>) => void;
      controls?: Snippet<[FileTreeFolder<FileChange>]>;
    };
  } = $props();

  const historyRows = $derived(files.map((file) => ({ key: historyFileKey(group, file.path), file })));
</script>

{#if tree}
  <FileTree {...tree} {view} row={fileRow} />
{:else}
  <HistoryFileRows rows={historyRows} {view}>
    {#snippet row(entry)}{@render fileRow(entry.file)}{/snippet}
  </HistoryFileRows>
{/if}
