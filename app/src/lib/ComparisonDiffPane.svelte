<script lang="ts">
  import FileLineCounts from "./FileLineCounts.svelte";
  import type { Snippet } from "svelte";
  import { diffScroll } from "./diffScroll";
  import { lane, plate, tint, fileDeletionWidth } from "./format";
  import { filesWidth, resizeFiles } from "./listView.svelte";
  import { activateFile, focusFileRow, moveHistoryFileFocus } from "./diffFileNavigation";
  import { fileListViewport } from "./fileListViewport.svelte";
  import { registerHistoryFiles, revealHistoryFile } from "./historyFiles";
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
    counted, metadata, children,
  }: {
    files: FileChange[];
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

  const { fileSteppers } = useRepoScope();
  const rowHeight = 34;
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
  const paths = $derived(shown.map((file) => file.path));
  const fileIndex = $derived(shown.findIndex((file) => file.path === shownPath));

  $effect(() => {
    if (path !== null && !paths.includes(path)) onOpen(null);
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
    const selected = path;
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

  function stepFile(by: 1 | -1, wrap: boolean) {
    const focused = document.activeElement;
    return fileTabs(paths, path, (next) => {
      onOpen(next);
      if (focused instanceof HTMLElement && focused.closest("[data-file-row]") && list?.contains(focused)) {
        focusFileRow(list, next ?? "", focused);
      }
    })(by, wrap);
  }
</script>

<div class="body" class:stacked bind:clientWidth={width}>
  <div class="files" aria-label="Changed files" data-comparison-files data-steps
    use:tabStepper={{ step: stepFile, canStep: shown.length > 0, available: fileSteppers }} style:width={stacked ? undefined : `${filesWidth(width)}px`}>
    <div class="filter"><FileFilter bind:value={filter} {color} /></div>
    <!-- svelte-ignore a11y_no_static_element_interactions (delegates navigation from row buttons) -->
    <div class="list" bind:this={list} use:viewport.attach use:registerHistoryFiles={viewport.view}
      onkeydown={(event) => moveHistoryFileFocus(event, viewport.view)} style:--diff-header-height={`${rowHeight}px`}
      style:--file-deletion-width={fileDeletionWidth(files, totals?.del)} style:--selection-fill={tint(color)} style:--selection-border={`color-mix(in srgb, ${lane(color)} 40%, transparent)`}>
      <button class="diff-list-row diff-list-group diff-list-row-control" data-file-focus="" data-file-row aria-current={path === null ? "true" : undefined} onclick={(event) => rowClick(event, null)} onkeydown={(event) => activateFile(event, () => onOpen(null))}>
        <span class="group-title" style:color={plate(color)}>All Changes</span>
        <span>{needle ? `${shown.length} of ${files.length}` : files.length.toLocaleString()}</span>
        <span class="grow"></span>
        {#if totals}
          <FileLineCounts add={totals.add} del={totals.del} />
        {:else if files.length}
          <span title="Counting the changed lines">Counting…</span>
        {/if}
      </button>
      <HistoryFileRows {rows} view={viewport.view}>
        {#snippet row({ file })}
        <div class="diff-list-row diff-list-file file" data-file-row>
          <button class="diff-list-row-control name" data-file-focus={file.path} aria-current={path === file.path ? "true" : undefined} onclick={(event) => rowClick(event, file.path)} onkeydown={(event) => activateFile(event, () => onOpen(file.path))} title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
            <span class="diff-list-badge {tone[file.status] ?? "orange"}">{statusIcon[file.status] ?? "M"}</span>
            <PathName path={file.path} />
          </button>
          {#if metadata}<span class="metadata">{@render metadata(file.path)}</span>{/if}
          {#if !counted || counted(file)}<FileBadge {file} />{/if}
        </div>
        {/snippet}
      </HistoryFileRows>
      {#if needle && !shown.length}<p class="empty">No files match the filter.</p>{/if}
    </div>
  </div>
  {#if !stacked}<button class="vertical-splitter" title="Drag to resize" tabindex="-1" style:left={`${filesWidth(width) - 4}px`} onpointerdown={(event) => resizeFiles(event, width)} aria-label="Resize the files"></button>{/if}
  <div class="diff" aria-label="Diff">
    <div class="dhead diff-toolbar">
      <span class="caption grow">
        {#if fileIndex >= 0}File {fileIndex + 1} of {shown.length.toLocaleString()}
        {:else}{files.length.toLocaleString()} {files.length === 1 ? "file" : "files"}{/if}
      </span>
      {#if onFold}<FoldAll {onFold} />{/if}
      <DiffTools {whole} {onToggleWhole} />
    </div>
    <div class="scroll diff-paint-contained" bind:this={scroller} use:diffScroll={color}>
      {@render children()}
    </div>
  </div>
</div>

<style>
  .body { position: relative; display: flex; flex: 1; min-height: 0; }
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
