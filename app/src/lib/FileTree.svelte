<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import { openMenuWithKey } from "./changesMenu";
  import type { FileTreeFolder, FileTreeRow } from "./fileTree";
  import { registerHistoryFiles, revealHistoryFile, type HistoryFilesViewport } from "./historyFiles";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import HistoryIcon from "./HistoryIcon.svelte";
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
  {@const branch = entry.kind === "folder" && entry.open}
  <div class="tree-row" class:leaf={entry.kind === "file"} data-file-tree-key={entry.key} style:--tree-depth={entry.depth}>
    {#if entry.kind === "file"}
      {@render row(entry.file)}
    {:else}
      <div class="folder-row diff-list-row diff-list-file">
        {@render controls?.(entry)}
        <button type="button" class="folder-name diff-list-row-control"
          aria-expanded={entry.open} aria-label={`${entry.name}, ${entry.files.length} changed ${entry.files.length === 1 ? "file" : "files"}`} title={entry.path}
          onclick={(event) => { event.currentTarget.focus({ preventScroll: true }); onToggle(entry.key); }}
          onkeydown={(event) => folderKey(event, entry)}
          oncontextmenu={onMenu && ((event) => onMenu?.(event, entry))}
        >
          <svg class="icon chevron" class:closed={!entry.open} viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6 8 9.5 11.5 6" /></svg>
          <HistoryIcon path={entry.path} folderOpen={entry.open} />
          <span>{entry.name}</span>
          <i class="folder-dot" aria-hidden="true"></i>
        </button>
      </div>
    {/if}
    <span class="guides" class:branch aria-hidden="true">
      {#each Array(entry.depth + Number(branch)) as _, depth (depth)}
        <span class="guide" style:--tree-depth={depth}></span>
      {/each}
    </span>
  </div>
{/snippet}

<div class="file-tree" role="group" aria-label="File tree" bind:this={root} use:registerHistoryFiles={view} onkeydowncapture={onKey}>
  {#if view}
    <HistoryFileRows rows={visible} {view} row={treeRow} />
  {:else}
    {#each visible as entry (entry.key)}{@render treeRow(entry)}{/each}
  {/if}
</div>

<style>
  .file-tree { --tree-indent: 8px; --tree-twistie: 14px; }
  .tree-row { position: relative; }
  .tree-row, .guide {
    --tree-pad: min(calc(var(--tree-depth) * var(--tree-indent) + var(--tree-twistie) + var(--tree-file-inset, 0px)), 40%);
  }
  .tree-row.leaf { --tree-file-inset: 5px; }
  :global(.history-file-list) .tree-row.leaf > :global(.diff-list-file),
  :global(.history-file-list) .tree-row.leaf :global(.diff-list-file > button.name) {
    column-gap: 7px;
  }
  :global(.history-file-list) .tree-row, :global(.history-file-list) .tree-row > :global(.diff-list-file) {
    height: var(--history-file-row-height);
  }
  .folder-row { position: relative; }
  .folder-name {
    display: flex;
    align-items: center;
    gap: 5px;
    text-align: left;
    width: 100%;
    height: 100%;
    min-width: 0;
  }
  .folder-name span { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .chevron {
    flex: none;
    width: var(--tree-twistie);
    height: var(--tree-twistie);
    color: var(--text2);
    margin-inline-start: calc(-1 * var(--tree-twistie));
  }
  .chevron.closed { transform: rotate(-90deg); }
  .folder-dot {
    flex-shrink: 0;
    margin-inline: auto 5px;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--text2);
    opacity: 0.5;
  }
  .guides {
    position: absolute;
    inset: 0;
    opacity: 0;
    pointer-events: none;
    transition: opacity 100ms linear;
  }
  .guide {
    --tree-file-inset: 0px;
    position: absolute;
    inset-block: 0;
    inset-inline-start: calc(var(--history-file-indent, 22px) + var(--tree-pad) - (var(--tree-twistie) + 1px) / 2);
    width: 1px;
    background: var(--sep);
  }
  .guides.branch > .guide:last-child { inset-block-start: calc(50% + 4px); }
  .file-tree:is(:hover, :focus-within) .guides { opacity: 1; }
  @media (prefers-reduced-motion: reduce) { .guides { transition: none; } }
</style>
