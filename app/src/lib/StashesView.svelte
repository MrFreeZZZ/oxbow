<script lang="ts">
  import { tick, untrack, type Snippet } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { stopped } from "./api";
  import type { FileChange, History, StashCheck, StashInfo } from "./types";
  import type { Request } from "./confirm.svelte";
  import { changesUnknown, type BranchContext } from "./branches";
  import { useRepoScope } from "./repoScope";
  import { stashName, stashRequest } from "./stash";
  import type { FileFilterState } from "./fileFilter";
  import { filterWords, stashMatches } from "./stashFilter";
  import { fileMenuAnchor, folderEntries } from "./changesMenu";
  import { detailQueue, filteredFiles, initialStash, openStashTarget, reconcileStashes, stashKeys, stashPosition, togglePaths, toggleStash,
    type StashFilesData, type StashMenuTarget, type StashRow, type StashTarget } from "./stashView";
  import { stashActions, stashFileActions } from "./stashActions";
  import LucideIcon from "./LucideIcon.svelte";
  import StashDetails from "./StashDetails.svelte";
  import StashList from "./StashList.svelte";
  import FileListMode from "./FileListMode.svelte";
  import CollapseFilesButton from "./CollapseFilesButton.svelte";
  import Menu, { type MenuEntry } from "./Menu.svelte";
  import { tooltip } from "./tooltip";

  const scope = useRepoScope();
  const { api } = scope;
  let {
    history, ctx, colorOf, selected = $bindable(), jump, jumpIndex, version, run, copy, panelWidth, onGrip,
    onRecover, onHistory, panelActions, expanded, hidden, showDetails, showList,
  }: {
    history: History;
    ctx: BranchContext;
    colorOf: (name: string) => number;
    selected: string | null;
    jump: number;
    jumpIndex?: number;
    version: number;
    run: (request: Request | Promise<Request>) => void;
    copy: (text: string) => void;
    panelWidth: number;
    onGrip: (event: PointerEvent) => void;
    onRecover: () => void;
    onHistory: (id: string) => void;
    panelActions: Snippet;
    expanded: boolean;
    hidden: boolean;
    showDetails: () => void;
    showList: () => void;
  } = $props();

  let list = $state<StashList>();
  let details = $state<StashDetails>();
  let filter = $state("");
  let filterInput = $state<HTMLInputElement>();
  const words = $derived(filterWords(filter));
  const here = $derived(history.head.branch ?? "HEAD");
  const stashes = $derived(history.stashes);
  const keys = $derived(stashKeys(stashes.map((s) => s.id)));
  const locals = $derived(new Set(history.refs.filter((r) => r.kind === "local").map((r) => r.name)));
  let selection = $state.raw(initialStash(null));
  let comparing = $state(false);
  class CardState {
    query = $state.raw<FileFilterState>({ text: "" });
    checked = $state.raw<ReadonlySet<string>>(new Set());
  }
  const cards = new Map<string, CardState>();
  const metadata = new SvelteMap<string, StashFilesData>();
  const searchPaths = new SvelteMap<string, string[]>();
  const predictions = new SvelteMap<string, StashCheck>();
  const failures = new SvelteMap<string, string>();
  const noConflicts: string[] = [];
  const byId = $derived(new Map(stashes.map((stash) => [stash.id, stash])));
  // Keep mutable dependencies in the row that reads them. Checking a file or typing
  // in its filter must not replace the list, invalidate layout or recount neighbours.
  const rows = $derived(stashes.map((stash, i): StashRow => {
    const key = keys[i];
    const local = stash.branch && locals.has(stash.branch);
    const card = cards.get(key) ?? new CardState();
    cards.set(key, card);
    const shown = $derived.by(() => {
      const files = metadata.get(stash.id);
      return files ? filteredFiles(files, card.query) : null;
    });
    return {
      key, stash, color: local ? colorOf(stash.branch!) : 10, gone: !!stash.branch && !local,
      get files() { return metadata.get(stash.id) ?? null; },
      get error() { return failures.get(stash.id) ?? null; },
      get shown() { return shown; },
      get query() { return card.query; },
      get checked() { return card.checked; },
      get conflicts() { return predictions.get(key)?.conflicts ?? noConflicts; },
    };
  }));
  const shown = $derived(words.length ? rows.filter(({ stash }) => stashMatches({
    name: stashName(stash), title: stash.message + "\n" + stash.title, branch: stash.branch, base: stash.base,
    pathsLowercase: true,
    get paths() { return searchPaths.get(stash.id) ?? null; },
  }, words)) : rows);
  const current = $derived(rows.find((r) => r.key === selection.target?.id));
  // Filtering hides the file behind the overview without replacing the user's target.
  const visibleTarget = $derived.by(() => {
    const target = selection.target;
    if (!target?.path || !current?.shown) return target;
    const { tracked, untracked } = current.shown;
    const selected = (file: FileChange) => file.path === target.path;
    return tracked.some(selected) || untracked.some(selected) ? target : { id: target.id, path: null };
  });
  const active = $derived(current?.stash);
  const pending = $derived(rows.some((r) => !searchPaths.has(r.stash.id) && !r.error));
  const failed = $derived(rows.filter((r) => r.error));
  const base = $derived(active && history.rows.find((r) => r.id === active?.base)?.summary);
  const changeLabel = $derived(ctx.uncommitted ? `Stash ${ctx.uncommitted} Change${ctx.uncommitted === 1 ? "" : "s"}` : "Stash Changes");
  const disabled = $derived(history.operation ? "Finish or abort the operation in progress first."
    : changesUnknown(ctx) ? "Oxbow couldn’t read the uncommitted changes: git status failed."
    : !ctx.uncommitted ? "No uncommitted changes to stash." : null);

  export function hasTarget() {
    return !!current && shown.includes(current);
  }

  // A jump can fall back to another stash if the requested one has disappeared.
  export function compareStash(id: string) {
    if (current?.stash.id === id) void open({ id: current.key, path: null }, false, true, true);
  }
  $effect(() => {
    if (expanded && !hasTarget() && words.length) showList();
  });

  export function navigationFiles() {
    return expanded || !current || !shown.includes(current) || !selection.expanded.has(current.key) ? null : list?.navigationFiles() ?? null;
  }

  export async function focusFilter() {
    if (expanded) showList();
    await tick();
    filterInput?.focus();
    filterInput?.select();
  }

  // The externally visible SHA follows the displayed diff. A jump to the same SHA is explicit too.
  // Removing files or undoing that edit replaces a stash in place. Follow
  // its new SHA without carrying checks or a removed file into the new row.
  let previousRows: { key: string; stash: StashInfo }[] = [];
  let lastJump = -1;
  let lastSelection: string | null = null;
  $effect(() => {
    const request = selected;
    const sequence = jump;
    const ids = keys;
    const entries = stashes;
    untrack(() => {
      const explicit = lastJump !== sequence || request !== lastSelection;
      let at = explicit ? stashPosition(entries, request, jumpIndex) : -1;
      if (!explicit && previousRows.length === entries.length && selection.target && !ids.includes(selection.target.id)) {
        const old = previousRows.find((r) => r.key === selection.target?.id)?.stash;
        const next = old && entries[old.index];
        if (old && next && old.message === next.message && old.base === next.base && old.time === next.time) {
          at = old.index;
        }
      }
      previousRows = entries.map((stash, i) => ({ key: ids[i], stash }));
      if (explicit) filter = "";
      lastJump = sequence;
      const previous = selection.target?.id;
      selection = reconcileStashes(selection, ids, ids[at] ?? null);
      if (explicit || selection.target?.id !== previous) comparing = false;
      const live = new Set(ids);
      for (const key of cards.keys()) if (!live.has(key)) cards.delete(key);
      const shas = new Set(entries.map((s) => s.id));
      for (const map of [metadata, searchPaths, failures]) for (const id of map.keys()) if (!shas.has(id)) map.delete(id);
      lastSelection = selected = entries[ids.indexOf(selection.target?.id ?? "")]?.id ?? null;
      if (explicit && at >= 0) void tick().then(() => list?.focusCard(ids[at]));
    });
  });
  $effect(() => {
    if (!words.length || !shown.length || shown.some((r) => r.key === selection.target?.id)) return;
    const first = shown[0];
    untrack(() => open({ id: first.key, path: null }, false, false));
  });

  // Immutable commit details are shared by duplicate stash entries.
  const instance = $props.id();
  const lane = (slot: number) => `stash-meta-${instance}-${slot}`;
  const checkLane = `stash-check-${instance}`;
  let nearby = $state.raw<string[]>([]);
  const reading = new Set<number>();
  const pool = detailQueue(async (request, slot, signal) => {
    const quick = request.startsWith("?");
    const id = quick ? request.slice(1) : request;
    reading.add(slot);
    try {
      const detail = await api.commitDetail(id, quick, lane(slot));
      if (signal.aborted || !byId.has(id)) return;
      if (!searchPaths.has(id)) {
        const paths: string[] = [];
        for (const f of detail.files) {
          paths.push(f.path.toLowerCase());
          if (f.oldPath) paths.push(f.oldPath.toLowerCase());
        }
        searchPaths.set(id, paths);
      }
      if (!quick) {
        const boundary = detail.files.length - (detail.untrackedCount ?? 0);
        metadata.set(id, { tracked: detail.files.slice(0, boundary), untracked: detail.files.slice(boundary) });
      }
    } catch (error) {
      if (!signal.aborted && !stopped(error) && byId.has(id)) failures.set(id, String(error));
    } finally {
      reading.delete(slot);
    }
  }, 3, slot => {
    if (reading.has(slot)) void api.stopReads([lane(slot)]).catch(() => {});
  });
  $effect(() => {
    const wanted = new Set<string>();
    if (scope.isActive()) {
      if (active) wanted.add(active.id);
      if (!expanded) for (const id of nearby) if (byId.has(id)) wanted.add(id);
    }
    const missing = [...wanted].filter(id => !metadata.has(id) && !failures.has(id));
    if (words.length && scope.isActive()) {
      for (const id of byId.keys()) {
        if (!wanted.has(id) && !searchPaths.has(id) && !failures.has(id)) missing.push("?" + id);
      }
    }
    untrack(() => pool.update(missing));
  });
  $effect(() => () => pool.update([]));

  let checkError = $state<string | null>(null);
  let retryCheck = $state(0);
  $effect(() => {
    version;
    history.head.commit;
    stashes;
    retryCheck;
    predictions.clear();
  });
  const activeKey = $derived(selection.target?.id);
  $effect(() => {
    version;
    history.head.commit;
    stashes;
    retryCheck;
    const key = activeKey;
    const stash = active;
    checkError = null;
    if (!stash || !key || !scope.isActive()) return;
    let valid = true;
    api.stashCheck(stash.index, stash.id, checkLane).then(
      (result) => { if (valid) predictions.set(key, result); },
      (error) => { if (valid && !stopped(error)) checkError = String(error); },
    );
    return () => { valid = false; void api.stopReads([checkLane]).catch(() => {}); };
  });

  async function open(target: StashTarget, focus: boolean, reveal = true, compare = false) {
    const row = rows.find((r) => r.key === target.id);
    if (!row) return;
    if (reveal) showDetails();
    comparing = compare;
    selection = openStashTarget(selection, target);
    lastSelection = selected = row.stash.id;
    if (focus) {
      await tick();
      if (selection.target === target) details?.focusDiff();
    }
  }

  function onFilter(key: string, value: FileFilterState) {
    const card = cards.get(key);
    if (card) card.query = value;
  }

  async function showConflict(key: string, path: string) {
    if (expanded) showList();
    onFilter(key, { text: "" });
    if (!selection.expanded.has(key)) selection = toggleStash(selection, key, false);
    await open({ id: key, path }, false);
    await tick();
    await list?.reveal(key, path);
  }

  let menu = $state.raw<{
    x: number; y: number; button: HTMLElement | null; focus: HTMLElement | null;
    context: string; entries: MenuEntry[]; label: string; path: string | null;
  } | null>(null);

  // Cancelling a confirmation refreshes History. Keep a newly opened menu if its target is unchanged.
  const menuContext = () => JSON.stringify([here, history.head.commit, history.operation, ctx.uncommitted,
    stashes.map((s) => [s.index, s.id, s.title])]);
  $effect(() => { if (menu && menu.context !== menuContext()) menu = null; });

  function openMenu(e: MouseEvent, row: StashRow, target?: StashMenuTarget, displayPath?: string) {
    e.preventDefault();
    const at = fileMenuAnchor(e);
    const button = at.fromButton ? e.currentTarget as HTMLElement : null;
    const blame = $state({ visible: false });
    const actions = {
      scope, ctx, row, run, copy, onHistory,
      compare: (path: string | null) => void open({ id: row.key, path }, false, true, true),
      check: predictions.get(row.key),
    };
    menu = {
      context: menuContext(), x: at.x, y: at.y, button, focus: button ?? document.activeElement as HTMLElement | null,
      entries: !target ? stashActions(actions) : "toggle" in target
        ? [{ kind: "header", label: target.path }, ...folderEntries(scope, target.path, target.open, target.toggle)]
        : stashFileActions(actions, target, blame),
      label: target ? target.path + " menu" : "Stash Actions", path: displayPath ?? target?.path ?? null,
    };
  }

  function closeMenu() {
    const focus = menu?.focus;
    menu = null;
    if (document.hasFocus()) focus?.focus({ preventScroll: true });
  }
