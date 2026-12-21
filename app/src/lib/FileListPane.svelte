<script lang="ts" generics="T extends { path: string; oldPath?: string | null }">
  import { fromAction } from "svelte/attachments";
  import { tick, untrack, type Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { keysTo } from "./changesList";
  import { openMenuWithKey } from "./changesMenu";
  import ChangesCheckbox from "./ChangesCheckbox.svelte";
  import { activateFile, moveHistoryFileFocus } from "./diffFileNavigation";
  import { fileFilterActive, fileFilterCount, filterFileGroups, hasFileFilter, type FileFilterState, type FileListGroup } from "./fileFilter";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import { fileListViewport } from "./fileListViewport.svelte";
  import FileTree from "./FileTree.svelte";
  import { fileTree, openFileAncestors } from "./fileTree";
  import { lane, plate } from "./format";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import { historyFileAt, historyFileKey, historyFileTop, registerHistoryFiles, revealHistoryFile } from "./historyFiles";
  import { listView } from "./listView.svelte";
  import { pressed } from "./shortcuts";
  import type { FileChange } from "./types";

  let { variant, groups, color, selected, title, loading, partial, summary, metadata: details, change, counts, check, onOpen, onMenu }: {
    variant: "pull" | "split" | "conflicts";
    groups: FileListGroup<T>[];
    color: number;
    selected: string | null;
    title: string;
    loading?: string;
    partial?: string;
    summary?: Snippet;
    metadata: Snippet<[T, FileListGroup<T>]>;
    change?: (file: T) => FileChange;
    counts?: (file: T) => boolean;
    check?: (file: T) => { on: boolean; some?: boolean; label: string; title: string; toggle: () => void };
    onOpen: (file: T) => void;
    onMenu?: (event: MouseEvent, path: string) => void;
  } = $props();

  let root = $state<HTMLDivElement>();
  let filter = $state.raw<FileFilterState>({ text: "" });
  const total = $derived(groups.reduce((sum, group) => sum + group.files.length, 0));
  const source = $derived(groups.flatMap(group => group.files));
  const shown = $derived(filterFileGroups(groups, filter));
  const folders = new SvelteSet<string>();
  const filteredFolders = new SvelteSet<string>();
  const closed = $derived(fileFilterActive(filter) ? filteredFolders : folders);
  const blocks = $derived(shown.map(group => ({
    group,
    tree: listView.tree ? fileTree(group.files, group.label, closed) : null,
    rows: listView.tree ? [] : group.files.map(file => ({ key: historyFileKey(group.label, file.path), file })),
  })));
  const viewport = fileListViewport(undefined, () => blocks);
  function toggleFolder(key: string) {
    if (!closed.delete(key)) closed.add(key);
  }

  let anchor: { key: string; offset: number } | undefined;
  function filterFiles(next: FileFilterState) {
    if (!hasFileFilter(filter) && hasFileFilter(next)) {
      const top = viewport.view.node?.scrollTop ?? 0;
      const hit = historyFileAt(viewport.view, top, true);
      anchor = hit && { key: hit.key, offset: top - hit.top };
    }
    filter = next;
    filteredFolders.clear();
    if (hasFileFilter(next)) viewport.view.scrollTo(0);
  }

  function revealSelection() {
    const path = selected;
    const group = path && shown.find(g => !g.disabled && g.files.some(file => file.path === path));
    if (!group || !path) return false;
    if (listView.tree) openFileAncestors(closed, group.label, path);
    void tick().then(() => {
      if (selected === path) revealHistoryFile(root, historyFileKey(group.label, path));
    });
    return true;
  }

  function restorePosition() {
    const saved = anchor;
    anchor = undefined;
    if (root?.contains(document.activeElement) && document.activeElement?.hasAttribute("data-file-focus")) return;
    if (!revealSelection() && saved) {
      const top = historyFileTop(viewport.view, saved.key);
      if (top !== undefined) viewport.view.scrollTo(top + saved.offset);
    }
  }

  $effect(() => {
    listView.tree;
    selected;
    untrack(revealSelection);
  });
</script>

{#snippet leaf(file: T, group: FileListGroup<T>)}
  {const box = $derived(check?.(file))}
  {#snippet checkbox()}
    {#if box}
      <ChangesCheckbox on={box.on} some={box.some} label={box.label} title={box.title} placement="heading"
        onclick={event => { keysTo(event, ".name"); box.toggle(); }} />
    {/if}
  {/snippet}
  <FileListRow fileKey={historyFileKey(group.label, file.path)} target={file} selected={selected === file.path}
    change={change?.(file)} counts={counts?.(file)} checkbox={box ? checkbox : undefined}
    aria-disabled={group.disabled || undefined} data-path={file.path}
    onclick={event => { event.currentTarget.focus({ preventScroll: true }); if (!group.disabled) onOpen(file); }}
    oncontextmenu={onMenu && (event => onMenu?.(event, file.path))}
    onkeydown={event => {
      if (group.disabled || onMenu && openMenuWithKey(event)) return;
      if (box && pressed("tickFile", event)) {
        event.preventDefault();
        if (!event.repeat) box.toggle();
      } else activateFile(event, () => onOpen(file), true);
    }}>
    {#snippet metadata()}{@render details(file, group)}{/snippet}
  </FileListRow>
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (delegates navigation from row buttons) -->
<div class="standalone-files expanded-capsule active" role="group" aria-label={title} bind:this={root} {@attach fromAction(registerHistoryFiles, () => viewport.view)}
  style:--cap-lane={lane(color)} onkeydown={event => moveHistoryFileFocus(event, viewport.view)}>
  <FileList {variant} total={loading ? NaN : fileFilterCount(source)} {source} {partial} noMatches={!loading && !shown.length} {filter} onFilter={filterFiles} onFilterCleared={restorePosition} {color}>
    {#snippet header(controls)}
      <div class="file-heading">
        <div class="diff-list-row diff-list-group">
          <span class="gtitle ellipsis" style:color={plate(color)}>{title}</span>
          {#if !loading}<span>{fileFilterActive(filter) ? shown.reduce((n, g) => n + g.files.length, 0) + " of " : ""}{total}</span>{/if}
        </div>
        {@render controls()}
      </div>
      {@render summary?.()}
    {/snippet}
    <div class="list" {@attach fromAction(viewport.attach, () => true)}>
      {#each blocks as { group, tree, rows } (group.label)}
        {#if groups.length > 1}
          <div class="diff-list-row diff-list-group">{group.label} {group.files.length}</div>
        {/if}
        {#if tree}
          <FileTree rows={tree} view={viewport.view} onToggle={toggleFolder} enterToggles>
            {#snippet row(file)}{@render leaf(file, group)}{/snippet}
          </FileTree>
        {:else}
          <HistoryFileRows {rows} view={viewport.view}>
            {#snippet row(entry)}{@render leaf(entry.file, group)}{/snippet}
          </HistoryFileRows>
        {/if}
      {:else}
        <p class="empty" role="status">{loading ?? (total ? "No files match the filter." : "No files to show.")}</p>
      {/each}
    </div>
  </FileList>
</div>

<style>
  .empty { color: var(--text2); font-size: var(--text-small); }
  .list :global([aria-disabled="true"]) { cursor: default; }
</style>
