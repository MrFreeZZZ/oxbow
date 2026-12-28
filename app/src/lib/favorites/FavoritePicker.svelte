<script lang="ts">
  import { tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import FileList from "../FileList.svelte";
  import FileListRow from "../FileListRow.svelte";
  import FileTree from "../FileTree.svelte";
  import HistoryFileRows from "../HistoryFileRows.svelte";
  import LucideIcon from "../LucideIcon.svelte";
  import Spinner from "../Spinner.svelte";
  import { compileFileFilter, fileFilterActive, type FileFilterState } from "../fileFilter";
  import { fileTree } from "../fileTree";
  import { listView } from "../listView.svelte";
  import { historyFileStep, type HistoryFilesViewport } from "../historyFiles";
  import { shortId } from "../format";
  import { useRepoScope } from "../repoScope";
  import { SIDEBAR_INITIAL_LIMIT as initial } from "../sidebarLists";
  import type { FavoriteEntry, FavoriteTarget, History } from "../types";
  import FavoritePager from "./FavoritePager.svelte";
  import { keyOf } from "./model";
  import { kinds, type Kind } from "./selectors";
  import { branchChoices, commitChoices, fileSnapshot, firstCommit, pickerPage, type Matches } from "./picker";

  let { history, repo, source, visible, busy, stale, error, choose, reload, reset, close }: {
    history: History | null;
    repo: string;
    source?: FavoriteEntry;
    visible: boolean;
    busy: boolean;
    stale: boolean;
    error: string;
    choose: (target: FavoriteTarget, current: () => boolean) => Promise<void>;
    reload: () => void;
    reset: () => void;
    close: () => void;
  } = $props();

  const { api, favorites, isActive, confirm } = useRepoScope();
  const labels = { commit: "Commits", branch: "Branches", file: "Files" };
  const icons = { commit: "git-commit-horizontal", branch: "git-branch", file: "file" } as const;
  let kind = $state<Kind>(untrack(() => source?.key.kind ?? "commit"));
  let queries = $state({ commit: "", branch: "", file: "" });
  let limits = $state({ commit: initial, branch: initial, file: initial });
  const positions = { commit: 0, branch: 0, file: 0 };
  const query = $derived(queries[kind]);
  const limit = $derived(limits[kind]);
  const head = $derived(history?.head.commit ?? null);
  const ready = $derived(favorites.status === "ready" && favorites.refsReady && !!history);
  const relink = $derived(!!source);
  let search = $state<HTMLInputElement>();
  let field = $state<FileList>();
  let results = $state<HTMLDivElement>();
  let top = $state(0);
  let height = $state(0);
  let attempt = $state(0);
  let failed = $state(false);
  let loading = $state(false);

  const readFiles = fileSnapshot(oid => api.filesAt(oid));
  let paths = $state.raw<string[]>([]);
  let filter = $state.raw<FileFilterState>({ text: "" });
  const folders = new SvelteSet<string>();
  const filtered = new SvelteSet<string>();
  const closed = $derived(fileFilterActive(filter) ? filtered : folders);
  const files = $derived(relink ? paths : paths.filter(path => !favorites.starred({ kind: "file", path })));
  const matches = $derived.by(() => {
    const match = compileFileFilter(filter);
    return files.filter(path => match({ path }));
  });
  const branches = $derived(kind === "branch" && history ? branchChoices(favorites, history.refs, "", relink) : []);
  const found = $derived(kind === "branch" && query && history ? branchChoices(favorites, history.refs, query, relink) : branches);
  let commits = $state.raw<Matches>();
  let reader: ReturnType<typeof commitChoices> | undefined;
  const total = $derived(kind === "file" ? matches.length : kind === "branch" ? found.length : commits?.total ?? null);
  const loaded = $derived(total ?? commits?.items.length ?? 0);
  const count = $derived(kind === "file" ? files.length : kind === "branch" ? branches.length : loaded);
  const page = $derived(pickerPage(limit, loaded, total));
  const shown = $derived(Math.min(loaded, limit));
  const fileRows = $derived(matches.slice(0, shown).map(path => ({ key: path, path })));
  const rows = $derived((kind === "commit" ? (commits?.items ?? []).slice(0, shown).map(target => ({
    target, detail: target.key.kind === "commit" ? shortId(target.key.oid) + " · " + target.author : "",
  })) : found.slice(0, shown)).map(row => ({ ...row, key: keyOf(row.target.key) })));
  const lists: HistoryFilesViewport["lists"] = new Map();
  const view: HistoryFilesViewport = $derived({
    node: results, top, height, layout: kind, lists, rowHeight: kind === "file" ? undefined : 49,
    scrollTo: y => results?.scrollTo(0, y),
  });

  function focus() {
    if (!visible || !isActive() || confirm.request) return;
    if (kind === "file") field?.focusControl();
    else search?.focus();
  }

  $effect(() => {
    if (!visible || !isActive()) return;
    const mode = kind;
    void tick().then(() => { if (mode === kind) focus(); });
  });

  async function more(next: number) {
    const request = reader;
    if (!request) return;
    loading = true;
    try {
      // Show all extends the virtual list as its end approaches.
      const size = next === Infinity ? Math.max(loaded + 25, Math.ceil(positions.commit / 50) + 25) : next;
      const result = await request.load(size);
      if (reader === request && result) commits = result;
    } catch {
      if (reader === request) failed = true;
    } finally {
      if (reader === request) loading = false;
    }
  }

  $effect(() => {
    const mode = kind;
    const oid = head;
    attempt;
    failed = false;
    loading = false;
    if (mode === "branch") return;
    if (mode === "file") {
      paths = [];
      if (!oid || !favorites.validOid(oid)) return;
      let live = true;
      loading = true;
      void readFiles(oid).then(value => {
        if (live && value) paths = value;
      }).catch(() => { if (live) failed = true; }).finally(() => { if (live) loading = false; });
      return () => { live = false; };
    }
    const text = query;
    favorites.revision;
    history?.refs;
    history?.shallowStamp;
    commits = undefined;
    if (!ready) return;
    const request = reader = commitChoices(api, favorites, text, oid, relink);
    const timer = setTimeout(() => { if (reader === request) void more(limit); }, text ? 120 : 0);
    loading = true;
    return () => {
      clearTimeout(timer);
      reader = undefined;
      request.close();
    };
  });

  function scroll() {
    if (!results?.clientHeight || !visible) return;
    positions[kind] = top = results.scrollTop;
    if (kind === "commit" && limit === Infinity && !loading && !failed && total === null &&
        results.scrollHeight - top - height < 400) void more(limit);
  }

  function restore() {
    results?.scrollTo(0, positions[kind]);
  }

  $effect(() => {
    if (visible && shown && results) {
      kind;
      untrack(restore);
    }
  });

  function change(text: string) {
    reset();
    queries = { ...queries, [kind]: text };
    limits = { ...limits, [kind]: initial };
    positions[kind] = 0;
    restore();
  }

  function changeFilter(next: FileFilterState) {
    filtered.clear();
    filter = next;
    change(next.text);
  }

  export function clearSearch() {
    if (kind === "file" || !query) return false;
    change("");
    focus();
    return true;
  }

  function pick(target: FavoriteTarget) {
    if (!visible || busy || stale || !ready || favorites.starred(target.key)) return;
    const mode = kind, text = query, version = favorites.gitVersion, options = filter;
    const request = reader;
    void choose(target, () => mode === kind && query === text && options === filter && request === reader &&
      visible && ready && version === favorites.gitVersion);
  }

  function file(path: string): FavoriteTarget {
    return { key: { kind: "file", path }, label: path };
  }

  async function resize(next: number, first?: string) {
    const mode = kind, request = reader, old = shown;
    const current = () => visible && kind === mode && reader === request && !failed && isActive();
    const target = mode === "file" ? matches[old] : undefined;
    if (mode === "commit" && total === null && next >= loaded) {
      if (loading) return;
      await more(next);
    }
    if (!current()) return;
    limits = { ...limits, [kind]: next };
    await tick();
    if (current() && first && results) {
      const index = target && listView.tree ? fileTree(fileRows, "files", closed, r => r.path, "source")
        .findIndex(r => r.kind === "file" && r.file.path === target) : old;
      results.scrollTop = Math.max(0, index * historyFileStep(view) - height / 2);
      scroll();
      await tick();
      if (current()) results?.querySelector<HTMLElement>('[data-history-file-index="' + index + '"] button:not(:disabled)')?.focus();
    }
  }

  function keys(event: KeyboardEvent) {
    if (!visible || busy || !isActive() || confirm.request || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        !(event.target instanceof HTMLElement) || event.target.closest('[role="menu"]')) return;
    const input = event.target instanceof HTMLInputElement;
    if (event.key === "Enter" && input) {
      event.preventDefault();
      if (event.repeat || loading || failed) return;
      const target = kind === "commit" ? commits && firstCommit(favorites, commits, query)
        : kind === "branch" ? found[0]?.target : matches.length ? file(matches[0]) : undefined;
      if (target) pick(target);
    } else if (results && (input || results.contains(event.target)) && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const buttons = [...results.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const index = buttons.findIndex(b => b === event.target);
      const next = index + (event.key === "ArrowDown" ? 1 : -1);
      if (next < 0) focus();
      else buttons[Math.min(next, buttons.length - 1)]?.focus();
    }
  }
</script>

<svelte:window onkeydown={keys}/>
{#if !source}
  <div class="segmented" role="group" aria-label="Object type">
    {#each kinds as mode (mode)}
      <button aria-pressed={kind === mode} onclick={() => { reset(); kind = mode; focus(); }}>
        <LucideIcon name={icons[mode]} size={14}/>{labels[mode]}
      </button>
    {/each}
  </div>
{/if}
<div class="line summary">
  <LucideIcon name={kind === "file" ? "git-branch" : "folder-git-2"} size={15}/>
  <b>{kind === "file" ? history?.head.branch ?? (head ? shortId(head) : "No HEAD") : repo}</b>
  <span aria-live="polite">
    {#if ready && !failed && !stale && (!loading || loaded)}
      {loaded === count ? "" : loaded + " of "}{count} {count === 1 ? kind : labels[kind].toLowerCase()}
      {total === null ? "loaded" : source ? "" : "available"}
    {/if}
  </span>
</div>

{#snippet taken()}
  <span class="taken"><LucideIcon name="star" size={13} color="var(--favorite)"/>Already in Favorites</span>
{/snippet}
{#snippet fileRow(item: { path: string })}
  {const target = $derived(file(item.path))}
  {const saved = $derived(favorites.starred(target.key))}
  <FileListRow target={item} fileKey={item.path} disabled={!!saved} onclick={() => pick(target)} actions={saved ? taken : undefined}/>
{/snippet}
{#snippet choice(row: (typeof rows)[number])}
  {const saved = $derived(favorites.starred(row.target.key))}
  <button class="line choice" disabled={!!saved} onclick={() => pick(row.target)} data-tooltip={row.target.label}>
    <LucideIcon name={icons[kind]} size={16}/>
    <div>{row.target.label}<div class="meta">{row.detail}</div></div>
    {#if saved}{@render taken()}{:else}<LucideIcon name="chevron-right" size={14}/>{/if}
  </button>
{/snippet}
{#snippet choices()}
  <div class="choices thin-scroll" bind:this={results} bind:clientHeight={height} onscroll={scroll}>
    {#if !ready || failed || stale}
      <div class="blank" role="alert">
        {stale && ready ? "This favorite changed or its availability needs checking." : "Couldn’t load " + labels[kind].toLowerCase() + "."}
        <button class="button small" onclick={() => {
          reset();
          if (favorites.status === "error") void favorites.reload();
          if (!ready) reload();
          else if (stale) favorites.git.retry();
          else attempt++;
        }}>Try Again</button>
      </div>
    {:else if kind === "file" && !head}
      <div class="blank">The current branch has no commits yet.</div>
    {:else if !loaded && !loading}
      <div class="blank" role="status">{query || fileFilterActive(filter) && kind === "file" ? "No matches" :
        source ? "No replacements available" : "No more " + labels[kind].toLowerCase() + " available to add."}</div>
    {:else}
      {#if kind === "file"}
        {#if listView.tree}
          {const tree = $derived(fileTree(fileRows, "files", closed, item => item.path, "source"))}
          <FileTree rows={tree} {view} row={fileRow} unit="file" enterToggles
            onToggle={key => closed.has(key) ? closed.delete(key) : closed.add(key)}/>
        {:else}
          <HistoryFileRows rows={fileRows} {view} row={fileRow}/>
        {/if}
      {:else}
        <HistoryFileRows {rows} {view} row={choice}/>
      {/if}
      {#if loading}<div class="blank" role="status"><Spinner/>Loading {labels[kind].toLowerCase()}…</div>{/if}
      <FavoritePager label={"Available " + labels[kind].toLowerCase()} {limit} {total} {...page} firstAdded={String(shown)} change={resize}/>
    {/if}
  </div>
{/snippet}

{#if kind === "file"}
  <div class={["files", { tree: listView.tree }]}>
    <FileList bind:this={field} variant="history" total={files.length} {filter} onFilter={changeFilter}
      source={files} noMatches={!matches.length && !loading}>
      {@render choices()}
    </FileList>
  </div>
{:else}
  <label class="search-control"><LucideIcon name="search" size={14}/>
    <input bind:this={search} value={query} oninput={e => change(e.currentTarget.value)} aria-label="Search repository"
      placeholder={kind === "commit" ? "Search by message, author or SHA" : "Search branches"} spellcheck="false"/>
    {#if query}<button class="clear" aria-label="Clear search" onclick={clearSearch}><LucideIcon name="x" size={14}/></button>{/if}
  </label>
  {@render choices()}
{/if}
{#if error}<span role="alert">{error}</span>{/if}
<footer class="line">
  <span>{source ? "Select a replacement to relink." : kind === "file" ? "Choose a file to save its path." : "Choose an item to add to Favorites."}</span>
  <button class="button" disabled={busy} onclick={close}>Cancel</button>
</footer>

<style>
  .line, .segmented button { display: flex; align-items: center; gap: 8px; }
  .segmented button { flex: 1; justify-content: center; font-size: var(--text-small); height: 26px; gap: 5px; }
  .segmented button[aria-pressed=true] { color: var(--text); background: var(--side-sel); box-shadow: none; font-weight: 600; }
  .summary { margin-bottom: -4px; gap: 5px; }
  .summary b, .choice div { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .summary span, footer button { margin-left: auto; }
  span, .meta, .blank { font-size: var(--text-small); color: var(--text2); }
  .summary span { white-space: nowrap; }
  .choice { text-align: left; width: 100%; padding: 6px 8px; border-radius: var(--radius-m); }
  .choice > div { flex: 1; }
  .choice:hover, .choice:focus-visible { background: var(--side-sel); }
  .choice:disabled { color: var(--text2); cursor: default; }
  .meta { margin-top: 3px; }
  .taken { font-size: var(--text-caption); display: inline-flex; gap: 4px; align-items: center; white-space: nowrap; margin-right: 6px; }
  .taken :global(svg) { fill: currentColor; }
  .choices { height: min(352px, 44vh); overflow-y: auto; overflow-anchor: none; margin: -6px -4px 0; padding: 4px; }
  .blank { display: flex; justify-content: center; align-items: center; gap: 8px; padding: 24px 8px; text-align: center; }
  [role="alert"] { color: var(--danger); }
  .files { --file-list-inset: 0px; --file-list-gap: 0px; --selection-fill: var(--accent-quiet); }
  .files :global(.history-inline-files) { padding: 0; }
  .files :global(.history-file-list) { --history-file-indent: 8px; }
  .files :global(.tools) { padding: 0 0 8px; }
  .files :global(.tools > button[aria-label="File list view"]) {
    width: auto; display: inline-flex; align-items: center; gap: 4px; padding: 0 7px; background: var(--field); color: var(--text); font-size: var(--text-small);
  }
  .files :global(.tools > button[aria-label="File list view"])::before { content: "List"; }
  .files.tree :global(.tools > button[aria-label="File list view"])::before { content: "Tree"; }
  .files .choices { margin: 0; padding: 3px 2px 6px; }
  @media(max-width:410px) { .segmented :global(svg) { display:none } }
</style>
