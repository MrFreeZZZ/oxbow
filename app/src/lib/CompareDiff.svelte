<script lang="ts">
  import { tick, untrack } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { stopped } from "./api";
  import { changeBadge } from "./changesList";
  import type { WorkingScope } from "./customComparison";
  import { type PreparedDiff, compareSections, lineTotals } from "./compareView";
  import { quoteGitArg } from "./compareRefs";
  import { diffScroll } from "./diffScroll";
  import { fileDeletionWidth } from "./format";
  import { diffSettings, wholeByDefault } from "./prefs.svelte";
  import { useRepoScope } from "./repoScope";
  import type { Comparison, FileChange, FileDiff, FileStatus } from "./types";
  import DiffSectionHeading from "./DiffSectionHeading.svelte";
  import DiffTools from "./DiffTools.svelte";
  import TextFilterNotice from "./TextFilterNotice.svelte";
  import DiffView from "./DiffView.svelte";
  import FileLineCounts from "./FileLineCounts.svelte";
  import FoldAll from "./FoldAll.svelte";
  import LucideIcon from "./LucideIcon.svelte";

  let { comparison, workingScope, prepared, id, parent, onFileHistory, files, visible, counted, path, color, filtering, alignReplacements,
    menuPath, onOpen, onMenu, onClear }: {
    workingScope?: WorkingScope | null; prepared?: PreparedDiff;
    comparison: Comparison; id: string; parent?: string; onFileHistory: (file: FileChange) => void;
    files: FileChange[]; visible: FileChange[];
    counted: boolean; path: string | null; color: number; filtering: boolean; alignReplacements: boolean;
    menuPath: string | null; onOpen: (path: string | null) => void;
    onMenu: (event: MouseEvent, file: FileChange) => void; onClear: () => void;
  } = $props();

  const scope = useRepoScope();
  const { api } = scope;
  const instance = $props.id();
  const DIFF = `compare-diff-${instance}`;
  const FULL = `compare-full-${instance}`;
  let whole = $state(wholeByDefault());
  $effect(() => { whole = wholeByDefault(); });
  let scroller = $state<HTMLDivElement>();
  let views = $state<Partial<Record<FileStatus, DiffView>>>({});
  const heads: Partial<Record<FileStatus, HTMLElement>> = {};
  let loading = $state(false);
  let error = $state<string | null>(null);
  let retry = $state(0);
  let turn = 0;
  let cache = $state.raw(new Map<string, FileDiff>());
  let folds = $state.raw(new SvelteMap<string, boolean>());
  const offsets = $derived(new Map(files.map((file, i) => [file.path, i])));
  const selected = $derived(path === null ? visible : visible.filter(f => f.path === path));
  const position = $derived(path === null ? -1 : visible.findIndex(f => f.path === path));
  const groups = $derived(compareSections(selected, cache));
  const totals = $derived(counted ? lineTotals(visible) : null);
  const foldPaths = $derived(selected.map(f => f.path));
  const pageKey = $derived(JSON.stringify([id, comparison.from, comparison.targetId, whole, diffSettings()]));
  const selectionKey = $derived(workingScope ? path : JSON.stringify([id, comparison.from, comparison.targetId, path]));
  let lastKey = "";

  export function focusDiff() { scroller?.focus({ preventScroll: true }); }

  export async function prepare(next: Comparison, lane: string, current: () => boolean) {
    const settings = JSON.stringify([whole, diffSettings()]);
    const context = whole;
    const diffs = new Map<string, FileDiff>();
    const { from, targetId, files } = next;
    if (path && files.some(f => f.path === path)) {
      for (const d of await api.compareDiff(from, targetId, path, context, false, lane)) diffs.set(d.file.path, d);
    } else {
      // Only replace pages that have already been shown. Unseen files still load on demand.
      const shown = cache;
      for (let i = 0; current() && i < files.length; i++) {
        const name = files[i].path;
        if ((!shown.has(name) && i > 0) || diffs.has(name)) continue;
        const page = await api.compareDiffPage(from, targetId, i, 4000, context, lane);
        for (const d of page.diffs) diffs.set(d.file.path, d);
      }
    }
    return { settings, diffs };
  }

  function readFile(file: string, full: boolean) {
    const lane = full ? FULL : DIFF;
    return id ? api.commitDiff(id, file, whole, full, lane)
      : api.compareDiff(comparison.from, comparison.targetId, file, whole, full, lane);
  }

  // Fetch a page at the first missing path, including jumps over filtered files or
  // into a different section. Keep pages when inspecting one file and returning.
  async function load(file: string) {
    const start = offsets.get(file);
    if (start === undefined || loading || error || cache.has(file) || !scope.isActive()) return;
    const token = turn;
    loading = true;
    try {
      const diffs = path !== null ? await readFile(file, false)
        : (id ? await api.commitDiffPage(id, start, 4000, whole, DIFF)
          : await api.compareDiffPage(comparison.from, comparison.targetId, start, 4000, whole, DIFF)).diffs;
      if (token !== turn) return;
      const next = new Map(cache);
      for (const diff of diffs) next.set(diff.file.path, diff);
      if (!next.has(file)) throw new Error(`Couldn’t load the diff for ${file}.`);
      cache = next;
    } catch (reason) {
      if (token === turn && !stopped(reason)) error = String(reason);
    } finally {
      if (token === turn) loading = false;
    }
  }

  $effect.pre(() => {
    const active = scope.isActive();
    const key = pageKey;
    retry;
    path;
    untrack(() => {
      if (lastKey !== key || (!active && !workingScope)) {
        cache = prepared && prepared.settings === JSON.stringify([whole, diffSettings()]) ? prepared.diffs : new Map();
      }
      lastKey = key;
      loading = false;
      error = null;
    });
    return () => {
      turn++;
      void api.stopReads([DIFF, FULL]).catch(() => {});
    };
  });

  $effect(() => {
    selectionKey;
    folds = new SvelteMap();
    if (scroller) scroller.scrollTop = 0;
  });

  $effect(() => {
    if (!scope.isActive() || loading || error) return;
    // A Git page for another section can contain later files while skipping this section's first file.
    const first = groups.find(g => g.next === g.paths[0])?.next;
    if (first) void load(first);
  });

  function foldAll(fold: boolean) {
    const view = groups.map(group => views[group.status]).find(Boolean);
    if (view) view.setAll(fold);
    else for (const file of foldPaths) folds.set(file, fold);
  }

  async function jump(status: FileStatus) {
    await tick();
    heads[status]?.focus({ preventScroll: true });
    heads[status]?.scrollIntoView({ block: "start" });
  }

  function command(diff: FileDiff) {
    const { path, oldPath } = diff.file;
    const name = (oldPath ? [oldPath, path] : [path]).map(p => quoteGitArg(":(literal)" + p)).join(" ");
    if (id) return parent ? `git diff ${parent} ${id} -- ${name}` : `git show ${id} -- ${name}`;
    if (workingScope) return comparison.command ? comparison.command + " " + name : null;
    return `git diff ${comparison.from} ${comparison.targetId} -- ${name}`;
  }
