<script lang="ts">
  import { tick, untrack } from "svelte";
  import { DETAILS_PANEL_MIN as min } from "../detailsChrome";
  import { detailsChrome, resizeDetailsChrome, setPanelWidth } from "../detailsChrome.svelte";
  import { remoteCheckoutRequest, switchRequest } from "../branches";
  import { revealLabel } from "../changesMenu";
  import { shortId } from "../format";
  import { workingFileAction } from "../openFile";
  import { openWorkingFile, watchWorkingFiles } from "../openFile.svelte";
  import { branchCommands, fileCommands, linkedBranch, type CardActions, type CardCommand, type Destination } from "./detail";
  import { recoveryTarget, relinkLabel } from "./picker";
  import FavoriteDetail from "./FavoriteDetail.svelte";
  import LucideIcon from "../LucideIcon.svelte";
  import Menu, { type MenuEntry } from "../Menu.svelte";
  import { useRepoScope } from "../repoScope";
  import Spinner from "../Spinner.svelte";
  import type { FavoriteSnapshot, FavoriteSort, History } from "../types";
  import { branchKey, keyOf } from "./model";
  import { favoriteMenu } from "./menu";
  import FavoriteList from "./FavoriteList.svelte";
  import {
    favoriteCount, favoriteRow, favoriteSelection, firstFavorite, kinds, revealFavorite, selectFavorites,
    type FavoriteFilters, type FavoritePosition, type FavoriteRow, type Kind,
  } from "./selectors";

  let { history, repo, actions, width, position = $bindable(), onHistory, reload, copy }: {
    repo: string;
    history: History;
    actions: CardActions;
    width: number;
    position: FavoritePosition;
    onHistory: (id: string, oid: string, destination?: Destination) => void;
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
  let switching = $state<string>();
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
    if (old && old === switching) return;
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
    // A card opened via Add note owns the keyboard, even after expanding a file tree.
    if (visible && !narrow && selected === id) list?.focus(id, !drafts.get(id));
  }

  export function target(id: string, destination?: Destination, oid?: string) {
    const row = rows.find(item => item.id === id);
    if (!visible || !favorites.refsReady || row?.fact?.status !== "available") return null;
    const { key, fact } = row;
    if (destination) {
      if (id !== selected || id !== git.selected) return null;
      if (destination === "linked") return linkedBranch(key, history.refs, favorites.index)?.target;
      const commits = key.kind === "branch" ? git.recent?.items : git.fileHistory?.commits;
      return commits?.find(c => c.id === oid)?.id;
    }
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

  async function switchFile(item: FavoriteRow) {
    if (switching || !visible || selected !== item.id || item.key.kind !== "file") return;
    const { id, key } = item;
    const session = favorites.session;
    const current = () => {
      const saved = favorites.entry(id);
      return visible && session === favorites.session && selected === id && saved && keyOf(saved.key) === keyOf(key);
    };
    const verified = await git.beforeCheckout();
    if (!current() || !verified || !favorites.refsReady) return;
    const ref = history.refs.find(r => branchKey(r)?.ref === verified.ref && r.target === verified.tip);
    if (!ref || ref.kind !== "local") return;
    switching = id;
    try {
      if (await actions.run(switchRequest(scope, actions.ctx, ref.name)) && current() &&
        history.head.branch === ref.name && history.head.commit === verified.tip) {
        position = { ...position, id, detail: true, filters: { ...filters, unavailable: false } };
      }
    } finally { switching = undefined; }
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

  function add() {
    if (!visible || favorites.form) return;
    drafts.addText = "";
    favorites.form = { version: favorites.gitVersion };
  }

  // The card and both list menu triggers follow the same selected object, also in list-only mode.
  const pathOnHead = $derived(active?.key.kind === "file" && target(active.id) ? active.key.path : null);
  const statusOf = watchWorkingFiles(scope, () => pathOnHead ? [pathOnHead] : []);
  const commands = $derived.by(() => {
    const item = active;
    if (!item || item.removed) return [];
    const { id, key } = item;
    const oid = target(id);
    const version = favorites.gitVersion;
    const current = () => visible && version === favorites.gitVersion && git.selected === id && selected === id && target(id) === oid &&
      !!active && keyOf(active.key) === keyOf(key);
    if (key.kind === "branch" && oid) {
      const source = history.refs.find(r => branchKey(r)?.ref === key.ref && r.target === oid);
      if (!source) return [];
      return branchCommands(source, history, favorites.index, (ref, linked) => {
        if (!current()) return;
        void actions.run(ref.kind === "local" ? switchRequest(scope, actions.ctx, ref.name)
          : remoteCheckoutRequest(scope, actions.ctx, ref, item.fact?.author ?? "", linked));
      }, (base, ref) => { if (current()) actions.compare(base, ref); });
    }
    const replacements: CardCommand[] = [];
    if (favorites.refsReady && (item.fact?.status === "missing" || item.fact?.status === "outsideHistory")) {
      const source = () => {
        const entry = favorites.entry(id);
        const fact = git.facts.get(id);
        if (current() && !favorites.form && favorites.refsReady && entry && fact &&
            keyOf(fact.key) === keyOf(key) && (fact.status === "missing" || fact.status === "outsideHistory")) return entry;
      };
      const previous = recoveryTarget(favorites, item, item.fact);
      if (previous) replacements.push({
        kind: "item", label: "Relink to " + previous.target.label, off: previous.occupied,
        tooltip: previous.occupied ? "Already in Favorites" : previous.target.label,
        run: () => {
          const entry = source();
          const fresh = entry && recoveryTarget(favorites, entry, git.facts.get(id));
          if (fresh && !fresh.occupied && fresh.target.key.ref === previous.target.key.ref)
            void favoriteActions.relink(id, fresh.target);
        },
      });
      replacements.push({ kind: "item", label: relinkLabel(key.kind) + "…", off: false, run: () => {
        const entry = source();
        if (entry) favorites.form = { relink: entry, version };
      } });
    }
    if (key.kind !== "file") return replacements;
    const { path } = key;
    const working = workingFileAction(statusOf(path), false);
    const alternative = item.fact?.status === "missing" && git.selected === id && !git.loading ? git.alternative : null;
    return [...replacements, ...fileCommands({
      revealLabel,
      open: () => { if (current()) openWorkingFile(scope, path); },
      reveal: () => { if (current()) scope.api.revealFile(path).catch(err => confirm.fail(err)); },
      copy: () => copy(path, "Copied path."),
      browse: () => { if (current() && oid) nav.openBrowse(oid, history.head.branch ?? shortId(oid), path); },
      switchBranch: () => { if (current()) void switchFile(item); },
    }, !!oid, working, alternative?.ref ?? null)];
  });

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
    git.show(item.id);
    open(event, [], anchor, item.id);
  }

  const menuEntries = $derived.by(() => {
    if (!menu?.id || !active || active.id !== menu.id) return menu?.entries ?? [];
    const item = active;
    const { key, id } = item;
    const entries: MenuEntry[] = [
      { kind: "item", label: action(item), off: !target(id), detail: disabledReason(item),
        icon: key.kind === "file" ? "file-clock" : "history", run: () => show(item) },
      ...commands,
    ];
    if (key.kind !== "file") entries.push({
      kind: "item", label: key.kind === "commit" ? "Copy SHA" : "Copy Ref", icon: "copy",
      run: () => copy(key.kind === "commit" ? key.oid : key.ref, "Copied to clipboard."),
    });
    entries.push({ kind: "sep" }, ...favoriteMenu(scope, item, reveal, "list"));
    return entries;
  });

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
    if (menu || e.isComposing || e.keyCode === 229 || e.defaultPrevented || !visible || confirm.request ||
      e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || !(e.target instanceof HTMLElement) ||
      e.target.closest("textarea, .working-comparison, [role=dialog], [role=menu], [contenteditable=true]")) return;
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

</script>

<!-- Keys bubble from the search field, file tree and row buttons. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="favorites" role="group" aria-label="Favorites" onkeydown={keys}>
  <section class="pane" hidden={narrow && details} aria-label="Favorites list">
    <div class="top">
      <h2>Favorites</h2>
      {#if ready}<span class="count">{favoriteCount(result)}</span>{/if}
      <button class="button mini" disabled={!ready} onclick={add} data-tooltip="Add to Favorites…">
        <LucideIcon name="plus" size={14}/>Add
      </button>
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
      <div class="empty"><LucideIcon name="star" size={30}/><b>No favorites yet</b>
        <span>Save commits, branches and files from {repo} with a personal note.</span>
        <button class="button small" onclick={add}>Add to Favorites…</button>
      </div>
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
        <FavoriteDetail {item} {history} {actions} {narrow} {toList} {commands} {reveal} {retry}
          find={filters.query?.trim() || null}
          reason={disabledReason(item)} show={() => show(item)}
          hidden={id => !order.includes(id)}
          jump={(oid, destination) => {
            if (target(item.id, destination, oid) === oid) onHistory(item.id, oid, destination);
          }}
          scroll={position.detailScroll}
          onScroll={top => { if (selected === item.id) position = { ...position, detailScroll: top }; }}/>
      {/key}
    </section>
  {/if}
</div>

{#if menu}
  <Menu label="Favorite actions" entries={menuEntries} anchor={menu.anchor} belowAnchor={!!menu.anchor}
    alignRight={!!menu.anchor} x={menu.x} y={menu.y} onClose={close}/>
{/if}

<style>
  .favorites, .pane:not([hidden]), .detail { display: flex; min-width: 0; min-height: 0; }
  .favorites, .pane { flex: 1; }
  .pane { flex-direction: column; background: var(--surface-graph); }
  .pane > .top { padding: 12px 12px 10px 15px; min-height: 46px; }
  .top, .progress, .options { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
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
  .progress { font-size: var(--text-small); color: var(--text2); }
</style>