</script>

{#snippet create()}
  <button class="button mini" aria-disabled={!!disabled}
    use:tooltip={disabled ?? `Save uncommitted changes from ${ctx.uncommitted} ${ctx.uncommitted === 1 ? "file" : "files"} in a new stash and remove them from your working copy.`}
    onclick={() => { if (!disabled) run(stashRequest(ctx)); }}>
    <LucideIcon name="archive" size={14} />{changeLabel}
  </button>
{/snippet}

{#snippet recover()}
  <button class="button mini quiet recover" aria-label="Recover Deleted Stashes…" use:tooltip={"Open Deep Recovery to find and restore deleted stashes."} onclick={onRecover}>
    <LucideIcon name="archive-restore" size={14} /><span>Recover<span class="long">&nbsp;Deleted Stashes</span>…</span>
  </button>
{/snippet}

<div class="stashes-screen">
  {#if !stashes.length}
    <section class="empty" aria-label="Stashes">
      <LucideIcon name="archive" size={32} />
      <strong>No stashes</strong>
      <span>A stash puts uncommitted changes aside so you can switch branches and bring them back later.</span>
      <div class="line">{@render recover()}{@render create()}</div>
      {#if disabled}<span>{disabled}</span>{/if}
    </section>
  {:else}
    <section class="list" aria-label="Stashes" class:away={expanded && hasTarget()} inert={expanded && hasTarget()}>
      <div class="list-head line">
        <div class="grow"><h2>Stashes</h2><span>{stashes.length} {stashes.length === 1 ? "stash" : "stashes"}</span></div>
        {@render recover()}
        {@render create()}
        {#if hidden}{@render panelActions()}{/if}
      </div>
      <div class="filters line">
        <label class="filter search-control">
          <LucideIcon name="search" size={13} />
          <input bind:this={filterInput} bind:value={filter} placeholder="Filter by message, branch or file" aria-label="Filter stashes" spellcheck="false" autocomplete="off"
            onkeydown={(e) => {
              if (e.key === "Escape" && filter) { e.stopPropagation(); filter = ""; }
              else if (e.key === "ArrowDown" && shown.length) { e.preventDefault(); list?.focusFirst(); }
            }} />
          {#if filter}<span>{shown.length} of {stashes.length}</span><button class="clear" onclick={() => (filter = "")} aria-label="Clear the filter"><LucideIcon name="x" size={13} /></button>{/if}
        </label>
        <CollapseFilesButton label="Collapse All File Lists" disabled={!selection.expanded.size} onclick={() => (selection = { ...selection, expanded: new Set() })} />
        <FileListMode />
      </div>
      {#if !shown.length}
        <div class="empty">
          {#if pending}Searching files…
          {:else if failed.length}<button class="button small" onclick={() => failures.clear()}>Retry file search</button>
          {:else}<strong>No stashes match</strong><span>Nothing has “{filter.trim()}” in its message, branch or files.</span>{/if}
        </div>
      {/if}
      <StashList bind:this={list} rows={shown} onNearby={(ids) => (nearby = ids)} picked={selection.picked} expanded={selection.expanded} target={visibleTarget} {here} {words} visible={!expanded}
        onToggle={(key, activate) => (selection = toggleStash(selection, key, activate))}
        onOpen={open} {onFilter} onMenu={openMenu} onRetry={(key) => { const row = rows.find((r) => r.key === key); if (row) failures.delete(row.stash.id); }}
        onCheck={(key, paths) => { const card = cards.get(key); if (card) card.checked = togglePaths(card.checked, paths); }} />
    </section>
    {#if !hidden && current && hasTarget()}
      <section class="detail" class:expanded style:width={expanded ? "100%" : panelWidth + "px"} aria-label="Stash details">
        {#if !expanded}<button class="vertical-splitter" title="Drag to resize" tabindex="-1" onpointerdown={onGrip} aria-label="Resize the stash details"></button>{/if}
        <StashDetails bind:this={details} row={current} path={visibleTarget?.path ?? null} {base} {here} {version} {comparing} {panelActions}
          onCloseCompare={() => (comparing = false)} check={predictions.get(current.key) ?? null} {checkError} retry={() => retryCheck++}
          onConflict={showConflict} onMenu={openMenu} menuPath={menu?.button ? menu.path : null} menuOpen={!!menu?.button && menu.path === null} />
      </section>
    {/if}
  {/if}
</div>
{#if menu}
  <Menu x={menu.x} y={menu.y} anchor={menu.button ?? undefined} anchored={!!menu.button} label={menu.label} entries={menu.entries} onClose={closeMenu} />
{/if}

<style>
  .stashes-screen { flex: 1; display: flex; min-height: 0; min-width: 0; border-top: 1px solid var(--sep); overflow: hidden; }
  .list, .detail { display: flex; flex-direction: column; min-width: 0; min-height: 0; container-type: inline-size; }
  .list { flex: 1; background: var(--surface-graph); }
  .list.away { display: none; }
  .detail { flex: none; position: relative; border-left: 1px solid var(--sep); max-width: calc(100% - min(320px, 45%)); }
  .detail.expanded { border: 0; max-width: 100%; }
  .line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .grow { flex: 1; }
  .list-head { padding: 13px 12px 10px 15px; color: var(--text2); font-size: var(--text-small); }
  h2 { color: var(--text); font-size: var(--text-heading); margin: 0 0 2px; }
  .line .button[aria-disabled=true] { opacity: .55; }
  .filters { padding: 0 11px 10px; gap: 3px; flex-wrap: nowrap; }
  .filter { flex: 1; font-size: var(--text-caption); }
  .empty { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; text-align: center; padding: 16px; gap: 10px; color: var(--text2); }
  .empty strong { color: var(--text); font-size: var(--text-heading); }
  .empty > span { max-width: 420px; }
  @container (max-width: 439px) { .list-head .long { display: none; } }
  @container (max-width: 355px) { .list-head .button { padding-inline: 6px; } }
  :global(.menu[aria-label="Stash Actions"]) { width: min(360px, calc(100vw - 16px)); }
  :global(.menu[aria-label="Stash Actions"] .lines .detail) { white-space: normal; }
  :global(.menu[aria-label="Stash Actions"] button.two) { height: auto; min-height: 42px; padding-block: 6px; }
</style>
