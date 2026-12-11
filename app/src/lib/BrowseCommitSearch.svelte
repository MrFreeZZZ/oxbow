<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import HistoryIcon from "./HistoryIcon.svelte";
  import PathName from "./PathName.svelte";
  import { stopped } from "./api";
  import { browseLiteral } from "./browseTree";
  import { fileListViewport } from "./fileListViewport.svelte";
  import { historyFilePosition, registerHistoryFiles, revealHistoryFile } from "./historyFiles";
  import { shortId } from "./format";
  import { useRepoScope } from "./repoScope";
  import type { BrowseSearchCursor, BrowseSearchHit, BrowseSearchLocation } from "./types";

  let { rev, picked, onPick, modeControl }: {
    rev: string;
    picked: BrowseSearchLocation | null;
    onPick: (hit: BrowseSearchHit, query: string, matchCase: boolean) => void;
    modeControl: Snippet;
  } = $props();

  const scope = useRepoScope();
  const { api } = scope;
  const viewport = fileListViewport(42);
  let input = $state<HTMLInputElement>();
  let list = $state<HTMLDivElement>();
  let more = $state<HTMLButtonElement>();
  let query = $state("");
  let matchCase = $state(false);
  let hits = $state.raw<(BrowseSearchHit & { key: string })[]>([]);
  let next = $state.raw<BrowseSearchCursor | null>(null);
  let problem = $state<string | null>(null);
  let busy = $state(false);
  let requested = 0;
  let running = 0;
  let retry = $state(0);

  export function focus() {
    input?.focus();
    input?.select();
  }

  $effect(() => {
    const at = rev, text = query, exact = matchCase;
    const active = scope.isActive();
    retry;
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
    } catch (error) {
      if (current() && !stopped(error)) problem = String(error);
    } finally {
      if (running === id) running = 0;
      if (current()) busy = false;
    }
  }

  async function showMore(button: HTMLButtonElement) {
    if (!next || busy) return;
    const size = hits.length;
    const focused = document.activeElement === button;
    await read(rev, query, matchCase, next);
    await tick();
    const active = document.activeElement;
    if (focused && !next && hits.length > size && active === document.body) {
      void focusResult(size, active);
    }
  }

  const previewMatcher = $derived(browseLiteral(query, matchCase));
  function previewParts(preview: string) {
    previewMatcher.lastIndex = 0;
    const match = previewMatcher.exec(preview);
    if (!match?.[0]) return { before: preview, hit: "", after: "" };
    const end = match.index + match[0].length;
    return { before: preview.slice(0, match.index), hit: match[0], after: preview.slice(end) };
  }

  async function focusResult(index: number, from: Element | null) {
    const hit = hits[index];
    if (!hit) return;
    const block = list?.querySelector<HTMLElement>(".history-file-rows");
    revealHistoryFile(list, hit.key, block ? { block, index } : undefined);
    await tick();
    if (document.activeElement !== from || hits[index] !== hit) return;
    list?.querySelector<HTMLButtonElement>(`[data-history-file-index="${index}"] button`)?.focus({ preventScroll: true });
  }

  function moveResult(event: KeyboardEvent) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const row = event.currentTarget as HTMLButtonElement;
    const index = historyFilePosition(row)?.index;
    if (index === undefined) return;
    const nextIndex = index + (event.key === "ArrowDown" ? 1 : -1);
    if (!hits[nextIndex] && (nextIndex !== hits.length || !more)) return;
    event.preventDefault();
    if (nextIndex === hits.length) more?.focus();
    else void focusResult(nextIndex, row);
  }
</script>

<div class="controls">
  <div class="search-control">
    <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" /></svg>
    <input bind:this={input} bind:value={query} placeholder="Search in commit" aria-label="Search in commit"
      spellcheck="false" autocomplete="off" onkeydown={(event) => {
        if (event.key === "Escape" && query) {
          event.stopPropagation();
          query = "";
        }
      }} />
    <button class="case" class:on={matchCase} aria-label="Match case" aria-pressed={matchCase}
      title={matchCase ? "Matching letter case" : "Ignoring letter case"} onclick={() => (matchCase = !matchCase)}>Aa</button>
    {#if query}<button type="button" class="clear" onclick={() => (query = "")} aria-label="Clear the search">×</button>{/if}
  </div>
  {@render modeControl()}
</div>
<p class="scope">Text files up to 8 MiB</p>
<div class="list history-file-list" bind:this={list} use:viewport.attach use:registerHistoryFiles={viewport.view}
  aria-label="Matches in {shortId(rev)}" aria-busy={busy}>
  {#if hits.length}
    <HistoryFileRows rows={hits} view={viewport.view}>
    {#snippet row(hit)}
    {@const selected = picked?.path === hit.path && picked.line === hit.line}
    {@const preview = previewParts(hit.preview)}
    <button type="button" class="result diff-list-row diff-list-file" data-result-path={hit.path} data-result-line={hit.line}
      aria-current={selected ? "true" : undefined} title={`${hit.path} · Line ${hit.line}`}
      onclick={() => onPick(hit, query, matchCase)} onkeydown={moveResult}>
      <span class="where">
        <HistoryIcon path={hit.path} />
        <PathName path={hit.path} folders nameFirst strong />
        <span class="number">Line {hit.line}</span>
      </span>
      <code class="preview">
        {#if preview.hit}
          <span class="before"><bdi>{preview.before}</bdi></span><mark>{preview.hit}</mark><span>{preview.after}</span>
        {:else}
          <span>{preview.before}</span>
        {/if}
      </code>
    </button>
    {/snippet}
    </HistoryFileRows>
  {/if}
  {#if problem}
    <p class="problem" role="alert">{problem}</p>
    <button class="button small more" onclick={() => next ? read(rev, query, matchCase, next) : retry++}>Retry</button>
  {:else if next}
    <button class="button small more" bind:this={more} aria-disabled={busy} onclick={(event) => showMore(event.currentTarget)}
      onkeydown={(event) => {
        if (event.key !== "ArrowUp") return;
        event.preventDefault();
        void focusResult(hits.length - 1, event.currentTarget);
      }}>
      {busy ? "Searching…" : "Show More"}
    </button>
  {:else if busy}
    <p class="hint" role="status">Searching in {shortId(rev)}…</p>
  {:else if query.trim() && !hits.length}
    <p class="hint" role="status">No matches in {shortId(rev)}.</p>
  {/if}
</div>

<style>
  .controls {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    margin: 4px 8px 6px;
    flex-shrink: 0;
    min-width: 0;
  }
  .search-control { flex: 1; }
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
  .list { overflow: auto; flex: 1; min-height: 0; padding: 0 var(--space-2) var(--space-2) 0; }
  .result { height: 100%; display: block; padding: 5px 8px 5px 12px; }
  .where { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .number {
    margin-left: auto;
    flex-shrink: 0;
    color: var(--text2);
    font-size: var(--text-caption);
    font-weight: 400;
  }
  .preview {
    display: flex;
    margin: 3px 0 0 22px;
    color: var(--text2);
    font-size: var(--text-caption);
    font-weight: 400;
  }
  .preview > * { overflow: hidden; text-overflow: ellipsis; white-space: pre; }
  .before { direction: rtl; max-width: 32%; }
  mark { flex-shrink: 0; max-width: 100%; background: var(--found-bg); color: var(--text); }
  .scope, .hint, .problem { margin: 8px 12px; font-size: var(--text-small); color: var(--text2); }
  .scope { font-size: var(--text-caption); }
  .problem { color: var(--red); }
  .more { margin: 6px 12px; }
</style>
