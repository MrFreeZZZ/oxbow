<script lang="ts">
  import { untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { changeBadge } from "./changesList";
  import { openMenuWithKey } from "./changesMenu";
  import { showCompareFilter } from "./compareView";
  import { activateFile, fileFocusDirection, plainEnter } from "./diffFileNavigation";
  import { fileTree } from "./fileTree";
  import { fileDeletionWidth, shortId } from "./format";
  import { historyFileKey, type HistoryFilesViewport } from "./historyFiles";
  import { listView } from "./listView.svelte";
  import type { CompareFile, FileChange } from "./types";
  import FileBadge from "./FileBadge.svelte";
  import FileFilter from "./FileFilter.svelte";
  import FileTree from "./FileTree.svelte";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import HistoryIcon from "./HistoryIcon.svelte";
  import PathName from "./PathName.svelte";

  let { id, files, total, counted, query, color, current, view, metadata, base, target,
    onFilter, onOpen, onCommit, onMenu, onParent }: {
    id: string; files: FileChange[]; total: number; counted: boolean; query: string; color: number;
    current: string | null; view: HistoryFilesViewport; metadata?: Map<string, CompareFile>;
    base: string; target: string;
    onFilter: (query: string) => void; onOpen: (path: string, focus: boolean) => void;
    onCommit: (id: string) => void; onMenu: (event: MouseEvent, file: FileChange) => void;
    onParent: () => void;
  } = $props();

  const closed = new SvelteSet<string>();
  const rows = $derived(files.map(file => ({ key: historyFileKey(id, file.path), file })));
  const tree = $derived(fileTree(files, id, closed));
  // Stepping to a file reveals its folders without reopening unrelated branches.
  $effect(() => {
    const path = current;
    if (!path || !listView.tree) return;
    untrack(() => {
      for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1)) {
        closed.delete(JSON.stringify([id, "folder", path.slice(0, slash)]));
      }
    });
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

  function filter(value: string) {
    closed.clear();
    onFilter(value);
  }
</script>

{#snippet fileRow(file: FileChange)}
  {@const badge = changeBadge[file.status]}
  {@const meta = metadata?.get(file.path)}
  {@const title = file.oldPath ? file.oldPath + " → " + file.path : file.path}
  {@const selected = current === file.path}
  <div class="line diff-list-row diff-list-file" data-file-row class:open={selected}>
    <button class="name diff-list-row-control" data-file-focus={historyFileKey(id, file.path)}
      aria-current={selected ? "true" : undefined} {title}
      onclick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpen(file.path, false); }}
      oncontextmenu={(e) => onMenu(e, file)} onkeydown={(e) => keydown(e, file)}>
      <HistoryIcon path={file.path} />
      <PathName path={file.path} nameFirst folders={!listView.tree} />
    </button>
    {#if meta?.last}
      {@const sha = meta.last}
      <button class="sha mono" aria-label="Open commit {shortId(sha)}"
        title={`Latest change on ${meta.onlyBase ? base : target} · ${shortId(sha)}`}
        onclick={() => onCommit(sha)}>{meta.onlyBase ? "Only " + base : shortId(sha)}</button>
    {/if}
    <button class="counts" tabindex="-1" aria-label="Show {file.path}" onclick={() => onOpen(file.path, false)} oncontextmenu={(e) => onMenu(e, file)}>
      {#if counted}<FileBadge {file} showRename={false} trimZero />{/if}
      <span class="diff-list-badge {badge.tone}" title={badge.title}>{badge.text}</span>
    </button>
  </div>
{/snippet}

<div class="history-inline-files">
  <div class="history-file-list" style:--file-deletion-width={fileDeletionWidth(files)}>
    {#if showCompareFilter(total)}
      <div class="filter"><FileFilter bind:value={() => query, filter} {color} /></div>
    {/if}
    {#if !files.length}
      <div class="none" role="status">{query.trim() ? "No matching files" : "No changed files"}</div>
    {:else if listView.tree}
      <FileTree rows={tree} {view} row={fileRow} onToggle={toggle} enterToggles />
    {:else}
      <HistoryFileRows {rows} {view}>
        {#snippet row(entry)}{@render fileRow(entry.file)}{/snippet}
      </HistoryFileRows>
    {/if}
  </div>
</div>

<style>
  .history-file-list { position: relative; }
  .history-file-list::before, .line.open::before {
    content: "";
    position: absolute;
    inset: 0 auto 0 -13px;
    width: 8px;
    background: var(--cap-lane);
    mask: repeating-linear-gradient(to bottom, #000 0 1px, transparent 1px 6px);
    pointer-events: none;
  }
  .history-file-list::before { opacity: .3; }
  .filter { padding: 3px 0 1px var(--history-file-indent); }
  .line { height: var(--history-file-row-height); gap: 6px; }
  .name, .counts { display: flex; align-items: center; gap: 6px; height: 100%; }
  .name { min-width: 0; flex: 1; text-align: left; }
  .counts { min-width: 16px; }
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
  @container (max-width: 335px) {
    .name, .line { gap: 4px; }
  }
</style>
