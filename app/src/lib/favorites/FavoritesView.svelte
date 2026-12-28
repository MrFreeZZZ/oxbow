<script lang="ts">
  import { tick, untrack } from "svelte";
  import { DETAILS_PANEL_MIN as min } from "../detailsChrome";
  import { detailsChrome, resizeDetailsChrome, setPanelWidth } from "../detailsChrome.svelte";
  import { fullDate, shortId } from "../format";
  import HistoryIcon from "../HistoryIcon.svelte";
  import LucideIcon from "../LucideIcon.svelte";
  import Menu, { type MenuEntry } from "../Menu.svelte";
  import { useRepoScope } from "../repoScope";
  import Spinner from "../Spinner.svelte";
  import type { FavoriteSnapshot, FavoriteSort, History } from "../types";
  import { branchKey, keyOf } from "./model";
  import FavoriteList from "./FavoriteList.svelte";
  import {
    favoriteCount, favoriteRow, favoriteSelection, firstFavorite, kinds, revealFavorite, selectFavorites,
    type FavoriteFilters, type FavoritePosition, type FavoriteRow, type Kind,
  } from "./selectors";

  let { history, width, position = $bindable(), onHistory, reload, copy }: {
    history: History;
    width: number;
    position: FavoritePosition;
    onHistory: (id: string, oid: string) => void;
    reload: () => void;
    copy: (text: string, done: string) => void;
  } = $props();

  const scope = useRepoScope();
  const { favorites, favoriteActions, confirm, nav } = scope;
  const { git, drafts } = favorites;
  const types = ["all", ...kinds] as const;
  const labels = { all: "All", commit: "Commits", branch: "Branches", file: "Files" };
  const sorts = { recent: "Recently added", name: "Name", commitDate: "Commit date" };
  const preferences: FavoriteSnapshot["preferences"] = $derived(favorites.preferences ?? { sort: "recent", collapsed: [] });
  const ready = $derived(favorites.status === "ready");
  const filters = $derived(position.filters);
  const entries = $derived([...(favorites.snapshot?.entries ?? []), ...drafts.removed.map(e => ({ ...e, removed: true }))]);
  const result = $derived(selectFavorites(entries, git.facts, { ...filters, sort: preferences.sort }));
  const groups = $derived.by(() => {
    const rows = (kind: Kind) => result.groups[kind].map(entry => favoriteRow(entry, git.facts.get(entry.id)));
    return { commit: rows("commit"), branch: rows("branch"), file: rows("file") };
  });
  const rows = $derived(kinds.flatMap(kind => groups[kind]));
  const order = $derived(rows.map(row => row.id));
  const selected = $derived(position.id);
  const active = $derived(rows.find(row => row.id === selected));
  const pending = $derived(git.progress.done < git.progress.total && favorites.refsReady);
  const unknown = $derived(!favorites.refsReady || [...git.facts.values()].some(f => f.status === "unknown"));
  const visible = $derived(scope.isActive() && ready);
  let list = $state<FavoriteList>();
  let search = $state<HTMLInputElement>();
  const narrow = $derived(width < 2 * min);
  const details = $derived(ready && !!active && (!narrow || position.detail));
  const clamp = (n: number) => Math.min(width - min, Math.max(min, n));
  const panel = $derived(clamp(detailsChrome.panelWidth ?? Math.round(width * 0.6)));

  $effect(() => {
    if (!visible) return;
    return () => {
      git.hide();
      menu = null;
    };
  });

  $effect(() => {
    if (!visible) return;
    const id = selected && favorites.entry(selected) ? selected : null;
    untrack(() => git.show(id));
  });

  $effect(() => {
    const shown = visible && !(narrow && details) && list;
    if (shown) untrack(() => shown.restoreScroll());
  });

  // While checking a selected object's availability it may temporarily leave the filtered list.
  $effect(() => {
    if (!visible) return;
    const ids = order;
    const old = selected;
    if (!old && pending) return;
    if (old && favorites.entry(old) && !ids.includes(old) && (filters.unavailable || filters.query) &&
      (pending || !ids.length && unknown)) return;
    untrack(() => {
      const id = old ? favoriteSelection(old, position.order, ids) : firstFavorite(rows, preferences.collapsed);
      position = { ...position, order: ids, id, detail: !!id && position.detail,
        detailScroll: old === id ? position.detailScroll : 0 };
    });
  });

  function fold(kind: Kind) {
    const { sort, collapsed } = preferences;
    void favoriteActions.setPreferences({ sort, collapsed: collapsed.includes(kind) ? collapsed.filter(k => k !== kind) : [...collapsed, kind] });
  }

  function filter(next: FavoriteFilters) {
    position = { ...position, filters: next, scroll: 0, detail: false };
    list?.restoreScroll();
  }

  function select(id: string, detail: boolean) {
    position = { ...position, id, detail, detailScroll: id === selected ? position.detailScroll : 0 };
  }

  export async function reveal(id: string) {
    const entry = favorites.entry(id);
    if (!entry || !visible) return;
    position = { ...position, filters: revealFavorite(id, entries, git.facts, filters) };
    if (preferences.collapsed.includes(entry.key.kind)) fold(entry.key.kind);
    select(id, true);
    await tick();
    if (entry.key.kind === "file") await list?.expand(entry.key.path);
    if (visible && !narrow && selected === id) list?.focus(id);
  }

  export function target(id: string) {
    const row = rows.find(item => item.id === id);
    if (!visible || !favorites.refsReady || row?.fact?.status !== "available") return null;
    const { key, fact } = row;
    if (key.kind === "commit") return key.oid;
    if (key.kind === "file") return history.head.commit;
    return history.refs.some(ref => branchKey(ref)?.ref === key.ref && ref.target === fact.oid) ? fact.oid : null;
  }

  function show(item: FavoriteRow) {
    const current = favorites.entry(item.id);
    if (!current || keyOf(current.key) !== keyOf(item.key)) return;
    const oid = target(item.id);
    if (!oid || !favorites.validOid(oid)) return;
    select(item.id, position.detail);
    if (item.key.kind === "file") nav.openFile(item.key.path, null, { base: oid });
    else {
      git.show(item.id);
      onHistory(item.id, oid);
    }
  }

  function retry() {
    if (!favorites.refsReady) reload();
    else git.retry();
  }

  function disabledReason(item: FavoriteRow) {
    if (item.reason) return item.reason;
    if (item.fact?.status === "unknown" || !favorites.refsReady) return "Couldn’t verify this favorite. Try again.";
    return target(item.id) ? undefined : "Checking this favorite…";
  }

  const action = (item: FavoriteRow) => item.key.kind === "file" ? "Show File History" : "Show in History";
  type Popup = { opener: HTMLElement; anchor?: HTMLElement; x?: number; y?: number; entries: MenuEntry[]; id?: string };
  let menu = $state.raw<Popup | null>(null);

  function close() {
    menu?.opener.focus({ preventScroll: true });
    menu = null;
  }

  function open(event: MouseEvent, entries: MenuEntry[], anchor = true, id?: string) {
    event.preventDefault();
    const opener = event.currentTarget as HTMLElement;
    menu = { opener, entries, id, ...(anchor ? { anchor: opener } : { x: event.clientX, y: event.clientY }) };
  }

  function sortMenu(event: MouseEvent) {
    open(event, (Object.keys(sorts) as FavoriteSort[]).map(sort => ({
      kind: "item", label: sorts[sort], checked: preferences.sort === sort,
      run: () => { if (preferences.sort !== sort) void favoriteActions.setPreferences({ ...preferences, sort }); },
    })));
  }

  function context(event: MouseEvent, item: FavoriteRow, anchor = false) {
    event.preventDefault();
    if (item.removed) return;
    select(item.id, false);
    const { key, id } = item;
    const value = key.kind === "file" ? key.path : key.kind === "commit" ? key.oid : key.ref;
    const label = key.kind === "file" ? "Copy Path" : key.kind === "commit" ? "Copy SHA" : "Copy Ref";
    open(event, [
      { kind: "item", label: action(item), off: !target(id), detail: disabledReason(item),
        icon: key.kind === "file" ? "file-clock" : "history", run: () => show(item) },
      { kind: "item", label, icon: "copy", run: () => copy(value, "Copied to clipboard.") },
      { kind: "sep" },
      { kind: "item", label: "Remove from Favorites", icon: "star", off: key.kind === "branch" && !favorites.refsReady,
        run: () => { const entry = favorites.entry(id); if (entry && keyOf(entry.key) === keyOf(key)) void favoriteActions.remove(id); } },
    ], anchor, id);
  }

  $effect(() => {
    if (!menu?.id) return;
    if (menu.id !== active?.id || active.removed) menu = null;
    else return git.watchMenu(() => menu = null);
  });

  export async function focusFind() {
    position = { ...position, detail: false };
    await tick();
    search?.focus();
    search?.select();
  }

  async function toList() {
    position = { ...position, detail: false };
    await tick();
    list?.focus();
  }

  function keys(e: KeyboardEvent) {
    if (menu || e.isComposing || e.defaultPrevented || !visible || confirm.request ||
      e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || !(e.target instanceof HTMLElement) ||
      e.target.closest("textarea, [role=dialog], [role=menu], [contenteditable=true]")) return;
    if (e.key === "Escape") {
      if (narrow && details) void toList();
      else if (filters.query) filter({ ...filters, query: "" });
      else return;
    } else if (e.target === search && e.key === "Enter" && active) {
      void reveal(active.id);
    } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") &&
      (e.target === search || e.target.matches("[data-favorite], [data-file-focus]"))) {
      if (!list?.move(e.target, e.key === "ArrowDown" ? 1 : -1)) search?.focus();
    } else return;
    e.preventDefault();
  }

  function focusBack(node: HTMLButtonElement) {
    // Back from File History remounts the narrow pane without a new row click.
    if (untrack(() => scope.isActive() && !confirm.request)) node.focus({ preventScroll: true });
  }

  function restoreDetail(node: HTMLElement) {
    node.scrollTop = untrack(() => position.detailScroll);
  }
