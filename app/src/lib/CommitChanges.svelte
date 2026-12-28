<script lang="ts">
  import type { Snippet } from "svelte";
  import { fromAction } from "svelte/attachments";
  import { diffScroll } from "./diffScroll";
  import { fileDeletionWidth } from "./format";
  import FileLineCounts from "./FileLineCounts.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import type { CommitChangesState } from "./commitChanges.svelte.ts";
  import type { FileChange, FileDiff } from "./types";
  import TextFilterNotice from "./TextFilterNotice.svelte";
  import DiffView, { type DiffDisplayMemory } from "./DiffView.svelte";
  import DiffSectionHeading from "./DiffSectionHeading.svelte";
  import DiffTools from "./DiffTools.svelte";
  import FoldAll from "./FoldAll.svelte";

  let {
    changes, id, color, whole = $bindable(), ignoring = false, find = null, matchCase = true, fullWidthOneSided,
    alignReplacements, textFilters = true, inHistory = true, onUnshallow, openFileMenu, menuPath,
    filter, fileActions, inline = false, displayMemory,
  }: {
    changes: CommitChangesState;
    id: string;
    color: number;
    whole: boolean;
    ignoring?: boolean;
    find?: string | null;
    matchCase?: boolean;
    fullWidthOneSided: boolean;
    alignReplacements: boolean;
    textFilters?: boolean;
    inHistory?: boolean;
    onUnshallow?: (() => void) | null;
    openFileMenu: (event: MouseEvent, file: FileChange) => void;
    menuPath: string | null;
    filter?: { matches: (file: FileChange) => boolean; count: number };
    fileActions?: Snippet<[FileDiff]>;
    inline?: boolean;
    displayMemory?: DiffDisplayMemory;
  } = $props();

  let diffView = $state<DiffView>();
  const detail = $derived(changes.detail);
  const totals = $derived(changes.totals);
  const shownTab = $derived(changes.shownTab);
  const summary = $derived(changes.summary);
  const error = $derived(changes.error);
  const shownDiffs = $derived(filter ? changes.diffs.filter(({ file }) => filter!.matches(file)) : changes.diffs);
  const commitExpanded = $derived(diffView?.hasExpanded() ?? false);
  const pendingDiffs = $derived(changes.tab === null && shownTab === null && summary?.next != null
    ? filter && detail ? Math.max(0, filter.count - shownDiffs.length) : summary.files - changes.diffs.length
    : 0);
</script>

