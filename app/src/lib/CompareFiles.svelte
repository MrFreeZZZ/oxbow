<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { tick, untrack, type Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { openMenuWithKey } from "./changesMenu";
  import { fileFilterActive, type FileFilterState } from "./fileFilter";
  import { activateFile, fileFocusDirection, plainEnter } from "./diffFileNavigation";
  import { fileTree, openFileAncestors } from "./fileTree";
  import { fileDeletionWidth, shortId } from "./format";
  import { historyFileKey, registerHistoryFiles, revealHistoryFile, type HistoryFilesViewport } from "./historyFiles";
  import { listView } from "./listView.svelte";
  import type { CompareFile, FileChange } from "./types";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import FileTree from "./FileTree.svelte";
  import HistoryFileRows from "./HistoryFileRows.svelte";

  let { id, files, source, counted, query, trigger = $bindable(), color, current, view, metadata, base, target,
    onFilter, onOpen, onCommit, onMenu, onParent }: {
    id: string; files: FileChange[]; source: FileChange[]; counted: boolean; query: FileFilterState; trigger?: Snippet; color: number;
    current: string | null; view: HistoryFilesViewport; metadata?: Map<string, CompareFile>;
    base: string; target: string;
    onFilter: (query: FileFilterState) => void; onOpen: (path: string, focus: boolean) => void;
    onCommit: (id: string) => void; onMenu: (event: MouseEvent, file: FileChange) => void;
    onParent: () => void;
  } = $props();

  let root = $state<HTMLDivElement>();
  const folders = new SvelteSet<string>();
  const filteredFolders = new SvelteSet<string>();
  const closed = $derived(fileFilterActive(query) ? filteredFolders : folders);
  const rows = $derived(files.map(file => ({ key: historyFileKey(id, file.path), file })));
  const tree = $derived(fileTree(files, id, closed));
  $effect(() => {
    query;
    filteredFolders.clear();
  });
  $effect(() => {
    const path = current;
    const set = closed;
    if (listView.tree && path) untrack(() => openFileAncestors(set, id, path));
  });

  function revealSelection() {
    if (current) revealHistoryFile(root, historyFileKey(id, current));
  }

  $effect(() => {
    listView.tree;
    void tick().then(revealSelection);
  });

  function toggle(key: string) {
    if (!closed.delete(key)) closed.add(key);
  }

  function keydown(event: KeyboardEvent, file: FileChange) {
    if (openMenuWithKey(event) || fileFocusDirection(event)) return;
    activateFile(event, () => onOpen(file.path, plainEnter(event)), true);
    if (!event.defaultPrevented && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === "ArrowLeft") {
      event.preventDefault();
      onParent();
    }
  }
</script>

{#snippet fileRow(file: FileChange)}
  {const meta = $derived(metadata?.get(file.path))}
  <FileListRow fileKey={historyFileKey(id, file.path)} target={file} change={file} counts={counted}
    selected={current === file.path}
    onclick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpen(file.path, false); }}
    oncontextmenu={(e) => onMenu(e, file)} onkeydown={(e) => keydown(e, file)}>
    {#snippet actions()}
      {#if meta?.last}
        {const sha = $derived(meta.last)}
        <button class="sha mono" aria-label="Open commit {shortId(sha)}"
          data-tooltip={`Latest change on ${meta.onlyBase ? base : target} · ${shortId(sha)}`}
          onclick={() => onCommit(sha)}>{meta.onlyBase ? "Only " + base : shortId(sha)}</button>
      {/if}
    {/snippet}
  </FileListRow>
{/snippet}

<div bind:this={root} {@attach fromAction(registerHistoryFiles, () => view)} style:--file-deletion-width={fileDeletionWidth(files)}>
  <FileList variant="compare" sharedMode externalTrigger bind:trigger total={source.length} {source} noMatches={!files.length}
    partial={counted ? undefined : "Binary counts may be incomplete."} filter={query} {onFilter} onFilterCleared={revealSelection} {color}>
    {#if !files.length}
      <div class="none" role="status">{fileFilterActive(query) ? "No matching files" : "No changed files"}</div>
    {:else if listView.tree}
      <FileTree rows={tree} {view} row={fileRow} onToggle={toggle} enterToggles />
    {:else}
      <HistoryFileRows {rows} {view}>
        {#snippet row(entry)}{@render fileRow(entry.file)}{/snippet}
      </HistoryFileRows>
    {/if}
  </FileList>
</div>

<style>
  .sha, .none { font-size: var(--text-caption); color: var(--text2); }
  .sha {
    max-width: 24%;
    flex-shrink: 0;
    border-radius: 4px;
    padding: 2px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .sha:hover { text-decoration: underline; color: var(--text); }
  .none { padding: 5px 6px; }
</style>
