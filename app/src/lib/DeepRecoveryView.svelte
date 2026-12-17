<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  import { save } from "@tauri-apps/plugin-dialog";
  import { tick, type Snippet } from "svelte";
  import BrowseCode from "./BrowseCode.svelte";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import { filterRecoveredFiles, type RecoveredFile, type SizeBand } from "./operationLogFilters";
  import type { OperationActions } from "./operationLogMenu";
  import OperationTable from "./OperationTable.svelte";
  import { errorLine } from "./reads";
  import { useRepoScope } from "./repoScope";
  import type { ReflogEntry } from "./types";
  import { bytes } from "./unusual";

  let { compact, copy, onShow, onBranch, onRestore, viewButtons, toolsHeight = $bindable(0) }: {
    compact: boolean;
    copy: OperationActions["copy"];
    onShow: (entry: ReflogEntry) => void;
    onBranch: (entry: ReflogEntry) => void;
    onRestore: (entry: ReflogEntry) => void;
    viewButtons: Snippet;
    toolsHeight: number;
  } = $props();

  const { oplog, api, confirm } = useRepoScope();
  const view = $derived(oplog.screen);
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
  const matches = $derived.by((): Entry[] => {
    if (!result) return [];
    const { text, size } = deep.filters;
    if (category === "files") return filterRecoveredFiles(result.files, text, size);
    const query = text.trim().toLowerCase();
    return result[category].filter(entry => entry.id.includes(query) || entry.summary.toLowerCase().includes(query));
  });
  const rows = $derived(matches.slice(0, deep.limit).map(entry => ({ key: entry.id, entry })));
  const actionColumn = { key: "actions", label: "", width: 44, priority: 3 };
  let width = $state(0);
  const columns = $derived([
    { key: "id", label: files ? "Object ID" : "Commit" },
    ...(files ? [
      { key: "size", label: "Size", width: Math.min(136, Math.max(90, Math.round(width * 0.14))), priority: 2 },
      { key: "name", label: "Original name", width: Math.round(width * 0.5), priority: 1 },
    ] : [
      { key: "summary", label: "Description", width: Math.round(width * 0.42), priority: 2 },
      { key: "date", label: "Date", width: 160, priority: 1 },
    ]),
    actionColumn,
  ]);
  let table = $state<OperationTable<Entry>>();
  let menu = $state.raw<{ anchor?: HTMLElement; x?: number; y?: number; label: string; entries: MenuEntry[] }>();
  let wrap = $state(true);
  let zoomed = $state(false);
  const preview = $derived(oplog.filePreview);

  $effect(() => {
    const owner = view;
    return () => oplog.stopScan(owner);
  });

  $effect.pre(() => {
    const id = deep.expanded;
    zoomed = false;
    if (id && files) void oplog.previewFile(id);
    return () => oplog.clearFilePreview();
  });

  $effect.pre(() => {
    if (deep.expanded && !rows.some(row => row.key === deep.expanded)) deep.expanded = null;
    if (!result) menu = undefined;
  });

  export function focusRow() {
    void table?.focusRow();
  }

  export function escape() {
    if (zoomed) zoomed = false;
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
        void tick().then(() => table?.focusRow(entry.id));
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
    {#if files}
      <button class="toolbar-control toolbar-picker" aria-label="Size: {sizes[deep.filters.size]}" aria-haspopup="menu"
        aria-expanded={menu?.label === "Size"} onclick={event => sizeMenu(event.currentTarget)}>
        {sizes[deep.filters.size]} <LucideIcon name="chevron-down" size={16} />
      </button>
    {/if}
    {@render viewButtons()}
  </div>
</div>

{#if oplog.scanError}
  <p role="alert">Couldn’t scan local Git objects. {errorLine(oplog.scanError)}</p>
{:else if !result}
  <p>Scan local Git objects for work missing from the log. Scanning does not change your files or branches.</p>
{:else}
  <OperationTable bind:this={table} {rows} {columns} {compact} state={deep} label={groups[category]}
    name={entry => "size" in entry ? entry.id : entry.summary + " · " + entry.id} onContext={rowMenu}
    empty={total ? "No matching " + category + "." : "No " + category + " found in this scan."}>
    {#snippet cell(entry, column)}
      {#if column === "id"}
        <LucideIcon name={icons[category]} size={16} />
        <span class="mono" title={entry.id}>{entry.id.slice(0, 12)}</span>
      {:else if column === "size" && "size" in entry}
        <span class="mono">{bytes(entry.size)}</span>
      {:else if column === "name"}
        Unknown
      {:else if column === "summary" && "summary" in entry}
        <span class="truncate" title={entry.summary}>{entry.summary}</span>
      {:else if column === "date" && "time" in entry}
        <span class="truncate">{new Date(entry.time * 1000).toLocaleString()}</span>
      {/if}
    {/snippet}
    {#snippet actions(entry)}
      <button class="toolbar-control" aria-label="Actions for {entry.id}" aria-haspopup="menu" onclick={e => rowMenu(entry, e, e.currentTarget)}>
        <LucideIcon name="ellipsis" size={16} />
      </button>
    {/snippet}
    {#snippet details(entry)}
      {#if "size" in entry}
        {@const text = preview?.id === entry.id ? preview.text : null}
        <div class="file-panel" class:zoomed>
          <div class="heading">
            <strong>File Preview</strong>
            {#if text !== null}
              <span>UTF-8</span>
              <label><input type="checkbox" bind:checked={wrap} /> Wrap Lines</label>
              {@const label = zoomed ? "Exit expanded view" : "Expand preview"}
              <button class="toolbar-control" title={label} aria-label={label} onclick={() => zoomed = !zoomed}>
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
            <span><LucideIcon name="info" size={16} /> Git did not keep the original file name.</span>
            {#if text !== null}<button class="button" onclick={() => copy(text, "Copied contents.")}>Copy Contents</button>{/if}
            <button class="button primary" onclick={() => saveFile(entry.id)}>Save As…</button>
          </div>
        </div>
      {:else}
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
      {/if}
    {/snippet}
  </OperationTable>
{/if}

<footer>
  {#if result}
    <span role="status">{matches.length}{matches.length === total ? "" : " of " + total} {total === 1 ? category === "stashes" ? "stash" : category.slice(0, -1) : category}</span>
    {#if rows.length < matches.length}
      <button class="link" onclick={() => deep.limit += 60}>Show More</button>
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
  .controls .toolbar-picker { color: var(--text); }
  .mono, .truncate { overflow: hidden; text-overflow: ellipsis; }
  .summary, .file-panel { display: flex; flex-direction: column; padding: var(--space-2) var(--space-3); margin-inline: var(--space-2);
    border-radius: var(--radius-m); border: 1px solid var(--sep); background: var(--panel); gap: var(--space-2); overflow-wrap: anywhere; }
  .heading strong { font-size: var(--text-heading); font-weight: 600; }
  .heading span, .summary > div:not(.buttons), p { color: var(--text2); }
  label { margin-left: auto; gap: var(--space-1); }
  input { accent-color: var(--accent); width: 16px; height: 16px; margin: 0; }
  .reader { height: clamp(120px, 26vh, 360px); min-height: 0; display: flex; flex-direction: column; overflow: hidden; border-radius: var(--radius-s); }
  .zoomed { position: fixed; inset: 0; z-index: 3; margin: 0; visibility: visible; overflow: auto; }
  .zoomed .reader { flex: 1; }
  .buttons, footer { flex-wrap: wrap; gap: var(--space-3); }
  .buttons span { margin-right: auto; }
  .buttons .button { min-width: 108px; }
  p { padding: var(--space-4); text-align: center; margin: 0; overflow-wrap: anywhere; }
  .link { color: var(--accent-text); }
  footer { margin-top: auto; padding: var(--space-2) var(--space-4); min-height: 42px; border-top: 1px solid var(--sep); font-size: var(--text-small); }
  footer span:last-child { margin-left: auto; }
  @media (max-width: 900px) {
    [role=tab] { padding-inline: var(--space-2); }
    .categories { padding-inline: var(--space-2); }
  }
</style>