</script>

<!-- Keys bubble from the search field, file tree and row buttons. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="favorites" role="group" aria-label="Favorites" onkeydown={keys}>
  <section class="pane" hidden={narrow && details} aria-label="Favorites list">
    <div class="top">
      <h2>Favorites</h2>
      {#if ready}<span class="count">{favoriteCount(result)}</span>{/if}
      <button class="button mini icon-only" aria-label="Favorites menu" aria-haspopup="menu" disabled={!ready || !result.total}
        data-tooltip="Favorites menu" onclick={e => open(e, [
          { kind: "item", label: "Clear Favorites…", icon: "trash-2", danger: true, run: () => void favoriteActions.clearFavorites() },
        ])}><LucideIcon name="ellipsis" size={16}/></button>
    </div>
    {#if !ready}
      <div class="empty" role="status">
        {#if favorites.status === "error"}
          <LucideIcon name="triangle-alert"/><b>Couldn’t load favorites</b>
          <button class="button small" onclick={() => favorites.reload()}>Try Again</button>
          <span>{favorites.error}</span>
        {:else}
          <Spinner/>Loading favorites…
        {/if}
      </div>
    {:else if !entries.length}
      <div class="empty"><LucideIcon name="star" size={30}/><b>No favorites yet</b></div>
    {:else}
      <div class="search-control">
        <LucideIcon name="search" size={13}/>
        <input bind:this={search} value={filters.query ?? ""} spellcheck="false" autocomplete="off"
          aria-label="Search favorites" placeholder="Search favorites and notes"
          oninput={e => filter({ ...filters, query: e.currentTarget.value })}/>
        {#if filters.query}
          <button class="clear" aria-label="Clear search" onclick={() => { filter({ ...filters, query: "" }); search?.focus(); }}>
            <LucideIcon name="x" size={13}/>
          </button>
        {/if}
      </div>
      <div class="filters">
        <div class="segmented repo-tab-surface" role="group" aria-label="Favorite type">
          {#each types as kind (kind)}
            <button aria-pressed={(filters.kind ?? "all") === kind} onclick={() => filter({ ...filters, kind })}>{labels[kind]}</button>
          {/each}
        </div>
        <div class="options">
          <button class="button mini" aria-pressed={!!filters.withNotes}
            onclick={() => filter({ ...filters, withNotes: !filters.withNotes })}>With notes</button>
          <button class="button mini" aria-pressed={!!filters.unavailable}
            onclick={() => filter({ ...filters, unavailable: !filters.unavailable })}>Unavailable <span>{result.unavailableCount}</span></button>
          <button class="button text mini order" data-tooltip="Sort favorites" aria-haspopup="menu"
            onclick={sortMenu}>{sorts[preferences.sort]}<LucideIcon name="chevron-down" size={12}/></button>
        </div>
      </div>
      {#if unknown || pending}
        <div class="progress" role="status">
          {#if pending}<Spinner/>Checking favorites… {git.progress.done} of {git.progress.total}
          {:else}Couldn’t check all favorites. <button class="button text mini" onclick={retry}>Try Again</button>{/if}
        </div>
      {/if}
      {#if rows.length}
        <FavoriteList bind:this={list} {groups} bind:position branch={history.head.branch}
          collapsed={preferences.collapsed} {fold} {select} {show} {context} onSearch={query => filter({ ...filters, query })}/>
      {:else}
        <div class="empty">
          {#if !(pending || unknown)}<LucideIcon name="search"/><b>No results</b>{/if}
          <button class="button small" onclick={() => { filter({}); search?.focus(); }}>Clear Filters</button>
        </div>
      {/if}
    {/if}
  </section>
  {#if ready && active && details}
    {const item = $derived(active)}
    {const key = $derived(item.key)}
    {const when = $derived(item.fact?.commitTime ?? (key.kind === "commit" ? item.commitTime : undefined))}
    <section class="detail" aria-label="Favorite details" style:width={narrow ? "100%" : panel + "px"}>
      {#if !narrow}
        <button class="vertical-splitter" aria-label="Resize details" data-tooltip="Drag to resize"
          onpointerdown={e => {
            const start = panel;
            resizeDetailsChrome(e, delta => clamp(start - delta));
          }}
          onkeydown={e => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            e.preventDefault();
            setPanelWidth(clamp(panel + (e.key === "ArrowLeft" ? 16 : -16)));
          }}></button>
      {/if}
      {#key item.id}
        <div class="body thin-scroll" {@attach restoreDetail}
          onscroll={e => position = { ...position, detailScroll: e.currentTarget.scrollTop }}>
          {#if narrow}
            <button class="button small back" {@attach focusBack} onclick={toList}><LucideIcon name="chevron-left" size={14}/>Favorites</button>
          {/if}
          <div class="top">
            <div class="kind">
              {#if key.kind === "commit"}
                <LucideIcon name="git-commit-horizontal" size={16}/>Commit <code data-tooltip={key.oid}>{shortId(key.oid)}</code>
              {:else if key.kind === "branch"}
                <LucideIcon name="git-branch" size={16}/>Branch
              {:else}
                <HistoryIcon path={key.path}/>File
              {/if}
            </div>
            {#if !item.removed}
              <button class="button quiet" disabled={!target(item.id)}
                data-tooltip={disabledReason(item)}
                onclick={() => show(item)}>
                <LucideIcon name={key.kind === "file" ? "file-clock" : "history"} size={16}/>{action(item)}
              </button>
            {/if}
          </div>
          <h1>{item.title}</h1>
          <div class="meta">
            {#if item.reason}<span><LucideIcon name="triangle-alert" size={14}/> {item.reason}</span>{/if}
            {#if key.kind === "commit"}
              <span>{item.fact?.author ?? item.author ?? ""}</span>
            {:else if key.kind === "branch"}
              {history.head.branch && key.ref === "refs/heads/" + history.head.branch ? "HEAD"
                : key.ref.startsWith("refs/remotes/") ? "Remote branch" : "Local branch"}
              {#if item.fact?.oid}<code data-tooltip={item.fact.oid}>{shortId(item.fact.oid)}</code>{/if}
              {#if item.fact?.upstream}<span>{item.fact.upstream}</span>{/if}
            {:else}
              <LucideIcon name="git-branch" size={14}/>{history.head.branch ?? (history.head.commit ? shortId(history.head.commit) : "No HEAD")}
            {/if}
            {#if when != null}<span>{fullDate(when)}</span>{/if}
          </div>
          {#if item.removed || item.note}
            <h3>Personal note</h3>
            <div class="note">{item.removed ? drafts.get(item.id)?.text : item.note}</div>
            <small>Private · Only on this device</small>
          {/if}
          {#if item.removed}
            <div class="options">
              <button class="button small" onclick={() => drafts.discard(item.id)}>Discard Draft</button>
              <button class="button small" onclick={() => favoriteActions.restoreDraft(item.id)}>Restore to Favorites</button>
            </div>
          {/if}
        </div>
      {/key}
    </section>
  {/if}
</div>

{#if menu}
  <Menu label="Favorite actions" entries={menu.entries} anchor={menu.anchor} belowAnchor={!!menu.anchor}
    alignRight={!!menu.anchor} x={menu.x} y={menu.y} onClose={close}/>
{/if}

<style>
  .favorites, .pane:not([hidden]), .detail { display: flex; min-width: 0; min-height: 0; }
  .favorites, .pane { flex: 1; }
  .pane { flex-direction: column; background: var(--surface-graph); }
  .pane > .top { padding: 12px 12px 10px 15px; min-height: 46px; }
  .top, .kind, .meta, .progress, .options { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .top { justify-content: space-between; }
  .count { margin-right: auto; font-size: var(--text-small); color: var(--text2); font-variant-numeric: tabular-nums; }
  h2 { margin: 0; font-size: var(--text-heading); }
  .search-control { margin: 0 11px 9px; }
  .filters { padding: 0 11px 8px; display: grid; gap: 6px; }
  .segmented button { display: flex; justify-content: center; align-items: center; flex: 1; height: 24px; font-size: var(--text-small); }
  .filters .segmented > button[aria-pressed=true] {
    color: var(--active-tab-name);
    background: var(--active-tab-fill);
    font-weight: 600;
    box-shadow: var(--active-tab-shadow);
  }
  .filters .segmented > button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .options { gap: 3px; }
  .options .mini { font-size: var(--text-small); padding: 0 6px; gap: 4px; }
  .options span { font-variant-numeric: tabular-nums; }
  .options [aria-pressed=false] span { color: var(--text2); }
  .options .order { margin-left: auto; gap: 3px; padding: 0 2px; }
  .options [aria-pressed=true] { color: var(--accent-text); background: var(--accent-quiet); }
  .progress { padding: 3px 14px; }
  .empty {
    flex: 1;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    gap: 10px;
    text-align: center;
    padding: 20px;
    color: var(--text2);
    overflow: auto;
  }
  .empty b { color: var(--text); font-size: var(--text-heading); }
  .empty span { overflow-wrap: anywhere; max-width: 320px; }
  .detail { position: relative; background: var(--win); border-left: 1px solid var(--sep); }
  .body { flex: 1; min-width: 0; padding: 14px 18px 12px; overflow: auto; }
  .back { margin-bottom: 12px; }
  .kind, .meta, .progress, small { font-size: var(--text-small); color: var(--text2); }
  .meta, .note, h1 { overflow-wrap: anywhere; user-select: text; }
  h1 { margin: 13px 0 9px; font-size: var(--text-title); line-height: 1.35; }
  h3 { margin: 20px 0 8px; font-size: var(--text-body); }
  .note { white-space: pre-wrap; line-height: 1.5; }
  small { display: block; margin: 8px 0; }
</style>
