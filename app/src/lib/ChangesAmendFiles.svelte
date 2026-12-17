<script lang="ts">
  import Menu from "./Menu.svelte";
  import { diffFileMenu, openMenuWithKey } from "./changesMenu";
  import { useRepoScope } from "./repoScope";
  import type { FileChange } from "./types";
  import { SvelteSet } from "svelte/reactivity";
  import { changeBadge as badge } from "./changesList";
  import { activateFile, fileFocusDirection, fileFocusOrigin, focusFileRow } from "./diffFileNavigation";
  import { fileTree } from "./fileTree";
  import FileTree from "./FileTree.svelte";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import HistoryIcon from "./HistoryIcon.svelte";
  import { historyFileKey, type HistoryFilesViewport } from "./historyFiles";
  import PathName from "./PathName.svelte";
  import { listView } from "./listView.svelte";

  let { files, total, opened, expanded = true, onToggle, onOpen, onKeyDown, onKeyUp, view, strong = false }: {
    view?: HistoryFilesViewport; strong?: boolean;
    files: FileChange[]; total: number; opened: string | null;
    expanded?: boolean; onToggle?: () => void;
    onOpen: (path: string) => void; onKeyDown?: (event: KeyboardEvent) => void; onKeyUp?: (event: KeyboardEvent) => void;
  } = $props();
  const scope = useRepoScope();
  let menu = $state.raw<ReturnType<typeof diffFileMenu> | null>(null);
  $effect(() => { if (!scope.isActive()) menu = null; });
  const help = "Files of the commit Amend replaces: they stay in it, with the staged changes added";
  const tree = $derived(!onToggle && listView.tree);
  const closedFolders = new SvelteSet<string>();
  const treeRows = $derived(tree ? fileTree(files, "amend", closedFolders) : []);
  const historyRows = $derived(view ? files.map((file) => ({ key: historyFileKey("amend", file.path), file })) : []);

  function toggleFolder(key: string) {
    if (!closedFolders.delete(key)) closedFolders.add(key);
  }

  function onFileKey(event: KeyboardEvent, file: FileChange, index?: number) {
    if (openMenuWithKey(event)) return;
    if (onKeyDown) return onKeyDown(event);
    const by = fileFocusDirection(event);
    if (!by) return activateFile(event, () => onOpen(file.path));
    event.preventDefault();
    const from = fileFocusOrigin(event);
    const root = from?.closest<HTMLElement>(".amend-files");
    const next = index === undefined ? undefined : files[index + by];
    if (from && root && next) focusFileRow(root, historyFileKey("amend", next.path), from);
  }
</script>

<!-- Amend: the commit it replaces keeps its files, and the staged ones join them. -->
{#if onToggle}
  <button class="button mini text disclosure" type="button" aria-expanded={expanded} disabled={!total} title={help} onclick={onToggle}>
    <svg class="icon" class:shut={!expanded} viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" stroke="none" d="M4.5 5.75h7L8 10.25Z" /></svg>
    From last commit <span>{total.toLocaleString()}</span>
  </button>
{:else}
  <div class="from-last" class:history-heading={!!view} title={help}>
    <span class="grow">From last commit</span><span class="n">{total}</span>
  </div>
{/if}
{#if expanded}
  {#if onToggle && !files.length}<p class="no-match">No files from the last commit match the filter.</p>{/if}
  {#snippet fileRow(file: FileChange, index?: number)}
    {@const b = badge[file.status]}
    {@const open = opened === file.path}
    <div class="file diff-list-row diff-list-file" class:open>
      <button class="name diff-list-row-control" data-group="amend" data-path={file.path} data-file-focus={historyFileKey("amend", file.path)} onkeydown={(event) => onFileKey(event, file, index)} onkeyup={onKeyUp}
        oncontextmenu={event => (menu = diffFileMenu(scope, event, file.path, onOpen))}
        onclick={(event) => { event.currentTarget.focus({ preventScroll: true }); onOpen(file.path); }} aria-current={open ? "true" : undefined} title="{file.path} · its changes in the last commit">
        {#if view || tree}<HistoryIcon path={file.path} />{/if}
        <span class="diff-list-badge {b.tone}" title={b.title}>{b.text}</span>
        <PathName path={file.path} nameFirst={!!view} strong={!!view && strong} folders={!tree} />
      </button>
    </div>
  {/snippet}
  {#if tree}
    <FileTree rows={treeRows} {view} enterToggles={!!view} row={fileRow} onToggle={toggleFolder} />
  {:else if view}
    <HistoryFileRows rows={historyRows} {view}>
      {#snippet row(entry)}{@render fileRow(entry.file)}{/snippet}
    </HistoryFileRows>
  {:else}
    {#each files as file, index (file.path)}{@render fileRow(file, index)}{/each}
  {/if}
{/if}

{#if menu}
  <Menu x={menu.x} y={menu.y} label={menu.label} entries={menu.entries} onClose={() => (menu = null)} />
{/if}

<style>
  .from-last {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 24px;
    margin-top: 2px;
    padding: 0 var(--space-2) 0 22px;
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .n {
    font-weight: 400;
  }
  .from-last.history-heading {
    height: var(--history-file-row-height);
    margin-top: 0;
  }
  .disclosure {
    gap: 5px;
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
  .file {
    position: relative;
  }
  .name {
    flex-grow: 1;
    min-width: 0;
    height: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .name { cursor: var(--changes-row-cursor, default); }
</style>
