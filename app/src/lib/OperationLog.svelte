<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import OperationList from "./OperationList.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import DeepRecoveryView from "./DeepRecoveryView.svelte";
  import type { OperationActions } from "./operationLogMenu";
  import { fileListDefaults } from "./fileListSettings";
  import { untrack } from "svelte";
  import { useRepoScope } from "./repoScope";
  import { popoverEscape } from "./popoverEscape";
  // The toolbar's Undo button and its popover: every step Oxbow ran here, newest first. The top
  // one has Undo; any other goes back to right after it with Restore to Here. Its second tab
  // reads git's reflog, which also sees what a terminal or another app did, and finds commits
  // no branch has any more.

  import type { Request } from "./confirm.svelte";
  import { cannotRestore, entryIcon, isRedo, keptUntil, lostUntil, moveIcon, moveText } from "./oplog.svelte";
  import { reflogKey } from "./operationLogFilters";
  import { stepTarget } from "./operationLogView";
  import { relativeTime } from "./format";
  import { errorLine } from "./reads";
  import { prefs } from "./prefs.svelte";
  import { shortcut, withKeys } from "./keys";
  import { combo } from "./shortcuts";
  import WhyNote from "./WhyNote.svelte";
  import type { OpEntry, ReflogEntry } from "./types";

  const scope = useRepoScope();
  const { oplog } = scope;
  let stepList = $state<HTMLDivElement>();

  let {
    repo,
    copy,
    run,
    onCompare,
    onShow,
    onBranch,
    onRestore,
    onSeries,
    version = 0,
  }: {
    repo: string;
    copy: OperationActions["copy"];
    run: (request: Request) => void;
    /** Show the repository now beside how it was at a step, in History's details panel. */
    onCompare: (entry: OpEntry, after: boolean) => void;
    /** Show a commit from the reflog: selected in History, or in its details panel when History
     *  doesn't have it. */
    onShow: (entry: ReflogEntry) => void;
    /** Keep a commit from the reflog on a new branch. */
    onBranch: (entry: ReflogEntry) => void;
    onRestore: (entry: ReflogEntry) => void;
    /** The commits a rebase, an amend or Edit Stack rewrote, before beside after. */
    onSeries: (entry: OpEntry) => void;
    version?: number;
  } = $props();

  const view = $derived(oplog.menu);
  const reflog = $derived(view.reflog);
  const filters = $derived(reflog.filters);
  const latest = $derived(oplog.entries[0] ?? null);
  const busy = $derived(oplog.loading || !!scope.confirm.request);
  /** Nothing is undone or restored from a list that couldn't be read again: it may be out of date. */
  const unread = $derived(oplog.entriesError ? "The Operation Log can’t be read now" : null);
  /** Steps that throw work away get the warning tint, as the design has for a reset. */
  const warn = new Set(["reset", "discard", "drop"]);

  function toggle() {
    oplog.open = !oplog.open;
  }

  $effect(() => {
    if (oplog.open) untrack(() => oplog.loadOnOpen());
  });

  $effect(() => {
    version;
    return oplog.watchReflog(view);
  });

  function setTab(tab: "steps" | "reflog" | "deep") {
    if (view.tab === "deep" && tab !== "deep") oplog.stopScan(view);
    view.tab = tab;
  }

  function applyFilter(source: string, kind: string, text: string, all = filters.allMoves, typing = false) {
    view.updateReflog({ source, kind, text, allMoves: all }, typing);
  }

  let recoveryFiles = $state<DeepRecoveryView>();
  $effect(() => {
    if (!oplog.open || view.tab !== "deep") return;
    const owner = view;
    return () => {
      oplog.stopScan(owner);
      owner.filterDeep({ text: "", size: "all" });
    };
  });

  function escape() {
    if (!recoveryFiles?.escape()) oplog.open = false;
  }

  const groups = { commits: "Commits", stashes: "Stashes", files: "Files" } as const;
  const categories = Object.keys(groups) as (keyof typeof groups)[];

  function show(entry: ReflogEntry) {
    oplog.open = false;
    oplog.reflog = view.tab === "deep" ? oplog.recovery?.commits ?? [] : reflog.entries;
    onShow(entry);
  }

  function branch(entry: ReflogEntry) {
    oplog.open = false;
    onBranch(entry);
  }

  function compare(entry: OpEntry) {
    const target = stepTarget(oplog.entries, entry.id);
    if (!target) return;
    oplog.open = false;
    onCompare(entry, target.after);
  }

  async function write(id: string | null, after = false) {
    const opened = stepList;
    if (!opened || !oplog.open || busy || unread || !scope.isActive()) return;
    const entries = oplog.entries;
    if (id !== null && stepTarget(entries, id)?.after !== after) return;
    const request = await oplog.prepareWrite(entries, id);
    if (opened !== stepList || !opened.isConnected || !oplog.open || view.tab !== "steps" || !scope.isActive() || scope.confirm.request) return;
    if (!request) {
      if (!oplog.entriesError) scope.confirm.say("The Operation Log changed. Review the steps and try again.", "warn");
      return;
    }
    oplog.open = false;
    run(request);
  }

  function series(entry: OpEntry) {
    oplog.open = false;
    onSeries(entry);
  }

