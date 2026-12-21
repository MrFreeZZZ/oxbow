<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { tick, untrack, type Snippet } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { stopped } from "./api";
  import { commitFileMenu, copyMenu, fileMenuAnchor, type FileMenu } from "./changesMenu";
  import type { CommitFile } from "./commitFiles";
  import type { WorkingScope } from "./customComparison";
  import { workingFileOrigin, type PreparedDiff, compareFiles, compareGroups, compareOrigin, lineTotals, originalChange, showCommitSearch, summarySelection, type CompareSelection } from "./compareView";
  import { focusFileRow, moveHistoryFileFocus } from "./diffFileNavigation";
  import { canAlignReplacements } from "./diffRows";
  import { fileFilterActive, hasFileFilter, type FileFilterState } from "./fileFilter";
  import { fileListViewport } from "./fileListViewport.svelte";
  import { fileDeletionWidth, lane, shortId, shortTime } from "./format";
  import { ancestors } from "./historyAncestry";
  import { HISTORY_FILE_ROW, historyFileKey, registerHistoryFiles, revealHistoryFile } from "./historyFiles";
  import { useRepoScope } from "./repoScope";
  import { detailQueue } from "./stashView";
  import { fileTabs, tabStepper } from "./tabs";
  import type { CommitDetail, CompareCommit, Comparison, FileChange, History, HistoryRow } from "./types";
  import CollapseFilesButton from "./CollapseFilesButton.svelte";
  import CompareDiff from "./CompareDiff.svelte";
  import CompareFiles from "./CompareFiles.svelte";
  import FileLineCounts from "./FileLineCounts.svelte";
  import FileListMode from "./FileListMode.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import Menu, { type MenuEntry } from "./Menu.svelte";
  import WorkingCopyPanel from "./WorkingCopyPanel.svelte";

  let { comparison, workingScope, excluded, prepared, baseLabel, targetLabel, history, colorOf, lookup, canSplit, onSplit,
    version, layout, panelWidth, onGrip, onResize, onOpen }: {
    workingScope?: WorkingScope | null; excluded?: boolean; prepared?: PreparedDiff;
    comparison: Comparison; baseLabel: string; targetLabel: string; history: History;
    colorOf: (name: string) => number; lookup: (id: string) => HistoryRow | undefined;
    canSplit: (id: string) => boolean; onSplit: (row: HistoryRow, path: string) => void;
    version: number; layout: "both" | "list" | "diff"; panelWidth: number;
    onGrip: (event: PointerEvent) => void; onResize: (delta: number) => void; onOpen: () => void;
  } = $props();

  const scope = useRepoScope();
  const { api, nav } = scope;
  const instance = $props.id();
  const counts = "compare-counts-" + instance;
  let search = $state("");
  let rows = $state<HTMLDivElement>();
  let listHeight = $state(0);
  let diff = $state<CompareDiff>();
  let selection = $state.raw<CompareSelection>(summarySelection);
  let working = $state.raw<{ commit: string; file: CommitFile; summary: string } | null>(null);
  let menu = $state.raw<(FileMenu & { x: number; y: number; alignRight: boolean; buttonPath: string | null }) | null>(null);
  const expanded = new SvelteSet([""]);
  const folded = new SvelteSet<string>();
  const emptyFilter: FileFilterState = { text: "" };
  const filters = new SvelteMap<string, FileFilterState>();
  const triggers = $state<Record<string, Snippet | undefined>>({});
  const filterOf = (key: string) => filters.get(key) ?? emptyFilter;
  const details = new SvelteMap<string, CommitDetail>();
  const failures = new SvelteMap<string, string>();
  const nearby = new SvelteSet<string>();
  const sizes = new SvelteMap<string, number | null>();
  let counted = $state.raw<FileChange[]>();
  let epoch = 0;
  const metadata = $derived(new Map(comparison.files.map(f => [f.path, f])));
  const all = $derived(prepared?.counts ?? counted ?? comparison.files);
  const hasSummaryList = $derived(all.length > 0 || filters.has(""));
  const summary = $derived(compareFiles(all, filterOf("")));
  const totals = $derived((prepared || counted) && summary.length ? lineTotals(summary) : null);
  const groups = $derived(compareGroups(comparison, search));
  const hasSearch = $derived(showCommitSearch(comparison.aheadCount + comparison.behindCount));
  const commits = $derived(new Map([...comparison.ahead, ...comparison.behind,
    ...(comparison.mergeBase ? [comparison.mergeBase] : [])].map(c => [c.id, c])));
  const baseIds = $derived(new Set(comparison.behind.map(c => c.id)));
  const id = $derived(selection.id);
  const detail = $derived(details.get(id));
  const files = $derived(id ? detail?.files ?? [] : all);
  const query = $derived(filterOf(id));
  const visible = $derived(id ? compareFiles(files, query) : summary);
  const path = $derived(visible.some(f => f.path === selection.path) ? selection.path : null);
  const color = $derived(colorOf(id === comparison.mergeBase?.id ? id : baseIds.has(id) ? baseLabel : targetLabel));
  const empty = $derived(workingScope
    ? excluded ? "No other changes to show. Conflicted files are excluded from Staged Only." : "There are no changes to show."
    : comparison.mode === "split" && !comparison.aheadCount
    ? targetLabel + " is already included in " + baseLabel + "." : "The commits leave no net changes.");
  const { view, attach } = fileListViewport(HISTORY_FILE_ROW, () => listHeight, () => hasSearch ? 42 : 0);

  // As in Stashes, limit background reads to cards near the viewport. Keep only
  // a count for closed cards. The full file lists belong to the expanded commits.
  // Observe short runs instead of one target per commit. Keep both buttons mounted
  // for keyboard navigation, including focusCard jumps beyond the visible run.
  function batches(rows: CompareCommit[]) {
    return Array.from({ length: Math.ceil(rows.length / 8) }, (_, i) => rows.slice(i * 8, i * 8 + 8));
  }
  const watched = new WeakMap<Element, CompareCommit[]>();
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      for (const { id } of watched.get(entry.target) ?? []) {
        if (entry.isIntersecting && entry.target.isConnected) nearby.add(id);
        else nearby.delete(id);
      }
    }
  }, { rootMargin: "150px 0px" });
  function observe(node: HTMLElement, batch: CompareCommit[]) {
    watched.set(node, batch);
    observer.observe(node);
    return { destroy() {
      observer.unobserve(node);
      watched.delete(node);
      for (const { id } of batch) nearby.delete(id);
    } };
  }
  const slotLane = (slot: number) => counts + "-" + slot;
  const pool = detailQueue(async (request, slot, signal) => {
    const quick = request.startsWith("?");
    const key = quick ? request.slice(1) : request;
    try {
      const first = await api.commitDetail(key, true, slotLane(slot));
      if (signal.aborted) return;
      sizes.set(key, first.shallowEnd ? null : first.files.length);
      if (quick) return;
      details.set(key, first);
      if (!first.counted && first.files.length) {
        const full = await api.commitDetail(key, false, slotLane(slot));
        if (!signal.aborted) details.set(key, full);
      }
    } catch (reason) {
      if (signal.aborted || stopped(reason)) return;
      if (quick) sizes.set(key, null);
      else if (!details.has(key)) failures.set(key, String(reason));
    }
  }, 3, slot => { void api.stopReads([slotLane(slot)]).catch(() => {}); });

  $effect(() => {
    const { from, targetId, files } = comparison;
    const token = ++epoch;
    untrack(() => {
      menu = null;
      counted = undefined;
      // A ref can move on refresh without remounting this comparison.
      if (!hasSearch) search = "";
      for (const key of filters.keys()) if (key && !commits.has(key)) filters.delete(key);
      sizes.clear();
      failures.clear();
      details.clear();
      for (const key of expanded) if (key && !commits.has(key)) expanded.delete(key);
      if (!id && selection.path && !metadata.has(selection.path)) selection = summarySelection;
      if (id && !commits.has(id)) {
        selection = summarySelection;
        working = null;
        void focusCard("");
      }
      if (files.length && !prepared) api.compareCounts(from, targetId, 0, counts).then(list => {
        if (epoch === token) counted = list;
      }, () => {});
    });
    return () => {
      epoch++;
      void api.stopReads([counts]).catch(() => {});
      pool.update([]);
    };
  });

  $effect(() => {
    comparison;
    const wanted = new Set([id, ...expanded]);
    const requests: string[] = [];
    if (scope.isActive()) {
      for (const key of wanted) {
        if (key && !failures.has(key)) {
          const data = details.get(key);
          if (!data || (!data.counted && data.files.length)) requests.push(key);
        }
      }
      for (const key of nearby) {
        if (!wanted.has(key) && !sizes.has(key)) requests.push("?" + key);
      }
    }
    untrack(() => {
      for (const key of details.keys()) if (!wanted.has(key)) details.delete(key);
      pool.update(requests);
    });
  });
  $effect(() => () => observer.disconnect());

  async function focusCard(key: string) {
    await tick();
    if (!scope.isActive()) return;
    const card = rows?.querySelector<HTMLButtonElement>('[data-compare-row="' + key + '"]');
    card?.focus({ preventScroll: true });
    card?.scrollIntoView({ block: "nearest" });
  }
  $effect(() => { void focusCard(""); });

  function expand(key: string, open: boolean) {
    if (open) expanded.add(key);
    else expanded.delete(key);
  }

  function show(key = "", file: string | null = null, focus = false) {
    working = null;
    selection = { id: key, path: file };
    expand(key, true);
    onOpen();
    if (focus) void tick().then(() => diff?.focusDiff());
  }

  function openCommit(key: string) {
    search = "";
    folded.clear();
    show(key);
    void focusCard(key);
  }

  function activate(key: string) {
    if (key === id && layout !== "list" && !working) expand(key, !expanded.has(key));
    else show(key);
  }

  function cardKey(e: KeyboardEvent, key: string) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== " " && e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    if (!e.repeat) expand(key, e.key === " " ? !expanded.has(key) : e.key === "ArrowRight");
  }

  function filter(key: string, value: FileFilterState) {
    if (hasFileFilter(value)) filters.set(key, value);
    else filters.delete(key);
  }

  /** A focused filter gets the first chance. Keep filtering reversible from the diff too. */
  export function escape() {
    if (working) working = null;
    else if (search) search = "";
    else if (filters.has(id)) filter(id, emptyFilter);
    else {
      // Other expanded cards keep their own filters when the diff changes.
      const key = [...expanded].find(k => filters.get(k) &&
        (!k || k === comparison.mergeBase?.id || !folded.has(baseIds.has(k) ? "base" : "target")));
      if (key === undefined) return false;
      filter(key, emptyFilter);
    }
    return true;
  }

  async function stepTo(file: string | null) {
    const from = document.activeElement;
    const move = from instanceof HTMLElement && rows?.contains(from) && from.matches("[data-file-focus]");
    show(id, file);
    await tick();
    if (!rows) return;
    if (move && from instanceof HTMLElement) focusFileRow(rows, historyFileKey(id, file ?? ""), from);
    else if (file) revealHistoryFile(rows, historyFileKey(id, file));
  }

  export async function prepare(next: Comparison, lane: string, current: () => boolean): Promise<PreparedDiff> {
    const { from, targetId, files } = next;
    const [counts, page] = await Promise.all([
      files.length ? api.compareCounts(from, targetId, 0, lane + "-counts") : [],
      diff?.prepare(next, lane + "-page", current),
    ]);
    return { counts, diffs: page?.diffs ?? new Map(), settings: page?.settings ?? "" };
  }

  function origin(key: string, path: string) {
    const meta = !key && metadata.get(path);
    return meta ? compareOrigin(meta) : { path, commit: key || null };
  }

  function openHistory(file: FileChange, source = origin(id, file.path)) {
    if (workingScope) {
      const base = workingFileOrigin(file, comparison.baseId);
      if (base) nav.openFile(base.path, base.commit, { base: base.commit, at: base.commit });
      return;
    }
    const commit = source.commit ?? comparison.targetId;
    // HEAD may still have the earlier name, or no version of this file at all.
    const revision = file.status === "renamed" ? { base: commit, at: commit } : undefined;
    nav.openFile(source.path, commit, revision);
  }

  async function openMenu(event: MouseEvent, change: FileChange, key: string) {
    event.preventDefault();
    const at = fileMenuAnchor(event);
    const repo = nav.repo;
    const { commit, path: sourcePath } = origin(key, change.path);
    const anchor = { ...at, buttonPath: at.fromButton ? change.path : null };
    const entries: MenuEntry[] = [];
    const label = change.path + " menu";
    let source = commit ? details.get(commit) : undefined;
    if (!key) {
      entries.push(
        { kind: "item", label: "Open File Diff", icon: "file-diff", run: () => show("", change.path) },
        { kind: "item", label: "Open Changes", icon: "layers", run: () => show() },
      );
      if (workingScope && workingFileOrigin(change, comparison.baseId)) {
        entries.push({ kind: "item", label: "File History", icon: "history", run: () => openHistory(change) });
      }
      if (commit) entries.push({ kind: "item", label: "Open Commit", icon: "git-commit-horizontal",
        detail: shortId(commit) + " " + (commits.get(commit)?.summary ?? ""), run: () => openCommit(commit) });
      entries.push({ kind: "sep" });
      if (commit && !source) {
        const waiting = { ...anchor, label, entries: [...entries, { kind: "header" as const, label: "Loading commit…" }] };
        menu = waiting;
        source = await api.commitDetail(commit, true).catch(() => undefined);
        if (menu !== waiting || nav.repo !== repo || !scope.isActive()) return;
      }
    }
    const file = source && originalChange(source.files, sourcePath);
    if (!commit || !file || !source) {
      menu = { ...anchor, label, entries: [...entries, copyMenu(scope, repo, [change.path])] };
      return;
    }
    const row = lookup(commit);
    const { summary } = source;
    let canBlame = $state(false);
    const standard = commitFileMenu(scope, repo, file, commit, {
      summary, inHead: row ? ancestors(history, history.head.commit).has(commit) : null,
      openHistory: () => openHistory(change, { path: file.path, commit }),
      compare: file => { working = { commit, file, summary }; onOpen(); },
      split: row && canSplit(commit) ? path => onSplit(row, path) : null,
    }, () => canBlame);
    for (const entry of standard.entries) {
      entries.push(!key && entry.kind === "header" ? { ...entry, label: entry.label.replace("this commit", shortId(commit)) } : entry);
    }
    const opened = { ...anchor, label, entries };
    menu = opened;
    if (file.status !== "deleted" && !file.submodule) api.fileIsBinaryAt(commit, file.path).then(binary => {
      if (!binary && menu === opened && nav.repo === repo) canBlame = true;
    }, () => {});
  }
