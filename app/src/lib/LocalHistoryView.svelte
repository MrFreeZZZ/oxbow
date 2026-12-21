<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { openMenuWithKey } from "./changesMenu";
  import { useRepoScope } from "./repoScope";
  import { SvelteSet } from "svelte/reactivity";
  import { activateFile, fileFocusDirection, focusHistoryFileEdge, moveHistoryFileFocus } from "./diffFileNavigation";
  import { compileFileFilter, fileFilterCount, hasFileFilter, type FileFilterState } from "./fileFilter";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import { fileListViewport } from "./fileListViewport.svelte";
  import FileTree from "./FileTree.svelte";
  import { fileTree, openFileAncestors } from "./fileTree";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import { registerHistoryFiles, revealHistoryFile } from "./historyFiles";
  import { listView } from "./listView.svelte";
  // Local History: every version of a file saved in the working copy lately, of every file,
  // newest first under the day it was saved, so even a file deleted since, or never added to git,
  // can be found and restored. A version shows what it changed, as in File History.

  import { tick, untrack } from "svelte";
  import { lane } from "./format";
  import { prefs } from "./prefs.svelte";
  import { byDay, keyOf, MAX_LISTED_ALL } from "./localHistory";
  import { localVersionEntries as localVersionEntriesInRepo } from "./localHistoryMenu";
  import type { LocalHistoryProblem, LocalVersion } from "./types";
  import LocalVersionView from "./LocalVersionView.svelte";
  import Menu, { type MenuEntry } from "./Menu.svelte";

  const scope = useRepoScope();
  const { api } = scope;
  const localVersionEntries = localVersionEntriesInRepo.bind(null, scope);

  let {
    color,
    version = 0,
  }: {
    /** The checked-out branch's color, for the diffs. */
    color: number;
    /** Goes up on every reload: new saves come in. */
    version?: number;
  } = $props();

  let versions = $state.raw<LocalVersion[] | null>(null);
  let error = $state<string | null>(null);
  /** Versions saved that couldn't be written yet, and why. */
  let problem = $state<LocalHistoryProblem | null>(null);
  let picked = $state<string | null>(null);
  let comparing = $state(false);
  let filter = $state.raw<FileFilterState>({ text: "" });
  let menu = $state<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  let list = $state<HTMLDivElement>();

  $effect(() => {
    version;
    let stale = false;
    untrack(() =>
      api.localHistoryAll().then(
        (all) => {
          if (stale) return;
          versions = all;
          error = null;
          if (!picked && all.length) choose(all[0]);
        },
        (err) => { if (!stale) error = String(err); },
      ),
    );
    untrack(() =>
      api.localHistoryProblem().then(
        (p) => { if (!stale) problem = p; },
        () => { if (!stale) problem = null; },
      ),
    );
    return () => { stale = true; };
  });

  const folders = new SvelteSet<string>();
  const filteredFolders = new SvelteSet<string>();
  const closed = $derived(hasFileFilter(filter) ? filteredFolders : folders);
  const matches = $derived(compileFileFilter(filter));
  const shown = $derived((versions ?? []).filter(matches));
  const days = $derived(byDay(shown).map(({ day, versions }) => ({
    day, versions,
    tree: listView.tree ? fileTree(versions, day, closed, keyOf, "source") : null,
    rows: listView.tree ? [] : versions.map(file => ({ key: keyOf(file), file })),
  })));
  const viewport = fileListViewport(undefined, () => days);

  function toggle(key: string) {
    if (!closed.delete(key)) closed.add(key);
  }

  function filterFiles(next: FileFilterState) {
    filteredFolders.clear();
    filter = next;
    if (hasFileFilter(next)) viewport.view.scrollTo(0);
  }

  function filterKey(event: KeyboardEvent) {
    const by = fileFocusDirection(event);
    if (!by || !list || !(event.target instanceof HTMLElement)) return;
    event.preventDefault();
    focusHistoryFileEdge(list, viewport.view, event.target, by);
  }

  function reveal() {
    const current = pick;
    if (!current) return;
    const group = days.find(day => day.versions.includes(current));
    if (group && listView.tree) openFileAncestors(closed, group.day, current.path);
    void tick().then(() => {
      if (current === pick) revealHistoryFile(list, keyOf(current));
    });
  }

  $effect(() => {
    listView.tree;
    picked;
    untrack(reveal);
  });

  const pick = $derived(shown.find((v) => keyOf(v) === picked) ?? null);
  const off = $derived(prefs.get("oxbow.localHistory.keepDays") === 0);

  function choose(v: LocalVersion) {
    picked = keyOf(v);
    comparing = false;
  }

  function rowMenu(event: MouseEvent, v: LocalVersion) {
    event.preventDefault();
    const entries: MenuEntry[] = [{ kind: "header", label: v.path }];
    entries.push(...localVersionEntries(v, { compare: () => ((picked = keyOf(v)), (comparing = true)), history: true }));
    menu = { x: event.clientX, y: event.clientY, entries };
  }

  const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
</script>