</script>

{#snippet failed(what: string, error: string, kept: boolean, loading: boolean, retry: () => void)}
  <div class="read-note" role="alert" data-tooltip={errorLine(error)}>
    <LucideIcon name="triangle-alert" size={14} />
    <span class="grow">
      <span class="what">{kept ? `Can’t read ${what} again, so this list may be out of date` : `${what[0].toUpperCase()}${what.slice(1)} can’t be read`}</span>
      <span class="why">{errorLine(error)}</span>
    </span>
    <button class="retry" disabled={loading} onclick={retry}>{loading ? "Reading…" : "Retry"}</button>
  </div>
{/snippet}

{#snippet body()}
  <div class="head">
    <span class="h">Operation Log</span>
    <span class="repo">{repo}</span>
    <span class="grow"></span>
    <div class="segmented" role="tablist" aria-label="Source">
      <button role="tab" aria-selected={view.tab === "steps"} class={{ on: view.tab === "steps" }} onclick={() => setTab("steps")} data-tooltip="Every step Oxbow ran here, with Undo">Oxbow</button>
      <button role="tab" aria-selected={view.tab === "reflog"} class={{ on: view.tab === "reflog" }} onclick={() => setTab("reflog")} data-tooltip="Where HEAD and your branches have been, from git's reflog">Git Reflog</button>
      <button role="tab" aria-selected={view.tab === "deep"} class={{ on: view.tab === "deep" }} onclick={() => setTab("deep")}>Deep Recovery</button>
    </div>
  </div>
  {#if view.tab === "deep"}
    {const result = $derived(oplog.recovery)}
    {#if result || view.deep.category !== "files"}
      <p class="intro">Search local Git objects for work missing from the log. Scanning does not change your files or branches.</p>
    {/if}
    <div class="filters">
      {#each categories as group}
        <button class="button small" aria-pressed={group === view.deep.category}
          onclick={() => { if (group !== view.deep.category) view.filterDeep({ text: "", size: "all" }, group); }}>
          {groups[group]}{result ? " · " + result[group].length : ""}
        </button>
      {/each}
      <span class="grow"></span>
      {#if oplog.scanning}
        <button class="button small" onclick={() => oplog.stopScan()}>Stop</button>
      {:else}
        <button class="button small primary" onclick={() => void oplog.scan(view)}>{result ? "Scan Again" : "Scan"}</button>
      {/if}
    </div>
    {#if oplog.scanning}<div class="intro" role="status">{oplog.scanning}</div>{/if}
    {#if view.deep.category === "files"}
      <DeepRecoveryView bind:this={recoveryFiles} compact popover={true} {copy} {onShow} {onBranch} {onRestore} />
    {:else if oplog.scanError}
      <div class="intro" role="alert">{errorLine(oplog.scanError)}</div>
    {:else if result}
      {#if !result[view.deep.category].length}
        <div class="empty">No {groups[view.deep.category].toLowerCase()} found in this scan.</div>
      {:else}
        {#key view.deep.category}
          <OperationList items={result[view.deep.category].slice(0, view.deep.limit)} keyOf={item => item.id}>
            {#snippet children(entry)}
              <div class="row">
                <span class="tile"><LucideIcon name={moveIcon(entry)} size={15} /></span>
                <span class="words">
                  <span class="title" data-tooltip={entry.summary}>{entry.summary || entry.selector}</span>
                  <span class="detail" data-tooltip={entry.id}>{entry.selector} · {relativeTime(entry.time)} · {entry.kind === "stash" ? "Possible stash" : entry.authorName}</span>
                </span>
                <button class="button small" onclick={() => show(entry)}>Preview</button>
                {#if entry.kind === "stash"}
                  <button class="button small" disabled={busy} onclick={() => { oplog.open = false; onRestore(entry); }}>Restore Stash…</button>
                {:else}
                  <button class="button small" disabled={busy} onclick={() => branch(entry)}>Create Branch…</button>
                {/if}
              </div>
            {/snippet}
          </OperationList>
        {/key}
      {/if}
      <div class="foot">
        <span>Only objects still stored locally can be recovered.</span>
        {#if result[view.deep.category].length > view.deep.limit}
          <button class="link" onclick={() => view.deep.limit += fileListDefaults.deepPageSize}>Load More</button>
        {/if}
      </div>
    {/if}
  {:else if view.tab === "reflog"}
    <p class="intro">
      Search local logs of HEAD, branches and remote-tracking branches.
    </p>
    <div class="filters">
      <select class="button small" aria-label="Reflog source" value={filters.source} onchange={(e) => applyFilter(e.currentTarget.value, filters.kind, filters.text)}>
        <option value="">All sources</option><option value="head">HEAD</option><option value="local">Local branches</option><option value="remote">Remote branches</option>
      </select>
      <select class="button small" aria-label="Reflog action" value={filters.kind} onchange={(e) => applyFilter(filters.source, e.currentTarget.value, filters.text)}>
        <option value="">All actions</option>
        {#each ["Reset", "Amend", "Rebase", "Checkout", "Merge", "Commit", "Pull", "Branch", "Revert"] as action}
          <option value={action.toLowerCase()}>{action}</option>
        {/each}
        <option value="cherry">Cherry-pick</option><option value="forcePush">Force Push</option>
      </select>
      <input type="search" aria-label="Search reflog" placeholder="Search SHA, author or message" value={filters.text} oninput={(e) => applyFilter(filters.source, filters.kind, e.currentTarget.value, filters.allMoves, true)} />
    </div>
    {#if reflog.error}{@render failed("git's reflog", reflog.error, reflog.entries.length > 0, reflog.loading, () => oplog.loadReflog(view))}{/if}
    <OperationList items={reflog.entries} keyOf={reflogKey}>
      {#snippet children(entry)}
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div class="row move" onclick={() => show(entry)}>
          <span class={["tile", { warn: entry.lost }]}>
            <LucideIcon name={moveIcon(entry)} size={15} />
          </span>
          <span class="words">
            <span class="line">
              <span class="title" data-tooltip={entry.summary}>{entry.summary}</span>
              {#if entry.lost}
                <span class="lost" data-tooltip={entry.lostCount === 1 ? "No branch, tag or remote branch has this commit" : `No branch, tag or remote branch has this commit or the ${entry.lostCount - 1} before it`}>{entry.lostCount > 1 ? `Lost · ${entry.lostCount}` : "Lost"}</span>
              {/if}
            </span>
            <span class="detail" data-tooltip={`${entry.selector} · ${moveText(entry)}`}><span class="mono">{entry.selector} · {entry.id.slice(0, 7)}</span> · {moveText(entry)}</span>
          </span>
          <span class="when" data-tooltip={new Date(entry.time * 1000).toLocaleString()}>
            <span>{new Date(entry.time * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
            {#if entry.lost && entry.expires !== null}<span class="until">{lostUntil(entry)}</span>{/if}
          </span>
          <span class="actions">
            <button class="button small compare" data-tooltip="Show the commit and its changes" aria-label="Show {entry.summary}" onclick={(e) => (e.stopPropagation(), show(entry))}>Show</button>
            {#if entry.lost}
              <button class="button small restore" data-tooltip="Keep {entry.lostCount === 1 ? 'this commit' : `these ${entry.lostCount} commits`} on a new branch, without a reset" aria-label="Create a branch for {entry.summary}" onclick={(e) => (e.stopPropagation(), branch(entry))}>Create Branch…</button>
            {/if}
          </span>
        </div>
      {/snippet}
      {#snippet empty()}
        {#if !reflog.error}
          <div class="empty">
            {#if reflog.loading}Reading Git Reflog…{:else if reflog.empty}No local reflog entries found.{:else if filters.allMoves}No matching moves.{:else}No lost commits found in the selected logs. Try Show All Moves or Deep Recovery.{/if}
          </div>
        {/if}
      {/snippet}
    </OperationList>
    <div class="foot">
      <span>{reflog.entries.length} of {reflog.total} · Estimated log expiry. Git cleanup may remove lost work.</span>
      {#if reflog.entries.length < reflog.total}
        <button class="link" disabled={reflog.loading} onclick={() => { reflog.limit += 80; oplog.loadReflog(view); }}>Load More</button>
      {/if}
      <button class="link" onclick={() => applyFilter(filters.source, filters.kind, filters.text, !filters.allMoves)}>{filters.allMoves ? "Only Lost Commits" : "Show All Moves"}</button>
    </div>
  {:else}
  <p class="intro">Stash edits save only the stash list. Snapshots taken during a Git operation can be browsed, but its conflict stages, metadata and rerere records cannot be restored.</p>
  {#if oplog.entriesError}{@render failed("the Operation Log", oplog.entriesError, oplog.entries.length > 0, oplog.loading, () => oplog.load())}{/if}
  <OperationList items={oplog.entries} keyOf={item => item.id} bind:viewport={stepList}>
    {#snippet children(entry, i)}
      {const blocked = $derived(unread ?? oplog.restoreReason(entry, i))}
      <div class={["row", { top: i === 0 }]}>
        <span class={["tile", { warn: warn.has(entry.kind) }]}>
          <LucideIcon name={entryIcon(entry)} size={15} />
        </span>
        <span class="words">
          <span class="title" data-tooltip={entry.title}>{entry.title}</span>
          <span class="detail" data-tooltip={`${entry.failed ? "Stopped half way · " : ""}${entry.detail}`}>{entry.failed ? "Stopped half way · " : ""}{entry.detail}</span>
          {#if blocked && !unread}<WhyNote text={blocked} />{/if}
        </span>
        <span class="when" data-tooltip="This step is kept until then">
          <span>{relativeTime(entry.time)}</span>
          <span class="until">{keptUntil(entry)}</span>
        </span>
        <span class="actions">
          {#if entry.before.worktree}
            <button
              class="button small compare"
              data-tooltip={i === 0 ? "Compare the files before this step with now" : "Compare the files right after this step with now"}
              aria-label="Compare {i === 0 ? 'before' : 'after'} “{entry.title}” with now"
              onclick={() => compare(entry)}>Compare</button
            >
          {/if}
          {#if entry.rewrites?.length}
            <button class="button small compare" data-tooltip="The commits this step rewrote, before beside after (git range-diff)" aria-label="Compare the series “{entry.title}” rewrote" onclick={() => series(entry)}>Compare Series</button>
          {/if}
          {#if i > 0}
            <button class="button small restore" disabled={!!blocked || busy} data-tooltip={blocked ?? "Back to right after this step"} aria-label="Restore to right after “{entry.title}”" onclick={() => write(entry.id, true)}>Restore to Here</button>
          {/if}
        </span>
        {#if i === 0}
          <button class="button small primary" disabled={!!blocked || busy} data-tooltip={blocked ?? undefined} onclick={() => write(entry.id)}>
            {isRedo(entry) ? "Redo" : "Undo"}{#if shortcut("undo")}<span class="key">{shortcut("undo")}</span>{/if}
          </button>
        {/if}
      </div>
    {/snippet}
    {#snippet empty()}
      {#if !oplog.entriesError}
        <div class="empty">No recorded steps yet. Supported changes Oxbow makes show up here. Git Reflog shows commit and branch moves from other apps.</div>
      {/if}
    {/snippet}
  </OperationList>
  <div class="foot">
    <span>Snapshots are kept for {prefs.get("oxbow.undo.keepDays")} days. Untracked files over 50 MB and files git ignores are not in them.</span>
    {#if oplog.entries.length && !unread}
      <button class="link" disabled={busy} onclick={() => write(null)}>Clear Log…</button>
    {/if}
  </div>
  {/if}
{/snippet}

<div class="anchor">
  <button
    class="toolbar-control"
    onclick={toggle}
    aria-haspopup="dialog"
    aria-expanded={oplog.open}
    aria-label={latest && !cannotRestore(latest, false) ? `Undo ${latest.title}, open operation log` : "Open operation log"}
    data-tooltip={latest && !cannotRestore(latest, false) ? withKeys(isRedo(latest) ? "Redo, from the Operation Log" : `Undo “${latest.title}”`, combo("undo")) : "Operation Log"}
  >
    <LucideIcon name="undo-2" />
    <LucideIcon name="chevron-down" size={12} color="var(--text2)" />
  </button>
  {#if oplog.open}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="catcher" onclick={() => (oplog.open = false)}></div>
    <div class="pop" role="dialog" {@attach fromAction(popoverEscape, () => escape)} aria-label="Operation Log">
      {@render body()}
    </div>
  {/if}
</div>

<style>
  .anchor {
    position: relative;
    display: flex;
  }
  .catcher {
    position: fixed;
    inset: 0;
    z-index: 19;
  }
  .pop {
    position: absolute;
    right: 0;
    top: calc(100% + 6px);
    z-index: 20;
    width: 520px;
    max-height: calc(100vh - 100px);
    max-width: calc(100vw - 32px);
    padding: 14px 8px 8px;
    border-radius: var(--radius-sheet);
    border: 0.5px solid var(--glass-border);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
  }
  /* Keep fixed menus and the expanded preview positioned against the window. */
  .pop::before {
    content: "";
    position: absolute;
    inset: 0;
    z-index: -1;
    border-radius: inherit;
    background: var(--sheet);
    -webkit-backdrop-filter: blur(30px) saturate(1.8);
    backdrop-filter: blur(30px) saturate(1.8);
  }
  .pop:has(:global(.standalone-files)) { overflow: auto; }
  .head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 0 10px;
  }
  .h {
    font-size: var(--text-heading);
    font-weight: 700;
  }
  .repo {
    min-width: 0;
    font-size: var(--text-small);
    color: var(--text2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .grow {
    flex-grow: 1;
  }
  .head {
    align-items: center;
  }
  .segmented button {
    height: 22px;
    min-width: 54px;
    padding: 0 10px;
    font-size: var(--text-small);
    font-weight: 500;
    white-space: nowrap;
  }
  .filters button[aria-pressed="true"] { background: var(--side-sel); }
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 0 10px 8px;
  }
  .filters select {
    border: 0;
  }
  .filters input {
    flex: 1 1 160px;
    min-width: 0;
    border: 0;
    border-radius: var(--radius-m);
    background: var(--field);
    color: var(--text);
    padding: 0 8px;
    height: 26px;
    font-size: var(--text-small);
  }
  .move {
    cursor: default;
  }
  .line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .line .title {
    min-width: 0;
  }
  .lost {
    flex-shrink: 0;
    height: 17px;
    padding: 0 7px;
    border-radius: var(--radius-pill);
    display: inline-flex;
    align-items: center;
    font-size: var(--text-caption);
    font-weight: 500;
    background: var(--orange-soft);
    color: var(--orange);
  }
  .mono {
    font-family: var(--mono);
    font-size: var(--text-caption);
  }
  .intro {
    margin: 4px 10px 8px;
    font-size: var(--text-small);
    line-height: 1.4;
    color: var(--text2);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 46px;
    padding: 6px 10px;
    border-radius: var(--radius-l);
  }
  .row:hover,
  .row.top {
    background: var(--field);
  }
  .tile {
    width: 30px;
    height: 30px;
    flex-shrink: 0;
    border-radius: var(--radius-pill);
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--side-sel);
    color: var(--icon);
  }
  .tile.warn {
    background: var(--orange-soft);
    color: var(--orange);
  }
  .words {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .words span {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .title {
    font-weight: 600;
  }
  .detail {
    font-size: var(--text-small);
    color: var(--text2);
  }
  .when {
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 1px;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .until {
    font-size: var(--text-caption);
    opacity: 0.8;
  }
  /* A row's actions show on hover, and as the keyboard reaches them: folded to no width, not
     display: none, so Tab still stops on them. The time stays beside them. */
  .actions {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: 0;
    overflow: hidden;
    opacity: 0;
  }
  .row:hover .actions,
  .row:focus-within .actions {
    max-width: 380px;
    opacity: 1;
    /* Room for the focus ring of the buttons. */
    overflow: visible;
  }
  .row:focus-within {
    background: var(--field);
  }
  .move:hover .lost,
  .move:focus-within .lost {
    display: none;
  }
  .move .compare,
  .move .restore {
    min-width: 58px;
    justify-content: center;
  }

  .key {
    opacity: 0.75;
    font-size: var(--text-caption);
  }
  /* While the actions show, the time keeps its first line: when the step was. */
  .row:hover .until,
  .row:focus-within .until {
    display: none;
  }
  button:disabled {
    opacity: 0.45;
  }
  .read-note {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 4px 6px;
    padding: 6px 8px 6px 10px;
    border-radius: var(--radius-m);
    background: color-mix(in srgb, var(--orange) 9%, transparent);
    color: var(--orange);
    font-size: var(--text-small);
  }
  .read-note .grow {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .read-note .what {
    font-weight: 600;
  }
  .read-note .why {
    color: var(--text2);
    font-size: var(--text-caption);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .retry {
    flex-shrink: 0;
    padding: 2px 8px;
    border-radius: var(--radius-s);
    color: var(--accent-text);
    font-size: var(--text-small);
    font-weight: 600;
  }
  .retry:disabled {
    color: var(--text2);
  }
  .empty {
    padding: 14px 10px;
    font-size: var(--text-small);
    line-height: 1.45;
    color: var(--text2);
  }
  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-top: 6px;
    padding: 8px 10px 4px;
    border-top: 1px solid var(--sep);
    font-size: var(--text-small);
    color: var(--text2);
  }
  .link {
    flex-shrink: 0;
    color: var(--accent-text);
    font-size: var(--text-small);
  }
</style>
