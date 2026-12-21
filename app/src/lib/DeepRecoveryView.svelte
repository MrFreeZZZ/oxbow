<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import CheckboxMark from "./CheckboxMark.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import { save } from "@tauri-apps/plugin-dialog";
  import { tick, type Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { openMenuWithKey } from "./changesMenu";
  import { activateFile, fileFocusDirection, focusHistoryFileEdge, moveHistoryFileFocus, plainEnter } from "./diffFileNavigation";
  import type { FileFilterState } from "./fileFilter";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import { fileListDefaults } from "./fileListSettings";
  import { fileListViewport } from "./fileListViewport.svelte";
  import FileTree from "./FileTree.svelte";
  import { fileTree, openFileAncestors } from "./fileTree";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import { historyFileAt, historyFileTop, registerHistoryFiles, revealHistoryFile } from "./historyFiles";
  import { listView } from "./listView.svelte";
  import BrowseCode from "./BrowseCode.svelte";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import { filterRecoveredFiles, type RecoveredFile, type SizeBand } from "./operationLogFilters";
  import type { OperationActions } from "./operationLogMenu";
  import OperationTable from "./OperationTable.svelte";
  import { errorLine } from "./reads";
  import { useRepoScope } from "./repoScope";
  import type { ReflogEntry } from "./types";
  import { bytes } from "./unusual";

  let { compact, popover = false, copy, onShow, onBranch, onRestore, viewButtons, toolsHeight = $bindable(0) }: {
    compact: boolean;
    popover?: boolean;
    copy: OperationActions["copy"];
    onShow: (entry: ReflogEntry) => void;
    onBranch: (entry: ReflogEntry) => void;
    onRestore: (entry: ReflogEntry) => void;
    viewButtons?: Snippet;
    toolsHeight?: number;
  } = $props();

  const { oplog, api, confirm } = useRepoScope();
  const view = $derived(popover ? oplog.menu : oplog.screen);
  const deep = $derived(view.deep);
  const result = $derived(oplog.recovery);
  const groups = { commits: "Commits", stashes: "Stashes", files: "Files" };
  const categories = Object.keys(groups) as (keyof typeof groups)[];
  const icons = { commits: "git-commit-horizontal", stashes: "archive", files: "file" } as const;
  const sizes = { all: "All sizes", small: "Under 1 MiB", medium: "1–8 MiB", large: "Over 8 MiB" };
  const category = $derived(deep.category);
  const files = $derived(category === "files");
  const total = $derived(result?.[category].length ?? 0);
  type Entry = RecoveredFile | ReflogEntry;
  const matches = $derived.by(() => {
    if (!result || category === "files") return [];
    const query = deep.filters.text.trim().toLowerCase();
    return result[category].filter(entry => entry.id.includes(query) || entry.summary.toLowerCase().includes(query));
  });
  const rows = $derived(matches.slice(0, deep.limit).map(entry => ({ key: entry.id, entry })));
  const fileMatches = $derived(files && result ? filterRecoveredFiles(result.files, deep.filters, deep.filters.size) : []);
  const fileRows = $derived(fileMatches.slice(0, deep.limit).map(entry => ({ key: entry.id, entry })));
  const count = $derived(files ? fileMatches.length : matches.length);
  const expanded = $derived(fileRows.find(row => row.key === deep.expanded)?.entry);
  let width = $state(0);
  const columns = $derived([
    { key: "id", label: "Commit" },
    { key: "summary", label: "Description", width: Math.round(width * 0.42), priority: 2 },
    { key: "date", label: "Date", width: 160, priority: 1 },
    { key: "actions", label: "", width: 44, priority: 3 },
  ]);
  let table = $state<OperationTable<ReflogEntry>>();
  let list = $state<FileList>();
  let root = $state<HTMLDivElement>();
  const folders = new SvelteSet<string>();
  const filteredFolders = new SvelteSet<string>();
  const closed = $derived(deep.filters.text ? filteredFolders : folders);
  // Only the tree layout sees a hierarchy. Commands and row identity always use the full ID.
  const hierarchy = (id: string) => id.slice(0, 2) + "/" + id;
  const tree = $derived(listView.tree && files ? fileTree(fileRows.map(({ entry }) => ({
    path: hierarchy(entry.id), entry,
  })), "objects", closed, file => file.entry.id) : null);
  const viewport = fileListViewport(undefined, () => tree ?? fileRows);
  const pageSize = fileListDefaults.deepPageSize;
  let anchor: { key: string; offset: number; limit: number } | undefined;

  function toggle(key: string) {
    if (!closed.delete(key)) closed.add(key);
  }

  function filterFiles(next: FileFilterState) {
    if (!deep.filters.text && next.text) {
      const top = root?.scrollTop ?? 0;
      const hit = historyFileAt(viewport.view, top, true);
      anchor = hit && { key: hit.key, offset: top - hit.top, limit: deep.limit };
    }
    filteredFolders.clear();
    deep.filters = { ...deep.filters, text: next.text };
    // A hit on page one of the search can belong to a later page of the full scan.
    const index = deep.selected ? fileMatches.findIndex(file => file.id === deep.selected) : -1;
    const initial = next.text ? pageSize : anchor?.limit ?? pageSize;
    deep.limit = Math.max(initial, Math.ceil((index + 1) / pageSize) * pageSize);
    if (next.text) viewport.view.scrollTo(0);
  }

  function reveal(id: string) {
    if (listView.tree) openFileAncestors(closed, "objects", hierarchy(id));
    void tick().then(() => revealHistoryFile(root, id));
  }

  function restore() {
    const saved = anchor;
    anchor = undefined;
    if (root?.contains(document.activeElement)) return;
    if (deep.selected && fileRows.some(row => row.key === deep.selected)) return reveal(deep.selected);
    if (!saved) return;
    const top = historyFileTop(viewport.view, saved.key);
    if (top !== undefined) viewport.view.scrollTo(top + saved.offset);
  }

  function pick(id: string) {
    deep.selected = id;
    deep.expanded = deep.expanded === id ? null : id;
    reveal(id);
  }

  function filterKey(event: KeyboardEvent) {
    const by = fileFocusDirection(event) || (plainEnter(event) ? 1 : 0);
    if (!by || !root || !(event.target instanceof HTMLElement) || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    focusHistoryFileEdge(root, viewport.view, event.target, by);
  }

  export function focusFileFilter() {
    void list?.focus();
  }

  let menu = $state.raw<{ anchor?: HTMLElement; x?: number; y?: number; label: string; entries: MenuEntry[] }>();
  let wrap = $state(true);
  let zoomed = $state(false);
  const preview = $derived(view.filePreview);

  $effect(() => {
    // The Undo popover owns its scan across category switches.
    if (popover) return;
    const owner = view;
    return () => oplog.stopScan(owner);
  });

  $effect.pre(() => {
    const owner = view;
    const id = deep.expanded;
    zoomed = false;
    if (id && files) void oplog.previewFile(id, owner);
    return () => oplog.clearFilePreview(owner);
  });

  $effect.pre(() => {
    // A text filter hides the preview temporarily. A new scan, category or size resets the target.
    if (deep.expanded && !(files ? result?.files.some(file => file.id === deep.expanded) : rows.some(row => row.key === deep.expanded))) {
      deep.expanded = null;
    }
    if (!result) menu = undefined;
  });

  export function focusRow() {
    void table?.focusRow();
  }

  $effect.pre(() => {
    if (!result || !files) {
      anchor = undefined;
      folders.clear();
      filteredFolders.clear();
    }
  });

  $effect(() => {
    listView.tree;
    if (files && deep.selected) reveal(deep.selected);
  });

  export function escape() {
    if (zoomed) zoomed = false;
    else if (files && deep.filters.text) filterFiles({ text: "" });
    else if (files && deep.expanded) deep.expanded = null;
    else if (table?.closeDetails()) return true;
    else if (deep.filters.text) view.filterDeep({ text: "" });
    else return false;
    return true;
  }

  function recover(entry: ReflogEntry) {
    if (confirm.request) return;
    oplog.open = false;
    if (entry.kind === "stash") onRestore(entry);
    else onBranch(entry);
  }

  function show(entry: ReflogEntry) {
    oplog.open = false;
    oplog.reflog = result?.commits ?? [];
    onShow(entry);
  }

  async function saveFile(id: string) {
    // Capture the original tab's command and full object ID before opening the native dialog.
    const { saveLostFile } = api;
    try {
      const to = await save({ title: "Save recovered file", defaultPath: "recovered-" + id.slice(0, 12) });
      if (!to) return;
      await saveLostFile(id, to);
      confirm.say("Saved recovered file.", "done");
    } catch (error) {
      confirm.say("Couldn’t save recovered file. " + errorLine(String(error)), "error");
    }
  }

  function sizeMenu(anchor: HTMLElement) {
    const entries = (Object.keys(sizes) as SizeBand[]).map(size => ({
      kind: "item" as const, label: sizes[size], checked: deep.filters.size === size, run: () => view.filterDeep({ size }),
    }));
    menu = { anchor, label: "Size", entries };
  }

  function rowMenu(entry: Entry, event: MouseEvent, anchor?: HTMLElement) {
    event.preventDefault();
    const entries: MenuEntry[] = [
      { kind: "item", label: "Preview", icon: "search", run: () => {
        if (!("size" in entry)) return show(entry);
        deep.selected = deep.expanded = entry.id;
        reveal(entry.id);
        void tick().then(() => root?.querySelector<HTMLButtonElement>(`[data-key="${CSS.escape(entry.id)}"]`)?.focus());
      } },
      { kind: "item", label: "Copy Object ID", icon: menuIcons.copy, run: () => copy(entry.id, "Copied the object ID.") },
      { kind: "sep" },
    ];
    if ("size" in entry) {
      entries.push({ kind: "item", label: "Save As…", icon: menuIcons.patch, run: () => saveFile(entry.id) });
    } else {
      const stash = entry.kind === "stash";
      entries.push({ kind: "item", label: stash ? "Restore Stash…" : "Create Branch…",
        icon: stash ? "archive-restore" : menuIcons.newBranch, off: !!confirm.request, run: () => recover(entry) });
    }
    const position = anchor ? { anchor } : { x: event.clientX, y: event.clientY };
    menu = { ...position, label: "Recovery Actions", entries };
  }
</script>

{#snippet leaf(entry: RecoveredFile)}
  <FileListRow fileKey={entry.id} target={{ objectId: entry.id }} data-key={entry.id} selected={deep.selected === entry.id}
    aria-label="Details for {entry.id}" aria-expanded={deep.expanded === entry.id}
    onclick={event => { event.currentTarget.focus({ preventScroll: true }); pick(entry.id); }}
    oncontextmenu={event => rowMenu(entry, event)}
    onkeydown={event => { if (!openMenuWithKey(event)) activateFile(event, () => pick(entry.id), true); }}>
    {#snippet identity()}
      <LucideIcon name="file" size={fileListDefaults.icon} />
      <span class="mono">{entry.id.slice(0, 12)}</span>
      <span class="unknown">Unknown</span>
      <span class="size">{bytes(entry.size)}</span>
    {/snippet}
    {#snippet actions()}
      <button class="toolbar-control" aria-label="Actions for {entry.id}" aria-haspopup="menu" onclick={e => rowMenu(entry, e, e.currentTarget)}>
        <LucideIcon name="ellipsis" size={fileListDefaults.icon} />
      </button>
    {/snippet}
  </FileListRow>
{/snippet}

{#snippet sizePicker()}
  <button class="toolbar-control toolbar-picker" aria-label="Size: {sizes[deep.filters.size]}" aria-haspopup="menu"
    aria-expanded={menu?.label === "Size"} onclick={event => sizeMenu(event.currentTarget)}>
    {sizes[deep.filters.size]} <LucideIcon name="chevron-down" size={16} />
  </button>
{/snippet}

{#if !popover}
  <div class="categories" bind:offsetHeight={toolsHeight} bind:clientWidth={width}>
    <div role="tablist" aria-label="Recovered objects">
      {#each categories as group}
        <button role="tab" aria-selected={category === group}
          onclick={() => { if (group !== category) view.filterDeep({ text: "" }, group); }}>
          <LucideIcon name={icons[group]} size={16} />
          {groups[group]}
          {#if result}<span class="badge">{result[group].length.toLocaleString("en-US")}</span>{/if}
        </button>
      {/each}
    </div>
    <div class="controls">
      {#if files}{@render sizePicker()}{/if}
      {@render viewButtons?.()}
    </div>
  </div>
{/if}

{#if files}
  <div class={["standalone-files expanded-capsule active", { popover }]}>
    <FileList bind:this={list} variant="deep" {total} filter={deep.filters} onFilter={filterFiles} onFilterCleared={restore} onkeydown={filterKey}
      tools={popover ? sizePicker : undefined}>
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions (delegated file navigation) -->
      <div class="list" role="group" aria-label="Files" bind:this={root} {@attach fromAction(viewport.attach, () => true)}
        {@attach fromAction(registerHistoryFiles, () => viewport.view)} onkeydown={event => moveHistoryFileFocus(event, viewport.view)}>
        {#if !result}
          {@render scanNotice()}
        {:else if !fileRows.length}
          <p role="status">{total ? "No matching files." : "No files found in this scan."}</p>
        {:else if tree}
          <div class="diff-list-row diff-list-group">Grouped by object ID prefix</div>
          <FileTree rows={tree} view={viewport.view} onToggle={toggle} unit="object" enterToggles onMenu={event => event.preventDefault()}>
            {#snippet row(file)}{@render leaf(file.entry)}{/snippet}
          </FileTree>
        {:else}
          <HistoryFileRows rows={fileRows} view={viewport.view}>
            {#snippet row(file)}{@render leaf(file.entry)}{/snippet}
          </HistoryFileRows>
        {/if}
      </div>
    </FileList>
  </div>
  {#if expanded}
    {const entry = $derived(expanded)}
    {const text = $derived(preview?.id === entry.id ? preview.text : null)}
    <div class={["file-panel", { zoomed, popover }]}>
      <div class="heading">
        <strong>File Preview</strong>
        {#if text !== null}
          <span>UTF-8</span>
          <label><CheckboxMark on={wrap}><input type="checkbox" bind:checked={wrap} /></CheckboxMark> Wrap Lines</label>
          {const label = $derived(zoomed ? "Exit expanded view" : "Expand preview")}
          <button class="toolbar-control" data-tooltip={label} aria-label={label} onclick={() => zoomed = !zoomed}>
            <LucideIcon name={zoomed ? "minimize-2" : "maximize-2"} size={16} />
          </button>
        {/if}
      </div>
      {#if preview?.id !== entry.id || preview.loading}
        <p role="status">Reading…</p>
      {:else if preview.error}
        <p role="alert">Couldn’t read this object. {errorLine(preview.error)}
          <button class="link" onclick={() => oplog.scan(view)}>Scan Again</button>
        </p>
      {:else if text === null}
        <p>Binary, non-UTF-8 or too large to preview. Save As keeps the original bytes.</p>
      {:else if text === ""}
        <p>Empty file</p>
      {:else}
        <div class="reader">
          <BrowseCode path={entry.id} {text} {wrap} matches={null} at={0} jump={null} scrollToFind={false} />
        </div>
      {/if}
      <div class="buttons">
        {#if !popover}<span><LucideIcon name="info" size={16} /> Git did not keep the original file name.</span>{/if}
        {#if text !== null}<button class="button" onclick={() => copy(text, "Copied contents.")}>Copy Contents</button>{/if}
        <button class="button primary" onclick={() => saveFile(entry.id)}>Save As…</button>
      </div>
    </div>
  {/if}
{:else if !result}
  {@render scanNotice()}
{:else}
  <OperationTable bind:this={table} {rows} {columns} {compact} state={deep} label={groups[category]}
    name={entry => entry.summary + " · " + entry.id} onContext={rowMenu}
    empty={total ? "No matching " + category + "." : "No " + category + " found in this scan."}>
    {#snippet cell(entry, column)}
      {#if column === "id"}
        <LucideIcon name={icons[category]} size={16} />
        <span class="mono" data-tooltip={entry.id}>{entry.id.slice(0, 12)}</span>
      {:else if column === "summary"}
        <span class="truncate" data-tooltip={entry.summary}>{entry.summary}</span>
      {:else if column === "date"}
        <span class="truncate">{new Date(entry.time * 1000).toLocaleString()}</span>
      {/if}
    {/snippet}
    {#snippet actions(entry)}
      <button class="toolbar-control" aria-label="Actions for {entry.id}" aria-haspopup="menu" onclick={e => rowMenu(entry, e, e.currentTarget)}>
        <LucideIcon name="ellipsis" size={16} />
      </button>
    {/snippet}
    {#snippet details(entry)}
      <div class="summary">
        <strong>{entry.summary}</strong>
        <div>{entry.message} · {entry.authorName || entry.authorEmail} · {new Date(entry.time * 1000).toLocaleString()}</div>
        <div class="buttons">
          <span class="mono selectable">{entry.id}</span>
          <button class="button" onclick={() => show(entry)}>Preview</button>
          {#if entry.kind === "stash"}
            <button class="button primary" disabled={!!confirm.request} onclick={() => recover(entry)}>Restore Stash…</button>
          {:else}
            <button class="button primary" disabled={!!confirm.request} onclick={() => recover(entry)}>Create Branch…</button>
          {/if}
        </div>
      </div>
    {/snippet}
  </OperationTable>
{/if}

{#snippet scanNotice()}
  {#if oplog.scanError}
    <p role="alert">Couldn’t scan local Git objects. {errorLine(oplog.scanError)}</p>
  {:else if !result}
    <p>Scan local Git objects for work missing from the log. Scanning does not change your files or branches.</p>
  {/if}
{/snippet}

<footer class={{ popover }}>
  {#if result}
    <span role="status">{count}{count === total ? "" : " of " + total} {total === 1 ? category === "stashes" ? "stash" : category.slice(0, -1) : category}</span>
    {#if deep.limit < count}
      <button class="link" onclick={() => deep.limit += pageSize}>Show More</button>
    {/if}
  {/if}
  <span>Only Git objects still stored locally can be recovered.</span>
</footer>

{#if menu}
  <Menu {...menu} onClose={() => {
    menu?.anchor?.focus();
    menu = undefined;
  }} />
{/if}

<style>
  .standalone-files { --cap-lane: var(--accent); margin-inline: var(--space-3); }
  .standalone-files .toolbar-control:not(.toolbar-picker) { width: var(--history-file-row-height); height: var(--history-file-row-height); padding: 0; justify-content: center; }
  .unknown, .size { font-size: var(--text-small); color: var(--text2); white-space: nowrap; }
  .unknown { flex: 1; }
  .file-panel:not(.zoomed) { flex: none; max-height: 40vh; margin-block: var(--space-2); overflow: auto; }
  .categories, [role=tablist], [role=tab], .controls, .buttons, .buttons span, .heading, label, footer {
    display: flex; align-items: center; gap: var(--space-2);
  }
  .categories { flex-wrap: wrap; padding-inline: var(--space-4); border-block: 1px solid var(--sep); margin-bottom: var(--space-3); }
  [role=tablist] { gap: 0; }
  [role=tab] { min-height: 42px; padding-inline: var(--space-5); }
  [role=tab]:hover { background: var(--row-hover); }
  [role=tab][aria-selected=true] { box-shadow: inset 0 -2px var(--accent); font-weight: 600; }
  .badge { background: var(--field); border-radius: var(--radius-pill); padding: 1px var(--space-2); font-size: var(--text-small); }
  .controls { margin-left: auto; min-height: 38px; }
  .toolbar-picker { color: var(--text); }
  .mono, .truncate { overflow: hidden; text-overflow: ellipsis; }
  .summary, .file-panel { display: flex; flex-direction: column; padding: var(--space-2) var(--space-3); margin-inline: var(--space-2);
    border-radius: var(--radius-m); border: 1px solid var(--sep); background: var(--panel); gap: var(--space-2); overflow-wrap: anywhere; }
  .heading strong { font-size: var(--text-heading); font-weight: 600; }
  .heading span, .summary > div:not(.buttons), p { color: var(--text2); }
  label { margin-left: auto; gap: var(--space-1); }
  .reader { height: clamp(120px, 26vh, 360px); min-height: 3lh; display: flex; flex-direction: column; overflow: hidden; border-radius: var(--radius-s); }
  .zoomed { position: fixed; inset: 0; z-index: 3; margin: 0; visibility: visible; overflow: auto; }
  .zoomed .reader { flex: 1; }
  .buttons, footer { flex-wrap: wrap; gap: var(--space-3); }
  .buttons span { margin-right: auto; }
  .buttons .button { min-width: 108px; }
  p { padding: var(--space-4); text-align: center; margin: 0; overflow-wrap: anywhere; }
  .link { color: var(--accent-text); }
  footer { margin-top: auto; padding: var(--space-2) var(--space-4); min-height: 42px; border-top: 1px solid var(--sep); font-size: var(--text-small); }
  footer span:last-child { margin-left: auto; }
  .standalone-files.popover {
    min-height: calc(2 * var(--history-file-row-height) + var(--fl-filter-padding-top) + var(--fl-filter-padding-bottom));
    max-height: min(320px, 45vh);
  }
  .popover .toolbar-picker { height: var(--history-file-row-height); font-size: var(--text-small); }
  .file-panel.popover:not(.zoomed) { min-height: 110px; }
  .popover:not(.zoomed) .reader { height: 120px; }
  .popover .buttons { justify-content: end; }
  footer.popover { margin-top: var(--space-2); padding-block: var(--space-2) 0; min-height: 24px; }
  @media (max-width: 900px) {
    [role=tab] { padding-inline: var(--space-2); }
    .categories { padding-inline: var(--space-2); }
  }
</style>
