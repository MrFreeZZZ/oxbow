<script lang="ts">
  import FavoriteStar from "./favorites/FavoriteStar.svelte";
  import { favoriteMenu, historyTarget } from "./favorites/menu";
  import { fromAction } from "svelte/attachments";
  import LucideIcon from "./LucideIcon.svelte";
  import { canAlignReplacements } from "./diffRows";
  import { useRepoScope } from "./repoScope";
  import FileLineCounts from "./FileLineCounts.svelte";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import { compileFileFilter, fileFilterActive, hasFileFilter, optionCount, type FileFilterState } from "./fileFilter";
  import { tick, untrack, type Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { commitChanges } from "./commitChanges.svelte.ts";
  import CommitChanges from "./CommitChanges.svelte";
  import { wholeByDefault } from "./prefs.svelte";
  import type { FileChange, FileDiff, HistoryRow } from "./types";
  import { commitTimeTooltip, fullDate, initials, lane, person, plate, shortId, tint, fileDeletionWidth } from "./format";
  import { fileTabs, tabStepper } from "./tabs";
  import { activateFile, focusFileRow, moveHistoryFileFocus, plainEnter } from "./diffFileNavigation";
  import { fileListViewport } from "./fileListViewport.svelte";
  import { commitSummary } from "./commitSummary";
  import { commitBranch } from "./graph";
  import CommitChain from "./CommitChain.svelte";
  import { listView } from "./listView.svelte";
  import { fileTree, openFileAncestors } from "./fileTree";
  import FileTree from "./FileTree.svelte";
  import Menu from "./Menu.svelte";
  import { openMenuWithKey } from "./changesMenu";
  import { commitFilePopup } from "./commitFilePopup.svelte";
  import type { CommitFile } from "./commitFiles";
  import WorkingCopyPanel from "./WorkingCopyPanel.svelte";
  import type { HistoryFileSelection } from "./backStack";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import { historyFileAt, historyFileTop, historyFileKey, registerHistoryFiles, revealHistoryFile, type HistoryFilePane, type HistoryFileTitle, type HistoryFilesViewport } from "./historyFiles";

  import { ignoreSpaces } from "./textFilters";
  const scope = useRepoScope();
  const { api, confirm, nav } = scope;

  let {
    row,
    childIds,
    lookup,
    onSelect,
    trunk = null,
    remotes = [],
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
    variant = "commit",
    inHistory = false,
    filesInHistory = $bindable(),
    filterTrigger = $bindable(),
    restoreFile = null,
    onFileSelection,
    showDetails = true,
    alignReplacements = false,
    fullWidthOneSided = false,
    onActivate,
    ciLink,
    revealFavorite,
  }: {
    variant?: "commit" | "reflog" | "lost" | "series";
    inHistory?: boolean;
    filterTrigger?: Snippet;
    filesInHistory?: HistoryFilePane;
    restoreFile?: { id: string; selection: HistoryFileSelection | null } | null;
    onFileSelection?: (id: string, selection: HistoryFileSelection | null) => void;
    showDetails?: boolean;
    alignReplacements?: boolean;
    fullWidthOneSided?: boolean;
    ciLink?: Snippet;
    revealFavorite?: (id: string) => void;
    onActivate?: () => void;
    row: HistoryRow;
    childIds: string[];
    lookup: (id: string) => HistoryRow | undefined;
    onSelect: (id: string) => void;
    trunk?: string | null;
    remotes?: string[];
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
  const ignoring = $derived(variant !== "commit" && scope.textSelection.has(ignoreSpaces));

  let tab = $state<string | null>(null); // null = All Changes, otherwise a file path
  let whole = $state(wholeByDefault());
  // Diff's default view applies again when it changes.
  $effect(() => {
    whole = wholeByDefault();
  });
  let filesBox = $state<HTMLDivElement>();
  const standalone = fileListViewport();

  $effect(() => {
    if (!inHistory) return;
    filesInHistory = filesPane;
    return () => { filesInHistory = undefined; };
  });

  $effect(() => { if (showDetails) onFileSelection?.(id, tab === null ? null : { path: tab }); });

  // Effects follow the id, not the row object, so reloading the history keeps the panel as it is.
  const id = $derived(row.id);
  const color = $derived(row.graph.color);
  // A stash has no branch line of its own; its capsule names the stash entry.
  const tip = $derived(commitBranch(row.labels, row.graph.branch, remotes));
  const branchName = $derived(tip?.name ?? row.graph.branch ?? row.labels.find((l) => l.kind === "stash")?.name ?? null);
  const remoteName = $derived(tip?.kind === "remote" ? tip.name : tip?.pairedRemote);
  const tags = $derived(row.labels.filter((l) => l.kind === "tag").map((l) => l.name));
  // Restore a saved file before the reader decides between one file and All Changes.
  $effect(() => {
    id;
    nav.repo;
    untrack(() => {
      tab = null;
      standalone.view.scrollTo(0);
      closedFolders.clear();
      filteredFolders.clear();
      filter = { text: "" };
      anchor = undefined;
    });
  });

  $effect(() => {
    const current = id;
    const saved = restoreFile;
    if (saved?.id !== current) return;
    tab = saved.selection && "path" in saved.selection ? saved.selection.path : null;
    comparing = null;
  });

  const instance = $props.id();
  const changes = commitChanges(api, instance, {
    get id() { return id; },
    get repo() { return nav.repo; },
    get tab() { return tab; },
    get whole() { return whole; },
    get ignoring() { return ignoring; },
    get showDetails() { return showDetails; },
    get version() { return version; },
  });
  const detail = $derived(changes.detail);
  const files = $derived(changes.files);
  const totals = $derived(changes.totals);
  const diffs = $derived(changes.diffs);
  const error = $derived(changes.error);
  const known = $derived(new Set(detail?.counted ? [] : diffs.map((d) => d.file.path)));

  // The standalone list may mount after a file was restored. Late line counts must not reset its scroll.
  const loadedId = $derived(detail?.id);
  $effect(() => {
    const path = tab;
    const list = filesBox;
    if (inHistory || !list || loadedId !== id) return;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement as HTMLElement | null;
      const key = path === null ? "" : historyFileKey(id, path);
      if (active && list.contains(active) && active.dataset.fileFocus !== undefined && active.dataset.fileFocus !== key) return;
      if (path === null) standalone.view.scrollTo(0);
      else revealHistoryFile(list, key);
    });
    return () => cancelAnimationFrame(frame);
  });

  function openTab(path: string | null) {
    onActivate?.();
    anchor = undefined;
    if (path !== null) revealHistoryFile(filesBox, historyFileKey(id, path));
    comparing = null;
    tab = path;
  }

  /** A click on a row gives it the keys, so ↑ ↓ go on from there: WebKit on macOS doesn't focus
   *  a button it clicks. */
  function rowClick(event: MouseEvent, path: string | null) {
    (event.currentTarget as HTMLElement).focus({ preventScroll: true });
    openTab(path);
  }

  function onFileKey(event: KeyboardEvent, path: string | null) {
    if (path !== null && openMenuWithKey(event)) return;
    activateFile(event, () => {
      openTab(path);
      if (plainEnter(event)) void tick().then(() => changes.scroller?.focus({ preventScroll: true }));
    }, true);
  }

  function stepFile(by: 1 | -1, wrap: boolean): boolean {
    const focused = document.activeElement;
    return fileTabs(paths, tab, (path) => {
      openTab(path);
      if (focused instanceof HTMLElement && focused.closest(".diff-list-row") && filesBox?.contains(focused)) {
        focusFileRow(filesBox, path === null ? "" : historyFileKey(id, path), focused);
      }
    })(by, wrap);
  }

  function fileFavorite(file: FileChange) {
    return revealFavorite && variant === "commit" ? historyTarget(scope.favorites, row, file) : null;
  }

  const popup = commitFilePopup(scope, () => id, file => ({
    favorites: revealFavorite ? favoriteMenu(scope, fileFavorite(file), revealFavorite) : undefined,
    summary: detail?.summary ?? row.summary,
    inHead: inHead ? inHead(id) : null,
    compare: file => {
      onActivate?.();
      comparing = { commit: id, file };
    },
    split: onSplit,
  }));
  const { openFileMenu } = popup;
  const menu = $derived(popup.menu);

  /** Compare with Working Copy: a file of this commit beside the file on disk, in place of the details. */
  let comparing = $state<{ commit: string; file: CommitFile } | null>(null);
  // Another commit shows its details again.
  $effect(() => {
    row.id;
    untrack(() => (comparing = null));
  });

  /** Filter the list, or the full-width diff when the list is hidden. */
  let filter = $state.raw<FileFilterState>({ text: "" });
  const filtering = $derived(fileFilterActive(filter));
  const matches = $derived(compileFileFilter(filter));
  const shownFiles = $derived(filtering ? files.filter(matches) : files);
  const filterDiff = $derived(filtering && inHistory && tab === null);
  const closedFolders = new SvelteSet<string>();
  const filteredFolders = new SvelteSet<string>();
  const folders = $derived(filtering ? filteredFolders : closedFolders);
  const treeRows = $derived(listView.tree ? fileTree(shownFiles, id, folders) : []);
  const paths = $derived(listView.tree ? treeRows.flatMap((entry) => entry.kind === "file" ? [entry.file.path] : []) : shownFiles.map((file) => file.path));
  const canStepFiles = $derived(listView.tree ? treeRows.some((entry) => entry.kind === "file") : shownFiles.length > 0);
  const historyRows = $derived(listView.tree ? [] : shownFiles.map((file) => ({ key: historyFileKey(id, file.path), file })));

  function toggleFolder(key: string) {
    if (!folders.delete(key)) folders.add(key);
  }

  function revealSelection() {
    if (tab === null || !shownFiles.some(file => file.path === tab)) return;
    if (listView.tree) openFileAncestors(folders, id, tab);
    if (!showDetails) return;
    const key = historyFileKey(id, tab);
    void tick().then(() => {
      if (showDetails && tab !== null && historyFileKey(id, tab) === key) revealHistoryFile(filesBox, key);
    });
  }

  $effect(() => {
    listView.tree;
    inHistory;
    untrack(revealSelection);
  });

  // With All Changes open, remember the first visible row instead of a selected path.
  let anchor: { key: string; offset: number } | undefined;

  function filterFiles(next: FileFilterState) {
    if (!inHistory && !hasFileFilter(filter) && hasFileFilter(next) && tab === null) {
      const top = standalone.view.node?.scrollTop ?? 0;
      const hit = historyFileAt(standalone.view, top);
      anchor = hit && { key: hit.key, offset: top - hit.top };
    }
    filter = next;
    filteredFolders.clear();
    if (!filtering) revealSelection();
  }

  function restorePosition() {
    if (anchor && tab === null) {
      const top = historyFileTop(standalone.view, anchor.key);
      if (top !== undefined) standalone.view.scrollTo(top + anchor.offset);
    } else revealSelection();
    anchor = undefined;
  }

  function copy(text: string, what: string) {
    navigator.clipboard.writeText(text).then(() => confirm.say(`Copied ${what}.`, "done"), () => {});
  }
  async function openSummary() {
    if (!detail || detail.id !== id) return;
    const loaded = new Map(changes.firstFiles);
    for (const { file } of diffs) loaded.set(file.path, file);
    const graph = lookup(row.id)?.graph ?? row.graph;
    try {
      await api.openCommitSummary(nav.repo, commitSummary(detail, loaded, fullDate(detail.author.time), graph, trunk));
    } catch (err) {
      confirm.say(String(err), "error");
    }
  }
  /** Who made the commit, when that isn't the author, such as GitHub for a merged pull request;
   *  or when, if the author made it again later, as in a rebase. Null when it adds nothing. */
  const committed = $derived.by(() => {
    if (!detail) return null;
    const { author, committer } = detail;
    const when = fullDate(committer.time);
    if (committer.name !== author.name || committer.email !== author.email) return { by: committer.name, when };
    return Math.abs(committer.time - author.time) > 60 ? { by: null, when } : null;
  });

  $effect(() => {
    if (detail?.id === id && tab !== null && !detail.files.some(({ path }) => path === tab)) tab = null;
  });
