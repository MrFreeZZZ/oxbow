<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { tick, untrack } from "svelte";
  import ChangesCheckbox from "./ChangesCheckbox.svelte";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import FileTreeFolderIcon from "./FileTreeFolderIcon.svelte";
  import { untrackedFile } from "./stashView";
  import { fileFilterActive } from "./fileFilter";
  import { fileListDefaults } from "./fileListSettings";
  import FileTreeRow from "./FileTreeRow.svelte";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import PathName from "./PathName.svelte";
  import { keysTo } from "./changesList";
  import { openMenuWithKey } from "./changesMenu";
  import { activateFile, fileFocusDirection, focusFileRow, moveHistoryFileFocus, plainEnter } from "./diffFileNavigation";
  import { fileDeletionWidth, plate } from "./format";
  import { historyFilePosition, registerHistoryFiles, revealHistoryFile, type HistoryFilesViewport } from "./historyFiles";
  import { withKeys } from "./keys";
  import { listView } from "./listView.svelte";
  import { useRepoScope } from "./repoScope";
  import { combo, pressed } from "./shortcuts";
  import { revealStashPath, stashFileRows, type StashFileRow } from "./stashList";
  import { selectablePaths, type StashMenuTarget, type StashRow, type StashTarget } from "./stashView";
  import { fileTabs, tabStepper } from "./tabs";
  import type { FileChange } from "./types";

  let { filesId, item, here, view, target, visible, onOpen, onFilter, onCheck, onMenu, onRetry, focusCard }: {
    filesId: string; item: StashRow; here: string; view: HistoryFilesViewport; target: StashTarget | null; visible: boolean;
    onOpen: (target: StashTarget, focusDiff: boolean) => void;
    onFilter: (key: string, query: StashRow["query"]) => void;
    onCheck: (key: string, paths: string[]) => void;
    onMenu: (event: MouseEvent, row: StashRow, target: StashMenuTarget) => void;
    onRetry: (key: string) => void;
    focusCard: (key: string) => void;
  } = $props();

  const scope = useRepoScope();
  let root = $state<HTMLDivElement>();
  let folders = $state.raw(new Set<string>());
  let filteredFolders = $state.raw(new Set<string>());
  const data = $derived(item.files);
  const query = $derived(item.query);
  const id = $derived(item.key);
  const filtering = $derived(fileFilterActive(query));
  const closed = $derived(filtering ? filteredFolders : folders);
  const shown = $derived(item.shown ?? { tracked: [], untracked: [] });
  const all = $derived([...shown.tracked, ...shown.untracked]);
  const paths = $derived(all.map((file) => file.path));
  const rows = $derived(stashFileRows(id, shown, listView.tree, closed));
  const untrackedPaths = $derived(new Set(data?.untracked.map((f) => f.path)));
  const conflicts = $derived(new Set(item.conflicts));
  const warning = $derived(`Conflict if applied to ${here}`);
  const canStep = $derived(visible && scope.isActive() && target?.id === id && !!paths.length);

  function setClosed(next: Set<string>) {
    if (filtering) filteredFolders = next;
    else folders = next;
  }

  function revealSelection() {
    if (visible && scope.isActive() && target?.id === id && target.path) void reveal(target.path);
  }

  $effect(() => {
    listView.tree;
    untrack(revealSelection);
  });

  function toggle(key: string) {
    const next = new Set(closed);
    if (!next.delete(key)) next.add(key);
    setClosed(next);
  }

  export async function reveal(path: string, from?: HTMLElement) {
    if (closed.size) setClosed(revealStashPath(id, untrackedPaths.has(path), closed, path));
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
    if (row.kind !== "untracked" && openMenuWithKey(event)) return;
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
  {const eligible = $derived(selectablePaths(files))}
  {const n = $derived(eligible.reduce((total, path) => total + Number(item.checked.has(path)), 0))}
  {const on = $derived(n > 0 && n === eligible.length)}
  {const label = $derived(`${on ? "Deselect" : "Select"} ${name} for Apply, Export or Remove`)}
  <ChangesCheckbox {on} some={n > 0 && !on} {label} disabled={!eligible.length} placement="heading"
    title={!eligible.length && files.length ? "Submodules can’t be selected for stash file actions." : withKeys(label, combo("tickFile"))}
    onclick={(event) => { keysTo(event, "[data-file-focus], input"); pick(files); }} />
{/snippet}

{#snippet entryRow(entry: StashFileRow)}
  {#if entry.kind === "file"}
    {const file = $derived(entry.file)}
    {#snippet warningName()}
      <span class="warning" role="img" aria-label={warning} data-tooltip={warning}><LucideIcon name="triangle-alert" size={fileListDefaults.icon} /></span>
      <PathName path={file.path} nameFirst folders={!listView.tree && fileListDefaults.folders} />
    {/snippet}
    <FileListRow fileKey={entry.key} target={file} change={untrackedPaths.has(file.path) ? untrackedFile(file) : file}
      class="file" selected={target?.id === id && target.path === file.path}
      row={{ class: ["pickrow", item.checked.has(file.path) && "marked"] }}
      onclick={(event) => { event.currentTarget.focus({ preventScroll: true }); activate(entry, false); }}
      onkeydown={(event) => rowKey(event, entry)}
      oncontextmenu={(event) => onMenu(event, item, file)}
      identity={conflicts.has(file.path) ? warningName : undefined}>
      {#snippet actions()}{@render checkbox([file], file.path)}{/snippet}
    </FileListRow>
  {:else}
    <div class="pickrow diff-list-row diff-list-file">
      <button class={["name diff-list-row-control tree-folder-label", { heading: entry.kind === "untracked" }]}
        data-file-focus={entry.key} data-tooltip={entry.kind === "folder" ? entry.path : entry.name} aria-expanded={entry.open}
        onclick={(event) => { event.currentTarget.focus({ preventScroll: true }); activate(entry, false); }}
        onkeydown={(event) => rowKey(event, entry)}
        oncontextmenu={entry.kind === "untracked" ? undefined : (event) => onMenu(event, item,
          { path: entry.path, open: entry.open, toggle: () => toggle(entry.key) })}>
        {#if entry.kind === "folder"}
          <FileTreeFolderIcon path={entry.path} open={entry.open} />
        {:else}
          <svg class={["triangle", { open: entry.open }]} viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" stroke="none" d="M5.75 4.5v7L10.25 8Z" /></svg>
        {/if}
        <strong class={{ group: entry.kind === "untracked" }} style:color={entry.kind === "untracked" ? plate(item.color) : undefined}>{entry.name}</strong>
        <span class="count">{entry.files.length}</span>
      </button>
      {@render checkbox(entry.files, entry.kind === "folder" ? entry.path : entry.name)}
    </div>
  {/if}
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (file buttons delegate vertical navigation) -->
<div id={filesId} class="stash-files inline-files" bind:this={root} {@attach fromAction(registerHistoryFiles, () => view)}
  role="region" aria-label={`Files in ${item.stash.title}`}
  data-steps {@attach fromAction(tabStepper, () => ({ step: stepFile, canStep, available: scope.fileSteppers }))}
  onkeydown={(event) => moveHistoryFileFocus(event, view)}>
  {#if item.error}
    <p role="alert">{item.error} <button class="button mini" onclick={() => onRetry(id)}>Retry</button></p>
  {:else if !data}
    <p role="status">Loading changed files…</p>
  {:else}
    <FileList variant="stash" sharedMode source={[...data.tracked, ...data.untracked.map(untrackedFile)]}
      noMatches={!all.length} total={data.tracked.length + data.untracked.length} filter={query}
      color={item.color} onFilterCleared={revealSelection} onFilter={(next) => { filteredFolders = new Set(); onFilter(id, next); }}>
      {#snippet tools()}{@render checkbox(all, filtering ? "all matching files" : "all files")}{/snippet}
      <div class={["rows", { "file-tree": listView.tree }]} style:--file-deletion-width={fileDeletionWidth(all)}>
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
          <p role="status">{filtering ? "No matching files" : "No changed files"}</p>
        {/if}
      </div>
    </FileList>
  {/if}
</div>

<style>
  p { color: var(--text2); font-size: var(--text-small); padding: 5px var(--history-file-indent, 0px); margin: 0; overflow-wrap: anywhere; }
  .stash-files :global(.tools) { padding-inline-end: var(--fl-right-inset); }
  .stash-files :global(.tick) { position: relative; margin: 0; }
  .stash-files :global(.tick)::before { content: ""; position: absolute; inset: -5px; }
  .stash-files :global(.tick:hover) { border-color: var(--cap-lane); }
  .stash-files :global(.pickrow.marked:not(.open, :hover, :focus-within)) { background: color-mix(in srgb, var(--cap-lane) 6%, transparent); }
  .stash-files .pickrow > button.name {
    flex-direction: row;
    justify-content: flex-start;
    align-items: center;
    column-gap: var(--fl-folder-gap);
    white-space: nowrap;
  }
  .stash-files .pickrow > button.heading { font-size: var(--text-caption); }
  .heading .triangle { margin-right: -2px; color: var(--text2); }
  .warning { color: var(--orange); display: flex; flex: none; }
  .warning + :global(.path-name .file) { color: var(--orange); }
  .triangle { width: 14px; height: 14px; flex: none; }
  .triangle.open { transform: rotate(90deg); }
  strong { overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
  .group { font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; font-size: var(--text-caption); }
  .count { color: var(--text2); font-size: var(--text-caption); }
</style>
