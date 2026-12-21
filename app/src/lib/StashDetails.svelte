<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { tick, untrack, type Snippet } from "svelte";
  import { stopped } from "./api";
  import { diffScroll } from "./diffScroll";
  import DiffSectionHeading from "./DiffSectionHeading.svelte";
  import DiffTools from "./DiffTools.svelte";
  import DiffView from "./DiffView.svelte";
  import FileLineCounts from "./FileLineCounts.svelte";
  import FoldAll from "./FoldAll.svelte";
  import { fileDeletionWidth, lane, plate, shortId, tint } from "./format";
  import LucideIcon from "./LucideIcon.svelte";
  import Menu from "./Menu.svelte";
  import { diffSettings, wholeByDefault } from "./prefs.svelte";
  import { useRepoScope } from "./repoScope";
  import { comparisonCounts, mergeStashPages, originalStashFile, stashDiffGroups, stashFiles, stashStatus, type StashRow } from "./stashView";
  import { stashSummary } from "./stashList";
  import type { Comparison, DiffPage, FileChange, FileDiff, StashCheck } from "./types";

  let { row, path, base, here, version, comparing, panelActions, onCloseCompare, check, checkError, retry,
    onConflict, onMenu, menuPath, menuOpen }: {
    row: StashRow;
    path: string | null;
    base?: string;
    here: string;
    version: number;
    comparing: boolean;
    panelActions: Snippet;
    onCloseCompare: () => void;
    check: StashCheck | null;
    checkError: string | null;
    retry: () => void;
    onConflict: (key: string, path: string) => void;
    onMenu: (event: MouseEvent, row: StashRow, file?: FileChange, displayPath?: string) => void;
    menuPath: string | null;
    menuOpen: boolean;
  } = $props();

  import { ignoreSpaces } from "./textFilters";
  const scope = useRepoScope();
  const ignoring = $derived(scope.textSelection.has(ignoreSpaces));
  const { api } = scope;
  const id = $derived(row.stash.id);
  const index = $derived(row.stash.index);
  const metadata = $derived(row.files);
  const status = $derived(stashStatus(check, !check && !checkError, !!checkError));
  const problems = $derived(check?.inTheWay.length ? check.inTheWay : check?.conflicts ?? []);
  let anchor = $state<HTMLButtonElement>();
  let choosing = $state(false);
  $effect(() => { check; choosing = false; });
  function resolvePath(problem: string) {
    if (!metadata) return null;
    const matches = [...metadata.tracked, ...metadata.untracked].filter((f) => f.path === problem || f.oldPath === problem);
    return matches.length === 1 ? matches[0].path : null;
  }

  const instance = $props.id();
  const DIFF = `stash-diff-${instance}`;
  const FULL = `stash-full-${instance}`;
  let scroller = $state<HTMLDivElement>();
  let whole = $state(wholeByDefault());
  $effect(() => { whole = wholeByDefault(); });
  let result = $state.raw<Comparison | null>(null);
  let error = $state<string | null>(null);
  const COUNTS = `stash-counts-${instance}`;
  let counted = $state.raw<FileChange[] | null>(null);
  const COMPARE = `stash-compare-${instance}`;
  function count(comparison: Comparison, first: FileChange[], token: number) {
    // Whitespace-filtered diffs do not contain the full line counts.
    const skip = ignoring ? 0 : first.length;
    if (skip === comparison.files.length) {
      counted = first;
      return;
    }
    api.compareCounts(comparison.from, comparison.targetId, skip, COUNTS).then(
      files => { if (token === turn) counted = comparisonCounts(files, first, skip); },
      reason => { if (token === turn && !stopped(reason)) error = String(reason); },
    );
  }
  let tailGroup = $state("");
  let tail = $state.raw<(DiffPage & { start: number }) | null>(null);
  let page = $state.raw<DiffPage | null>(null);
  let refresh = $state(0);
  let failedPage: { start: number; appendTail: boolean } | null = null;
  let loading = $state(false);
  let more = $state(false);
  let turn = 0;
  let views = $state<Record<string, DiffView | undefined>>({});
  let heads: Record<string, HTMLElement | undefined> = {};

  const files = $derived.by(() => {
    if (!comparing) return metadata;
    if (!result || !metadata) return null;
    const third = new Set(metadata.untracked.map((file) => file.path));
    const compared = counted ?? result.files;
    return stashFiles(compared, compared.filter((file) => third.has(file.path)));
  });
  const totals = $derived(stashSummary(files, []));
  const visible = $derived.by(() => {
    if (!path || !row.shown) return [];
    return row.shown.tracked.concat(row.shown.untracked);
  });
  const position = $derived(visible.findIndex((file) => file.path === path));
  const groups = $derived(files && page ? stashDiffGroups(files, tail ? page.diffs.concat(tail.diffs) : page.diffs).filter((g) => !path || g.diffs.length) : []);
  const pending = $derived(page?.next != null ? (tail?.start ?? page.files) - page.next : 0);
  const lastLoaded = $derived(groups.reduce((last, group, i) => group.diffs.length ? i : last, -1));
  const anyExpanded = $derived(groups.some((g) => views[g.title]?.hasExpanded()));
  function foldAll(fold: boolean) {
    for (const group of groups) views[group.title]?.setAll(fold);
  }
  export function focusDiff() { scroller?.focus({ preventScroll: true }); }

  function readFile(file: string, full: boolean, comparison: Comparison | null) {
    return comparison
      ? api.compareDiff(comparison.from, comparison.targetId, file, whole, full, full ? FULL : DIFF, ignoring)
      : api.commitDiff(id, file, whole, full, full ? FULL : DIFF, ignoring);
  }
  function readPage(start: number, comparison: Comparison | null) {
    return comparison
      ? api.compareDiffPage(comparison.from, comparison.targetId, start, 4000, whole, DIFF, ignoring)
      : api.commitDiffPage(id, start, 4000, whole, DIFF, ignoring);
  }

  // Return from a single file to the already loaded pages of this stash only.
  // Never retain another stash, a comparison or an inactive tab's diff.
  let suspended: { key: string; page: DiffPage; tail: typeof tail; tailGroup: string } | null = null;
  $effect(() => {
    if (!scope.isActive()) {
      suspended = page = tail = result = counted = null;
      return;
    }
    const key = `${id}:${whole}:${diffSettings(ignoring)}:${refresh}`;
    const file = path;
    const compare = comparing;
    if (compare) { version; index; }
    const token = ++turn;
    untrack(async () => {
      if (scroller) scroller.scrollTop = 0;
      if (compare || suspended?.key !== key) suspended = null;
      page = tail = result = counted = null;
      failedPage = null;
      error = null;
      loading = true;
      more = false;
      try {
        if (!file && suspended) {
          ({ page, tail, tailGroup } = suspended);
          suspended = null;
          return;
        }
        const comparison = compare ? await api.compareStashWithWorkingCopy(index, id, file, COMPARE) : null;
        if (token !== turn) return;
        result = comparison;
        if (file && !comparison) {
          const diffs = await readFile(file, false, null);
          if (token === turn) page = { diffs, files: diffs.length, next: null };
        } else {
          const loaded = await readPage(0, comparison);
          if (token !== turn) return;
          page = loaded;
          if (comparison && !file) count(comparison, loaded.diffs.map(d => d.file), token);
        }
      } catch (reason) {
        if (token === turn && !stopped(reason)) error = String(reason);
      } finally {
        if (token === turn) loading = false;
      }
    });
    return () => {
      turn++;
      if (!file && !compare && page && !error) suspended = { key, page, tail, tailGroup };
      api.stopReads([DIFF, FULL, COUNTS, COMPARE]).catch(() => {});
    };
  });

  function retryDiff() {
    if (!failedPage || (result && !counted)) {
      refresh++;
      return;
    }
    // A jump to Untracked can fail while there are still unread tracked pages.
    const { start, appendTail } = failedPage;
    failedPage = null;
    error = null;
    void loadMore(start, appendTail);
  }

  async function loadMore(start = page?.next, appendTail = false) {
    if (more || error || !page || start == null) return;
    const token = turn;
    more = true;
    try {
      const loaded = await readPage(start, result);
      if (token !== turn) return;
      if (appendTail && tail) {
        tail = { ...loaded, start: tail.start, diffs: tail.diffs.concat(loaded.diffs) };
      } else if (start === page.next) {
        const merged = mergeStashPages({ ...loaded, diffs: page.diffs.concat(loaded.diffs) }, tail);
        page = merged.page;
        tail = merged.tail;
      } else {
        tail = { ...loaded, start };
      }
    } catch (reason) {
      if (token === turn && !stopped(reason)) {
        failedPage = { start, appendTail };
        error = String(reason);
      }
    } finally {
      if (token === turn) more = false;
    }
  }

  async function jump(title: string) {
    const group = groups.find(g => g.title === title);
    const token = turn;
    if (group && !group.diffs.length && files && page?.next != null && !more && !error) {
      const first = title === "Untracked" ? files.untracked[0] : files.tracked[0];
      // Stash changes append the third parent. Compare instead uses global path order.
      const start = result ? result.files.findIndex(f => f.path === first?.path)
        : title === "Untracked" ? files.tracked.length : 0;
      if (start >= page.next) {
        tailGroup = title;
        await loadMore(start);
      }
    }
    await tick();
    if (token !== turn) return;
    heads[title]?.focus({ preventScroll: true });
    heads[title]?.scrollIntoView({ block: "start" });
  }
  function fileMenu(event: MouseEvent, diff: FileDiff) {
    if (!metadata) return;
    const file = comparing && path
      ? [...metadata.tracked, ...metadata.untracked].find((f) => f.path === path)
      : originalStashFile(metadata, comparing ? diff.file : { ...diff.file, oldPath: null });
    if (file) onMenu(event, row, file, diff.file.path);
  }
