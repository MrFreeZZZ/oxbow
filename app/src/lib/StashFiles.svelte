<script lang="ts">
  import { tick } from "svelte";
  import ChangesCheckbox from "./ChangesCheckbox.svelte";
  import FileBadge from "./FileBadge.svelte";
  import FileFilter from "./FileFilter.svelte";
  import FileTreeRow from "./FileTreeRow.svelte";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import HistoryIcon from "./HistoryIcon.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import PathName from "./PathName.svelte";
  import { changeBadge, keysTo } from "./changesList";
  import { openMenuWithKey } from "./changesMenu";
  import { activateFile, fileFocusDirection, focusFileRow, moveHistoryFileFocus, plainEnter } from "./diffFileNavigation";
  import { fileDeletionWidth, plate } from "./format";
  import { HISTORY_FILE_ROW, historyFilePosition, registerHistoryFiles, revealHistoryFile, type HistoryFilesViewport } from "./historyFiles";
  import { withKeys } from "./keys";
  import { listView } from "./listView.svelte";
  import { useRepoScope } from "./repoScope";
  import { combo, pressed } from "./shortcuts";
  import { revealStashPath, stashFileRows, type StashFileRow } from "./stashList";
  import { filteredFiles, selectablePaths, type StashRow, type StashTarget } from "./stashView";
  import { fileTabs, tabStepper } from "./tabs";
  import type { FileChange } from "./types";

  let { filesId, item, here, view, target, visible, onOpen, onFilter, onCheck, onMenu, onRetry, focusCard }: {
    filesId: string; item: StashRow; here: string; view: HistoryFilesViewport; target: StashTarget | null; visible: boolean;
    onOpen: (target: StashTarget, focusDiff: boolean) => void;
    onFilter: (key: string, query: string) => void;
    onCheck: (key: string, paths: string[]) => void;
    onMenu: (event: MouseEvent, row: StashRow, file?: FileChange) => void;
    onRetry: (key: string) => void;
    focusCard: (key: string) => void;
  } = $props();

  const scope = useRepoScope();
  let root = $state<HTMLDivElement>();
  let closed = $state.raw(new Set<string>());
  const data = $derived(item.files);
  const query = $derived(item.query);
  const id = $derived(item.key);
  const shown = $derived(data ? filteredFiles(data, query) : { tracked: [], untracked: [] });
  const all = $derived([...shown.tracked, ...shown.untracked]);
  const paths = $derived(all.map((file) => file.path));
  const rows = $derived(stashFileRows(id, shown, listView.tree, closed));
  const untrackedPaths = $derived(new Set(data?.untracked.map((f) => f.path)));
  const conflicts = $derived(new Set(item.conflicts));
  const warning = $derived(`Conflict if applied to ${here}`);
  const canStep = $derived(visible && scope.isActive() && target?.id === id && !!paths.length);

  function toggle(key: string) {
    const next = new Set(closed);
    if (!next.delete(key)) next.add(key);
    closed = next;
  }

  export async function reveal(path: string, from?: HTMLElement) {
    if (closed.size) closed = revealStashPath(id, untrackedPaths.has(path), closed, path);
    await tick();
    const row = rows.find((entry) => entry.kind === "file" && entry.file.path === path);
    if (!row || !root) return;
    if (from) focusFileRow(root, row.key, from);
    else revealHistoryFile(root, row.key);
  }

  function stepFile(by: 1 | -1, wrap: boolean) {
    if (!canStep || !target) return false;
    return fileTabs(paths, target.path, (path) => {
      const active = document.activeElement;
      const from = active instanceof HTMLElement && root?.contains(active) && active.matches("[data-file-focus]") ? active : undefined;
      onOpen({ id, path }, false);
      if (path !== null) void reveal(path, from);
      else if (from) focusCard(id);
    })(by, wrap);
  }

  function pick(files: FileChange[]) {
    const paths = selectablePaths(files);
    if (paths.length) onCheck(id, paths);
  }

  function activate(row: StashFileRow, focusDiff: boolean) {
    if (row.kind === "file") onOpen({ id, path: row.file.path }, focusDiff);
    else toggle(row.key);
  }

  function rowKey(event: KeyboardEvent, row: StashFileRow) {
    if (row.kind === "file" && openMenuWithKey(event)) return;
    if (fileFocusDirection(event)) return;
    if (pressed("tickFile", event) || pressed("selectAllFiles", event)) {
      event.preventDefault();
      if (!event.repeat) pick(pressed("selectAllFiles", event) ? all : row.kind === "file" ? [row.file] : row.files);
      return;
    }
    activateFile(event, () => activate(row, plainEnter(event)), true);
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const right = event.key === "ArrowRight";
    if (row.kind !== "file" && right !== row.open) {
      if (!event.repeat) toggle(row.key);
      return;
    }
    const from = event.currentTarget as HTMLElement;
    if (!right && row.parent === null) return focusCard(id);
    const index = historyFilePosition(from)?.index;
    const next = index === undefined ? undefined : rows[index + 1];
    const key = right ? next?.parent === row.key && next.key : row.parent;
    if (key && root) focusFileRow(root, key, from);
  }
