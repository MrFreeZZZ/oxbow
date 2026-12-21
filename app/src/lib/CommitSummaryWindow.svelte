<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import LucideIcon from "./LucideIcon.svelte";
  import FileLineCounts from "./FileLineCounts.svelte";
  import { onMount, tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { changeBadge } from "./changesList";
  import { activateFile, fileFocusDirection, focusHistoryFileEdge, moveHistoryFileFocus } from "./diffFileNavigation";
  import { fileFilterActive, hasFileFilter, filterFileGroups, type FileFilterState } from "./fileFilter";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import { fileListDefaults } from "./fileListSettings";
  import { fileListViewport } from "./fileListViewport.svelte";
  import FileTree from "./FileTree.svelte";
  import { fileTree, openFileAncestors } from "./fileTree";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import { historyFileAt, historyFileKey, historyFileTop, registerHistoryFiles, revealHistoryFile } from "./historyFiles";
  import { listView } from "./listView.svelte";
  import { pressed } from "./shortcuts";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { api } from "./api";
  import { shortId, fileDeletionWidth } from "./format";
  import { mac } from "./keys";
  import { summaryText, type SummaryFile } from "./commitSummary";

  const win = getCurrentWindow();
  let snapshot = $state.raw<Awaited<ReturnType<typeof api.commitSummaryState>> | null>(null);
  const summary = $derived(snapshot?.summary);
  const deletionWidth = $derived(fileDeletionWidth(summary?.groups.flatMap((group) => group.files.map((file) => file.counts)) ?? []));
  const context = $derived(snapshot?.context);
  let list = $state<FileList>();
  let filter = $state.raw<FileFilterState>({ text: "" });
  let selected = $state.raw<{ label: string; path: string }>();
  const groups = $derived(summary?.groups.map(({ name, files }) => ({ label: name, files })) ?? []);
  const total = $derived(groups.reduce((sum, group) => sum + group.files.length, 0));
  const folders = new SvelteSet<string>();
  const filteredFolders = new SvelteSet<string>();
  const closed = $derived(fileFilterActive(filter) ? filteredFolders : folders);
  const blocks = $derived(filterFileGroups(groups, filter).map(({ label, files }) => ({
    label, files,
    tree: listView.tree ? fileTree(files, label, closed) : null,
    rows: listView.tree ? [] : files.map(file => ({ key: historyFileKey(label, file.path), file })),
  })));
  let listWidth = $state(0);
  const viewport = fileListViewport(undefined, () => [blocks, closed.size, listWidth]);
  let anchor: { key: string; offset: number } | undefined;

  function toggle(key: string) {
    if (!closed.delete(key)) closed.add(key);
  }

  function filterFiles(next: FileFilterState) {
    if (hasFileFilter(next) && !hasFileFilter(filter)) {
      const hit = historyFileAt(viewport.view, content.scrollTop, true);
      anchor = hit && { key: hit.key, offset: content.scrollTop - hit.top };
    }
    filteredFolders.clear();
    filter = next;
  }

  function reveal() {
    const file = selected;
    if (!file || !blocks.some(b => b.label === file.label && b.files.some(f => f.path === file.path))) return false;
    closed.delete(file.label);
    if (listView.tree) openFileAncestors(closed, file.label, file.path);
    void tick().then(() => {
      if (file === selected) revealHistoryFile(content, historyFileKey(file.label, file.path));
    });
    return true;
  }

  $effect(() => {
    listView.tree;
    untrack(reveal);
  });

  function restore() {
    const saved = anchor;
    anchor = undefined;
    if (document.activeElement?.hasAttribute("data-file-focus") || reveal() || !saved) return;
    const top = historyFileTop(viewport.view, saved.key);
    if (top !== undefined) viewport.view.scrollTo(top + saved.offset);
  }

  let status = $state("");
  let loadError = $state("");
  let content: HTMLDivElement;

  onMount(() => {
    let request = 0;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const refresh = async () => {
      const ticket = ++request;
      try {
        const next = await api.commitSummaryState();
        if (disposed || ticket !== request) return;
        if (next.summary.id !== summary?.id || next.context.path !== context?.path) {
          content.scrollTop = 0;
          folders.clear();
          filteredFolders.clear();
          filter = { text: "" };
          selected = undefined;
          anchor = undefined;
        }
        snapshot = next;
        status = "";
        loadError = "";
      } catch (err) {
        if (!disposed && ticket === request) loadError = String(err);
      }
    };
    void win.listen("commit-summary-changed", refresh).then((stop) => {
      if (disposed) { stop(); return; }
      unlisten = stop;
      return refresh();
    }).catch((err) => { if (!disposed) loadError = String(err); });
    return () => { disposed = true; unlisten?.(); };
  });

  async function copy(kind: "summary" | "sha") {
    const selected = snapshot;
    if (!selected) return;
    let result: string;
    try {
      await navigator.clipboard.writeText(kind === "sha" ? selected.summary.id : summaryText(selected.summary, selected.context));
      result = kind === "sha" ? "Copied SHA" : "Copied Summary";
    } catch {
      result = kind === "sha" ? "Could not copy SHA." : "Could not copy summary.";
    }
    if (selected === snapshot) status = result;
  }
  async function openCommitLink() {
    try {
      await api.openSummaryCommitLink();
    } catch (err) {
      loadError = String(err);
    }
  }
</script>

<svelte:window onkeydown={(event) => {
  if (event.defaultPrevented || (event.target instanceof Element && event.target.closest('[role="menu"]'))) return;
  if (pressed("find", event)) {
    event.preventDefault();
    void list?.focus();
  } else if (event.key === "Escape") {
    event.preventDefault();
    if (hasFileFilter(filter)) return filterFiles({ text: "" });
    void win.close().catch((err) => loadError = String(err));
  }
}} />

{#snippet leaf(file: SummaryFile, label: string)}
  {const pick = $derived(() => selected = { label, path: file.path })}
  <FileListRow fileKey={historyFileKey(label, file.path)} target={file} data-path={file.path}
    selected={selected?.label === label && selected.path === file.path}
    onclick={event => { event.currentTarget.focus({ preventScroll: true }); pick(); }}
    onkeydown={event => activateFile(event, pick, true)}>
    {#snippet metadata()}
      {#if file.origin}<span class="origin ellipsis" data-tooltip={file.origin}>{file.origin}</span>{/if}
      {#if file.counts}
        <FileLineCounts add={file.counts.additions} del={file.counts.deletions} trimZero={fileListDefaults.trimZero} />
      {/if}
      {const badge = $derived(changeBadge[file.status])}
      <span class="diff-list-badge {badge.tone}" data-tooltip={badge.title}>{badge.text}</span>
    {/snippet}
  </FileListRow>
{/snippet}

<div class={["summary-window", { mac }]}>
  <header data-tauri-drag-region>
    <div class="title" data-tauri-drag-region>Commit Summary</div>
    {#if summary}
      <button class="button small sha mono" aria-label="Copy SHA" data-tooltip="Copy SHA {summary.id}" onclick={() => copy("sha")}>
        {shortId(summary.id)}
        <LucideIcon name={status === "Copied SHA" ? "check" : "copy"} size={14} />
      </button>
    {/if}
    <span class="spacer" data-tauri-drag-region></span>
    <button class="button pill" aria-label="Copy Summary" disabled={!summary} onclick={() => copy("summary")}>
      <LucideIcon name="copy" size={14} />
      <span aria-hidden="true">{status === "Copied Summary" ? "Copied" : "Copy Summary"}</span>
    </button>
  </header>
  <span class="sr-only" role="status">{status}</span>
  {#if status.startsWith("Could not")}<p class="notice" aria-hidden="true">{status}</p>{/if}
  <div role="main" class="thin-scroll selectable" bind:this={content} {@attach fromAction(viewport.attach, () => true)} {@attach fromAction(registerHistoryFiles, () => viewport.view)}>
    {#if loadError}<p class="notice" role="alert">{loadError}</p>{/if}
    {#if summary && context}
      <div class="settings-panel repository">
        <h2 class="repo-name">{context.repository}</h2>
        <p class="repo-path">{context.path}</p>
        <dl class="repo-fields">
          <div><dt>Branches</dt><dd>{context.branches}</dd></div>
          <div><dt>Commit branch</dt><dd>{summary.branch}</dd></div>
        </dl>
        <dl class="repo-remotes">
          {#each context.remotes as remote (remote.name)}
            <div>
              <dt>Remote · {remote.name}</dt>
              <dd>{remote.fetchUrl}</dd>
              {#if remote.pushUrl !== remote.fetchUrl}<dd>Push: {remote.pushUrl}</dd>{/if}
            </div>
          {:else}
            <div><dt>Remotes</dt><dd>No remotes</dd></div>
          {/each}
        </dl>
        <div class="publication">
          <span>{context.publication}</span>
          {#if context.url}
            <button class="commit-link" data-tooltip={context.url} onclick={openCommitLink}>Open commit in browser <LucideIcon name="arrow-up-right" size={14} /></button>
          {/if}
        </div>
      </div>
      <article class="settings-panel commit">
        <h1>{summary.title}</h1>
        <p class="description">{summary.description}</p>
        <div class="metadata">
          <div><span class="author-label">Author</span> {summary.author}</div>
          <span>{summary.date}</span>
        </div>
      </article>
      {#key JSON.stringify([context.path, summary.id])}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions (delegated file navigation) -->
        <div class="files expanded-capsule active" role="group" aria-label="Files" bind:clientWidth={listWidth} {@attach fromAction(registerHistoryFiles, () => viewport.view)}
          style:--file-deletion-width={deletionWidth} onkeydown={event => moveHistoryFileFocus(event, viewport.view)}>
          <FileList bind:this={list} variant="summary" {total} partial={summary.binaryIncomplete ? "Binary counts may be incomplete." : undefined}
            source={groups.flatMap(group => group.files)} noMatches={!blocks.length} {filter} onFilter={filterFiles} onFilterCleared={restore}
            onkeydown={event => {
              const by = fileFocusDirection(event);
              if (!by || !(event.target instanceof HTMLElement)) return;
              event.preventDefault();
              focusHistoryFileEdge(content, viewport.view, event.target, by);
            }}>
            {#each blocks as { label, files, tree, rows } (label)}
              <button class="diff-list-row diff-list-group group-toggle" aria-expanded={!closed.has(label)}
                data-file-focus={label} onclick={() => toggle(label)} onkeydown={event => activateFile(event, () => toggle(label), true)}>
                <LucideIcon name={closed.has(label) ? "chevron-right" : "chevron-down"} size={14} />
                {label} <span class="group-count">{files.length.toLocaleString()}</span>
              </button>
              {#if !closed.has(label)}
                {#if tree}
                  <FileTree rows={tree} view={viewport.view} onToggle={toggle} enterToggles onMenu={event => event.preventDefault()}>
                    {#snippet row(file)}{@render leaf(file, label)}{/snippet}
                  </FileTree>
                {:else}
                  <HistoryFileRows {rows} view={viewport.view}>
                    {#snippet row(entry)}{@render leaf(entry.file, label)}{/snippet}
                  </HistoryFileRows>
                {/if}
              {/if}
            {:else}
              <p class="notice" role="status">{total ? "No files match the filter." : summary.empty}</p>
            {/each}
          </FileList>
        </div>
      {/key}
    {:else if !loadError}
      <p class="notice">Loading commit summary…</p>
    {/if}
  </div>
</div>

<style>
  .summary-window { height: 100%; display: flex; flex-direction: column; overflow: hidden; background: var(--side); }
  .mac header { padding-left: 92px; }
  header { height: 56px; flex-shrink: 0; display: flex; align-items: center; gap: 10px; padding: 0 14px 0 18px; border-bottom: .5px solid var(--sep); }
  .title { font-size: var(--text-body); font-weight: 600; }
  .sha { flex-shrink: 0; }
  .metadata, .origin { color: var(--text2); font-size: var(--text-small); }
  .spacer { flex: 1; align-self: stretch; }
  .button.pill { min-width: 124px; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  [role=main] { flex: 1; min-height: 0; overflow: auto; padding: 16px 30px 20px 28px; overflow-wrap: anywhere; }
  .repository, .commit { padding: 12px; }
  .repository { margin-bottom: 18px; font-size: var(--text-small); }
  .repo-name { font-size: var(--text-title); }
  .repo-path { color: var(--text2); }
  .repo-fields { margin: var(--space-3) 0 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
  .repo-remotes { margin-bottom: 0; display: grid; gap: var(--space-3); }
  dt, .publication { color: var(--text2); }
  dt { font-weight: 600; }
  dd { margin: var(--space-1) 0 0; }
  .repo-remotes, .publication { margin-top: var(--space-3); padding-top: var(--space-3); border-top: .5px solid var(--sep); }
  .publication { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-3); }
  .commit-link { display: inline-flex; align-items: center; gap: 4px; color: var(--accent-text); }
  .commit-link:hover { text-decoration: underline; }
  h1 { margin: 0; font-size: var(--text-title); font-weight: 600; }
  p { margin: 0; }
  .description { margin-top: var(--space-2); white-space: pre-wrap; }
  .metadata { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 12px; margin-top: var(--space-3); padding-top: var(--space-3); border-top: .5px solid var(--sep); }
  .author-label { color: var(--text); font-weight: 500; margin-right: var(--space-1); }
  .files { --cap-lane: var(--accent); margin-top: 18px; }
  h2 { margin: 0 0 6px; font-size: var(--text-body); font-weight: 600; }
  .group-toggle { width: 100%; gap: var(--fl-gap); border-radius: var(--fl-radius); }
  .group-toggle:hover { background: var(--hover-wash); }
  .group-count { color: var(--text2); font-size: var(--text-caption); font-variant-numeric: tabular-nums; }
  .origin { max-width: 40%; }
  .notice { padding: var(--space-2) var(--space-4); color: var(--text2); font-size: var(--text-small); }
</style>