</script>

{#if showDetails && comparing && comparing.commit === row.id}
<div class="panel">
  {@render searchNote?.()}
  <WorkingCopyPanel {fullWidthOneSided} commit={row.id} summary={detail?.summary ?? row.summary} file={comparing.file} {color} {version} {panelActions} onClose={() => (comparing = null)} />
</div>
{:else if showDetails}
<div class="panel">
  {@render banner?.()}
  <div class="header-container">
    <div class={["head", { "history-actions": !!panelActions }]}>
      <div class="head-meta">
        <h1 class="selectable">
          <span class="head-title" data-tooltip={detail?.summary ?? row.summary}>{detail?.summary ?? row.summary}</span>
          {#if branchName}
            <span class="branches" style:color={plate(color)} style:--pill-lane={lane(color)}>
              {#if tip?.kind !== "remote"}
                <span class="branch" style:background={tint(color, "head")} data-tooltip={tip ? `Local: ${branchName}` : branchName}>
                  <LucideIcon name="git-branch" size={12} />
                  <span class="branch-name">{branchName}</span>
                </span>
              {/if}
              {#if remoteName}
                <span class="branch remote" data-tooltip={`Remote: ${remoteName}`}>
                  <LucideIcon name="cloud" size={12} />
                  <span class="branch-name">{remoteName}</span>
                </span>
              {/if}
            </span>
          {/if}
        </h1>
        <div class="byline">
          <div class="people">
            <span class="avatar" style:background={person(row.authorEmail)} aria-hidden="true">{initials(row.authorName)}</span>
            <span class="author" data-tooltip={row.authorEmail ? `${row.authorName} <${row.authorEmail}>` : row.authorName}>{row.authorName}</span>
            {#if detail}
              {const authorDate = $derived(fullDate(detail.author.time))}
              <span class="date" data-tooltip={commitTimeTooltip(detail.author.time)}>· {authorDate}</span>
            {/if}
          </div>
          {#if tags.length}
            <div class="tags">
              {#each tags as name (name)}
                <span class={["branch tag", { local: localTags.includes(name) }]} data-tooltip={localTags.includes(name) ? `${name} · Not pushed yet` : name}>
                  <LucideIcon name="tag" size={12} />
                  <span class="tag-name">{name}</span>
                </span>
              {/each}
            </div>
          {/if}
        </div>
        {#if detail && committed}
          <div class="date committer" data-tooltip="{detail.committer.name} <{detail.committer.email}> · {commitTimeTooltip(detail.committer.time)}">
            {#if committed.by}Committed by <b>{committed.by}</b> · {committed.when}{:else}Committed {committed.when}{/if}
          </div>
        {/if}
      </div>
      <div class="actions">
        <div class="commit-actions">
          <button class="button small" onclick={() => copy(row.id, shortId(row.id))} data-tooltip="Copy SHA {row.id}">
            <LucideIcon name="copy" size={16} />
            Copy SHA
          </button>
          <button class="button small" disabled={detail?.id !== id} onclick={openSummary}>
            <LucideIcon name="align-left" size={16} />
            Summary
          </button>
          {@render ciLink?.()}
        </div>
        {#if panelActions}<div class="panel-actions">{@render panelActions()}</div>{/if}
      </div>
      <div class="head-chain">
        <CommitChain {row} {childIds} {lookup} {onSelect} />
        {#if row.parents.length > 2}
          <div class="more-parents">
            More parents
            {#each row.parents.slice(2) as parent (parent)}
              {const target = $derived(lookup(parent))}
              <button class="parent mono" disabled={!target} onclick={() => onSelect(parent)} data-tooltip={target ? `${shortId(parent)} ${target.summary}` : `${parent} is not loaded`}>{shortId(parent)}</button>
            {/each}
          </div>
        {/if}
      </div>
      {#if detail?.body}
        <p class="message selectable">{detail.body}</p>
      {/if}
    </div>
  </div>
  {@render searchNote?.()}

  <div class="body">
    {#if !inHistory}{@render filesPane()}{/if}
    <CommitChanges {changes} {id} {color} bind:whole {ignoring} {find} {fullWidthOneSided}
      alignReplacements={alignReplacements && canAlignReplacements(row)}
      textFilters={variant === "commit"} {inHistory} {onUnshallow} {openFileMenu} menuPath={menu?.buttonPath ?? null}
      fileActions={revealFavorite ? diffStar : undefined}
      filter={filterDiff ? { matches, count: shownFiles.length } : undefined} />
  </div>
</div>

{/if}

{#if menu}
  <Menu x={menu.x} y={menu.y} alignRight={menu.alignRight} label={menu.label} entries={menu.entries} onClose={popup.close} />
{/if}

{#snippet diffStar(diff: FileDiff)}
  {const target = $derived(fileFavorite(diff.file))}
  {#if target}<FavoriteStar {target}/>{/if}
{/snippet}

{#snippet lineTotals()}
  {#if totals}
    <FileLineCounts add={totals.add} del={totals.del} />
  {:else}
    <span class="counting" data-tooltip="Counting the changed lines">Counting…</span>
  {/if}
{/snippet}

{#snippet filesPane(view?: HistoryFilesViewport, title?: HistoryFileTitle)}
    {const viewport = $derived(view ?? standalone.view)}
    <!-- svelte-ignore a11y_no_static_element_interactions (delegates navigation from row buttons) -->
    <div class={["files history-file-list", { "standalone-files": !view, "expanded-capsule": !view, active: !view }]} {@attach fromAction(registerHistoryFiles, () => viewport)} bind:this={filesBox}
      data-comparison-files={view ? undefined : ""} aria-label="Changed files" style:--cap-lane={view ? undefined : lane(color)}
      style:--file-deletion-width={fileDeletionWidth(files, totals?.del)}
      data-steps {@attach fromAction(tabStepper, () => ({ step: stepFile, canStep: canStepFiles, available: scope.fileSteppers }))} onkeydown={(event) => moveHistoryFileFocus(event, viewport)}>
      {#if view && detail && !detail.shallowEnd}
        <FileList variant="history" total={detail.files.length} source={files} noMatches={!shownFiles.length}
          partial={detail.counted ? undefined : "Binary counts may be incomplete."} {filter} onFilter={filterFiles}
          {color} sharedMode externalTrigger bind:trigger={filterTrigger}>
          {@render contents()}
        </FileList>
      {:else if !view}
        {#key id}
          <FileList {variant} total={detail?.files.length ?? NaN} source={files} noMatches={!!detail && !shownFiles.length}
            partial={detail?.counted ? undefined : "Binary counts may be incomplete."} {filter} onFilter={filterFiles} onFilterCleared={restorePosition} {color}>
            {#snippet header(controls)}
              <div class="file-heading">
                <button class="diff-list-row diff-list-group diff-list-row-control"
                  data-file-focus="" disabled={!detail?.files.length}
                  aria-current={tab === null ? "true" : undefined}
                  onclick={(e) => rowClick(e, null)}
                  onkeydown={(event) => onFileKey(event, null)}
                  data-tooltip="Show the changes of every file">
                  <span class="gtitle" style:color={plate(color)}>All Changes</span>
                  {#if detail && !detail.shallowEnd}
                    <span class="n">{filtering ? `${shownFiles.length} of ${detail.files.length}` : detail.files.length.toLocaleString()}</span>
                    <span class="grow"></span>
                    {@render lineTotals()}
                  {/if}
                </button>
                {@render controls()}
              </div>
            {/snippet}
            {@render contents()}
          </FileList>
        {/key}
      {:else}
        {@render contents()}
      {/if}

      {#snippet contents()}
        <div class="list" {@attach fromAction(standalone.attach, () => !view)} style:--selection-fill={tint(color, "head")}
          style:--selection-border={`color-mix(in srgb, ${lane(color)} var(--tint-head-border), transparent)`}>
          {#if !detail && error && view}<p class="error" role="alert">{error}</p>{/if}
          {#if !detail && !error}<p class="empty" role="status">Loading changed files…</p>{/if}
          {#if view && detail?.shallowEnd}
            <p class="empty">This is a shallow clone. Fetch the full history to see the changed files.</p>
            {#if onUnshallow}<button class="button small" onclick={() => onUnshallow?.()}>Fetch Full History…</button>{/if}
          {/if}
          {#if detail && !detail.shallowEnd}
            {#snippet fileRow(file: FileChange)}
              {#snippet match()}
                {#if foundFiles.includes(file.path)}
                  <span class="found" data-tooltip={find ? `Adds or removes “${find}”` : "The path matches the search"}>
                    <LucideIcon name="search" size={10} />{foundText ?? "match"}
                  </span>
                {/if}
              {/snippet}
              {const fileKey = $derived(historyFileKey(id, file.path))}
              {const open = $derived(showDetails && tab === file.path)}
              {const target = $derived(fileFavorite(file))}
              {#snippet star()}
                {#if target}
                  <FavoriteStar {target} placement="file" oncontextmenu={event => openFileMenu(event, file)}/>
                {/if}
              {/snippet}
              <FileListRow actions={target ? star : undefined} {fileKey} selected={open} target={file} change={file} counts={detail?.counted || known.has(file.path)}
                metadata={match} onclick={(e) => rowClick(e, file.path)} onkeydown={(event) => onFileKey(event, file.path)}
                oncontextmenu={(e) => openFileMenu(e, file)} />
            {/snippet}
            {#if listView.tree}
              <FileTree rows={treeRows} view={viewport} row={fileRow} onToggle={toggleFolder} enterToggles />
            {:else}
              <HistoryFileRows rows={historyRows} view={viewport}>
                {#snippet row(entry)}{@render fileRow(entry.file)}{/snippet}
              </HistoryFileRows>
            {/if}
            {#if filtering && !shownFiles.length}<p class="empty">No files match the filter.</p>{/if}
            {#if !detail.files.length}<p class="empty">No changed files.</p>{/if}
          {/if}
        </div>
      {/snippet}
    </div>
    {@render title?.(optionCount(filter))}
{/snippet}

<style>
  :global(.diff-list-file:not(:hover,:focus-within) .favorite-star.file:not(.saved)),
  .body :global(.bar:not(:hover,:focus-within) .favorite-star:not(.saved)) { opacity: 0; }
  .panel {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  /* Only the two headers use container queries. Keep diff rows outside their scope. */
  .header-container {
    flex: none;
    container: commit-panel / inline-size;
  }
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
    flex-wrap: wrap;
    justify-content: flex-end;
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
  /* Leave room for the commit chain when the run link and description are both visible. */
  @container commit-panel (width >= 1190px) {
    .head:has(:global(.ci-run-link)):has(.message) {
      grid-template-columns: fit-content(30%) minmax(0, 1fr) minmax(120px, max-content) max-content;
    }
    .head:has(:global(.ci-run-link)) .message {
      max-width: clamp(120px, 70cqw - 850px, 20cqw);
    }
  }
  @container commit-panel (900px <= width < 1190px) {
    .head:has(:global(.ci-run-link)):has(.message) {
      grid-template: "meta actions" "chain message" / minmax(0, 1fr) max-content;
    }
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
  .branches {
    display: inline-flex;
    gap: 5px;
    flex-shrink: 0;
    max-width: 45%;
  }
  .branches:has(.branch + .branch) { max-width: 55%; }
  .branches .branch {
    min-width: 32px;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pill-lane) var(--tint-head-border), transparent);
  }
  .branches :global(svg) { flex-shrink: 0; }
  .head-meta:has(.tags) .branches {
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

  .body {
    flex-grow: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .standalone-files {
    flex: 0 1 auto;
    max-height: 40%;
    margin: var(--space-1) var(--space-2);
  }
  .n {
    font-weight: 400;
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
  .grow {
    flex-grow: 1;
    min-width: 0;
  }

  @container commit-panel (width < 420px) {
    .commit-actions:has(:global(.ci-run-link)) :global(.button.small) {
      padding-inline: var(--space-1);
      gap: var(--space-1);
    }
  }
  .error {
    color: var(--red);
    margin: 12px 20px;
  }
</style>
