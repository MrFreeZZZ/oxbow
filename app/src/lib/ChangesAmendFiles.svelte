<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import Menu from "./Menu.svelte";
  import ChangesFileList from "./ChangesFileList.svelte";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import { diffFileMenu, openMenuWithKey } from "./changesMenu";
  import { useRepoScope } from "./repoScope";
  import type { FileChange } from "./types";
  import { activateFile, moveHistoryFileFocus } from "./diffFileNavigation";
  import { fileTree, openFileAncestors } from "./fileTree";
  import { fileFilterActive, type FileFilterState } from "./fileFilter";
  import { historyFileKey, registerHistoryFiles, revealHistoryFile, type HistoryFilesViewport } from "./historyFiles";
  import { listView } from "./listView.svelte";

  let { files, source, total, opened, expanded = true, onToggle, onOpen, onKeyDown, onKeyUp, view,
    filter, onFilter, outerMatch, color, strong = false }: {
    view: HistoryFilesViewport; strong?: boolean;
    files: FileChange[]; source?: FileChange[]; total: number; opened: string | null;
    filter: FileFilterState; onFilter?: (state: FileFilterState) => void;
    outerMatch?: (file: FileChange) => boolean; color?: number;
    expanded?: boolean; onToggle?: () => void;
    onOpen: (path: string) => void; onKeyDown?: (event: KeyboardEvent) => void; onKeyUp?: (event: KeyboardEvent) => void;
  } = $props();
  const scope = useRepoScope();
  let menu = $state.raw<ReturnType<typeof diffFileMenu> | null>(null);
  $effect(() => { if (!scope.isActive()) menu = null; });
  const help = "Files of the commit Amend replaces: they stay in it, with the staged changes added";
  let root = $state<HTMLDivElement>();
  const closedFolders = new SvelteSet<string>();
  const filteredFolders = new SvelteSet<string>();
  const folders = $derived(outerMatch || fileFilterActive(filter) ? filteredFolders : closedFolders);
  const rows = $derived(listView.tree && expanded ? fileTree(files, "amend", folders) : undefined);

  function toggleFolder(key: string) {
    if (!folders.delete(key)) folders.add(key);
  }

  $effect(() => {
    filter;
    outerMatch;
    filteredFolders.clear();
  });
  $effect(() => {
    filter;
    outerMatch;
    listView.tree;
    if (!expanded) return;
    untrack(() => {
      const path = opened;
      if (!path || !files.some(file => file.path === path)) return;
      if (listView.tree) openFileAncestors(folders, "amend", path);
      void tick().then(() => {
        if (expanded && opened === path) revealHistoryFile(root, historyFileKey("amend", path));
      });
    });
  });

  function onFileKey(event: KeyboardEvent, file: FileChange) {
    if (onKeyDown) return onKeyDown(event);
    if (!openMenuWithKey(event)) activateFile(event, () => onOpen(file.path), true);
  }
</script>

{#snippet entries()}
  {#if !files.length && total}<p class="no-match">No files from the last commit match the filter.</p>{/if}
  <ChangesFileList {files} group="amend" {view} tree={rows ? { rows, onToggle: toggleFolder } : undefined}>
    {#snippet row(file)}
      <FileListRow fileKey={historyFileKey("amend", file.path)} selected={opened === file.path} target={file}
        change={file} counts={false} {strong} class="name" data-group="amend" data-path={file.path}
        onkeydown={(event) => onFileKey(event, file)} onkeyup={onKeyUp}
        oncontextmenu={event => (menu = diffFileMenu(scope, event, file.path, onOpen))}
        onclick={(event) => { event.currentTarget.focus({ preventScroll: true }); onOpen(file.path); }} />
    {/snippet}
  </ChangesFileList>
{/snippet}

<!-- The wide review shares its scroll container with the diff. The Staged group uses History's navigation. -->
<!-- svelte-ignore a11y_no_static_element_interactions (delegates navigation from row buttons) -->
<div bind:this={root} {@attach fromAction(registerHistoryFiles, () => view)} onkeydown={onToggle ? (event) => moveHistoryFileFocus(event, view) : undefined}>
  {#if onToggle && onFilter}
    <FileList variant="amend" {source} partial="Binary counts may be incomplete." noMatches={!files.length} {total} {filter} {onFilter} {color} collapsed={!expanded}>
      {#snippet header(controls)}
        <div class="heading">
          <button class="button mini text disclosure" type="button" aria-expanded={expanded} disabled={!total} data-tooltip={help} onclick={onToggle}>
            <svg class={["icon", { shut: !expanded }]} viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" stroke="none" d="M4.5 5.75h7L8 10.25Z" /></svg>
            From last commit <span>{outerMatch || fileFilterActive(filter) ? files.length + " of " : ""}{total.toLocaleString()}</span>
          </button>
          {@render controls()}
        </div>
      {/snippet}
      {@render entries()}
    </FileList>
  {:else}
    <div class="from-last" data-tooltip={help}>
      <span class="grow">From last commit</span><span>{total}</span>
    </div>
    {@render entries()}
  {/if}
</div>

{#if menu}
  <Menu x={menu.x} y={menu.y} label={menu.label} entries={menu.entries} onClose={() => (menu = null)} />
{/if}

<style>
  .from-last, .heading {
    display: flex;
    align-items: center;
    gap: var(--fl-gap);
    height: var(--history-file-row-height);
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .from-last {
    padding: 0 var(--fl-right-inset) 0 22px;
  }
  .disclosure {
    gap: 5px;
    margin-right: auto;
    margin-left: -4px;
    padding-left: 4px;
    font-size: var(--text-caption);
  }
  .disclosure .icon {
    width: 14px;
    height: 14px;
  }
  .disclosure .shut {
    transform: rotate(-90deg);
  }
  .disclosure span, .no-match {
    color: var(--text2);
  }
  .no-match {
    margin: var(--space-1) 0;
    font-size: var(--text-caption);
  }
  .grow {
    flex-grow: 1;
    min-width: 0;
  }
</style>
