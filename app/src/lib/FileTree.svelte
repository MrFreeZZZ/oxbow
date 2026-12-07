<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import { openMenuWithKey } from "./changesMenu";
  import type { FileTreeFolder, FileTreeRow } from "./fileTree";
  import FileTreeFolderIcon from "./FileTreeFolderIcon.svelte";
  import TreeRow from "./FileTreeRow.svelte";
  import { registerHistoryFiles, revealHistoryFile, type HistoryFilesViewport } from "./historyFiles";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import { keyFocus } from "./tabs";
  import type { FileChange } from "./types";

  let { rows, view, limit = Infinity, row, controls, onToggle, onOpen, onSelect, onMenu }: {
    rows: FileTreeRow<FileChange>[]; view?: HistoryFilesViewport; limit?: number;
    row: Snippet<[FileChange]>;
    controls?: Snippet<[FileTreeFolder<FileChange>]>;
    onToggle: (key: string) => void; onOpen: (file: FileChange) => void;
    onSelect?: (folder: FileTreeFolder<FileChange>) => void;
    onMenu?: (event: MouseEvent, folder: FileTreeFolder<FileChange>) => void;
  } = $props();
  let root = $state<HTMLDivElement>();
  const visible = $derived(view ? rows : rows.slice(0, limit));

  async function onKey(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
    const key = (event.target as HTMLElement).closest<HTMLElement>("[data-file-tree-key]")?.dataset.fileTreeKey;
    const index = visible.findIndex((entry) => entry.key === key);
    if (index < 0) return;
    const entry = visible[index];
    if (entry.kind === "folder" && (event.key === "ArrowLeft" && entry.open || event.key === "ArrowRight" && !entry.open)) {
      event.preventDefault();
      event.stopPropagation();
      onToggle(entry.key);
      return;
    }

    const next = event.key === "ArrowLeft" ? visible.find((candidate) => candidate.key === entry.parent)
      : event.key === "ArrowRight" ? (visible[index + 1]?.parent === entry.key ? visible[index + 1] : undefined)
      : visible[index + (event.key === "ArrowDown" ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    if (next.kind === "file") onOpen(next.file);
    revealHistoryFile(root, next.key);
    await tick();
    const target = root?.querySelector<HTMLElement>(
      `[data-file-tree-key="${CSS.escape(next.key)}"] :is(button.folder-name, button.diff-list-file, button.name)`,
    );
    if (target) keyFocus(target);
  }

  function folderKey(event: KeyboardEvent, folder: FileTreeFolder<FileChange>) {
    if (onMenu && openMenuWithKey(event)) return;
    if (event.key === " " && onSelect) {
      event.preventDefault();
      onSelect(folder);
    }
  }
</script>

{#snippet treeRow(entry: FileTreeRow<FileChange>)}
  <TreeRow depth={entry.depth} fileKey={entry.key} folderOpen={entry.kind === "folder" ? entry.open : undefined}>
    {#if entry.kind === "file"}
      {@render row(entry.file)}
    {:else}
      <div class="folder-row diff-list-row diff-list-file">
        {@render controls?.(entry)}
        <button type="button" class="folder-name tree-folder-label diff-list-row-control"
          aria-expanded={entry.open} aria-label={`${entry.name}, ${entry.files.length} changed ${entry.files.length === 1 ? "file" : "files"}`} title={entry.path}
          onclick={(event) => { event.currentTarget.focus({ preventScroll: true }); onToggle(entry.key); }}
          onkeydown={(event) => folderKey(event, entry)}
          oncontextmenu={onMenu && ((event) => onMenu?.(event, entry))}
        >
          <FileTreeFolderIcon path={entry.path} open={entry.open} />
          <span>{entry.name}</span>
          <i class="folder-dot" aria-hidden="true"></i>
        </button>
      </div>
    {/if}
  </TreeRow>
{/snippet}

<div class="file-tree" role="group" aria-label="File tree" bind:this={root} use:registerHistoryFiles={view} onkeydowncapture={onKey}>
  {#if view}
    <HistoryFileRows rows={visible} {view} row={treeRow} />
  {:else}
    {#each visible as entry (entry.key)}{@render treeRow(entry)}{/each}
  {/if}
</div>

<style>
  .folder-row { position: relative; }
  .folder-name {
    display: flex;
    align-items: center;
    text-align: left;
    width: 100%;
    height: 100%;
    min-width: 0;
  }
  .folder-name span { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .folder-dot {
    flex-shrink: 0;
    margin-inline: auto 5px;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--text2);
    opacity: 0.5;
  }
</style>
