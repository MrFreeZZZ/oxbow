<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  // Every change between the two sides of Compare, or the diff of a selected file.

  import { useRepoScope } from "./repoScope";
  import { untrack, type Snippet } from "svelte";
  import { quoteGitArg } from "./compareRefs";
  import { stopped } from "./api";
  import { diffSettings, wholeByDefault } from "./prefs.svelte";
  import type { CompareFile, Comparison, FileChange, FileDiff, DiffPage } from "./types";
  import { shortId } from "./format";
  import { CountTurns } from "./counting";
  import DiffView from "./DiffView.svelte";
  import ComparisonDiffPane from "./ComparisonDiffPane.svelte";

  import { ignoreSpaces } from "./textFilters";
  const scope = useRepoScope();
  const ignoring = $derived(scope.textSelection.has(ignoreSpaces));
  const { api } = scope;

  let {
    comparison: c,
    variant,
    copy,
    fullWidthOneSided = false,
    base,
    target,
    color,
    onPickCommit,
    header,
  }: {
    comparison: Comparison;
    variant: "working" | "snapshot" | "changes" | "now";
    copy?: (text: string, done: string) => void;
    fullWidthOneSided?: boolean;
    base: string;
    target: string;
    color: number;
    /** Show one commit of the compared side. */
    onPickCommit: (id: string) => void;
    /** The working copy or snapshot panel supplies its own heading. */
    header?: Snippet;
  } = $props();

  const embedded = $derived(variant === "changes" || variant === "now");
  let pane = $state<ComparisonDiffPane>();
  let diffView = $state<DiffView>();

  export function savePosition() {
    return pane?.savePosition();
  }

  /** Lines of diff a page of the Summary brings, about what the diff shows at first. */
  const PAGE_LINES = 4000;
  /** Lanes of this view's reads: a newer read in a lane stops the older one. */
  const lane = untrack(() => embedded ? "oplog-compare" : "compare");
  const COUNTS = lane + "-counts";
  const DIFF = lane + "-diff";
  /** Show Diff Anyway: a whole diff past the limits, asked for on purpose. */
  const FULL = lane + "-full";

  let tab = $state<string | null>(null);
  let whole = $state(wholeByDefault());
  let diffs = $state.raw<FileDiff[]>([]);
  let shownTab = $state<string | null>(null);
  let summary = $state.raw<DiffPage | null>(null);
  let summaryKey = "";
  let summaryFor: Comparison | undefined;
  let request = 0;
  let loadingMore = $state(false);
  /** The files with their line counts, once counted, and what they were counted for. */
  let counted = $state.raw<{ key: string; files: FileChange[]; from: number } | null>(null);
  /** The files of Summary's first page, counted by their diffs, and what they were read for. */
  let firstFiles = $state.raw<{ key: string; files: Map<string, FileChange> }>({ key: "", files: new Map() });
  let error = $state<string | null>(null);

  /** What the counts are for: the two sides and the settings that change them. */
  const comparisonKey = $derived(`${c.from}\0${c.targetId}`);
  const countKey = $derived(`${comparisonKey}\0${diffSettings(ignoring)}`);
  /** The files as far as they are known: until the counts come, a loaded diff has them. */
  const files = $derived.by<CompareFile[]>(() => {
    const done = counted?.key === countKey ? counted : null;
    const first = firstFiles.key === done?.key ? firstFiles.files : null;
    if (done) return c.files.map((f, i) => ({ ...f, ...(i < done.from ? (first?.get(f.path) ?? done.files[i]) : done.files[i]) }));
    const loaded = new Map(diffs.map((d) => [d.file.path, d.file]));
    return c.files.map((f) => {
      const file = loaded.get(f.path);
      return file ? { ...f, ...file } : f;
    });
  });
  const totals = $derived(
    counted?.key === countKey ? files.reduce((t, f) => ({ add: t.add + f.additions, del: t.del + f.deletions }), { add: 0, del: 0 }) : null,
  );
  const known = $derived(new Set(counted?.key === countKey ? [] : diffs.map((d) => d.file.path)));
  const metadataByPath = $derived(new Map(c.files.map((file) => [file.path, file])));

  // The view's reads stop when it closes: their answers would go nowhere.
  let closed = false;
  $effect(() => () => {
    closed = true;
    request++;
    api.stopReads([COUNTS, DIFF, FULL]).catch(() => {});
  });

  // The compact viewer opens a file directly. Its Files heading opens the paged summary.
  $effect.pre(() => {
    comparisonKey;
    untrack(() => {
      tab = embedded ? c.files[0]?.path ?? null : null;
      shownTab = null;
      diffs = [];
      // A whole diff of the comparison before is no longer wanted.
      api.stopReads([FULL]).catch(() => {});
    });
  });

  /** Which read counts the lines: a new tab or diff mode does not ask again. */
  const turns = new CountTurns();

  /** Counts the lines of the files after Summary's first page, whose diffs counted theirs. */
  function count(key: string, run: number, from: string, to: string, first: FileChange[]) {
    if (!turns.start(key, run, countKey)) return;
    // A diff that ignores whitespace counts fewer lines than the list does: count them all.
    const skip = ignoring ? 0 : first.length;
    firstFiles = { key, files: new Map(first.map((f) => [f.path, f])) };
    api.compareCounts(from, to, skip, COUNTS).then(
      (list) => {
        turns.end(run);
        if (!closed && countKey === key) counted = { key, files: list, from: skip };
      },
      // Counts are a nicety: the list stays without them, and the next read asks again.
      () => turns.end(run),
    );
  }

  $effect(() => {
    const comparison = c;
    const from = comparison.from;
    const to = comparison.targetId;
    const path = tab !== null && metadataByPath.has(tab) ? tab : null;
    const wholeFile = whole;
    const key = countKey;
    untrack(() => {
      tab = path;
      const turn = ++request;
      const pageKey = JSON.stringify([key, wholeFile]);
      if (summaryFor !== comparison || summaryKey !== pageKey) {
        summaryFor = comparison;
        summary = null;
        summaryKey = pageKey;
      }
      loadingMore = false;
      error = null;
      const still = () => request === turn && c === comparison && countKey === key && tab === path && whole === wholeFile;
      const show = (loaded: FileDiff[]) => {
        shownTab = path;
        diffs = loaded;
      };
      const failed = (err: unknown) => {
        if (still() && !stopped(err)) error = String(err);
      };
      if (!comparison.files.length) return;
      const run = turns.read(key, counted?.key === key);
      if (path === null) {
        if (summary) {
          count(key, run, from, to, summary.diffs.map((d) => d.file));
          show(summary.diffs);
          return;
        }
        api.compareDiffPage(from, to, 0, PAGE_LINES, wholeFile, DIFF, ignoring).then((page) => {
          if (!still()) return;
          count(key, run, from, to, page.diffs.map((d) => d.file));
          summary = page;
          show(page.diffs);
        }, (err) => {
          if (still() && !stopped(err)) count(key, run, from, to, []);
          failed(err);
        });
      } else {
        count(key, run, from, to, []);
        const cached = summary?.diffs.find((d) => d.file.path === path);
        if (cached) {
          show([cached]);
          return;
        }
        api.compareDiff(from, to, path, wholeFile, false, DIFF, ignoring).then((d) => {
          if (still()) show(d);
        }, failed);
      }
    });
  });

  function loadMore() {
    const page = summary;
    if (!page || page.next === null || loadingMore || tab !== null || shownTab !== null) return;
    const turn = request;
    const comparison = c;
    const key = countKey;
    const wholeFile = whole;
    const still = () => request === turn && c === comparison && countKey === key && tab === null && whole === wholeFile;
    loadingMore = true;
    api.compareDiffPage(c.from, c.targetId, page.next, PAGE_LINES, wholeFile, DIFF, ignoring).then(
      (more) => {
        if (!still()) return;
        loadingMore = false;
        diffs = [...page.diffs, ...more.diffs];
        summary = { ...more, diffs };
      },
      (err) => {
        if (!still()) return;
        loadingMore = false;
        if (!stopped(err)) error = String(err);
      },
    );
  }
