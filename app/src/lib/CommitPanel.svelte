<script lang="ts">
  import { useRepoScope } from "./repoScope";
  import FileLineCounts from "./FileLineCounts.svelte";
  import { diffScroll } from "./diffScroll";
  import FileFilter from "./FileFilter.svelte";
  import FilePaneButtons from "./FilePaneButtons.svelte";
  import { untrack, type Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { stopped } from "./api";
  import { diffSettings, filePaneMode, wholeByDefault } from "./prefs.svelte";
  import type { CommitDetail, DiffPage, FileChange, FileDiff, HistoryRow } from "./types";
  import { fullDate, initials, relativeTime, lane, person, plate, shortId, tint, fileDeletionWidth } from "./format";
  import { fileTabs, keyFocus, tabStepper } from "./tabs";
  import DiffView from "./DiffView.svelte";
  import DiffSectionHeading from "./DiffSectionHeading.svelte";
  import DiffTools from "./DiffTools.svelte";
  import FoldAll from "./FoldAll.svelte";
  import PathName from "./PathName.svelte";
  import { commitSummary } from "./commitSummary";
  import { actionIcons } from "./icons";
  import CommitChain from "./CommitChain.svelte";
  import FileBadge from "./FileBadge.svelte";
  import { changeBadge } from "./changesList";
  import { filesWidth, listView, resizeFiles } from "./listView.svelte";
  import { fileTree } from "./fileTree";
  import FileTree from "./FileTree.svelte";
  import FileListMode from "./FileListMode.svelte";
  import Menu from "./Menu.svelte";
  import { commitFileMenu as commitFileMenuInRepo, fileMenuAnchor, openMenuWithKey, type FileMenu } from "./changesMenu";
  import type { CommitFile } from "./commitFiles";
  import WorkingCopyPanel from "./WorkingCopyPanel.svelte";
  import type { HistoryFileSelection } from "./backStack";
  import HistoryIcon from "./HistoryIcon.svelte";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import { historyFileKey, registerHistoryFiles, revealHistoryFile, type HistoryFilesViewport } from "./historyFiles";
  import { pressed } from "./shortcuts";

  const scope = useRepoScope();
  const { api, confirm, nav } = scope;
  const commitFileMenu = commitFileMenuInRepo.bind(null, scope);

  let {
    row,
    childIds,
    lookup,
    onSelect,
    trunk = null,
    localTags = [],
    find = null,
    foundFiles = [],
    foundText = null,
    banner,
    panelActions,
    searchNote,
    version = 0,
    onUnshallow = null,
    inHead = null,
    onSplit = null,
    inHistory = false,
    showListMode = true,
    filesInHistory = $bindable(),
    restoreFile = null,
    onFileSelection,
    showDetails = true,
    onActivate,
  }: {
    inHistory?: boolean;
    showListMode?: boolean;
    filesInHistory?: Snippet<[HistoryFilesViewport]>;
    restoreFile?: { id: string; selection: HistoryFileSelection | null } | null;
    onFileSelection?: (id: string, selection: HistoryFileSelection | null) => void;
    showDetails?: boolean;
    onActivate?: () => void;
    row: HistoryRow;
    childIds: string[];
    lookup: (id: string) => HistoryRow | undefined;
    onSelect: (id: string) => void;
    trunk?: string | null;
    /** Tags the remote doesn't have yet: drawn dashed. */
    localTags?: string[];
    /** Text a code search looked for: marked in the diff. */
    find?: string | null;
    /** Files a code or file search matched in this commit. */
    foundFiles?: string[];
    /** What that search looked for, shown on those files. */
    foundText?: string | null;
    /** A card above the commit's details, e.g. where a commit from the reflog came from. */
    banner?: Snippet;
    panelActions?: Snippet;
    searchNote?: Snippet;
    /** Goes up with each reload of the repository. */
    version?: number;
    /** Fetch Full History, for a commit where a shallow clone stops. */
    onUnshallow?: (() => void) | null;
    /** Whether a commit is in the checked-out commit's history, for the file menu's Revert or
     *  Cherry-Pick This File; without it both are offered. */
    inHead?: ((id: string) => boolean) | null;
    /** Split Commit with a file picked, for a commit of the checked-out branch's own. */
    onSplit?: ((path: string) => void) | null;
  } = $props();

  let diffView = $state<DiffView>();

  /** Lines of diff a page of the Summary brings, about what the diff shows at first. */
  const PAGE_LINES = 4000;
  /** Rows of the Summary's file list drawn at first, and more on each request. */
  const LIST_STEP = 300;

  let detail = $state<CommitDetail | null>(null);
  let diffs = $state<FileDiff[]>([]);
  let summary = $state.raw<DiffPage | null>(null);
  let summaryKey = "";
  let shownTab = $state<string | null>(null);
  let diffRequest = 0;
  /** Summary's first page of diffs for a commit, whose files the counted list then skips. */
  let firstPage: { id: string; files: Promise<FileChange[]> } | null = null;
  /** The files of that first page, with their counts. */
  let firstFiles = $state<Map<string, FileChange>>(new Map());
  let loadingMore = $state(false);
  /** Rows of the Summary's file list drawn: a commit of thousands of files draws the rest on request. */
  let listed = $state(LIST_STEP);
  const paneMode = $derived(panelActions || inHistory ? "both" : filePaneMode());
  const totalsInDiff = $derived(inHistory || paneMode === "diff");
  let tab = $state<string | null>(null); // null = All Changes, otherwise a file path
  const diffTab = $derived(paneMode === "diff" ? null : tab);
  let whole = $state(wholeByDefault());
  // Diff & Text's default view applies again when it changes.
  $effect(() => {
    whole = wholeByDefault();
  });
  let error = $state<string | null>(null);
  let scroller = $state<HTMLDivElement>();
  let filesBox = $state<HTMLDivElement>();

  $effect(() => {
    if (!inHistory) return;
    filesInHistory = filesPane;
    return () => { filesInHistory = undefined; };
  });

  $effect(() => { if (showDetails) onFileSelection?.(id, tab === null ? null : { path: tab }); });

  // Stepped to with the keys, the open file may be scrolled out of its list.
  $effect(() => {
    tab;
    detail;
    if (!inHistory) requestAnimationFrame(() => filesBox?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: "nearest" }));
  });

  // Effects follow the id, not the row object, so reloading the history keeps the panel as it is.
  const id = $derived(row.id);
  const color = $derived(row.graph.color);
  // A stash has no branch line of its own; its capsule names the stash entry.
  const branchName = $derived(row.graph.branch ?? row.labels.find((l) => l.kind === "stash")?.name ?? null);
  const tags = $derived(row.labels.filter((l) => l.kind === "tag").map((l) => l.name));
  /** The files as far as they are known: until the counted list comes, a loaded diff has counts. */
  const files = $derived.by(() => {
    if (!detail) return [];
    const from = detail.countedFrom;
    if (detail.counted) return from ? detail.files.map((f, i) => (i < from ? (firstFiles.get(f.path) ?? f) : f)) : detail.files;
    const loaded = new Map(diffs.map((d) => [d.file.path, d.file]));
    return detail.files.map((f) => loaded.get(f.path) ?? f);
  });
  const totals = $derived(
    detail?.counted ? files.reduce((t, f) => ({ add: t.add + f.additions, del: t.del + f.deletions }), { add: 0, del: 0 }) : null,
  );
  const known = $derived(new Set(detail?.counted ? [] : diffs.map((d) => d.file.path)));

  /** Lanes of this panel's reads: a newer read in a lane stops the older one. */
  const instance = $props.id();
  const COUNTS = `panel-counts-${instance}`;
  const DIFF = `panel-diff-${instance}`;
  const FULL = `panel-full-${instance}`;

  // The panel's reads stop when it closes: their answers would go nowhere.
  $effect(() => () => {
    diffRequest++;
    api.stopReads([COUNTS, DIFF, FULL]).catch(() => {});
  });
  // Show Diff Anyway's read is for the commit it was asked on.
  $effect(() => {
    id;
    untrack(() => api.stopReads([FULL]).catch(() => {}));
  });

  /** The commit's details: the list of files at once, then their line counts. */
  function loadDetail(current: string) {
    api.commitDetail(current, true).then(
      (d) => {
        if (id !== current) return;
        if (!detail?.counted) detail = d;
        error = null;
        if (d.shallowEnd) return;
        // The files of Summary's first page are counted by their diffs already.
        const first = firstPage?.id === current ? firstPage.files : Promise.resolve([]);
        first
          .then((known) => {
            if (id !== current) return null;
            firstFiles = new Map(known.map((f) => [f.path, f]));
            return api.commitDetail(current, false, COUNTS, known.length);
          })
          .then(
            (counted) => {
              if (counted && id === current) detail = counted;
            },
            // Counts are a nicety: the list stays without them.
            () => {},
          );
      },
      // An answer for a commit that is no longer shown must not cover the current one.
      (err) => {
        if (id === current && !stopped(err)) error = String(err);
      },
    );
  }

  /** The diffs to show: Summary's first page, or the file of the tab. */
  function loadDiffs(current: string, path: string | null, wholeFile: boolean, keep = false) {
    const request = ++diffRequest;
    const settings = diffSettings();
    const key = JSON.stringify([current, wholeFile, settings]);
    if (summaryKey !== key || keep) {
      summaryKey = key;
      summary = null;
    }
    loadingMore = false;
    const still = () => request === diffRequest && id === current && diffTab === path && whole === wholeFile && diffSettings() === settings;
    const show = (loaded: FileDiff[]) => {
      if (shownTab !== path && scroller) scroller.scrollTop = 0;
      shownTab = path;
      diffs = loaded;
    };
    const failed = (err: unknown) => {
      if (still() && !stopped(err) && !keep) error = String(err);
    };
    if (!keep && summary) {
      if (path === null) {
        show(summary.diffs);
        return;
      }
      const file = summary.diffs.find((d) => d.file.path === path);
      if (file) {
        show([file]);
        return;
      }
    }
    if (path === null) {
      const page = api.commitDiffPage(current, 0, PAGE_LINES, wholeFile, DIFF);
      if (!keep) firstPage = { id: current, files: page.then((p) => p.diffs.map((d) => d.file), () => []) };
      page.then((page) => {
        if (!still()) return;
        summary = page;
        show(page.diffs);
      }, failed);
    } else {
      api.commitDiff(current, path, wholeFile, false, DIFF).then((d) => {
        if (still()) show(d);
      }, failed);
    }
  }

  /** The next page of Summary's diffs. */
  function loadMore() {
    const page = summary;
    if (!page || page.next === null || loadingMore || diffTab !== null || shownTab !== null) return;
    const current = id;
    const wholeFile = whole;
    const settings = diffSettings();
    if (summaryKey !== JSON.stringify([current, wholeFile, settings])) return;
    const request = diffRequest;
    const still = () => request === diffRequest && id === current && diffTab === null && whole === wholeFile && diffSettings() === settings;
    loadingMore = true;
    api
      .commitDiffPage(current, page.next, PAGE_LINES, wholeFile, DIFF)
      .then(
        (more) => {
          if (!still()) return;
          // Cleared with the new files, so the view can ask for the next page right away.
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

  // A new commit resets the tab; the diff mode is kept.
  $effect(() => {
    const current = id;
    untrack(() => {
      tab = null;
      shownTab = null;
      diffs = [];
      firstFiles = new Map();
      detail = null;
      error = null;
      listed = LIST_STEP;
      closedFolders.clear();
      loadDetail(current);
    });
  });

  $effect(() => {
    const current = id;
    const saved = restoreFile;
    if (saved?.id !== current) return;
    tab = saved.selection && "path" in saved.selection ? saved.selection.path : null;
    comparing = null;
  });

  $effect(() => {
    const current = id;
    const path = diffTab;
    const wholeFile = whole;
    const mode = paneMode;
    const active = showDetails;
    diffSettings();
    untrack(() => {
      if (!active || mode === "files") {
        diffRequest++;
        if (!active) api.stopReads([DIFF, FULL]).catch(() => {});
        return;
      }
      error = null;
      loadDiffs(current, path, wholeFile);
    });
  });

  // A commit never changes, but what a submodule card says about it does: whether the submodule
  // is cloned here, which of its commits this clone has. A commit where a shallow clone stops
  // shows its changes once a fetch brings its parent, and one that failed to load may load now.
  // A reload asks again for these, keeping the panel on screen meanwhile.
  $effect(() => {
    version;
    untrack(() => {
      const again = !!detail?.shallowEnd || error !== null;
      if (!again && !diffs.some((d) => d.submodule) && !summary?.diffs.some((d) => d.submodule)) return;
      if (again) loadDetail(id);
      if (showDetails && paneMode !== "files") loadDiffs(id, diffTab, whole, true);
    });
  });

  function openTab(path: string | null) {
    onActivate?.();
    tab = path;
    if (path !== null) revealHistoryFile(filesBox, historyFileKey("commit", path));
  }

  /** A click on a row gives it the keys, so ↑ ↓ go on from there: WebKit on macOS doesn't focus
   *  a button it clicks. */
  function rowClick(event: MouseEvent, path: string | null) {
    (event.currentTarget as HTMLElement).focus({ preventScroll: true });
    openTab(path);
  }

  /** ↑ ↓ open the file over or under the focused row, as in Changes. */
  function onFilesKey(event: KeyboardEvent, from = tab) {
    if (from !== null && openMenuWithKey(event)) return;
    const by = pressed("nextFile", event) ? 1 : pressed("previousFile", event) ? -1 : 0;
    if (!by) return;
    event.preventDefault();
    if (fileTabs(paths, from, openTab)(by, false)) {
      requestAnimationFrame(() => {
        const open = filesBox?.querySelector<HTMLElement>('.list [aria-current="true"]');
        if (open) keyFocus(open);
      });
    }
  }

  let menu = $state.raw<({ x: number; y: number; alignRight?: boolean; buttonPath?: string | null } & FileMenu) | null>(null);
  $effect(() => {
    id;
    scope.isActive();
    untrack(() => (menu = null));
  });
  function openFileMenu(event: MouseEvent, file: FileChange) {
    event.preventDefault();
    const commit = row.id;
    const repo = nav.repo;
    let canBlame = $state(false);
    const ctx = { summary: detail?.summary ?? row.summary, inHead: inHead ? inHead(commit) : null, compare: (f: CommitFile) => {
      onActivate?.();
      comparing = { commit, file: f };
    }, split: onSplit };
    const at = fileMenuAnchor(event);
    const opened = { x: at.x, y: at.y, alignRight: at.alignRight, buttonPath: at.fromButton ? file.path : null, ...commitFileMenu(repo, file, commit, ctx, () => canBlame) };
    menu = opened;
    if (file.status === "deleted" || file.submodule) return;
    // The diff's binary flag describes both sides, and is missing until inspection.
    api.fileIsBinaryAt(commit, file.path).then((binary) => {
      if (!binary && menu === opened && row.id === commit && nav.repo === repo)
        canBlame = true;
    }, () => {});
  }
  /** Compare with Working Copy: a file of this commit beside the file on disk, in place of the details. */
  let comparing = $state<{ commit: string; file: CommitFile } | null>(null);
  // Another commit shows its details again.
  $effect(() => {
    row.id;
    untrack(() => (comparing = null));
  });

  /** Filter the list, or the full-width diff when the list is hidden. */
  let filter = $state("");
  const showFileFilter = $derived(!!detail && detail.id === id && detail.files.length >= 5);
  const needle = $derived(showFileFilter ? filter.trim().toLowerCase() : "");
  const matches = (file: FileChange) => file.path.toLowerCase().includes(needle) || !!file.oldPath?.toLowerCase().includes(needle);
  const shownFiles = $derived(needle ? files.filter(matches) : files);
  const filterDiff = $derived(!!needle && (paneMode === "diff" || inHistory && diffTab === null));
  const shownDiffs = $derived(paneMode === "diff" && shownTab !== null ? [] : filterDiff ? diffs.filter(({ file }) => matches(file)) : diffs);
  const showingAllChanges = $derived(shownTab === null || paneMode === "diff");
  const commitExpanded = $derived(diffView?.hasExpanded() ?? false);
  const pendingDiffs = $derived(diffTab === null && shownTab === null && summary?.next != null
    ? filterDiff && detail ? Math.max(0, shownFiles.length - shownDiffs.length) : summary.files - diffs.length
    : 0);
  const closedFolders = new SvelteSet<string>();
  const treeRows = $derived(listView.tree ? fileTree(shownFiles, "commit", closedFolders) : []);
  const paths = $derived(listView.tree ? treeRows.flatMap((entry) => entry.kind === "file" ? [entry.file.path] : []) : shownFiles.map((file) => file.path));
  const fileRowCount = $derived(listView.tree ? treeRows.length : shownFiles.length);
  const historyRows = $derived(inHistory ? shownFiles.map((file) => ({ key: historyFileKey("commit", file.path), file })) : []);

  function toggleFolder(key: string) {
    if (!closedFolders.delete(key)) closedFolders.add(key);
  }

  /** Two columns, the files beside their diff, from this width of the panel; under it the files
   *  sit over the diff. */
  const TWO_COLUMNS = 600;
  let bodyWidth = $state(0);
  const stacked = $derived(bodyWidth > 0 && bodyWidth < TWO_COLUMNS);

  function copy(text: string, what: string) {
    navigator.clipboard.writeText(text).then(() => confirm.say(`Copied ${what}.`, "done"), () => {});
  }
  async function openSummary() {
    if (!detail || detail.id !== id) return;
    const loaded = new Map(firstFiles);
    for (const { file } of diffs) loaded.set(file.path, file);
    const { time, offset } = detail.author;
    const graph = lookup(row.id)?.graph ?? row.graph;
    try {
      await api.openCommitSummary(nav.repo, commitSummary(detail, loaded, fullDate(time, offset), graph, trunk));
    } catch (err) {
      confirm.say(String(err), "error");
    }
  }
  /** Who made the commit, when that isn't the author, such as GitHub for a merged pull request;
   *  or when, if the author made it again later, as in a rebase. Null when it adds nothing. */
  const committed = $derived.by(() => {
    if (!detail) return null;
    const { author, committer } = detail;
    const when = relativeTime(committer.time);
    if (committer.name !== author.name || committer.email !== author.email) return { by: committer.name, when };
    return Math.abs(committer.time - author.time) > 60 ? { by: null, when: when.replace(/^(Just|Yesterday)/, (w) => w.toLowerCase()) } : null;
  });

  $effect(() => {
    if (detail?.id === id && tab !== null && !detail.files.some(({ path }) => path === tab)) tab = null;
  });
</script>

{#if showDetails && comparing && comparing.commit === row.id}
<div class="panel">
  {@render searchNote?.()}
  <WorkingCopyPanel commit={row.id} summary={detail?.summary ?? row.summary} file={comparing.file} {color} {version} {panelActions} onClose={() => (comparing = null)} />
</div>
{:else if showDetails}
<div class="panel">
  {@render banner?.()}
  <div class="head" class:history-actions={!!panelActions} class:filter-visible={paneMode === "diff" && showFileFilter}>
    <div class="head-meta">
      <h1 class="selectable">
        <span class="head-title" title={detail?.summary ?? row.summary}>{detail?.summary ?? row.summary}</span>
        {#if branchName}
          <span class="branch" style:color={plate(color)} style:background={tint(color, "head")} style:box-shadow={`inset 0 0 0 1px color-mix(in srgb, ${lane(color)} var(--tint-head-border), transparent)`} title={branchName}>
            <svg class="icon tiny" viewBox="0 0 16 16" aria-hidden="true"><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5.5" r="1.5" /><path d="M4.5 5v6M11.5 7c0 3-7 2-7 4" /></svg>
            <span class="branch-name">{branchName}</span>
          </span>
        {/if}
      </h1>
      <div class="byline">
        <div class="people">
          <span class="avatar" style:background={person(row.authorEmail)} aria-hidden="true">{initials(row.authorName)}</span>
          <span class="author" title={row.authorEmail ? `${row.authorName} <${row.authorEmail}>` : row.authorName}>{row.authorName}</span>
          {#if detail}
            {@const authorDate = fullDate(detail.author.time, detail.author.offset)}
            <span class="date" title={authorDate}>· {authorDate}</span>
          {/if}
        </div>
        {#if tags.length}
          <div class="tags">
            {#each tags as name (name)}
              <span class="branch tag" class:local={localTags.includes(name)} title={localTags.includes(name) ? `${name} · Not pushed yet` : name}>
                <svg class="icon tiny" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 2.5h5l6 6-5 5-6-6z" /><circle cx="5.5" cy="5.5" r="0.8" /></svg>
                <span class="tag-name">{name}</span>
              </span>
            {/each}
          </div>
        {/if}
      </div>
      {#if detail && committed}
        <div class="date committer" title="{detail.committer.name} <{detail.committer.email}> · {fullDate(detail.committer.time, detail.committer.offset)}">
          {#if committed.by}Committed by <b>{committed.by}</b> · {committed.when}{:else}Committed {committed.when}{/if}
        </div>
      {/if}
    </div>
    <div class="actions">
      <div class="commit-actions">
        <button class="button small" onclick={() => copy(row.id, shortId(row.id))} title="Copy SHA {row.id}">
          <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" /></svg>
          Copy SHA
        </button>
        <button class="button small" disabled={detail?.id !== id} onclick={openSummary}>
          <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d={actionIcons.lines} /></svg>
          Summary
        </button>
      </div>
      <div class="panel-actions">
        {#if panelActions}{@render panelActions()}{:else}<FilePaneButtons bind:filter {color} showFilter={showFileFilter} />{/if}
      </div>
    </div>
    <div class="head-chain">
      <CommitChain {row} {childIds} {lookup} {onSelect} />
      {#if row.parents.length > 2}
        <div class="more-parents">
          More parents
          {#each row.parents.slice(2) as parent (parent)}
            {@const target = lookup(parent)}
            <button class="parent mono" disabled={!target} onclick={() => onSelect(parent)} title={target ? `${shortId(parent)} ${target.summary}` : `${parent} is not loaded`}>{shortId(parent)}</button>
          {/each}
        </div>
      {/if}
    </div>
    {#if detail?.body}
      <p class="message selectable">{detail.body}</p>
    {/if}
  </div>
  {@render searchNote?.()}

  <div class="body" class:stacked={!inHistory && stacked && paneMode === "both"} class:files-only={paneMode === "files"} bind:clientWidth={bodyWidth}>
    {#if !inHistory}{@render filesPane()}{/if}

    {#if !inHistory && paneMode === "both" && !stacked}<button class="vertical-splitter" title="Drag to resize" tabindex="-1" style:left={`${filesWidth(bodyWidth) - 4}px`} onpointerdown={(e) => resizeFiles(e, bodyWidth)} aria-label="Resize the files"></button>{/if}
    {#if paneMode !== "files"}
      <div class="diff" class:diff-only={inHistory || paneMode === "diff"} aria-label="Diff">
        <div class="dhead diff-toolbar" class:all-changes={showingAllChanges} class:with-totals={totalsInDiff}>
          {#if showingAllChanges}
            <div class="heading-slot" style:--file-deletion-width={fileDeletionWidth([], totals?.del)}>
              <DiffSectionHeading
                label="All Changes"
                expanded={commitExpanded}
                disabled={shownDiffs.length === 0}
                onToggle={(fold) => diffView?.setAll(fold)}
              >
                {#snippet meta()}
                  {#if detail}
                    <span class="diff-count">{filterDiff ? `${shownFiles.length.toLocaleString()} of ` : ""}{detail.files.length.toLocaleString()}</span>
                    {#if totalsInDiff && !detail.shallowEnd}{@render lineTotals()}{/if}
                  {/if}
                {/snippet}
              </DiffSectionHeading>
            </div>
            <FoldAll onFold={(fold) => diffView?.setAll(fold)} disabled={shownDiffs.length === 0} />
          {:else}
            {@const at = detail?.files.findIndex((f) => f.path === shownTab) ?? -1}
            <span class="caption grow">
              <span class="diff-count">
                {#if at >= 0 && detail}File {at + 1} of {detail.files.length.toLocaleString()}{/if}
              </span>
            </span>
          {/if}
          <DiffTools {whole} onToggleWhole={() => (whole = !whole)} />
        </div>
        <div class="scroll" bind:this={scroller} use:diffScroll={color}>
          {#if error}
            <p class="error" role="alert">{error}</p>
          {/if}
          {#if detail?.shallowEnd}
            <div class="end">
              <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.3" /><path d="M8 7.2v4M8 4.9v.1" /></svg>
              <span class="end-text">
                History ends here
                <span class="sub">This is a shallow clone, and the commit before this one isn’t downloaded, so its changes can’t be shown yet.</span>
              </span>
              {#if onUnshallow}<button class="button small" onclick={() => onUnshallow?.()}>Fetch Full History…</button>{/if}
            </div>
          {:else if filterDiff && detail && !shownFiles.length}
            <p class="empty">No files match the filter.</p>
          {/if}
          <DiffView
            bind:this={diffView}
            foldable={shownTab === null}
            compactFileHeaders
            diffs={shownDiffs}
            {color}
            {whole}
            {find}
            commit={row.id}
            pending={pendingDiffs}
            onMore={loadMore}
            onToggleWhole={() => (whole = !whole)}
            loadFull={(d) => api.commitDiff(row.id, d.file.path, whole, true, FULL).then((all) => all[0])}
            command={(d) =>
              detail?.parents.length ? `git diff ${row.id.slice(0, 7)}~1 ${row.id.slice(0, 7)} -- ${d.file.path}` : `git show ${row.id.slice(0, 7)} -- ${d.file.path}`}
            tools={false}
            onFileMenu={(e, d) => openFileMenu(e, d.file)}
            menuPath={menu?.buttonPath ?? null}
          />
        </div>
      </div>
    {/if}
  </div>
</div>

{/if}

{#if menu}
  <Menu x={menu.x} y={menu.y} alignRight={menu.alignRight} label={menu.label} entries={menu.entries} onClose={() => (menu = null)} />
{/if}

{#snippet lineTotals()}
  {#if totals}
    <FileLineCounts add={totals.add} del={totals.del} />
  {:else}
    <span class="counting" title="Counting the changed lines">Counting…</span>
  {/if}
{/snippet}

{#snippet filesPane(view?: HistoryFilesViewport)}
    <div class="files" class:history-file-list={!!view} class:pane-hidden={paneMode === "diff"} use:registerHistoryFiles={view} bind:this={filesBox} data-history-files aria-label="Changed files" data-steps use:tabStepper={fileTabs(paths, tab, openTab)} style:width={view || stacked || paneMode !== "both" ? null : `${filesWidth(bodyWidth)}px`}>
      {#if paneMode !== "diff" && (showFileFilter || showListMode && !!detail?.files.length)}
        <div class="tools">
          <div class="filter">{#if showFileFilter}<FileFilter bind:value={filter} {color} />{/if}</div>
          {#if showListMode}<FileListMode />{/if}
        </div>
      {/if}

      <div class="list" class:history-file-guide={!!view && !listView.tree} style:--file-deletion-width={fileDeletionWidth(files, totals?.del)} style:--selection-fill={tint(color, "head")} style:--selection-border={`color-mix(in srgb, ${lane(color)} var(--tint-head-border), transparent)`}>
        {#if (view && !detail || paneMode === "files") && error}<p class="error" role="alert">{error}</p>{/if}
        {#if view && !detail && !error}<p class="empty" role="status">Loading changed files…</p>{/if}
        {#if (view || paneMode === "files") && detail?.shallowEnd}
          <p class="empty">This is a shallow clone. Fetch the full history to see the changed files.</p>
          {#if onUnshallow}<button class="button small" onclick={() => onUnshallow?.()}>Fetch Full History…</button>{/if}
        {/if}
        {#if detail && !detail.shallowEnd}
          {#if !view}
            <button
              class="diff-list-row diff-list-group"
              aria-current={tab === null ? "true" : undefined}
              onclick={(e) => rowClick(e, null)}
              onkeydown={(event) => onFilesKey(event, null)}
              title="Show the changes of every file"
            >
              <span class="gtitle" style:color={plate(color)}>All Changes</span>
              <span class="n">{needle ? `${shownFiles.length} of ${detail.files.length}` : detail.files.length.toLocaleString()}</span>
              <span class="grow"></span>
              {@render lineTotals()}
            </button>
          {/if}
          {#snippet fileRow(file: FileChange)}
            {@const open = showDetails && tab === file.path}
            {@const badge = changeBadge[file.status]}
            <button class="file diff-list-row diff-list-file" aria-current={open ? "true" : undefined} onclick={(e) => rowClick(e, file.path)} onkeydown={(event) => onFilesKey(event, file.path)} oncontextmenu={(e) => openFileMenu(e, file)} title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
              {#if view || listView.tree}<HistoryIcon path={file.path} />{/if}
              <span class="diff-list-badge {badge.tone}" title={badge.title}>{badge.text}</span>
              <PathName path={file.path} nameFirst={!!view} folders={!listView.tree} />
              {#if foundFiles.includes(file.path)}
                <span class="found" title={find ? `Adds or removes “${find}”` : "The path matches the search"}>
                  <svg class="icon" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5" /><path d="M10.3 10.3 14 14" /></svg>{foundText ?? "match"}
                </span>
              {/if}
              {#if detail?.counted || known.has(file.path)}
                <FileBadge {file} showRename={!view} />
              {/if}
            </button>
          {/snippet}
          {#if listView.tree}
            <FileTree rows={treeRows} {view} limit={listed} row={fileRow} onToggle={toggleFolder} onOpen={(file) => openTab(file.path)} />
          {:else if view}
            <HistoryFileRows rows={historyRows} {view}>
              {#snippet row(entry)}{@render fileRow(entry.file)}{/snippet}
            </HistoryFileRows>
          {:else}
            {#each shownFiles.slice(0, listed) as file (file.path)}{@render fileRow(file)}{/each}
          {/if}
          {#if !view && fileRowCount > listed}
            <button class="file more diff-list-row diff-list-file" onclick={() => (listed += LIST_STEP)} onkeydown={onFilesKey}>Show {Math.min(fileRowCount - listed, LIST_STEP).toLocaleString()} more {listView.tree ? "rows" : fileRowCount - listed === 1 ? "file" : "files"}</button>
          {/if}
          {#if needle && !shownFiles.length}<p class="empty">No files match the filter.</p>{/if}
        {/if}
      </div>
    </div>
{/snippet}

<style>
  .panel {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    container: commit-panel / inline-size;
  }
  .files.history-file-list { border: 0; }
  .history-file-list .tools { min-height: 0; padding: 3px var(--space-1) 1px; }
  .history-file-list .list { min-height: 0; overflow: visible; scrollbar-gutter: auto; padding: 0; }
  .head {
    padding: var(--space-3) var(--space-4);
    display: grid;
    grid-template: "meta chain actions" / fit-content(35%) minmax(0, 1fr) max-content;
    align-items: center;
    gap: var(--space-2) var(--space-4);
    border-bottom: 1px solid var(--sep);
  }
  .head:has(.message) {
    grid-template: "meta chain message actions" / fit-content(35%) minmax(0, 1fr) minmax(120px, max-content) max-content;
  }
  .head-meta {
    grid-area: meta;
    min-width: 200px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .head-chain {
    grid-area: chain;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .actions {
    grid-area: actions;
    align-items: center;
    gap: var(--space-2);
  }
  .actions, .commit-actions, .panel-actions {
    display: flex;
    justify-self: end;
  }
  .commit-actions {
    gap: var(--space-1);
  }
  .panel-actions {
    align-items: center;
    gap: 2px;
    padding-inline-start: var(--space-2);
    border-inline-start: 1px solid var(--sep);
  }
  .message {
    grid-area: message;
    max-width: 20cqw;
    margin: 0;
    color: var(--text2);
    font-size: var(--text-small);
    line-height: 1.4;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
  }
  @container commit-panel (width < 900px) {
    .head {
      grid-template: "meta actions" "chain chain" / minmax(0, 1fr) max-content;
    }
    .head:has(.message) {
      grid-template: "meta actions" "chain message" / minmax(0, 1fr) max-content;
    }
    .head-meta {
      min-width: 0;
    }
    .message {
      max-width: 190px;
    }
  }
  @container commit-panel (width < 600px) {
    .head, .head:has(.message) {
      grid-template-areas: "meta actions" "chain chain";
    }
    .head.filter-visible {
      grid-template-areas: "meta meta" "actions actions" "chain chain";
    }
    .message {
      grid-area: auto / 1 / auto / -1;
      max-width: none;
    }
    .head.history-actions {
      grid-template-areas: "meta panel-tools" "commit-tools commit-tools" "chain chain";
    }
    .history-actions .actions { display: contents; }
    .history-actions .commit-actions { grid-area: commit-tools; }
    .history-actions .panel-actions {
      grid-area: panel-tools;
      padding-inline-start: 0;
      border-inline-start: 0;
    }
  }
  @container commit-panel (width < 460px) {
    .head:has(.panel-actions) {
      grid-template-areas: "meta panel-tools" "commit-tools commit-tools" "chain chain";
    }
    .head.filter-visible:has(.panel-actions) {
      grid-template-areas: "meta meta" "commit-tools commit-tools" "panel-tools panel-tools" "chain chain";
    }
    .actions:has(.panel-actions) {
      display: contents;
    }
    .commit-actions {
      grid-area: commit-tools;
    }
    .panel-actions {
      grid-area: panel-tools;
      padding-inline-start: 0;
      border-inline-start: 0;
    }
  }
  .branch {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 20px;
    padding: 0 8px;
    border-radius: var(--radius-pill);
    font-size: var(--text-small);
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    user-select: none;
  }
  /* Muted yellow with a brighter outline, as in the history rows: yellow is for tags only. */
  .branch.tag {
    flex: 0 1 auto;
    background: var(--tag-bg);
    box-shadow: inset 0 0 0 1px var(--tag-border);
    color: var(--tag-fg);
  }
  .branch.tag.local {
    box-shadow: none;
    outline: 1px dashed var(--tag-border);
    outline-offset: -1px;
  }
  .tiny {
    width: 12px;
    height: 12px;
    flex-shrink: 0;
  }
  h1 {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 6px;
    min-width: 0;
    margin: 0;
    font-size: var(--text-title);
    font-weight: 600;
    line-height: 1.3;
  }
  .head-title {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  h1 .branch {
    flex-shrink: 0;
    max-width: 45%;
  }
  .head-meta:has(.tags) h1 .branch {
    margin-inline-start: auto;
  }
  .byline, .tags {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: var(--space-1);
    min-width: 0;
  }
  .byline {
    column-gap: var(--space-2);
  }
  .tags {
    flex: 1 1 0;
    min-width: 72px;
    justify-content: flex-end;
    overflow: hidden;
  }
  .branch-name, .tag-name {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .people {
    display: flex;
    align-items: center;
    min-width: 0;
    flex: 0 1 auto;
    gap: 6px;
    flex-wrap: nowrap;
    font-size: var(--text-caption);
  }
  .avatar {
    width: 20px;
    height: 20px;
    border-radius: var(--radius-pill);
    color: #fff;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 600;
    font-size: 9px;
    flex-shrink: 0;
  }
  .author {
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
    flex-shrink: 1;
  }
  .people .date {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
    flex-shrink: 4;
  }
  .date, .more-parents {
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .committer {
    overflow-wrap: anywhere;
  }
  .more-parents {
    display: flex;
    flex-wrap: wrap;
    gap: 2px 6px;
  }
  .parent {
    color: var(--accent-ink);
  }
  .parent:hover:not(:disabled) {
    text-decoration: underline;
  }
  .parent:disabled {
    color: inherit;
  }

  /* The files beside their diff; in a narrow panel, over it, scrolling as one with the details. */
  .body {
    position: relative;
    flex-grow: 1;
    min-height: 0;
    display: flex;
  }
  .body.stacked {
    flex-direction: column;
  }
  .files {
    flex-shrink: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    border-right: 1px solid var(--sep);
  }
  .files-only .files {
    width: 100%;
    border-right: 0;
  }
  .files.pane-hidden {
    display: none;
  }
  .stacked .files {
    width: auto;
    max-height: 50%;
    border-right: 0;
    border-bottom: 1px solid var(--sep);
    overflow-y: auto;
  }
  .stacked .list {
    flex: none;
    overflow: visible;
  }
  .diff {
    flex-grow: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .tools {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 46px;
    padding: var(--space-2) var(--space-3);
    flex-shrink: 0;
  }
  .filter {
    flex-grow: 1;
    min-width: 0;
  }
  .list {
    flex-grow: 1;
    min-height: 60px;
    overflow-y: auto;
    padding: var(--space-2);
  }
  .list .gtitle {
    font-weight: 700;
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }
  .n {
    font-weight: 400;
  }
  .counting {
    font-weight: 400;
  }
  .folder:hover {
    background: var(--field);
  }
  .file.more {
    justify-content: center;
    padding: 0;
    color: var(--text2);
    font-size: var(--text-small);
  }
  .empty {
    margin: 0;
    padding: var(--space-1) var(--space-3) var(--space-1) 22px;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .found {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    max-width: 40%;
    height: 18px;
    padding: 0 7px 0 5px;
    border-radius: var(--radius-pill);
    background: var(--found-bg);
    box-shadow: inset 0 0 0 1px var(--found-ring);
    font-size: var(--text-caption);
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex-shrink: 1;
  }
  .found .icon {
    width: 10px;
    height: 10px;
    flex-shrink: 0;
  }
  .grow {
    flex-grow: 1;
    min-width: 0;
  }
  .ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dir {
    color: var(--text2);
  }

  /* Over the diff: how many files, and how the diff is drawn. */
  .dhead {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 46px;
    flex-shrink: 0;
  }
  .diff.diff-only .dhead {
    min-height: 34px;
    padding-top: var(--space-2);
    padding-bottom: var(--space-1);
  }
  .diff.diff-only .scroll {
    --diff-first-file-top: 0px;
  }
  .heading-slot {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
  }
  @container commit-panel (width < 420px) {
    .dhead.all-changes {
      --diff-tool-width: 22px;
      gap: 0;
      padding-inline-end: var(--space-2);
    }
    .all-changes:not(.with-totals) .diff-count {
      display: none;
    }
    .all-changes.with-totals {
      flex-wrap: wrap;
    }
    .all-changes.with-totals .heading-slot {
      flex-basis: 100%;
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
  .end .icon {
    width: 15px;
    height: 15px;
    flex-shrink: 0;
    color: var(--text2);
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
    color: var(--red);
    margin: 12px 20px;
  }
</style>