{#if inline}
  {@render heading()}
  {@render content()}
{:else}
  <div class="diff" aria-label="Diff">
    {@render heading()}
    <div class="scroll diff-paint-contained" tabindex="-1" bind:this={changes.scroller} {@attach fromAction(diffScroll, () => color)}>
      {@render content()}
    </div>
  </div>
{/if}

{#snippet heading()}
  <div class="header-container">
    <div class={["dhead diff-toolbar", { "all-changes": shownTab === null, "with-totals": inHistory, "with-text": textFilters }]}>
      {#if shownTab === null}
        <div class="heading-slot" style:--file-deletion-width={fileDeletionWidth([], totals?.del)}>
          <DiffSectionHeading
            label="All Changes"
            expanded={commitExpanded}
            disabled={shownDiffs.length === 0}
            onToggle={(fold) => diffView?.setAll(fold)}
          >
            {#snippet meta()}
              {#if detail}
                <span class="diff-count">{filter ? `${filter.count.toLocaleString()} of ` : ""}{detail.files.length.toLocaleString()}</span>
                {#if inHistory && !detail.shallowEnd}{@render lineTotals()}{/if}
              {/if}
            {/snippet}
          </DiffSectionHeading>
        </div>
      {:else}
        {const at = $derived(detail?.files.findIndex((f) => f.path === shownTab) ?? -1)}
        <span class="caption grow">
          <span class="diff-count">
            {#if at >= 0 && detail}File {at + 1} of {detail.files.length.toLocaleString()}{/if}
          </span>
        </span>
      {/if}
      {#snippet foldButtons()}
        <FoldAll onFold={(fold) => diffView?.setAll(fold)} disabled={shownDiffs.length === 0} />
      {/snippet}
      <DiffTools textFilters={textFilters} foldButtons={shownTab === null ? foldButtons : undefined}
        {whole} onToggleWhole={() => (whole = !whole)} />
    </div>
  </div>
  {#if textFilters}<TextFilterNotice />{/if}
{/snippet}

{#snippet lineTotals()}
  {#if totals}
    <FileLineCounts add={totals.add} del={totals.del} />
  {:else}
    <span class="counting" data-tooltip="Counting the changed lines">Counting…</span>
  {/if}
{/snippet}

{#snippet content()}
  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}
  {#if inline && !detail && !error}<p class="empty" role="status">Loading changed files…</p>{/if}
  {#if detail?.shallowEnd}
    <div class="end">
      <LucideIcon name="info" size={15} color="var(--text2)" />
      <span class="end-text">
        History ends here
        <span class="sub">This is a shallow clone, and the commit before this one isn’t downloaded, so its changes can’t be shown yet.</span>
      </span>
      {#if onUnshallow}<button class="button small" onclick={() => onUnshallow?.()}>Fetch Full History…</button>{/if}
    </div>
  {:else if filter && detail && !filter.count}
    <p class="empty">No files match the filter.</p>
  {:else if inline && detail && !detail.files.length}
    <p class="empty">No changed files.</p>
  {/if}
  <DiffView
    {ignoring}
    {textFilters}
    {fullWidthOneSided}
    {alignReplacements}
    bind:this={diffView}
    foldable={shownTab === null}
    compactFileHeaders
    diffs={shownDiffs}
    {color}
    {whole}
    {find}
    {matchCase}
    commit={id}
    pending={pendingDiffs}
    onMore={changes.loadMore}
    onToggleWhole={() => (whole = !whole)}
    loadFull={changes.loadFull}
    command={(d) =>
      detail?.parents.length ? `git diff ${id.slice(0, 7)}~1 ${id.slice(0, 7)} -- ${d.file.path}` : `git show ${id.slice(0, 7)} -- ${d.file.path}`}
    tools={false}
    onFileMenu={(e, d) => openFileMenu(e, d.file)}
    {menuPath}
    {fileActions}
    {displayMemory}
  />
{/snippet}

<style>
  .header-container { flex: none; container: commit-panel / inline-size; }
  .diff {
    flex-grow: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .counting {
    font-weight: 400;
  }
  .empty {
    margin: 0;
    padding: var(--space-1) var(--space-3) var(--space-1) 22px;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .grow {
    flex-grow: 1;
    min-width: 0;
  }

  /* Over the diff: how many files, and how the diff is drawn. */
  .dhead {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
    min-height: 34px;
    padding-top: var(--space-2);
    padding-bottom: var(--space-1);
  }
  .diff .scroll {
    --diff-first-file-top: 0px;
  }
  .heading-slot {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
  }
  .all-changes.with-text {
    flex-wrap: wrap;
    row-gap: var(--space-1);
  }
  .all-changes.with-text .heading-slot { flex-basis: auto; }
  /* Let flex sizing account for the heading's negative leading margin at the wrap point. */
  .all-changes.with-text :global(.diff-section-heading) { max-width: none; }
  .all-changes.with-text :global(.tools) { margin-left: auto; }
  @container commit-panel (width < 420px) {
    .dhead.all-changes {
      --diff-tool-width: 22px;
      gap: 0;
      padding-inline-end: var(--space-2);
    }
    .all-changes:not(.with-totals) .diff-count {
      display: none;
    }
    .all-changes :global(.label) {
      font-size: var(--text-caption);
      letter-spacing: normal;
    }
  }
  .caption {
    font-size: var(--text-small);
    color: var(--text2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .scroll {
    flex-grow: 1;
    overflow-y: auto;
    min-height: 0;
  }
  /* The same card as at the end of a shallow clone's history. */
  .end {
    margin: 0 var(--space-3) var(--space-2);
    display: flex;
    align-items: center;
    gap: 10px;
    padding: var(--space-3);
    border-radius: var(--radius-l);
    background: var(--glass);
    border: 0.5px solid var(--glass-border);
    font-size: var(--text-body);
  }
  .end-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex-grow: 1;
    font-weight: 500;
  }
  .end-text .sub {
    font-weight: 400;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .error {
    white-space: pre-wrap;
    color: var(--red);
    margin: 12px 20px;
  }
</style>