</script>

{#snippet tools()}
  <CollapseFilesButton label="Collapse All File Lists" disabled={!expanded.size || (!hasSummaryList && expanded.size === 1 && expanded.has(""))} onclick={() => expanded.clear()} />
  <FileListMode />
{/snippet}

{#snippet fileList(key: string, data: FileChange[], shown: FileChange[], known: boolean, tint: number)}
  <CompareFiles id={key} files={shown} source={data} counted={known} query={filterOf(key)} bind:trigger={triggers[key]}
    color={tint} current={key === id && !working ? path : null} {view} metadata={key ? undefined : metadata}
    base={baseLabel} target={targetLabel} onFilter={q => filter(key, q)} onOpen={(file, focus) => show(key, file, focus)}
    onCommit={openCommit} onMenu={(e, f) => openMenu(e, f, key)} onParent={() => focusCard(key)} />
{/snippet}

{#snippet commit(c: CompareCommit, tint: number, ancestor = false)}
  {const open = $derived(expanded.has(c.id))}
  {const renderCard = $derived(ancestor || open || id === c.id || nearby.has(c.id))}
  {const data = $derived(details.get(c.id))}
  {const size = $derived(sizes.get(c.id))}
  {const matches = $derived(open && data ? (c.id === id ? visible : compareFiles(data.files, filterOf(c.id))) : [])}
  <div class={["cap item", { "expanded-capsule": open, active: id === c.id }]} style:--cap-lane={lane(tint)}>
    <div class="card">
      <button class="commit" data-compare-row={c.id} data-file-focus={historyFileKey(c.id, "")}
        aria-current={id === c.id && !path ? "true" : undefined} aria-expanded={open} data-tooltip={c.summary}
        onclick={() => activate(c.id)} onkeydown={e => cardKey(e, c.id)}>
        {#if renderCard}
          <span class={["dot", { ring: ancestor }]}></span>
          <span class="words">
            {#if ancestor}<span class="meta">Common ancestor</span>{/if}
            <span class="subject">{#if ancestor}<span class="mono">{shortId(c.id)}</span>{" "}{/if}{c.summary}</span>
            {#if !ancestor}<span class="meta"><span class="mono">{shortId(c.id)}</span> {c.authorName} · {shortTime(c.time)}</span>{/if}
          </span>
          {#if size != null}<span class="number">{open && data && fileFilterActive(filterOf(c.id)) ? matches.length + " of " : ""}{size} {size === 1 ? "file" : "files"}</span>{/if}
        {:else}
          <span class="words compact">{c.summary}</span>
        {/if}
      </button>
      {@render triggers[c.id]?.()}
      <button class="bar-button open-changes" aria-label={"Open Changes " + shortId(c.id)} data-tooltip="Open Changes" onclick={() => show(c.id)}>{#if renderCard}<LucideIcon name="file-diff" size={15} />{/if}</button>
    </div>
    {#if open}
      {#if data && !data.shallowEnd}
        {@render fileList(c.id, data.files, matches, data.counted, tint)}
      {:else}
        <div class="explain">{@render status(c.id, data)}</div>
      {/if}
    {/if}
  </div>
{/snippet}

{#snippet status(key: string, data: CommitDetail | undefined)}
  {#if failures.has(key)}
    {failures.get(key)} <button class="button mini" onclick={() => failures.delete(key)}>Retry</button>
  {:else if data?.shallowEnd}The parent of this commit hasn’t been fetched yet.
  {:else if !data}Loading changes…
  {:else}This commit has no file changes.{/if}
{/snippet}

<div class={["body", { listOnly: layout === "list", diffOnly: layout === "diff" }]}
  data-comparison-files={working ? undefined : ""} style:--cap-lane={lane(colorOf(targetLabel))}
  {@attach fromAction(tabStepper, () => ({ step: fileTabs(visible.map(f => f.path), path, stepTo), canStep: !working && visible.length > 0 && scope.isActive(), available: scope.fileSteppers }))}>
  <div class="list" role="navigation" aria-label="Comparison" {@attach fromAction(attach, () => true)}>
    {#if hasSearch}
      <div class="find">
        <label class="search-control">
          <LucideIcon name="search" size={13} />
          <input aria-label="Filter commits" placeholder="Filter by commit, author or SHA" bind:value={search} spellcheck="false"
            onkeydown={e => {
              if (e.key === "Escape" && search) {
                e.stopPropagation();
                search = "";
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                rows?.querySelector<HTMLButtonElement>(".commit")?.focus();
              }
            }} />
          {#if search}<button class="clear" aria-label="Clear commit filter" onclick={() => search = ""}><LucideIcon name="x" size={13} /></button>{/if}
        </label>
        {@render tools()}
      </div>
    {/if}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div role="group" bind:this={rows} bind:offsetHeight={listHeight} {@attach fromAction(registerHistoryFiles, () => view)} onkeydown={e => moveHistoryFileFocus(e, view)}>
      <div class={["cap", { "expanded-capsule": expanded.has("") && hasSummaryList, active: !id }]}>
        <div class="card">
          <button class="label" data-compare-row="" data-file-focus={historyFileKey("", "")} aria-current={!id && !path ? "true" : undefined}
            style:--file-deletion-width={fileDeletionWidth([], totals?.del)}
            aria-expanded={hasSummaryList ? expanded.has("") : undefined} onclick={() => activate("")} onkeydown={e => cardKey(e, "")}>
            {#if hasSummaryList}{@render triangle(expanded.has(""))}{:else}<LucideIcon name="file-text" size={16} />{/if}
            <strong class="cut">File changes</strong><span class="number">{fileFilterActive(filterOf("")) ? summary.length + " of " : ""}{all.length}</span>
            {#if totals}<FileLineCounts {...totals} />{/if}
          </button>
          {@render triggers[""]?.()}
          {#if all.length}<button class="bar-button action" aria-label="Open Changes" data-tooltip="Open Changes" onclick={() => show()} disabled={!summary.length}><LucideIcon name="file-diff" size={15} /></button>{/if}
          {#if !hasSearch}{@render tools()}{/if}
        </div>
        {#if expanded.has("") && hasSummaryList}{@render fileList("", all, summary, !!prepared || !!counted, colorOf(targetLabel))}{/if}
      </div>
      {#if !hasSummaryList}<div class="explain">{empty}</div>{/if}
      {#if search.trim() && !groups.length}<p role="status">No matching commits</p>{/if}
      {#each groups as group (group.side)}
        {const name = $derived(group.side === "base" ? baseLabel : targetLabel)}
        <button class="group" aria-expanded={!folded.has(group.side)} onclick={() => { if (!folded.delete(group.side)) folded.add(group.side); }}>
          {@render triangle(!folded.has(group.side))}
          <strong class="cut" data-tooltip={name}>Only on {name}</strong><span class="number">{search.trim() ? group.rows.length + " of " : ""}{group.total}</span>
        </button>
        {#if !folded.has(group.side)}
          {#each batches(group.rows) as batch (batch.map(c => c.id).join())}
            <div {@attach fromAction(observe, () => batch)}>
              {#each batch as c (c.id)}{@render commit(c, colorOf(name))}{/each}
            </div>
          {/each}
          {#if group.loaded < group.total}<div class="explain">Showing the latest {group.loaded} of {group.total} commits.</div>{/if}
        {/if}
      {/each}
      {const ancestor = $derived(comparison.mergeBase)}
      {#if ancestor}
        {#key ancestor.id}
          <div class="ancestor" {@attach fromAction(observe, () => [ancestor])}>{@render commit(ancestor, colorOf(ancestor.id), true)}</div>
        {/key}
      {/if}
    </div>
  </div>
  <section class="panel" aria-label="Changes" style:width={panelWidth + "px"}>
    <button class="vertical-splitter" aria-label="Resize changes" data-tooltip="Drag to resize" onpointerdown={onGrip}
      onkeydown={e => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); onResize(e.key === "ArrowLeft" ? -16 : 16); } }}></button>
    {#if working}
      <WorkingCopyPanel {...working} {color} {version} fullWidthOneSided handleEscape={false} onClose={() => working = null} />
    {:else}
      {#if id}
        <div class="detail"><span class="mono">{shortId(id)}</span><b class="cut">{commits.get(id)?.summary ?? detail?.summary ?? ""}</b>
          <button class="bar-button action" data-tooltip="Back to comparison" aria-label="Back to comparison" onclick={() => show()}><LucideIcon name="x" size={14} /></button>
        </div>
      {/if}
      {#if files.length}
        <CompareDiff bind:this={diff} {comparison} {workingScope} {prepared} {id} parent={detail?.parents[0]}
          onFileHistory={openHistory} {files} {visible} {path} {color}
          counted={id ? !!detail?.counted : !!prepared || !!counted} filtering={fileFilterActive(query)} menuPath={menu?.buttonPath ?? null}
          alignReplacements={workingScope ? canAlignReplacements(lookup(comparison.baseId)) : id ? canAlignReplacements(lookup(id)) : canAlignReplacements(lookup(comparison.baseId), lookup(comparison.targetId))}
          onOpen={stepTo} onMenu={(e, f) => openMenu(e, f, id)} onClear={() => filter(id, emptyFilter)} />
      {:else}
        <p role="status">{#if id}{@render status(id, detail)}{:else}{empty}{/if}</p>
      {/if}
    {/if}
  </section>
</div>

{#snippet triangle(open: boolean)}
  <svg class={["triangle", { open }]} viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" stroke="none" d="M5.75 4.5v7L10.25 8Z" /></svg>
{/snippet}

{#if menu}
  <Menu x={menu.x} y={menu.y} alignRight={menu.alignRight} label={menu.label} entries={menu.entries} onClose={() => menu = null} />
{/if}

<style>
  .body { display: flex; flex: 1; min-height: 0; }
  .list {
    flex: 1;
    min-width: 0;
    container-type: inline-size;
    overflow-y: auto;
    overflow-x: hidden;
    background: var(--surface-graph);
    padding: 8px 8px 28px;
    scroll-padding-top: 42px;
  }
  .find, .card, .label, .group, .commit, .detail, .action { display: flex; align-items: center; }
  .panel, .words { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  .body:not(.diffOnly) .panel { max-width: calc(100% - 360px); }
  .panel { position: relative; border-left: 1px solid var(--sep); container: changes / inline-size; }
  .diffOnly .panel { flex: 1; border: none; }
  .listOnly .panel, .diffOnly .list, .diffOnly .vertical-splitter { display: none; }
  .action:hover { background: var(--side-sel); }
  .cut, .subject, .meta { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; min-width: 0; }
  .number, .meta { font-size: var(--text-caption); color: var(--text2); }
  .detail button { margin-left: auto; }
  .find { gap: 4px; padding: 8px 0; position: sticky; top: -8px; margin-top: -8px; z-index: 4; background: var(--surface-graph); }
  .find label { flex: 1; min-width: 0; }
  .find input { min-width: 0; }
  .group:hover strong { text-decoration: underline; }
  .explain { font-size: var(--text-small); color: var(--text2); padding: 0 10px 6px 31px; overflow-wrap: anywhere; }
  .card :global(.bar-button) { width: 24px; height: 24px; }
  .group { border-top: 1px solid var(--sep); margin-top: 10px; }
  .cap { border-radius: var(--fl-capsule-radius); }
  .item { margin: 2px 0; }
  .item.expanded-capsule { margin: 4px 0 8px; }
  .card { padding-right: 6px; border-radius: var(--fl-capsule-radius); min-height: 36px; }
  .expanded-capsule .card { border-radius: var(--fl-capsule-radius) var(--fl-capsule-radius) 0 0; }
  .active.expanded-capsule .card { background: color-mix(in srgb,var(--cap-lane) var(--history-cap-head-wash),transparent); }
  .active:not(.expanded-capsule) .card { background: color-mix(in srgb,var(--cap-lane) var(--history-cap-active-fill),transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb,var(--cap-lane) var(--history-cap-active-border),transparent); }
  .cap .card:hover,.cap.active .card:hover { background: var(--row-hover); }
  .label,.commit { flex: 1; min-width: 0; gap: 9px; padding: 6px 9px 6px 6px; height: 100%; min-height: 36px; text-align: left; border-radius: inherit; }
  .label:is(:focus-visible,:global(.key-focus)),.commit:is(:focus-visible,:global(.key-focus)) { outline: none; box-shadow: inset 0 0 0 1px var(--cap-lane); }
  .label strong,.group strong { font-weight: 600; white-space: nowrap; }
  .triangle { width: 16px; height: 16px; flex: none; color: var(--icon); }
  .triangle.open { transform: rotate(90deg); }
  .action { width: 24px; height: 24px; border-radius: 6px; justify-content: center; color: var(--icon); flex: none; }
  .action:disabled { opacity: .4; }
  .item .card { position: relative; }
  .item .card :global(.show-file-filter) { margin-right: 24px; }
  .item .open-changes { position: absolute; right: 6px; top: 50%; transform: translateY(-50%); }
  .item .card:not(:hover) .open-changes:not(:focus) { opacity: 0; pointer-events: none; }
  .item .card:is(:hover,:has(.open-changes:focus)) .open-changes { opacity: 1; pointer-events: auto; }
  .item .number { pointer-events: none; min-width: 28px; text-align: right; }
  .group { width: 100%; padding: 10px 8px 4px 6px; gap: 8px; font-size: var(--text-small); }
  .dot { width: 8px; height: 8px; margin: 0 4px; border-radius: 50%; background: var(--cap-lane); flex: none; }
  .dot.ring { background: transparent; border: 1.5px dashed var(--text2); }
  .compact { overflow: hidden; white-space: nowrap; }
  .compact::after { content: "\a0"; font-size: var(--text-caption); }
  .words { gap: 2px; flex: 1; }
  .commit .number, .label .number { flex: none; }
  .item .card:is(:hover,:has(.open-changes:focus)) .commit { padding-right: 32px; }
  .item .card:is(:hover,:has(.open-changes:focus)) .number { display: none; }
  .item .card .open-changes:focus-visible { outline-offset: -1px; }
  .active .subject { font-weight: 600; }
  .ancestor { border-top: 1px dashed var(--sep); margin-top: 10px; padding-top: 4px; }
  .detail { padding: 8px 12px 8px 16px; gap: 8px; background: var(--surface-graph); border-bottom: 1px solid var(--sep); }
  .detail .mono { font-size: var(--text-small); color: var(--text2); }
  p { text-align: center; margin: 24px 12px; color: var(--text2); font-size: var(--text-small); }
  @container (max-width: 335px) {
    .commit .number { display: none; }
    .label { gap: 5px; padding-right: 2px; }
  }
  @container comparison (max-width: 680px) {
    .body { flex-direction: column; }
    .body:not(.listOnly) .list { flex: none; height: 40%; padding-bottom: 8px; }
    .body:not(.diffOnly) .panel { max-width: none; }
    .panel { flex: 1; width: 100% !important; border: 0; border-top: 1px solid var(--sep); }
    .vertical-splitter { display: none; }
  }
</style>
