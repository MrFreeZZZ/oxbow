<script lang="ts">
  import { save } from "@tauri-apps/plugin-dialog";
  import { bytes } from "./unusual";
  import { untrack } from "svelte";
  import { useRepoScope } from "./repoScope";
  import { popoverEscape } from "./popoverEscape";
  // The toolbar's Undo button and its popover: every step Oxbow ran here, newest first. The top
  // one has Undo; any other goes back to right after it with Restore to Here. Its second tab
  // reads git's reflog, which also sees what a terminal or another app did, and finds commits
  // no branch has any more.

  import type { Request } from "./confirm.svelte";
  import { cannotRestore, clearRequest, entryIcon, isRedo, keptUntil, lostUntil, moveIcon, moveText, restoreRequest, undoRequest } from "./oplog.svelte";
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

  let {
    repo,
    run,
    onCompare,
    onShow,
    onBranch,
    onRestore,
    onSeries,
    screen,
    version = 0,
  }: {
    repo: string;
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
    /** Shown as a screen of its own, opened from the sidebar, instead of the toolbar's popover. */
    screen?: typeof oplog.screen;
    version?: number;
  } = $props();

  const view = $derived(screen ?? oplog.menu);
  const reflog = $derived(view.reflog);
  const filters = $derived(reflog.filters);
  const latest = $derived(oplog.entries[0] ?? null);
  /** Nothing is undone or restored from a list that couldn't be read again: it may be out of date. */
  const unread = $derived(oplog.entriesError ? "The Operation Log can’t be read now" : null);
  /** Steps that throw work away get the warning tint, as the design has for a reset. */
  const warn = new Set(["reset", "discard", "drop"]);

  function toggle() {
    oplog.open = !oplog.open;
  }

  $effect(() => {
    if (!screen && oplog.open) untrack(() => oplog.loadOnOpen());
  });

  // One reflog lane per repository. The menu takes it only while showing Git Reflog.
  const menuReadsReflog = $derived(oplog.open && oplog.menu.tab === "reflog");
  let debounce: typeof filters | undefined;
  $effect(() => {
    if (screen ? view.tab !== "reflog" || menuReadsReflog : !menuReadsReflog) return;
    version;
    const owner = view;
    const delay = filters === debounce ? 200 : 0;
    debounce = undefined;
    const pending = setTimeout(() => oplog.loadReflog(owner), delay);
    return () => {
      clearTimeout(pending);
      owner.asked++;
    };
  });

  function setTab(tab: "steps" | "reflog" | "deep") {
    if (view.tab === "deep" && tab !== "deep") oplog.stopScan(view);
    view.tab = tab;
  }

  function applyFilter(source: string, kind: string, text: string, all = filters.allMoves, typing = false) {
    view.filter(source, kind, text, all);
    if (typing) debounce = view.reflog.filters;
  }

  const groups = { commits: "Commits", stashes: "Stashes", files: "Files" } as const;
  const categories = Object.keys(groups) as (keyof typeof groups)[];
  let pageSize = $state(60);
  let preview = $state<{ id: string; text: string | null; loading: boolean } | null>(null);

  async function previewFile(id: string) {
    if (preview?.id === id) { preview = null; return; }
    preview = { id, text: null, loading: true };
    const selected = preview;
    try {
      const text = await scope.api.lostFileText(id);
      if (preview === selected) preview = { id, text, loading: false };
    } catch (err) {
      if (preview === selected) { preview = null; scope.confirm.fail(err); }
    }
  }

  async function saveFile(id: string) {
    try {
      const to = await save({ title: "Save recovered file", defaultPath: "recovered-" + id.slice(0, 7) });
      if (to) {
        await scope.api.saveLostFile(id, to);
        scope.confirm.say("Saved recovered file.", "done");
      }
    } catch (err) { scope.confirm.fail(err); }
  }

  function show(entry: ReflogEntry) {
    oplog.open = false;
    oplog.reflog = reflog.entries;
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

  function restore(entry: OpEntry, after: boolean) {
    const target = stepTarget(oplog.entries, entry.id);
    if (!target || target.after !== after || unread || cannotRestore(entry, after)) return;
    go(after ? restoreRequest(entry, target.later) : undoRequest(entry));
  }

  function series(entry: OpEntry) {
    oplog.open = false;
    onSeries(entry);
  }

  function go(request: Request) {
    oplog.open = false;
    run(request);
  }

</script>

{#snippet failed(what: string, error: string, kept: boolean, loading: boolean, retry: () => void)}
  <div class="read-note" role="alert" title={errorLine(error)}>
    <svg class="icon" viewBox="0 0 16 16"><path d="M8 2.5 14 13H2zM8 6.5v3M8 11.2v.1" /></svg>
    <span class="grow">
      <span class="what">{kept ? `Can’t read ${what} again, so this list may be out of date` : `${what[0].toUpperCase()}${what.slice(1)} can’t be read`}</span>
      <span class="why">{errorLine(error)}</span>
    </span>
    <button class="retry" disabled={loading} onclick={retry}>{loading ? "Reading…" : "Retry"}</button>
  </div>
{/snippet}

{#snippet body()}
  <div class="head">
    <!-- On the screen the toolbar already names it. -->
    {#if !screen}
      <span class="h">Operation Log</span>
      <span class="repo">{repo}</span>
    {/if}
    <span class="grow"></span>
    <div class="segmented" role="tablist" aria-label="Source">
      <button role="tab" aria-selected={view.tab === "steps"} class:on={view.tab === "steps"} onclick={() => setTab("steps")} title="Every step Oxbow ran here, with Undo">Oxbow</button>
      <button role="tab" aria-selected={view.tab === "reflog"} class:on={view.tab === "reflog"} onclick={() => setTab("reflog")} title="Where HEAD and your branches have been, from git's reflog">Git Reflog</button>
      <button role="tab" aria-selected={view.tab === "deep"} class:on={view.tab === "deep"} onclick={() => setTab("deep")}>Deep Recovery</button>
    </div>
  </div>
  {#if view.tab === "deep"}
    {@const result = oplog.recovery}
    <p class="intro">Search local Git objects for work missing from the log. Scanning does not change your files or branches.</p>
    <div class="filters">
      {#each categories as group}
        <button class="button small" aria-pressed={group === view.deep.category} onclick={() => { view.deep.category = group; preview = null; pageSize = 60; }}>
          {groups[group]}{result ? " · " + result[group].length : ""}
        </button>
      {/each}
      <span class="grow"></span>
      {#if oplog.scanning}
        <button class="button small" onclick={() => oplog.stopScan()}>Stop</button>
      {:else}
        <button class="button small primary" onclick={() => { preview = null; pageSize = 60; void oplog.scan(view); }}>{result ? "Scan Again" : "Scan"}</button>
      {/if}
    </div>
    {#if oplog.scanning}<div class="intro" role="status">{oplog.scanning}</div>{/if}
    {#if oplog.scanError}<div class="intro" role="alert">{errorLine(oplog.scanError)}</div>{/if}
    {#if result}
      <div class="list">
        {#if !result[view.deep.category].length}
          <div class="empty">No {groups[view.deep.category].toLowerCase()} found in this scan.</div>
        {:else if view.deep.category === "files"}
          {#each result.files.slice(0, pageSize) as file (file.id)}
            <div class="row">
              <span class="words"><span class="title mono" title={file.id}>{file.id.slice(0, 12)} · {bytes(file.size)}</span><span class="detail">Original name unknown</span></span>
              <button class="button small" onclick={() => previewFile(file.id)}>{preview?.id === file.id ? "Close" : "Preview"}</button>
              <button class="button small" onclick={() => saveFile(file.id)}>Save As…</button>
            </div>
            {#if preview?.id === file.id}
              {#if preview.loading}<p class="intro">Reading…</p>
              {:else if preview.text === null}<p class="intro">Binary, non-UTF-8 or too large to preview. Save As keeps the original bytes.</p>
              {:else}
                {@const text = preview.text}
                <button class="link" onclick={() => navigator.clipboard.writeText(text).then(() => scope.confirm.say("Copied contents.", "done"), (err) => scope.confirm.fail(err))}>Copy Contents</button>
                <pre class="blob">{text || "Empty file"}</pre>
              {/if}
            {/if}
          {/each}
        {:else}
          {#each result[view.deep.category].slice(0, pageSize) as entry (entry.id)}
            <div class="row">
              <span class="tile"><svg class="icon" viewBox="0 0 16 16"><path d={moveIcon(entry)} /></svg></span>
              <span class="words">
                <span class="title" title={entry.summary}>{entry.summary || entry.selector}</span>
                <span class="detail" title={entry.id}>{entry.selector} · {relativeTime(entry.time)} · {entry.kind === "stash" ? "Possible stash" : entry.authorName}</span>
              </span>
              <button class="button small" onclick={() => show(entry)}>Preview</button>
              {#if entry.kind === "stash"}
                <button class="button small" onclick={() => { oplog.open = false; onRestore(entry); }}>Restore Stash…</button>
              {:else}
                <button class="button small" onclick={() => branch(entry)}>Create Branch…</button>
              {/if}
            </div>
          {/each}
        {/if}
      </div>
      <div class="foot">
        <span>Only objects still stored locally can be recovered.</span>
        {#if result[view.deep.category].length > pageSize}
          <button class="link" onclick={() => pageSize += 60}>Load More</button>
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
    <div class="list">
      {#each reflog.entries as entry (entry.remote + ":" + entry.selector)}
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div class="row move" onclick={() => show(entry)}>
          <span class="tile" class:warn={entry.lost}>
            <svg class="icon" viewBox="0 0 16 16"><path d={moveIcon(entry)} /></svg>
          </span>
          <span class="words">
            <span class="line">
              <span class="title" title={entry.summary}>{entry.summary}</span>
              {#if entry.lost}
                <span class="lost" title={entry.lostCount === 1 ? "No branch, tag or remote branch has this commit" : `No branch, tag or remote branch has this commit or the ${entry.lostCount - 1} before it`}>{entry.lostCount > 1 ? `Lost · ${entry.lostCount}` : "Lost"}</span>
              {/if}
            </span>
            <span class="detail" title={`${entry.selector} · ${moveText(entry)}`}><span class="mono">{entry.selector} · {entry.id.slice(0, 7)}</span> · {moveText(entry)}</span>
          </span>
          <span class="when" title={new Date(entry.time * 1000).toLocaleString()}>
            <span>{new Date(entry.time * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
            {#if entry.lost && entry.expires !== null}<span class="until">{lostUntil(entry)}</span>{/if}
          </span>
          <span class="actions">
            <button class="button small compare" title="Show the commit and its changes" aria-label="Show {entry.summary}" onclick={(e) => (e.stopPropagation(), show(entry))}>Show</button>
            {#if entry.lost}
              <button class="button small restore" title="Keep {entry.lostCount === 1 ? 'this commit' : `these ${entry.lostCount} commits`} on a new branch, without a reset" aria-label="Create a branch for {entry.summary}" onclick={(e) => (e.stopPropagation(), branch(entry))}>Create Branch…</button>
            {/if}
          </span>
        </div>
      {:else}
        {#if !reflog.error}
          <div class="empty">
            {#if reflog.loading}Reading Git Reflog…{:else if reflog.empty}No local reflog entries found.{:else if filters.allMoves}No matching moves.{:else}No lost commits found in the selected logs. Try Show All Moves or Deep Recovery.{/if}
          </div>
        {/if}
      {/each}
    </div>
    <div class="foot">
      <span>{reflog.entries.length} of {reflog.total} · Estimated log expiry. Git cleanup may remove lost work.</span>
      {#if reflog.entries.length < reflog.total}
        <button class="link" disabled={reflog.loading} onclick={() => { reflog.limit += 80; oplog.loadReflog(view); }}>Load More</button>
      {/if}
      <button class="link" onclick={() => applyFilter(filters.source, filters.kind, filters.text, !filters.allMoves)}>{filters.allMoves ? "Only Lost Commits" : "Show All Moves"}</button>
    </div>
  {:else}
  <p class="intro">Supported changes are recorded with file snapshots. Snapshots taken during a Git operation can be browsed, but its conflict stages, metadata and rerere records cannot be restored.</p>
  {#if oplog.entriesError}{@render failed("the Operation Log", oplog.entriesError, oplog.entries.length > 0, oplog.loading, () => oplog.load())}{/if}
  <div class="list">
    {#each oplog.entries as entry, i (entry.id)}
      {@const blocked = unread ?? cannotRestore(entry, i > 0)}
      <div class="row" class:top={i === 0}>
        <span class="tile" class:warn={warn.has(entry.kind)}>
          <svg class="icon" viewBox="0 0 16 16"><path d={entryIcon(entry)} /></svg>
        </span>
        <span class="words">
          <span class="title" title={entry.title}>{entry.title}</span>
          <span class="detail" title={`${entry.failed ? "Stopped half way · " : ""}${entry.detail}`}>{entry.failed ? "Stopped half way · " : ""}{entry.detail}</span>
          {#if blocked && !unread}<WhyNote text={blocked} />{/if}
        </span>
        <span class="when" title="File snapshots are kept until then">
          <span>{relativeTime(entry.time)}</span>
          <span class="until">{keptUntil(entry)}</span>
        </span>
        <span class="actions">
          <button
            class="button small compare"
            title={i === 0 ? "Compare the files before this step with now" : "Compare the files right after this step with now"}
            aria-label="Compare {i === 0 ? 'before' : 'after'} “{entry.title}” with now"
            onclick={() => compare(entry)}>Compare</button
          >
          {#if entry.rewrites?.length}
            <button class="button small compare" title="The commits this step rewrote, before beside after (git range-diff)" aria-label="Compare the series “{entry.title}” rewrote" onclick={() => series(entry)}>Compare Series</button>
          {/if}
          {#if i > 0}
            <button class="button small restore" disabled={!!blocked} title={blocked ?? "Back to right after this step"} aria-label="Restore to right after “{entry.title}”" onclick={() => restore(entry, true)}>Restore to Here</button>
          {/if}
        </span>
        {#if i === 0}
          <button class="button small primary" disabled={!!blocked} title={blocked ?? undefined} onclick={() => restore(entry, false)}>
            {isRedo(entry) ? "Redo" : "Undo"}{#if shortcut("undo")}<span class="key">{shortcut("undo")}</span>{/if}
          </button>
        {/if}
      </div>
    {:else}
      {#if !oplog.entriesError}
        <div class="empty">No recorded steps yet. Supported changes Oxbow makes show up here. Git Reflog shows commit and branch moves from other apps.</div>
      {/if}
    {/each}
  </div>
  <div class="foot">
    <span>Snapshots are kept for {prefs.get("oxbow.undo.keepDays")} days. Untracked files over 50 MB and files git ignores are not in them.</span>
    {#if oplog.entries.length && !unread}
      <button class="link" onclick={() => go(clearRequest(oplog.entries.length))}>Clear Log…</button>
    {/if}
  </div>
  {/if}
{/snippet}

{#if screen}
  {@render body()}
{:else}
  <div class="anchor">
    <button
      class="toolbar-control"
      onclick={toggle}
      aria-haspopup="dialog"
      aria-expanded={oplog.open}
      aria-label={latest && !cannotRestore(latest, false) ? `Undo ${latest.title}, open operation log` : "Open operation log"}
      title={latest && !cannotRestore(latest, false) ? withKeys(isRedo(latest) ? "Redo, from the Operation Log" : `Undo “${latest.title}”`, combo("undo")) : "Operation Log"}
    >
      <svg class="icon" viewBox="0 0 16 16"><path d="M5.5 4 2.5 7l3 3M3 7h6.5a3.5 3.5 0 0 1 0 7H7" /></svg>
      <svg class="icon chevron" viewBox="0 0 16 16"><path d="M4 6l4 4 4-4" /></svg>
    </button>
    {#if oplog.open}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div class="catcher" onclick={() => (oplog.open = false)}></div>
      <div class="pop" role="dialog" use:popoverEscape={() => (oplog.open = false)} aria-label="Operation Log">
        {@render body()}
      </div>
    {/if}
  </div>
{/if}

<style>
  .anchor {
    position: relative;
    display: flex;
  }
  .chevron {
    width: 12px;
    height: 12px;
    color: var(--text2);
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
    background: var(--sheet);
    -webkit-backdrop-filter: blur(30px) saturate(1.8);
    backdrop-filter: blur(30px) saturate(1.8);
    border: 0.5px solid var(--glass-border);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
  }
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
  .blob {
    margin: 6px 10px;
    padding: var(--space-3);
    background: var(--field);
    border-radius: var(--radius-m);
    font: var(--text-small) var(--mono);
    max-height: 220px;
    flex-shrink: 0;
    user-select: text;
    overflow: auto;
  }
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
  .list {
    max-height: 400px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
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
  .tile .icon {
    width: 15px;
    height: 15px;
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
  .read-note .icon {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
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