</script>

<header>
  <div class="summary">
    <h2 data-tooltip={row.stash.title}>{row.stash.title}</h2>
    <div class="meta">
      {#if row.stash.branch}
        <span class="branch" style:color={plate(row.color)} style:background={tint(row.color, "head")} data-tooltip={row.stash.branch}>{row.stash.branch}</span>
        {#if row.gone}<span>deleted</span>{/if}
      {/if}
      <span class="mono" data-tooltip={row.stash.base}>{shortId(row.stash.base)}</span>
      {#if base}<span class="subject" data-tooltip={base}>{base}</span>{/if}
    </div>
  </div>
  <div class="actions">
    <button class="button primary small" aria-haspopup="menu" aria-expanded={menuOpen}
      data-tooltip={"Apply, pop or manage this stash."} onclick={(e) => onMenu(e, row)}>
      Stash Actions<LucideIcon name="chevron-down" size={14} />
    </button>
    {@render panelActions()}
  </div>
</header>

<div class={["status", { warn: status === "blocked" || status === "conflicts", clean: status === "clean" }]} aria-live="polite">
  {#if status === "clean"}
    <LucideIcon name="circle-check" size={14} />Applies cleanly to {here}
  {:else if status === "checking"}
    Checking against {here}…
  {:else if status === "error" || status === "unknown"}
    <span data-tooltip={checkError ?? undefined}>Couldn’t predict conflicts on {here}</span>
    <button class="button mini text" onclick={retry}>Retry</button>
  {:else}
    <LucideIcon name="triangle-alert" size={15} />
    {#if status === "blocked"}Commit or stash changes to {problems.length} {problems.length === 1 ? "file" : "files"} on {here} first
    {:else}{problems.length} {problems.length === 1 ? "conflict" : "conflicts"} if applied to {here}{/if}
    {#if problems.length === 1}
      {const file = $derived(resolvePath(problems[0]))}
      {#if file}<button class="button mini text" onclick={() => onConflict(row.key, file)}>Show file</button>
      {:else}<span>{problems[0]}</span>{/if}
    {:else}
      <button class="button mini text" aria-haspopup="menu" aria-expanded={choosing} bind:this={anchor} onclick={() => choosing = true}>Show files</button>
    {/if}
  {/if}
</div>
{#if choosing && anchor}
  <Menu x={anchor.getBoundingClientRect().left} y={anchor.getBoundingClientRect().bottom} {anchor} anchored label="Affected files"
    entries={problems.map((problem) => {
      const file = resolvePath(problem);
      return { kind: "item", label: problem, off: !file, run: () => file && onConflict(row.key, file) };
    })} onClose={() => choosing = false} />
{/if}
{#if comparing}
  <div class="compare">Stash → Working Copy <button class="button mini" onclick={onCloseCompare}>Back to Stash</button></div>
{/if}
<div class="diff-toolbar" style:--file-deletion-width={fileDeletionWidth([], totals?.del)}>
  {#if !path}
    <DiffSectionHeading label="All Changes" expanded={anyExpanded} disabled={!page?.diffs.length} onToggle={foldAll}>
      {#snippet meta()}
        {#if totals}<span>{totals.count.toLocaleString()}</span>{#if comparing && !counted}<span>Counting…</span>{:else}<FileLineCounts add={totals.add} del={totals.del} />{/if}{/if}
      {/snippet}
    </DiffSectionHeading>
    <nav aria-label="Jump to diff section">
      {#each groups as group (group.title)}
        <button class="button mini text" onclick={() => jump(group.title)}>{group.title} {group.count.toLocaleString()}</button>
      {/each}
    </nav>
    <FoldAll onFold={foldAll} disabled={!page?.diffs.length} />
  {:else if position >= 0 && metadata}
    <span>File {position + 1} of {visible.length.toLocaleString()}</span>
  {/if}
  <DiffTools {whole} onToggleWhole={() => (whole = !whole)} />
</div>
<div class="scroll diff-paint-contained" role="region" aria-label="Stash diff" tabindex="-1" bind:this={scroller} {@attach fromAction(diffScroll, () => row.color)} style:--lane={lane(row.color)}>
  {#if error || row.error}
    <p role="alert">{error ?? row.error}
      {#if error}<button class="button mini" onclick={retryDiff}>Retry</button>{/if}
    </p>
  {:else if loading || !metadata}<p>Loading changes…</p>
  {:else if !page?.diffs.length}<p>{comparing ? "No differences from the working copy." : "No file changes."}</p>{/if}
  {#key id + (path ?? "") + comparing}
    {#each groups as group, i (group.title)}
      <div class="diff-section">
        {#if !path}
          <div class="section-head" role="group" aria-label={group.title + " changes"} tabindex="-1" bind:this={heads[group.title]}>
            <DiffSectionHeading label={group.title} expanded={views[group.title]?.hasExpanded() ?? false}
              disabled={!group.diffs.length} onToggle={(fold) => views[group.title]?.setAll(fold)}>
              {#snippet meta()}{group.count.toLocaleString()}{/snippet}
            </DiffSectionHeading>
          </div>
        {/if}
        <DiffView {ignoring} bind:this={views[group.title]} diffs={group.diffs} color={row.color} {whole} tools={false}
          stashContext={comparing ? "comparison" : group.title === "Untracked" ? "untracked" : "tracked"}
          fullWidthOneSided foldable compactFileHeaders history={group.title === "Tracked"} commit={row.stash.base}
          autoLoad={!tail}
          pending={tail ? (group.title !== tailGroup ? pending : tail.next == null ? 0 : tail.files - tail.next) : i === lastLoaded ? pending : 0}
          onMore={() => tail && group.title === tailGroup ? loadMore(tail.next, true) : loadMore()} onToggleWhole={() => (whole = !whole)}
          loadFull={(d) => readFile(d.file.path, true, result).then((all) => all[0])} onFileMenu={fileMenu} {menuPath} />
      </div>
    {/each}
  {/key}
</div>

<style>
  header, .meta, .status, .actions, .compare, .diff-toolbar, nav { display: flex; align-items: center; gap: 6px; }
  header { padding: 12px var(--space-3) 8px; flex-wrap: wrap; }
  .summary { flex: 1 1 140px; min-width: 0; }
  h2, .subject, .branch { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  h2 { font-size: var(--text-heading); margin: 0 0 4px; }
  .meta, .status, .diff-toolbar, p { font-size: var(--text-small); color: var(--text2); }
  .branch { max-width: 45%; border-radius: var(--radius-m); padding: 1px 7px; font-weight: 600; }
  .actions, .status button, .compare button, nav, .diff-toolbar > span { margin-left: auto; }
  .status { padding: 3px var(--space-3) 7px; overflow-wrap: anywhere; }
  .status.clean { color: var(--green); }
  .status.warn { color: var(--orange); background: color-mix(in srgb, currentColor 10%, transparent); padding-block: 4px; }
  .status button { color: inherit; }
  .compare { padding: 6px var(--space-3); font-weight: 600; }
  .diff-toolbar { flex-wrap: wrap; min-height: 34px; flex-shrink: 0; padding-bottom: var(--space-1); border-top: 1px solid var(--sep); }
  .diff-toolbar > span { flex: 1; }
  nav { flex-wrap: wrap; gap: var(--space-1); }
  nav button { font-size: var(--text-caption); }
  .section-head { display: flex; align-items: center; min-height: 22px; padding: 0 var(--diff-file-inset); }
  .diff-section:not(:last-child) { --diff-last-file-bottom: 1px; }
  .diff-section + .diff-section { margin-top: 5px; }
  .scroll { flex: 1; min-height: 0; overflow-y: auto; --diff-first-file-top: 6px; }
  p { padding: var(--space-3); text-align: center; }
  @container (max-width: 620px) {
    .diff-toolbar { gap: var(--space-1); }
    nav { order: 1; flex-basis: 100%; }
    .diff-toolbar :global(.fold-all) { margin-left: auto; }
  }
</style>