</script>

<div class="diff-toolbar" style:--file-deletion-width={fileDeletionWidth([], totals?.del)}>
  {#if path !== null}
    <button class="back" onclick={() => onOpen(null)} data-tooltip="Show all changes"><LucideIcon name="chevron-left" size={14} />All Changes</button>
    <div class="step">
      <button class="bar-button" disabled={position <= 0} data-tooltip="Previous File" aria-label="Previous File" onclick={() => onOpen(visible[position - 1].path)}><LucideIcon name="chevron-left" size={14} /></button>
      File {position + 1} of {visible.length}
      <button class="bar-button" disabled={position >= visible.length - 1} data-tooltip="Next File" aria-label="Next File" onclick={() => onOpen(visible[position + 1].path)}><LucideIcon name="chevron-right" size={14} /></button>
    </div>
  {:else}
    <DiffSectionHeading label={filtering ? "Matching changes" : "All changes"} expanded={groups.some(g => views[g.status]?.hasExpanded())} disabled={!visible.length} onToggle={foldAll}>
      {#snippet meta()}{visible.length}{#if totals}<FileLineCounts {...totals} />{/if}{/snippet}
    </DiffSectionHeading>
    {#if groups.length > 1}
      <nav aria-label="Jump to diff section">
        {#each groups as group (group.status)}
          <button class="button mini text" onclick={() => jump(group.status)}>{changeBadge[group.status].title} {group.paths.length}</button>
        {/each}
      </nav>
    {/if}
    <FoldAll onFold={foldAll} disabled={!visible.length} />
  {/if}
  <DiffTools textFilters {whole} onToggleWhole={() => whole = !whole} />
</div>
<TextFilterNotice />
<div class="scroll diff-paint-contained" class:grouped={groups.length > 1} use:diffScroll={color} role="region" aria-label="Diff" tabindex="-1" bind:this={scroller}>
  {#if error}
    <p role="alert">{error} <button class="button mini" onclick={() => retry++}>Retry</button></p>
  {:else if !visible.length && filtering}
    <p role="status">No files match the filter. <button class="button small" onclick={onClear}>Clear Filter</button></p>
  {:else if !cache.size && loading}
    <p role="status">Loading changes…</p>
  {/if}
  {#key selectionKey}
    {#each groups as group (group.status)}
      {@const title = changeBadge[group.status].title}
      <div class="diff-section">
        {#if groups.length > 1}
          <div class="section-head" role="group" aria-label={title + " changes"} tabindex="-1" bind:this={heads[group.status]}>
            <DiffSectionHeading label={title} expanded={views[group.status]?.hasExpanded() ?? false} disabled={!group.diffs.length}
              onToggle={(fold) => { for (const name of group.paths) folds.set(name, fold); }}>
              {#snippet meta()}{group.paths.length}{/snippet}
            </DiffSectionHeading>
          </div>
        {/if}
        {#if group.diffs.length}
          <DiffView textFilters bind:this={views[group.status]} diffs={group.diffs} fileFolds={folds} {foldPaths} commit={id || null} {onFileHistory} historyFromBase={!!workingScope}
            {color} {whole} onToggleWhole={() => whole = !whole} foldable tools={false} compactFileHeaders fullWidthOneSided
            {alignReplacements} {command} {menuPath} onFileMenu={(event, diff) => onMenu(event, diff.file)}
            pending={group.paths.length - group.diffs.length} autoLoad={!loading && !error}
            onMore={() => { if (group.next) void load(group.next); }}
            loadFull={(diff) => readFile(diff.file.path, true).then(diffs => diffs[0])} />
        {:else if group.next && !loading && !error}
          <button class="button small" onclick={() => group.next && load(group.next)}>Show files</button>
        {/if}
      </div>
    {/each}
  {/key}
</div>

<style>
  .diff-toolbar, nav, .step, .back, .section-head { display: flex; align-items: center; gap: 6px; }
  .diff-toolbar {
    flex-wrap: wrap;
    min-height: 34px;
    flex-shrink: 0;
    padding-bottom: var(--space-1);
    color: var(--text2);
    font-size: var(--text-small);
  }
  .step { flex: 1; white-space: nowrap; gap: 2px; }
  .back { gap: 4px; padding: 4px 6px 4px 2px; border-radius: var(--radius-s); font-weight: 550; }
  .back:hover { background: var(--side-sel); }
  nav { flex-wrap: wrap; gap: var(--space-1); margin-left: auto; }
  nav button { font-size: var(--text-caption); }
  .diff-toolbar:not(:has(nav)) :global(.fold-all) { margin-left: auto; }
  .section-head { min-height: 22px; padding: 0 var(--diff-file-inset); }
  .diff-section:not(:last-child) { --diff-last-file-bottom: 1px; }
  .diff-section + .diff-section { margin-top: 5px; }
  .scroll { flex: 1; min-height: 0; overflow-y: auto; --diff-first-file-top: 0px; }
  .scroll.grouped { --diff-first-file-top: 6px; }
  p { padding: var(--space-3); text-align: center; color: var(--text2); overflow-wrap: anywhere; }
  @container (max-width: 620px) {
    .diff-toolbar { gap: var(--space-1); }
    nav { order: 1; flex-basis: 100%; }
    .diff-toolbar :global(.fold-all) { margin-left: auto; }
  }
  @container (max-width: 420px) {
    .diff-toolbar { --diff-tool-width: 22px; }
    .diff-toolbar :global(.tools) { margin-left: auto; }
  }
</style>
