<script lang="ts">
  import { tick } from "svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import CommitPanel from "./CommitPanel.svelte";
  import { shortId } from "./format";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import { reflogActions, reflogKey } from "./operationLogFilters";
  import type { OperationActions } from "./operationLogMenu";
  import type { OperationColumn, OperationRow } from "./operationLogView";
  import OperationTable from "./OperationTable.svelte";
  import { lostRow, moveIcon, moveText } from "./oplog.svelte";
  import { useRepoScope } from "./repoScope";
  import type { HistoryRow, ReflogEntry } from "./types";

  const { oplog, confirm, isActive } = useRepoScope();
  let { rows, clock, today, compact, time, lookup, moveColor, branchName, copy, onCommit, onShow, onBranch, version, onDeep }: {
    rows: OperationRow<ReflogEntry>[];
    clock: Intl.DateTimeFormat;
    today: number;
    compact: boolean;
    time?: OperationColumn;
    lookup: (id: string) => HistoryRow | undefined;
    moveColor: (entry: ReflogEntry) => number;
    branchName: string | null;
    copy: OperationActions["copy"];
    onCommit: (id: string) => void;
    onShow: (entry: ReflogEntry) => void;
    onBranch: (entry: ReflogEntry) => void;
    version: number;
    onDeep: () => void;
  } = $props();

  let table = $state<OperationTable<ReflogEntry>>();
  let menu = $state.raw<{ x: number; y: number; entry: ReflogEntry }>();
  const view = $derived(oplog.screen);
  const log = $derived(view.reflog);
  const columns = $derived([
    ...(time ? [time] : []),
    { key: "ref", label: "Reference", width: 164, priority: 3 },
    { key: "action", label: "Action", width: 150, priority: 2 },
    { key: "commit", label: "Commit", width: 124, priority: 1 },
    { key: "status", label: "Status" },
  ]);
  const calendar = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });

  $effect(() => {
    version;
    today;
    if (isActive()) return oplog.watchReflog(view);
  });

  $effect.pre(() => {
    // A hidden tab releases its page. Only a fresh result can invalidate a row.
    if (!log.loaded) return;
    if (!log.expanded) log.details = "overview";
    else if (!rows.some(row => row.key === log.expanded)) log.expanded = null;
  });

  export function focusRow() {
    void table?.focusRow();
  }

  export function closeDetails() {
    return table?.closeDetails();
  }

  function show(entry: ReflogEntry) {
    oplog.open = false;
    oplog.reflog = log.entries;
    onShow(entry);
  }

  function branch(entry: ReflogEntry) {
    if (confirm.request) return;
    oplog.open = false;
    onBranch(entry);
  }

  function openChanges(entry: ReflogEntry) {
    const key = reflogKey(entry);
    if (!rows.some(row => row.key === key)) return;
    log.details = "changes";
    log.selected = log.expanded = key;
  }

  function rowMenu(entry: ReflogEntry, event: MouseEvent) {
    event.preventDefault();
    menu = { x: event.clientX, y: event.clientY, entry };
  }

  function closeMenu() {
    if (!menu) return;
    const key = reflogKey(menu.entry);
    menu = undefined;
    void tick().then(() => table?.focusRow(key));
  }

  function rowEntries(entry: ReflogEntry): MenuEntry[] {
    return [
      { kind: "item", label: "Open Changes", icon: "file-diff", run: () => openChanges(entry) },
      { kind: "item", label: "Show in History", icon: menuIcons.history, run: () => show(entry) },
      { kind: "item", label: "Copy SHA", icon: menuIcons.copy, run: () => copy(entry.id, "Copied the commit SHA.") },
      { kind: "sep" },
      { kind: "item", label: "Create Branch…", icon: menuIcons.newBranch, off: !!confirm.request, run: () => branch(entry) },
    ];
  }

  $effect.pre(() => {
    if (!menu) return;
    const key = reflogKey(menu.entry);
    if (!rows.some(row => row.key === key)) menu = undefined;
  });
</script>

