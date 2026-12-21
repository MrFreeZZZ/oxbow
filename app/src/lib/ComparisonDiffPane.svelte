<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import Menu from "./Menu.svelte";
  import { diffFileMenu, openMenuWithKey } from "./changesMenu";
  import FileLineCounts from "./FileLineCounts.svelte";
  import { tick, untrack, type Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { diffScroll } from "./diffScroll";
  import { lane, plate, tint, fileDeletionWidth } from "./format";
  import { filesWidth, listView, resizeFiles } from "./listView.svelte";
  import { activateFile, focusFileRow, moveHistoryFileFocus } from "./diffFileNavigation";
  import { fileListViewport } from "./fileListViewport.svelte";
  import { fileTree, openFileAncestors } from "./fileTree";
  import FileTree from "./FileTree.svelte";
  import { compileFileFilter, fileFilterActive, hasFileFilter, type FileFilterState } from "./fileFilter";
  import { historyFileAt, historyFileKey, historyFileTop, registerHistoryFiles, revealHistoryFile } from "./historyFiles";
  import { fileTabs, tabStepper } from "./tabs";
  import { useRepoScope } from "./repoScope";
  import type { FileChange } from "./types";
  import DiffTools from "./DiffTools.svelte";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import FoldAll from "./FoldAll.svelte";
  import HistoryFileRows from "./HistoryFileRows.svelte";

  let {
    files, color, path, shownPath, onOpen, whole, onToggleWhole, onFold, totals,
    counted, metadata, children, variant, embedded,
  }: {
    files: FileChange[];
    variant: "working" | "snapshot" | "changes" | "now";
    embedded: boolean;
    color: number;
    path: string | null;
    shownPath: string | null;
    onOpen: (path: string | null) => void;
    whole: boolean;
    onToggleWhole: () => void;
    onFold?: (fold: boolean) => void;
    totals?: { add: number; del: number } | null;
    counted?: (file: FileChange) => boolean;
    metadata?: Snippet<[string]>;
    children: Snippet;
  } = $props();

  const scope = useRepoScope();
  const { fileSteppers } = scope;
  let menu = $state.raw<ReturnType<typeof diffFileMenu> | null>(null);
  $effect(() => { if (!scope.isActive()) menu = null; });

  const viewport = fileListViewport();
  let width = $state(0);
  let filter = $state.raw<FileFilterState>({ text: "" });
  let list = $state<HTMLDivElement>();
  let scroller = $state<HTMLDivElement>();

  const stacked = $derived(width > 0 && width < 600);
  const filtering = $derived(fileFilterActive(filter));
  const matches = $derived(compileFileFilter(filter));
  const shown = $derived(filtering ? files.filter(matches) : files);
  const folders = new SvelteSet<string>();
  const filteredFolders = new SvelteSet<string>();
  const closed = $derived(filtering ? filteredFolders : folders);
  const rows = $derived(listView.tree ? [] : shown.map(file => ({ key: fileKey(file.path), file })));
  // Previous/Next also visits files inside collapsed folders.
  const allRows = $derived(listView.tree ? fileTree(shown, variant) : []);
  const tree = $derived(closed.size ? fileTree(shown, variant, closed) : allRows);
  const paths = $derived(listView.tree ? allRows.flatMap(row => row.kind === "file" ? [row.file.path] : []) : shown.map(file => file.path));
  const fileIndex = $derived(shownPath === null ? -1 : paths.indexOf(shownPath));

  function fileKey(path: string) {
    return historyFileKey(variant, path);
  }

  function toggleFolder(key: string) {
    if (!closed.delete(key)) closed.add(key);
  }

  let anchor: { key: string; offset: number } | undefined;
  function filterFiles(next: FileFilterState) {
    if (!hasFileFilter(filter) && hasFileFilter(next) && path === null) {
      const top = viewport.view.node?.scrollTop ?? 0;
      const hit = historyFileAt(viewport.view, top);
      anchor = hit && { key: hit.key, offset: top - hit.top };
    }
    filter = next;
    filteredFolders.clear();
    if (hasFileFilter(next)) viewport.view.scrollTo(0);
  }

  function revealSelection() {
    if (path === null || !paths.includes(path)) return;
    if (listView.tree) openFileAncestors(closed, variant, path);
    const key = fileKey(path);
    void tick().then(() => revealHistoryFile(list, key));
  }

  function restorePosition() {
    if (anchor && path === null) {
      const top = historyFileTop(viewport.view, anchor.key);
      if (top !== undefined) viewport.view.scrollTo(top + anchor.offset);
    } else revealSelection();
    anchor = undefined;
  }

  $effect(() => {
    listView.tree;
    untrack(revealSelection);
  });

  // The chosen file may not have a mounted tree row. Restore its offset only after its diff arrives.
  let returning = $state.raw<{ path: string | null; top: number }>();
  export function savePosition() {
    const saved = { path, top: path === shownPath ? scroller?.scrollTop ?? 0 : 0 };
    const query = filter;
    const collapsed = [...closed];
    return () => {
      if (!scroller?.isConnected) return;
      // The user may have filtered the tree while the viewer was expanded.
      if (filter === query) {
        closed.clear();
        for (const key of collapsed) closed.add(key);
      }
      returning = saved;
      onOpen(saved.path);
    };
  }

  $effect(() => {
    const saved = returning;
    if (!saved) return;
    if (path !== saved.path) {
      returning = undefined;
      return;
    }
    if (shownPath !== saved.path) return;
    const frame = requestAnimationFrame(() => {
      if (scroller) scroller.scrollTop = saved.top;
      returning = undefined;
    });
    return () => cancelAnimationFrame(frame);
  });

  function rowClick(event: MouseEvent, next: string | null) {
    // WebKit on macOS does not focus clicked buttons.
    (event.currentTarget as HTMLButtonElement).focus({ preventScroll: true });
    onOpen(next);
  }

  $effect(() => {
    shownPath;
    if (scroller) scroller.scrollTop = 0;
  });

  $effect(() => {
    const selected = path === null ? null : fileKey(path);
    const root = list;
    if (!root) return;
    const frame = requestAnimationFrame(() => {
      const focused = document.activeElement as HTMLElement | null;
      if (focused && root.contains(focused) && focused.dataset.fileFocus !== undefined && focused.dataset.fileFocus !== (selected ?? "")) return;
      if (selected === null) viewport.view.scrollTo(0);
      else revealHistoryFile(root, selected);
    });
    return () => cancelAnimationFrame(frame);
  });

  export function canStep(by: number) {
    if (path === null || path !== shownPath) return false;
    const index = paths.indexOf(path);
    return index >= 0 && !!paths[index + by];
  }

  export function stepFile(by: 1 | -1, wrap: boolean) {
    const focused = document.activeElement;
    return fileTabs(paths, path, (next) => {
      if (next && listView.tree) openFileAncestors(closed, variant, next);
      onOpen(next);
      if (focused instanceof HTMLElement && focused.dataset.fileFocus !== undefined && list?.contains(focused)) {
        focusFileRow(list, next === null ? "" : fileKey(next), focused);
      }
    })(by, wrap);
  }
</script>

{#snippet fileRow(file: FileChange)}
  <FileListRow fileKey={fileKey(file.path)} target={file} change={file} counts={!counted || counted(file)}
    selected={path === file.path} onclick={event => rowClick(event, file.path)}
    onkeydown={event => openMenuWithKey(event) || activateFile(event, () => onOpen(file.path), true)}
    oncontextmenu={event => (menu = diffFileMenu(scope, event, file.path, onOpen))}>
    {#snippet actions()}
      {#if metadata}<span class="metadata">{@render metadata(file.path)}</span>{/if}
    {/snippet}
  </FileListRow>
{/snippet}

<div class={["body", { stacked }]} bind:clientWidth={width}>
  <div class="files" style:width={stacked ? undefined : `${filesWidth(width)}px`}>
    <!-- svelte-ignore a11y_no_static_element_interactions (delegates navigation from row buttons) -->
    <div class="standalone-files expanded-capsule active" aria-label="Changed files" data-comparison-files data-steps
      bind:this={list} {@attach fromAction(registerHistoryFiles, () => viewport.view)} onkeydown={event => moveHistoryFileFocus(event, viewport.view)}
      {@attach fromAction(tabStepper, () => ({ step: stepFile, canStep: paths.length > 0, available: fileSteppers }))}
      style:--cap-lane={lane(color)} style:--file-deletion-width={fileDeletionWidth(files, totals?.del)}
      style:--selection-fill={tint(color)} style:--selection-border={`color-mix(in srgb, ${lane(color)} 40%, transparent)`}>
      <FileList {variant} total={files.length} source={files} noMatches={!shown.length}
        partial={counted && !totals ? "Binary counts may be incomplete." : undefined} {filter} onFilter={filterFiles} onFilterCleared={restorePosition} {color}>
        {#snippet header(controls)}
          <div class="file-heading">
            <button class="diff-list-row diff-list-group diff-list-row-control" data-file-focus="" data-tooltip="Show all changes"
              disabled={!files.length} aria-current={path === null ? "true" : undefined}
              onclick={event => rowClick(event, null)} onkeydown={event => activateFile(event, () => onOpen(null), true)}>
              <span class="gtitle" style:color={plate(color)}>{embedded ? "Files" : "All Changes"}</span>
              <span>{filtering ? `${shown.length} of ${files.length}` : files.length.toLocaleString()}</span>
              {#if totals}
                <FileLineCounts add={totals.add} del={totals.del} />
              {:else if files.length}
                <span data-tooltip="Counting the changed lines">Counting…</span>
              {/if}
            </button>
            {@render controls()}
          </div>
        {/snippet}
        <div class="list" {@attach fromAction(viewport.attach, () => true)}>
          {#if !files.length}
            <p class="empty" role="status">No changed files.</p>
          {:else if !shown.length}
            <p class="empty" role="status">No files match the filter.</p>
          {:else if listView.tree}
            <FileTree rows={tree} view={viewport.view} row={fileRow} onToggle={toggleFolder} enterToggles />
          {:else}
            <HistoryFileRows {rows} view={viewport.view}>
              {#snippet row(entry)}{@render fileRow(entry.file)}{/snippet}
            </HistoryFileRows>
          {/if}
        </div>
      </FileList>
    </div>
  </div>
  {#if !stacked}<button class="vertical-splitter" data-tooltip="Drag to resize" tabindex="-1" style:left={`${filesWidth(width) - 4}px`} onpointerdown={(event) => resizeFiles(event, width)} aria-label="Resize the files"></button>{/if}
  <div class="diff" aria-label="Diff">
    {#if !embedded || path === null}
    <div class="dhead diff-toolbar">
      <span class="caption grow">
        {#if fileIndex >= 0}File {fileIndex + 1} of {shown.length.toLocaleString()}
        {:else}{files.length.toLocaleString()} {files.length === 1 ? "file" : "files"}{/if}
      </span>
      {#if onFold}<FoldAll {onFold} />{/if}
      <DiffTools {whole} {onToggleWhole} />
    </div>
    {/if}
    <div class="scroll diff-paint-contained" bind:this={scroller} {@attach fromAction(diffScroll, () => color)}>
      {@render children()}
    </div>
  </div>
</div>

{#if menu}
  <Menu x={menu.x} y={menu.y} label={menu.label} entries={menu.entries} onClose={() => (menu = null)} />
{/if}

<style>
  .body { position: relative; display: flex; flex: 1; min-height: 0; }
  .body.stacked { flex-direction: column; }
  .files { flex-shrink: 0; min-height: 0; display: flex; flex-direction: column; border-right: 1px solid var(--sep); }
  .stacked .files { max-height: 50%; border-right: 0; border-bottom: 1px solid var(--sep); }
  .standalone-files { margin: var(--space-1) var(--space-2); }
  .file-heading .gtitle { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .file-heading span:not(.gtitle) { white-space: nowrap; }
  .metadata { position: relative; display: flex; max-width: 35%; flex-shrink: 0; }
  .metadata:empty { display: none; }
  .diff { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
  .dhead { display: flex; align-items: center; gap: 10px; min-height: 46px; flex-shrink: 0; }
  .caption, .empty { color: var(--text2); font-size: var(--text-small); }
  .caption { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .grow { flex: 1; min-width: 0; }
  .scroll { flex: 1; overflow-y: auto; min-height: 0; }
  .empty { margin: var(--space-2); }
</style>
