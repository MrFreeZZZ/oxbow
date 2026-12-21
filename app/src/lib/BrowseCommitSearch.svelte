<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import LucideIcon from "./LucideIcon.svelte";
  import { tick, untrack, type Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import FileTree from "./FileTree.svelte";
  import { fileTree, openFileAncestors } from "./fileTree";
  import { listView } from "./listView.svelte";
  import { compileFileFilter, fileFilterCount, fileFilterActive, hasFileFilter, type FileFilterState } from "./fileFilter";
  import { fileRowHeight } from "./fileListSettings";
  import { activateFile, fileFocusDirection, focusFileRow, focusHistoryFileEdge, moveHistoryFileFocus } from "./diffFileNavigation";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import { stopped } from "./api";
  import { browseLiteral } from "./browseTree";
  import { fileListViewport } from "./fileListViewport.svelte";
  import { historyFileAt, historyFileTop, registerHistoryFiles, revealHistoryFile } from "./historyFiles";
  import { lane, shortId } from "./format";
  import { useRepoScope } from "./repoScope";
  import type { BrowseSearchCursor, BrowseSearchHit, BrowseSearchLocation } from "./types";

  type Match = BrowseSearchHit & { key: string };

  let { rev, color, picked, onPick, modeControl }: {
    rev: string;
    color?: number;
    picked: BrowseSearchLocation | null;
    onPick: (hit: BrowseSearchHit, query: string, matchCase: boolean) => void;
    modeControl: Snippet;
  } = $props();

  const scope = useRepoScope();
  const { api } = scope;
  const viewport = fileListViewport(fileRowHeight("match"));
  viewport.view.onBoundary = by => { if (by > 0) more?.focus(); };
  let field = $state<FileList>();
  let input = $state<HTMLInputElement>();
  let list = $state<HTMLDivElement>();
  let more = $state<HTMLButtonElement>();
  let query = $state("");
  let matchCase = $state(false);
  let hits = $state.raw<Match[]>([]);
  let filter = $state.raw<FileFilterState>({ text: "" });
  $effect(() => {
    rev;
    filter = { text: "" };
  });
  const matches = $derived(compileFileFilter(filter));
  const shown = $derived(fileFilterActive(filter) ? hits.filter(matches) : hits);
  const folders = new SvelteSet<string>();
  const filteredFolders = new SvelteSet<string>();
  const closed = $derived(fileFilterActive(filter) ? filteredFolders : folders);
  const tree = $derived(listView.tree ? fileTree(shown, "content", closed, hit => hit.key) : null);
  let anchor: { key: string; offset: number } | undefined;
  let next = $state.raw<BrowseSearchCursor | null>(null);
  let problem = $state<string | null>(null);
  let busy = $state(false);
  let requested = 0;
  let running = 0;

  export function focus() {
    input?.focus();
    input?.select();
  }

  $effect(() => {
    const at = rev, text = query, exact = matchCase;
    const active = scope.isActive();
    anchor = undefined;
    folders.clear();
    filteredFolders.clear();
    ++requested;
    hits = [];
    next = null;
    problem = null;
    viewport.view.scrollTo(0);
    const shouldSearch = active && !!text.trim();
    busy = shouldSearch;
    if (!shouldSearch) return;
    const timer = setTimeout(() => read(at, text, exact, null), 160);
    return () => {
      clearTimeout(timer);
      ++requested;
      if (running) {
        running = 0;
        void api.stopReads(["browseContent"]).catch(() => {});
      }
    };
  });

  async function read(at: string, text: string, exact: boolean, after: BrowseSearchCursor | null) {
    const id = ++requested;
    running = id;
    busy = true;
    problem = null;
    const current = () => id === requested && at === rev && text === query && exact === matchCase && scope.isActive();
    try {
      const page = await api.searchTextAt(at, text, exact, after);
      if (!current()) return;
      const added = page.hits.map((hit) => ({ ...hit, key: JSON.stringify([hit.path, hit.line]) }));
      hits = after ? [...hits, ...added] : added;
      next = page.next;
      return added;
    } catch (error) {
      if (current() && !stopped(error)) problem = String(error);
    } finally {
      if (running === id) running = 0;
      if (current()) busy = false;
    }
  }

  async function showMore(button: HTMLButtonElement) {
    if (busy) return;
    const focused = document.activeElement === button;
    const added = await read(rev, query, matchCase, next);
    await tick();
    if (!focused || !added || next || !list || document.activeElement !== document.body) return;
    // Filtering or a closed folder can hide the entire continuation.
    const keys = new Set(added.map(hit => hit.key));
    const first = (tree ?? shown).find(entry => keys.has(entry.key));
    if (first) focusFileRow(list, first.key, document.body);
    else if (!focusHistoryFileEdge(list, viewport.view, document.body, -1)) void field?.focus();
  }

  function toggleFolder(key: string) {
    if (!closed.delete(key)) closed.add(key);
  }

  function filterFiles(value: FileFilterState) {
    if (!hasFileFilter(filter) && hasFileFilter(value)) {
      const top = list?.scrollTop ?? 0;
      const row = historyFileAt(viewport.view, top, true);
      anchor = row && { key: row.key, offset: top - row.top };
    }
    filter = value;
    filteredFolders.clear();
    if (hasFileFilter(value)) viewport.view.scrollTo(0);
  }

  function revealSelection() {
    const selected = picked;
    const hit = selected && shown.find(hit => hit.path === selected.path && hit.line === selected.line);
    if (!hit) return false;
    if (listView.tree) openFileAncestors(closed, "content", hit.path);
    void tick().then(() => revealHistoryFile(list, hit.key));
    return true;
  }

  $effect(() => {
    listView.tree;
    untrack(revealSelection);
  });

  function restorePosition() {
    const saved = anchor;
    anchor = undefined;
    if (list?.contains(document.activeElement) || revealSelection() || !saved) return;
    const top = historyFileTop(viewport.view, saved.key);
    if (top !== undefined) viewport.view.scrollTo(top + saved.offset);
  }

  function filterKey(event: KeyboardEvent) {
    const by = fileFocusDirection(event);
    if (!by || !list || !(event.target instanceof HTMLElement)) return;
    event.preventDefault();
    if (!focusHistoryFileEdge(list, viewport.view, event.target, by)) more?.focus();
  }

  const previewMatcher = $derived(browseLiteral(query, matchCase));
  function previewParts(preview: string) {
    previewMatcher.lastIndex = 0;
    const match = previewMatcher.exec(preview);
    if (!match?.[0]) return { before: preview, hit: "", after: "" };
    const end = match.index + match[0].length;
    return { before: preview.slice(0, match.index), hit: match[0], after: preview.slice(end) };
  }
</script>

{#snippet result(hit: Match)}
  {const selected = $derived(picked?.path === hit.path && picked.line === hit.line)}
  {const parts = $derived(previewParts(hit.preview))}
  <FileListRow fileKey={hit.key} target={hit} {selected} class="result" strong
    data-result-path={hit.path} data-result-line={hit.line} data-tooltip={`${hit.path} · Line ${hit.line}`}
    onclick={event => { event.currentTarget.focus({ preventScroll: true }); onPick(hit, query, matchCase); }}
    onkeydown={event => activateFile(event, () => onPick(hit, query, matchCase), true)}>
    {#snippet metadata()}<span class="number">Line {hit.line}</span>{/snippet}
    {#snippet preview()}
      <code class="preview">
        {#if parts.hit}
          <span class="before"><bdi>{parts.before}</bdi></span><mark>{parts.hit}</mark><span>{parts.after}</span>
        {:else}
          <span>{parts.before}</span>
        {/if}
      </code>
    {/snippet}
  </FileListRow>
{/snippet}

<div class="standalone-files expanded-capsule active" style:--cap-lane={lane(color ?? 0)}>
  <FileList bind:this={field} variant="content" source={hits} noMatches={!busy && !shown.length}
    partial={next ? "Counts include loaded matches only." : undefined} total={fileFilterCount(hits)} {filter} {color}
    onFilter={filterFiles} onFilterCleared={restorePosition} onkeydown={filterKey}>
    {#snippet header(controls)}
      <div class="file-heading">
        <div class="diff-list-row diff-list-group">
          {@render modeControl()}
          <span class="scope" data-tooltip="Text files up to 8 MiB">Text files up to 8 MiB</span>
        </div>
        {@render controls()}
      </div>
      <div class="tools">
        <div class="search-control">
          <LucideIcon name="search" size={13} />
          <input bind:this={input} bind:value={query} placeholder="Search in commit" aria-label="Search in commit"
            spellcheck="false" autocomplete="off" onkeydown={(event) => {
              if (event.key === "Escape" && query) {
                event.stopPropagation();
                query = "";
              }
            }} />
          <button class={["case", { on: matchCase }]} aria-label="Match case" aria-pressed={matchCase}
            data-tooltip={matchCase ? "Matching letter case" : "Ignoring letter case"} onclick={() => (matchCase = !matchCase)}>Aa</button>
          {#if query}<button type="button" class="clear" onclick={() => { query = ""; input?.focus(); }} aria-label="Clear the search"><LucideIcon name="x" size={13} /></button>{/if}
        </div>
      </div>
    {/snippet}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions (delegates navigation from row buttons) -->
    <div class="list" bind:this={list} {@attach fromAction(viewport.attach, () => true)} {@attach fromAction(registerHistoryFiles, () => viewport.view)}
      role="group" aria-label="Matches in {shortId(rev)}" aria-busy={busy}
      onkeydown={event => moveHistoryFileFocus(event, viewport.view)}>
      {#if tree}
        <FileTree rows={tree} view={viewport.view} row={result} onToggle={toggleFolder} matches enterToggles />
      {:else}
        <HistoryFileRows rows={shown} view={viewport.view} row={result} />
      {/if}
      {#if problem}
        <p class="problem" role="alert">{problem}</p>
      {:else if !busy && query.trim() && !shown.length}
        <p class="hint" role="status">{next ? "No files match the filter on the loaded pages."
          : hits.length ? "No files match the filter." : `No matches in ${shortId(rev)}.`}</p>
      {/if}
      {#if next || problem}
        <button class="button small more" bind:this={more} aria-disabled={busy} onclick={event => showMore(event.currentTarget)}
          onkeydown={event => {
            if (fileFocusDirection(event) !== -1 || !list) return;
            event.preventDefault();
            focusHistoryFileEdge(list, viewport.view, event.currentTarget, -1);
          }}>
          {busy ? "Searching…" : problem ? "Retry" : "Show More"}
        </button>
      {:else if busy}
        <p class="hint" role="status">Searching in {shortId(rev)}…</p>
      {/if}
    </div>
  </FileList>
</div>

<style>
  .standalone-files { margin: 0 var(--space-1) var(--space-1); }
  .scope { font-weight: 400; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .case {
    height: 22px;
    padding: 0 6px;
    border-radius: var(--radius-s);
    flex-shrink: 0;
    color: var(--text2);
    font-size: var(--text-caption);
    font-weight: 600;
  }
  .case:hover, .case.on { background: var(--side-sel); color: var(--text); }
  .number {
    margin-left: auto;
    flex-shrink: 0;
    color: var(--text2);
    font-size: var(--text-caption);
    font-weight: 400;
  }
  .preview {
    display: flex;
    color: var(--text2);
    font-size: var(--text-caption);
    font-weight: 400;
  }
  .preview > * { overflow: hidden; text-overflow: ellipsis; white-space: pre; }
  .before { direction: rtl; max-width: 32%; }
  mark { flex-shrink: 0; max-width: 100%; background: var(--found-bg); color: var(--text); }
  .hint, .problem { margin: 8px 12px; font-size: var(--text-small); color: var(--text2); }
  .problem { color: var(--red); }
  .more { margin: 6px 12px; }
</style>