{#if log.error}
  <div class="notice" role="alert">
    Couldn’t read Git Reflog. {log.error} {rows.length ? "Showing the last successful read." : ""}
    <button class="link" disabled={log.loading} onclick={() => oplog.loadReflog(view)}>Retry</button>
  </div>
{/if}
<OperationTable bind:this={table} {rows} {columns} {compact} state={log} label="Git Reflog" onContext={rowMenu}
  name={entry => entry.selector + " · " + entry.summary + (entry.lost ? " · Lost" : "")}
  empty={log.loading ? "Reading Git Reflog…" : log.error ? "" : log.empty ? "No local reflog entries found."
    : log.filters.allMoves ? "No matching moves." : "No lost commits found. Turn off Lost only or open Deep Recovery."}>
  {#snippet cell(entry, column)}
    {#if column === "time"}
      <span class="mono" data-tooltip={new Date(entry.time * 1000).toLocaleString()}>{clock.format(entry.time * 1000)}</span>
    {:else if column === "ref"}
      <span class="mono" data-tooltip={entry.selector}>{entry.selector}</span>
    {:else if column === "action"}
      <LucideIcon name={moveIcon(entry)} size={16} />
      <span class="truncate" data-tooltip={entry.message}>{reflogActions[entry.kind] ?? moveText(entry)}</span>
    {:else if column === "commit"}
      <span class="mono" data-tooltip={entry.id}>{shortId(entry.id)}</span>
    {:else}
      <span class="truncate" data-tooltip={entry.summary}>{entry.summary}</span>
      {#if entry.lost}<span class="lost">Lost</span>{/if}
    {/if}
  {/snippet}
  {#snippet details(entry)}
    {const changes = $derived(log.details === "changes")}
    <div class="detail-panel">
      <div class="tabs">
        <button aria-current={!changes ? "page" : undefined} onclick={() => log.details = "overview"}>Overview</button>
        <button aria-current={changes ? "page" : undefined} onclick={() => log.details = "changes"}>Changes</button>
        {#if !changes}
          <button class="link" data-tooltip={entry.id} onclick={() => copy(entry.id, "Copied the commit SHA.")}>
            <LucideIcon name="copy" size={16} /> Copy SHA
          </button>
        {/if}
      </div>
      {#if changes}
        <div class="changes">
          <CommitPanel variant="reflog" row={lostRow(entry, moveColor(entry))} childIds={[]} {lookup} {version}
            onSelect={onCommit} inHead={entry.lost ? () => false : null} />
        </div>
      {:else}
        <div class="summary">
          <h3>{entry.summary}</h3>
          <div class="byline">
            <span class="mono" data-tooltip={entry.id}>{shortId(entry.id)}</span> ·
            <span data-tooltip={entry.authorEmail}>{entry.authorName || entry.authorEmail}</span> ·
            {calendar.format(entry.time * 1000)} at {clock.format(entry.time * 1000)}
          </div>
          <div class="context">
            <div class="graph">
              {#if entry.parents.length === 1}
                <div class="point">
                  <span class="dot"></span>
                  <span class="mono" data-tooltip={entry.parents[0]}>{shortId(entry.parents[0])}</span>
                  Parent
                </div>
              {/if}
              <div class={["point", { warn: entry.lost }]}>
                <span class="dot"></span>
                <span class="mono" data-tooltip={entry.id}>{shortId(entry.id)}</span>
                {entry.lost ? "Lost commit" : "Commit"}
              </div>
            </div>
            <div class="note">
              <div class="move" data-tooltip={entry.message}><span class="mono">{entry.selector}</span> · {moveText(entry)}</div>
              {#if entry.lost}
                No branch contains this commit.
                {#if entry.within}
                  It’s also in the history of <span class="mono" data-tooltip={entry.within}>{shortId(entry.within)}</span>.
                {/if}
                <div>Create a branch to keep {entry.lostCount > 1 ? "all " + entry.lostCount + " commits" : "it"}
                  {branchName ? "without switching away from " + branchName : "without switching"}.</div>
              {/if}
            </div>
          </div>
          <div class="buttons">
            {#if entry.expires !== null}
              <span class="expiry" data-tooltip="Estimated reflog expiry. Git cleanup may remove lost work.">
                <LucideIcon name="clock" size={16} /> Estimated expiry · {calendar.format(entry.expires * 1000)}
              </span>
            {/if}
            <button class="button" onclick={() => show(entry)}>Show in History</button>
            <button class="button primary" disabled={!!confirm.request} aria-label="Create a branch for {entry.summary}"
              onclick={() => branch(entry)}>
              <LucideIcon name="git-branch-plus" size={16} /> Create Branch…
            </button>
          </div>
        </div>
      {/if}
    </div>
  {/snippet}
</OperationTable>
{#if menu}
  <Menu x={menu.x} y={menu.y} label="Reflog Actions" entries={rowEntries(menu.entry)} onClose={closeMenu} />
{/if}
<footer>
  <span role="status">{rows.length.toLocaleString("en-US")} of {log.total.toLocaleString("en-US")}
    {log.filters.allMoves ? log.total === 1 ? "move" : "moves" : log.total === 1 ? "lost commit" : "lost commits"}</span>
  {#if rows.length < log.total}
    <button class="link" disabled={log.loading} onclick={() => { log.limit += 80; void oplog.loadReflog(view); }}>Load More</button>
  {/if}
  <button class="link deep" onclick={onDeep}>Open Deep Recovery <LucideIcon name="arrow-up-right" size={16} /></button>
</footer>

<style>
  .truncate, .mono { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .lost { margin: 0 var(--space-2) 0 auto; padding: 1px var(--space-3); color: var(--orange); font-size: var(--text-small);
    border-radius: var(--radius-s); border: 1px solid currentColor; background: var(--orange-soft); }
  .detail-panel { padding: 0 var(--space-6) var(--space-3) 40px; margin-inline: 5px; box-shadow: inset 0 -0.5px var(--sep); }
  .tabs, .tabs button, .context, .buttons, .expiry, footer, .deep { display: flex; align-items: center; gap: var(--space-2); }
  .tabs { gap: 0; border-bottom: 1px solid var(--sep); flex-wrap: wrap; }
  .tabs button { padding-inline: var(--space-5); min-height: 32px; }
  .tabs [aria-current] { box-shadow: inset 0 -2px var(--accent); font-weight: 600; }
  .tabs button:hover { background: var(--row-hover); }
  .tabs .link, .deep { margin-left: auto; }
  .changes { position: relative; height: clamp(320px, 55vh, 640px); min-width: 0; overflow: auto; }
  .summary { padding: var(--space-3) 0 var(--space-1) var(--space-2); overflow-wrap: anywhere; }
  h3 { margin: 0; font-size: var(--text-title); font-weight: 600; }
  .byline, .move { margin-block: var(--space-1); color: var(--text2); }
  .context { margin-block: var(--space-4); gap: var(--space-5); }
  .graph { flex: 0 0 42%; display: flex; justify-content: center; }
  .point { position: relative; display: flex; flex-direction: column; align-items: center; gap: 2px; width: 50%; color: var(--accent-text); }
  .point.warn { color: var(--orange); }
  .point .mono { color: var(--text); }
  .point + .point::before { content: ""; position: absolute; top: 7px; width: 100%; right: 50%; border-top: 1px dashed var(--text2); }
  .dot { z-index: 1; width: 14px; height: 14px; border-radius: 50%; background: var(--win); border: 2px solid currentColor; margin-bottom: 5px; }
  .point:first-child:not(:only-child) .dot { background: var(--accent); box-shadow: 0 0 0 2px var(--win), 0 0 0 3px var(--accent); }
  .note { min-width: 0; padding-left: var(--space-5); border-left: 1px solid var(--sep); }
  .buttons { flex-wrap: wrap; justify-content: flex-end; gap: var(--space-3); }
  .expiry { margin-right: auto; font-size: var(--text-small); }
  footer { flex: none; height: 42px; gap: var(--space-4); padding-inline: var(--space-4); border-top: 1px solid var(--sep); font-size: var(--text-small); }
  .link { color: var(--accent-text); }
  button:disabled { opacity: 0.45; }
  .notice { padding: 6px 16px; background: var(--hover-wash); border-bottom: 1px solid var(--sep); overflow-wrap: anywhere; }
  @media (max-width: 900px) {
    .detail-panel, .tabs button { padding-inline: var(--space-2); }
    .context { flex-direction: column; align-items: stretch; }
    .note { border: 0; padding-left: 0; }
  }
</style>