</script>

<div class="panel">
  {#if header}
    {@render header()}
  {:else if !embedded}
    <div class="head">
      <h1>
        {#if c.mode === "split"}
          File changes on {target}
        {:else}
          File changes from {base} to {target}
        {/if}
      </h1>
      {#if c.mode === "split"}
        <p class="sub">From common ancestor {shortId(c.from)}</p>
      {/if}
    </div>
  {/if}

  {#snippet metadata(path: string)}
    {const file = $derived(metadataByPath.get(path))}
    {#if file?.onlyBase}
      <span class="meta mono" data-tooltip="Only {base}'s newer commits changed it">only on {base}</span>
    {:else if file?.last}
      {const id = $derived(file.last)}
      <button class="sha mono" onclick={() => onPickCommit(id)} data-tooltip="The latest commit on {target} that changed it">{shortId(id)}</button>
    {/if}
  {/snippet}

  {#snippet fileActions(diff: FileDiff)}
    <button class="toolbar-control" data-tooltip="Copy File Path" aria-label="Copy File Path"
      onclick={() => copy?.(diff.file.path, "Copied the file path.")}>
      <LucideIcon name="copy" size={16} />
    </button>
    {#each [-1, 1] as by}
      {const label = $derived(by === -1 ? "Previous File" : "Next File")}
      <button class="toolbar-control" data-tooltip={label} aria-label={label} disabled={!pane?.canStep(by)}
        onclick={() => pane?.stepFile(by === -1 ? -1 : 1, false)}>
        <LucideIcon name={by === -1 ? "chevron-up" : "chevron-down"} size={16} />
      </button>
    {/each}
  {/snippet}

  {#key comparisonKey}
    <ComparisonDiffPane bind:this={pane} {variant} {embedded} {files} {color} path={tab} shownPath={shownTab} onOpen={(path) => (tab = path)}
      {whole} onToggleWhole={() => (whole = !whole)} {totals} {metadata}
      counted={(file) => !!totals || known.has(file.path)}
      onFold={shownTab === null && diffs.length > 1 ? (fold) => diffView?.setAll(fold) : undefined}>
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      {#if !embedded && !c.files.length}
        <p class="empty">
          {#if c.mode === "split" && c.from === c.targetId}
            {target} is at the common ancestor. There are no changes on this side since that commit.
          {:else if c.mode === "split"}
            The files on {target} match the common ancestor {shortId(c.from)}.
          {:else}
            The two snapshots have identical files.
          {/if}
        </p>
      {/if}
      <DiffView
        {ignoring}
        {fullWidthOneSided}
        fileActions={embedded && shownTab !== null ? fileActions : undefined}
        bind:this={diffView}
        foldable={shownTab === null}
        tools={false}
        {diffs}
        {color}
        {whole}
        pending={tab === null && shownTab === null && summary?.next != null ? c.files.length - diffs.length : 0}
        onMore={loadMore}
        onToggleWhole={() => (whole = !whole)}
        loadFull={(d) => api.compareDiff(c.from, c.targetId, d.file.path, whole, true, FULL, ignoring).then((all) => all[0])}
        command={(d) => `git diff ${c.from} ${c.targetId} -- ${quoteGitArg(`:(literal)${d.file.path}`)}`}
      />
    </ComparisonDiffPane>
  {/key}
</div>

<style>
  .toolbar-control { padding-inline: var(--space-1); }
  .panel {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  /* Headed like a commit's details: no box, the files follow under it. */
  .head {
    padding: var(--space-1) var(--space-5) var(--space-2);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  h1 {
    margin: 0;
    font-size: var(--text-title);
    font-weight: 600;
    line-height: 1.3;
  }
  .sub {
    margin: 0;
    color: var(--text2);
    font-size: var(--text-small);
  }
  .mono {
    font-family: var(--mono);
  }
  .sha {
    font-size: var(--text-caption);
    color: var(--text2);
    padding: 1px 5px;
    border-radius: var(--radius-s);
  }
  .sha:hover {
    background: var(--side-sel);
    color: var(--text);
  }
  .meta {
    font-size: var(--text-caption);
    color: var(--text2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .empty,
  .error {
    margin: 16px 20px;
    color: var(--text2);
  }
  .error {
    color: var(--red);
  }
</style>