{#snippet leaf(v: LocalVersion)}
  <FileListRow fileKey={keyOf(v)} selected={keyOf(v) === picked} target={v} class={v.kept ? undefined : "dim"}
    aria-label="{time(v.at)} {v.path}{v.gone ? ', deleted' : ''}"
    onclick={event => { event.currentTarget.focus({ preventScroll: true }); choose(v); }}
    oncontextmenu={event => rowMenu(event, v)}
    onkeydown={event => { if (!openMenuWithKey(event)) activateFile(event, () => choose(v), true); }}>
    {#snippet metadata()}
      {#if v.gone}<span class="tag">deleted</span>{/if}
      <span class="time">{time(v.at)}</span>
    {/snippet}
  </FileListRow>
{/snippet}

<div class="screen">
  <section class="side" aria-label="Saved versions">
    {#if problem && problem.waiting === 0}
      <p class="problem" role="status">Saves since {time(problem.since)} aren’t kept. {problem.error}. Local History tries again with the next save.</p>
    {:else if problem}
      <p class="problem" role="status">
        {problem.waiting === 1 ? "A version saved" : `${problem.waiting} versions saved`} since {time(problem.since)}
        {problem.waiting === 1 ? "isn’t" : "aren’t"} kept yet. {problem.error}. Local History tries again with the next save and every minute.
      </p>
    {/if}
    <div class="standalone-files expanded-capsule active" style:--cap-lane={lane(color)}>
      <FileList variant="local" source={versions ?? []} noMatches={!!versions && !shown.length} total={fileFilterCount(versions ?? [])} {filter} {color} onFilter={filterFiles} onFilterCleared={reveal} onkeydown={filterKey}>
        {#snippet header(controls)}
          <div class="file-heading">
            <div class="diff-list-row diff-list-group">
              <span class="ellipsis">{versions ? `${shown.length !== versions.length ? shown.length + " of " : ""}${versions.length}${versions.length >= MAX_LISTED_ALL ? "+" : ""} saved ${versions.length === 1 ? "version" : "versions"}` : "Saved versions"}</span>
              <span class="days">{off ? "Off in Settings" : `Kept ${prefs.get("oxbow.localHistory.keepDays")} days`}</span>
            </div>
            {@render controls()}
          </div>
        {/snippet}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions (delegated row keys) -->
        <div class="list" role="group" aria-label="Versions by day" bind:this={list} {@attach fromAction(viewport.attach, () => true)}
          {@attach fromAction(registerHistoryFiles, () => viewport.view)} onkeydown={event => moveHistoryFileFocus(event, viewport.view)}>
          {#if error}
            <p class="hint error" role="alert">{error}</p>
          {:else if !versions}
            <p class="hint" role="status">Reading saved versions…</p>
          {:else if !versions.length}
            <p class="hint">
              {off
                ? "Local History is off: turn it on in Settings › Safety & Recovery › Recovery to keep each version of a file you save."
                : "No file was saved here yet. Each time an editor saves a file of this repository while Oxbow has it open, the version is kept here for a few days."}
            </p>
          {:else if !shown.length}
            <p class="hint">No saved file matches the filter.</p>
          {/if}
          {#each days as { day, tree, rows } (day)}
            <div class="day background-sticky">{day}</div>
            {#if tree}
              <FileTree rows={tree} view={viewport.view} row={leaf} unit="saved version" onToggle={toggle} enterToggles />
            {:else}
              <HistoryFileRows {rows} view={viewport.view}>
                {#snippet row(entry)}{@render leaf(entry.file)}{/snippet}
              </HistoryFileRows>
            {/if}
          {/each}
        </div>
      </FileList>
    </div>
    <p class="hint">Every version saved by any editor while Oxbow has the repository open. Right-click one to restore it.</p>
  </section>
  <section class="main" aria-label="Saved version">
    {#if pick}
      <LocalVersionView version={pick} {color} reload={version} history bind:comparing />
    {:else if versions?.length}
      <p class="hint pad">Pick a version on the left.</p>
    {/if}
  </section>
</div>

{#if menu}
  <Menu x={menu.x} y={menu.y} label="Version menu" entries={menu.entries} onClose={() => (menu = null)} />
{/if}

<style>
  .screen {
    flex-grow: 1;
    display: flex;
    min-height: 0;
    border-top: 1px solid var(--sep);
  }
  .side {
    width: clamp(248px, 34%, 340px);
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-right: 1px solid var(--sep);
    background: var(--surface-graph);
  }
  .standalone-files { margin: 8px 6px 0; }
  .days { margin-inline-start: auto; font-size: var(--text-caption); color: var(--text2); }
  .list { scroll-padding-top: var(--history-file-row-height); }
  .day {
    z-index: 1;
    position: sticky;
    top: 0;
    padding-inline: var(--history-file-indent);
    line-height: var(--history-file-row-height);
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
    background: color-mix(in srgb, var(--cap-lane) var(--history-cap-active-fill), var(--surface-graph));
  }
  .list :global(.dim), .time, .tag { color: var(--text2); }
  .time, .tag { flex: none; font-size: var(--text-caption); }
  .time { font-family: var(--mono); white-space: nowrap; }
  .hint {
    margin: 0;
    padding: 10px 14px 12px;
    font-size: var(--text-small);
    color: var(--text2);
    line-height: 1.45;
  }
  .hint.pad {
    padding: 24px;
  }
  .error {
    color: var(--red);
  }
  .problem {
    margin: 2px 12px 6px;
    padding: 8px 10px;
    border-radius: var(--radius-m);
    background: var(--field);
    font-size: var(--text-small);
    line-height: 1.45;
    color: var(--text);
    overflow-wrap: anywhere;
  }
  .main {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
</style>