</script>

{#snippet checkbox(files: FileChange[], name: string)}
  {@const eligible = selectablePaths(files)}
  {@const n = eligible.reduce((total, path) => total + Number(item.checked.has(path)), 0)}
  {@const on = n > 0 && n === eligible.length}
  {@const label = `${on ? "Deselect" : "Select"} ${name} for Apply, Export or Remove`}
  <ChangesCheckbox {on} some={n > 0 && !on} {label} disabled={!eligible.length} placement="heading"
    title={!eligible.length && files.length ? "Submodules can’t be selected for stash file actions." : withKeys(label, combo("tickFile"))}
    onclick={(event) => { keysTo(event, "[data-file-focus], input"); pick(files); }} />
{/snippet}

{#snippet entryRow(entry: StashFileRow)}
  {@const file = entry.kind === "file" ? entry.file : null}
  {@const title = entry.kind === "file" ? (entry.file.oldPath ? `${entry.file.oldPath} → ${entry.file.path}` : entry.file.path)
    : entry.kind === "folder" ? entry.path : entry.name}
  <div class="pickrow" class:marked={file && item.checked.has(file.path)}>
    <button class="diff-list-row diff-list-file diff-list-row-control" class:file={!!file} class:heading={entry.kind === "untracked"}
      data-file-focus={entry.key} {title}
      aria-current={file && target?.id === id && target.path === file.path ? "true" : undefined}
      aria-expanded={entry.kind === "file" ? undefined : entry.open}
      onclick={(event) => { event.currentTarget.focus({ preventScroll: true }); activate(entry, false); }}
      onkeydown={(event) => rowKey(event, entry)}
      oncontextmenu={file ? (event) => onMenu(event, item, file) : undefined}>
      {#if entry.kind === "file"}
        {@const badge = changeBadge[untrackedPaths.has(entry.file.path) ? "untracked" : entry.file.status]}
        {#if conflicts.has(entry.file.path)}
          <span class="warning" role="img" aria-label={warning} title={warning}><LucideIcon name="triangle-alert" size={15} /></span>
        {:else}
          <HistoryIcon path={entry.file.path} />
        {/if}
        <PathName path={entry.file.path} nameFirst folders={!listView.tree} />
        <FileBadge file={entry.file} showRename={false} />
        <span class="diff-list-badge {badge.tone}" title={badge.title}>{badge.text}</span>
      {:else}
        <svg class="triangle" class:open={entry.open} viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" stroke="none" d="M5.75 4.5v7L10.25 8Z" /></svg>
        {#if entry.kind === "folder"}<HistoryIcon path={entry.path} folderOpen={entry.open} />{/if}
        <strong class:group={entry.kind === "untracked"} style:color={entry.kind === "untracked" ? plate(item.color) : undefined}>{entry.name}</strong>
        <span class="count">{entry.files.length}</span>
      {/if}
    </button>
    {@render checkbox(entry.kind === "file" ? [entry.file] : entry.files, entry.kind === "file" ? entry.file.path : entry.name)}
  </div>
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (file buttons delegate vertical navigation) -->
<div id={filesId} class="stash-files inline-files history-file-list history-file-guide" bind:this={root} use:registerHistoryFiles={view}
  role="region" aria-label={`Files in ${item.stash.title}`} style:--history-file-row-height={`${HISTORY_FILE_ROW}px`}
  data-steps use:tabStepper={{ step: stepFile, canStep, available: scope.fileSteppers }}
  onkeydown={(event) => moveHistoryFileFocus(event, view)}>
  {#if item.error}
    <p role="alert">{item.error} <button class="button mini" onclick={() => onRetry(id)}>Retry</button></p>
  {:else if !data}
    <p role="status">Loading changed files…</p>
  {:else}
    <div class="pickrow">
      <FileFilter color={item.color} bind:value={() => item.query, (value) => onFilter(id, value)} />
      {@render checkbox(all, query.trim() ? "all matching files" : "all files")}
    </div>
    <div class="rows" class:file-tree={listView.tree} style:--file-deletion-width={fileDeletionWidth(all)}>
      {#if rows.length}
        <HistoryFileRows {rows} {view}>
          {#snippet row(entry)}
            {#if listView.tree}
              <FileTreeRow depth={entry.depth} fileKey={entry.key} folderOpen={entry.kind === "file" ? undefined : entry.open}>
                {@render entryRow(entry)}
              </FileTreeRow>
            {:else}
              {@render entryRow(entry)}
            {/if}
          {/snippet}
        </HistoryFileRows>
      {:else}
        <p role="status">{query.trim() ? "No matching files" : "No changed files"}</p>
      {/if}
    </div>
  {/if}
</div>

<style>
  .stash-files {
    --file-list-inset: 24px;
    --file-list-gap: 22px;
    --file-list-lane: var(--stash-lane);
    --history-file-indent: 14px;
    --history-group-action-inset: calc(var(--space-2) + 22px);
    --tick-x: calc(10px - var(--file-list-inset));
    position: relative;
  }
  .rows { position: relative; }
  /* Four ticks per History row. The open row paints its own band, even in a virtualized tree. */
  .rows::before, .pickrow:has(> button.file[aria-current="true"])::before {
    content: "";
    position: absolute;
    left: var(--tick-x);
    width: 8px;
    pointer-events: none;
    mask: repeating-linear-gradient(to bottom, #000 0 1px, transparent 1px 6px);
  }
  .rows::before {
    inset-block: -64px 0;
    background: color-mix(in srgb, var(--file-list-lane) 30%, transparent);
  }
  .pickrow:has(> button.file[aria-current="true"])::before {
    inset-block: 2px 0;
    background: var(--file-list-lane);
  }
  .rows::after {
    content: "";
    position: absolute;
    left: var(--tick-x);
    bottom: -5px;
    width: 8px;
    height: 4px;
    border-radius: 0 0 4px 4px;
    background: var(--file-list-lane);
    pointer-events: none;
  }
  p { color: var(--text2); font-size: var(--text-small); padding: 5px var(--history-file-indent); margin: 0; overflow-wrap: anywhere; }
  .pickrow {
    position: relative;
    display: flex;
    align-items: center;
    min-width: 0;
    height: var(--history-file-row-height);
    padding-inline-end: var(--history-group-action-inset);
    border-radius: var(--radius-s);
  }
  .stash-files > .pickrow {
    height: calc(var(--history-file-row-height) + 4px);
    padding-block: 3px 1px;
    padding-inline-start: calc(var(--history-file-indent) - var(--file-guide-inset));
  }
  .pickrow > :global(.filter) { flex: 1; min-width: 0; }
  .pickrow > :global(.tick) {
    position: absolute;
    inset-inline: auto var(--space-2);
    inset-block-start: calc(50% - 7px);
    margin: 0;
  }
  .stash-files > .pickrow > :global(.tick) { margin-top: 1px; }
  .pickrow > :global(.tick)::before { content: ""; position: absolute; inset: -5px; }
  .pickrow > :global(.tick:hover) { border-color: var(--stash-lane); }
  .pickrow.marked { background: color-mix(in srgb, var(--stash-lane) 6%, transparent); }
  .pickrow:has(> [aria-current="true"]) { background: var(--stash-selection); }
  .pickrow > button.diff-list-file {
    min-width: 0;
    height: 100%;
    font-size: var(--text-body);
    gap: 8px;
    border-radius: var(--radius-s);
    white-space: nowrap;
    padding-inline-end: 0;
  }
  .pickrow > button.diff-list-file:hover { background: var(--hover-wash); }
  .pickrow > button.diff-list-file[aria-current="true"] { background: transparent; }
  .pickrow > button.heading { padding-inline-start: 2px; gap: 6px; font-size: var(--text-caption); }
  .heading .triangle { margin: 0 -2.5px 0 2px; color: var(--text2); }
  .warning { color: var(--orange); display: flex; flex: none; }
  .warning + :global(.path-name .file) { color: var(--orange); }
  .triangle { width: 14px; height: 14px; flex: none; color: var(--icon); margin-left: calc(-1 * var(--tree-twistie, 0px)); }
  .triangle.open { transform: rotate(90deg); }
  strong { overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
  .group { font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; font-size: var(--text-caption); }
  .count { color: var(--text2); font-size: var(--text-caption); }
</style>
