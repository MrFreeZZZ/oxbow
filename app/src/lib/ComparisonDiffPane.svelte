<script lang="ts">
  import Menu from "./Menu.svelte";
  import { diffFileMenu, openMenuWithKey } from "./changesMenu";
  import FileLineCounts from "./FileLineCounts.svelte";
  import { untrack, type Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { diffScroll } from "./diffScroll";
  import { lane, plate, tint, fileDeletionWidth } from "./format";
  import { filesWidth, resizeFiles } from "./listView.svelte";
  import { activateFile, focusFileRow, moveHistoryFileFocus } from "./diffFileNavigation";
  import { fileListViewport } from "./fileListViewport.svelte";
  import { fileTree } from "./fileTree";
  import FileTree from "./FileTree.svelte";
  import HistoryIcon from "./HistoryIcon.svelte";
  import { historyFileKey, HISTORY_FILE_ROW, registerHistoryFiles, revealHistoryFile } from "./historyFiles";
  import { fileTabs, tabStepper } from "./tabs";
  import { useRepoScope } from "./repoScope";
  import type { FileChange } from "./types";
  import DiffTools from "./DiffTools.svelte";
  import FileBadge from "./FileBadge.svelte";
  import FileFilter from "./FileFilter.svelte";
  import FoldAll from "./FoldAll.svelte";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import PathName from "./PathName.svelte";

  let {
    files, color, path, shownPath, onOpen, whole, onToggleWhole, onFold, totals,
    counted, metadata, children, embedded = false,
  }: {
    files: FileChange[];
    embedded?: boolean;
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

  const rowHeight = untrack(() => embedded ? HISTORY_FILE_ROW : 34);
  const viewport = fileListViewport(rowHeight);
  const statusIcon: Record<string, string> = { added: "A", deleted: "D", modified: "M", renamed: "R", copied: "C" };
  const tone: Record<string, string> = { added: "green", deleted: "red" };
  let width = $state(0);
  let filter = $state("");
  let list = $state<HTMLDivElement>();
  let scroller = $state<HTMLDivElement>();

  const stacked = $derived(width > 0 && width < 600);
  const needle = $derived(filter.trim().toLowerCase());
  const shown = $derived(needle ? files.filter((file) => file.path.toLowerCase().includes(needle) || file.oldPath?.toLowerCase().includes(needle)) : files);
  const rows = $derived(shown.map((file) => ({ key: file.path, file })));
  const closed = new SvelteSet<string>();
  const allRows = $derived(embedded ? fileTree(shown, "snapshot") : []);
  const tree = $derived(closed.size ? fileTree(shown, "snapshot", closed) : allRows);
  const paths = $derived(embedded ? allRows.flatMap(row => row.kind === "file" ? [row.file.path] : []) : shown.map(file => file.path));
  const fileIndex = $derived(shown.findIndex((file) => file.path === shownPath));

  function fileKey(path: string) {
    return embedded ? historyFileKey("snapshot", path) : path;
  }

  function toggleFolder(key: string) {
    if (!closed.delete(key)) closed.add(key);
  }

  // The chosen file may not have a mounted tree row. Restore its offset only after its diff arrives.
  let returning = $state.raw<{ path: string | null; top: number }>();
  export function savePosition() {
    const saved = { path, top: path === shownPath ? scroller?.scrollTop ?? 0 : 0 };
    const folders = [...closed];
    return () => {
      if (!scroller?.isConnected) return;
      closed.clear();
      for (const key of folders) closed.add(key);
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

  $effect(() => {
    if (!embedded && path !== null && !paths.includes(path)) onOpen(null);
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
      if (focused && root.contains(focused) && focused.closest("[data-file-row]") && focused.dataset.fileFocus !== (selected ?? "")) return;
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
      if (next && closed.size) {
        for (const row of allRows) {
          if (row.kind === "folder" && next.startsWith(row.path + "/")) closed.delete(row.key);
        }
      }
      onOpen(next);
      if (focused instanceof HTMLElement && focused.closest("[data-file-row]") && list?.contains(focused)) {
        focusFileRow(list, next === null ? "" : fileKey(next), focused);
      }
    })(by, wrap);
  }
</script>

<div class="body" class:embedded class:stacked bind:clientWidth={width}>
  <div class="files" aria-label="Changed files" data-comparison-files data-steps
    use:tabStepper={{ step: stepFile, canStep: paths.length > 0, available: fileSteppers }} style:width={stacked ? undefined : `${filesWidth(width)}px`}>
    {#if !embedded}<div class="filter"><FileFilter bind:value={filter} {color} /></div>{/if}
    <!-- svelte-ignore a11y_no_static_element_interactions (delegates navigation from row buttons) -->
    <div class="list" bind:this={list} use:viewport.attach use:registerHistoryFiles={viewport.view}
      onkeydown={(event) => moveHistoryFileFocus(event, viewport.view)} style:--diff-header-height={`${rowHeight}px`}
      style:--file-deletion-width={fileDeletionWidth(files, totals?.del)} style:--selection-fill={tint(color)} style:--selection-border={`color-mix(in srgb, ${lane(color)} 40%, transparent)`}>
      <button class="diff-list-row diff-list-group diff-list-row-control" data-file-focus="" data-file-row aria-current={path === null ? "true" : undefined} onclick={(event) => rowClick(event, null)} onkeydown={(event) => activateFile(event, () => onOpen(null))}>
        {#if embedded}
          <strong title="Show all changes">Files</strong>
        {:else}
        <span class="group-title" style:color={plate(color)}>All Changes</span>
        <span>{needle ? `${shown.length} of ${files.length}` : files.length.toLocaleString()}</span>
        <span class="grow"></span>
        {#if totals}
          <FileLineCounts add={totals.add} del={totals.del} />
        {:else if files.length}
          <span title="Counting the changed lines">Counting…</span>
        {/if}
        {/if}
      </button>
      {#if embedded}
        <FileTree rows={tree} view={viewport.view} onToggle={toggleFolder}>
          {#snippet row(file)}
            <button class="diff-list-row diff-list-file diff-list-row-control" data-file-focus={fileKey(file.path)}
              aria-current={path === file.path ? "true" : undefined} onclick={event => rowClick(event, file.path)}
              onkeydown={event => openMenuWithKey(event) || activateFile(event, () => onOpen(file.path))}
              oncontextmenu={event => (menu = diffFileMenu(scope, event, file.path, onOpen))}
              title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
              <HistoryIcon path={file.path} />
              <PathName path={file.path} folders={false} />
              {#if !counted || counted(file)}<FileBadge {file} />{/if}
            </button>
          {/snippet}
        </FileTree>
      {:else}
      <HistoryFileRows {rows} view={viewport.view}>
        {#snippet row({ file })}
        <div class="diff-list-row diff-list-file file" class:open={path === file.path} data-file-row>
          <button class="diff-list-row-control name" data-file-focus={file.path} aria-current={path === file.path ? "true" : undefined} onclick={(event) => rowClick(event, file.path)}
            onkeydown={event => openMenuWithKey(event) || activateFile(event, () => onOpen(file.path))}
            oncontextmenu={event => (menu = diffFileMenu(scope, event, file.path, onOpen))}
            title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
            <span class="diff-list-badge {tone[file.status] ?? "orange"}">{statusIcon[file.status] ?? "M"}</span>
            <PathName path={file.path} />
          </button>
          {#if metadata}<span class="metadata">{@render metadata(file.path)}</span>{/if}
          {#if !counted || counted(file)}<FileBadge {file} />{/if}
        </div>
        {/snippet}
      </HistoryFileRows>
      {/if}
      {#if needle && !shown.length}<p class="empty">No files match the filter.</p>{/if}
    </div>
  </div>
  {#if !stacked}<button class="vertical-splitter" title="Drag to resize" tabindex="-1" style:left={`${filesWidth(width) - 4}px`} onpointerdown={(event) => resizeFiles(event, width)} aria-label="Resize the files"></button>{/if}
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
    <div class="scroll diff-paint-contained" bind:this={scroller} use:diffScroll={color}>
      {@render children()}
    </div>
  </div>
</div>

{#if menu}
  <Menu x={menu.x} y={menu.y} label={menu.label} entries={menu.entries} onClose={() => (menu = null)} />
{/if}

<style>
  .body { position: relative; display: flex; flex: 1; min-height: 0; }
  .embedded strong { color: var(--text); font-size: var(--text-body); font-weight: 600; }
  .embedded .diff-list-file { overflow: hidden; }
  .body.stacked { flex-direction: column; }
  .files { flex-shrink: 0; min-height: 0; display: flex; flex-direction: column; border-right: 1px solid var(--sep); }
  .stacked .files { max-height: 50%; border-right: 0; border-bottom: 1px solid var(--sep); }
  .filter { display: flex; align-items: center; min-height: 46px; padding: var(--space-2) var(--space-3); flex-shrink: 0; }
  .list { flex: 1; min-height: 0; overflow-y: auto; padding: var(--space-2); }
  .group-title { font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; }
  .file { position: relative; }
  .name { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; height: 100%; }
  .name::before { content: ""; position: absolute; inset: 0; }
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
