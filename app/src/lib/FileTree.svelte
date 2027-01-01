<script lang="ts" generics="T extends { path: string }">
  import { fromAction } from "svelte/attachments";
  import type { Snippet } from "svelte";
  import Menu, { type MenuEntry } from "./Menu.svelte";
  import { useRepoScope } from "./repoScope";
  import { folderEntries, openMenuWithKey } from "./changesMenu";
  import { fileFocusDirection, fileFocusOrigin, focusFileRow, plainEnter } from "./diffFileNavigation";
  import { fileRowHeight } from "./fileListSettings";
  import type { FileTreeFolder, FileTreeRow } from "./fileTree";
  import FileTreeFolderIcon from "./FileTreeFolderIcon.svelte";
  import TreeRow from "./FileTreeRow.svelte";
  import { fileRenderKey, historyFileIndex, historyFilePosition, registerHistoryFiles, type HistoryFilesViewport } from "./historyFiles";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import { pressed } from "./shortcuts";

  let { rows, view, row, controls, folderName, unit = "changed file", onToggle, onSelect, onMenu, enterToggles = false, matches = false }: {
    rows: FileTreeRow<T>[]; view?: HistoryFilesViewport;
    row: Snippet<[T]>;
    controls?: Snippet<[FileTreeFolder<T>]>;
    folderName?: Snippet<[FileTreeFolder<T>]>;
    unit?: string;
    onToggle: (key: string) => void;
    onSelect?: (folder: FileTreeFolder<T>) => void;
    onMenu?: (event: MouseEvent, folder: FileTreeFolder<T>) => void;
    enterToggles?: boolean;
    matches?: boolean;
  } = $props();
  let root = $state<HTMLDivElement>();

  const scope = useRepoScope();
  let menu = $state.raw<{ x: number; y: number; label: string; entries: MenuEntry[] } | null>(null);
  $effect(() => { if (!scope.isActive()) menu = null; });

  function matchHeight(entry: FileTreeRow<T>) {
    return fileRowHeight(entry.kind === "folder" ? "file" : "match");
  }

  function folderLabel(entry: FileTreeFolder<T>) {
    const count = entry.files.length;
    const label = matches ? (count === 1 ? "match" : "matches") : (count === 1 ? unit : unit + "s");
    return `${entry.name}, ${count} ${label}`;
  }

  function folderMenu(event: MouseEvent, folder: FileTreeFolder<T>) {
    if (onMenu) return onMenu(event, folder);
    event.preventDefault();
    const entries: MenuEntry[] = [{ kind: "header", label: folder.path }, ...folderEntries(scope, folder.path, folder.open, () => onToggle(folder.key))];
    menu = { x: event.clientX, y: event.clientY, label: `${folder.path} menu`, entries };
  }

  function onKey(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (fileFocusDirection(event) || pressed("openFileDiff", event) || pressed("tickFile", event)) return;
    const from = fileFocusOrigin(event);
    if (!from || !root) return;
    const position = historyFilePosition(from);
    const index = position ? historyFileIndex(rows, position) : rows.findIndex((entry) => entry.key === from.dataset.fileFocus);
    if (index < 0) return;
    const entry = rows[index];
    if (entry.kind === "folder" && (event.key === "ArrowLeft" && entry.open || event.key === "ArrowRight" && !entry.open)) {
      event.preventDefault();
      event.stopPropagation();
      onToggle(entry.key);
      return;
    }

    const next = event.key === "ArrowLeft" ? rows.find((candidate) => candidate.key === entry.parent)
      : rows[index + 1]?.parent === entry.key ? rows[index + 1] : undefined;
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    focusFileRow(root, next.key, from);
  }

  function folderKey(event: KeyboardEvent, folder: FileTreeFolder<T>) {
    if (openMenuWithKey(event)) return;
    if (onSelect && pressed("tickFile", event)) {
      event.preventDefault();
      if (!event.repeat) onSelect(folder);
    } else if (pressed("openFileDiff", event) || enterToggles && plainEnter(event) && !fileFocusDirection(event)) {
      event.preventDefault();
      if (!event.repeat) onToggle(folder.key);
    } else if (event.key === " " && !fileFocusDirection(event)) {
      event.preventDefault();
    }
  }
</script>

{#snippet treeRow(entry: FileTreeRow<T>)}
  <TreeRow depth={entry.depth} fileKey={entry.key} folderOpen={entry.kind === "folder" ? entry.open : undefined}>
    {#if entry.kind === "file"}
      {@render row(entry.file)}
    {:else}
      <div class={["folder-row diff-list-row diff-list-file", { checkable: !!onSelect }]}>
        {@render controls?.(entry)}
        <button type="button" class="folder-name tree-folder-label diff-list-row-control"
          data-file-focus={entry.key}
          aria-expanded={entry.open} aria-label={folderLabel(entry)} data-tooltip={entry.path}
          onclick={(event) => { event.currentTarget.focus({ preventScroll: true }); onToggle(entry.key); }}
          onkeydown={(event) => folderKey(event, entry)}
          oncontextmenu={(event) => folderMenu(event, entry)}
        >
          <FileTreeFolderIcon path={entry.path} open={entry.open} />
          <span>{#if folderName}{@render folderName(entry)}{:else}{entry.name}{/if}</span>
          <i class="folder-dot" aria-hidden="true"></i>
        </button>
      </div>
    {/if}
  </TreeRow>
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (delegates arrow keys from focused row buttons) -->
<div class="file-tree" role="group" aria-label="File tree" bind:this={root} {@attach fromAction(registerHistoryFiles, () => view)} onkeydowncapture={onKey}>
  {#if view}
    <HistoryFileRows {rows} {view} row={treeRow} heightOf={matches ? matchHeight : undefined} />
  {:else}
    {#each rows as entry, index (fileRenderKey(entry.key, index))}{@render treeRow(entry)}{/each}
  {/if}
</div>

{#if menu}
  <Menu {...menu} onClose={() => (menu = null)} />
{/if}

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
