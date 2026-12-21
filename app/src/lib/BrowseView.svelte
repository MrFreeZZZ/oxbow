<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import LucideIcon from "./LucideIcon.svelte";
  import { useRepoScope } from "./repoScope";
  import BrowseCode from "./BrowseCode.svelte";
  import BrowseCommitSearch from "./BrowseCommitSearch.svelte";
  import CollapseFilesButton from "./CollapseFilesButton.svelte";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import { fileListDefaults } from "./fileListSettings";
  import { fileFilterActive, optionCount, type FileFilterCounts, type FileFilterState } from "./fileFilter";
  import { listView } from "./listView.svelte";
  import { activateFile, fileFocusDirection, focusFileRow, moveHistoryFileFocus } from "./diffFileNavigation";
  import { pressed } from "./shortcuts";
  import FileTreeFolderIcon from "./FileTreeFolderIcon.svelte";
  import FileTreeRow from "./FileTreeRow.svelte";
  import FindField from "./FindField.svelte";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import PathName from "./PathName.svelte";
  import { fileListViewport } from "./fileListViewport.svelte";
  import { historyFileAt, historyFileTop, registerHistoryFiles, revealHistoryFile } from "./historyFiles";
  // Browse Files at This Commit: the repository as one commit has it, its folders on the left,
  // read one at a time, and the picked file on the right as text or a picture. A file is saved
  // elsewhere as it is there, followed back through File History from that commit, compared
  // with the file on disk, or taken onto disk as it is there.

  import { tick, untrack } from "svelte";
  import { save } from "@tauri-apps/plugin-dialog";
  import type { BrowseSearchHit, FileAt, HistoryRow, TreeItem } from "./types";
  import { lane, shortId, splitPath } from "./format";
  import { bytes, imageType } from "./unusual";
  import { folderEntries, openMenuWithKey } from "./changesMenu";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import { BrowseMatches, browseText, foldersOf, leftOf, matchingFolders, pathItem, stepRow, treeRows, type TreeRow, type BrowseJump, type BrowseLocation, type FileSearchCursor } from "./browseTree";
  import type { BrowseFindRequest, BrowseFindResult } from "./browseFind.worker";
  import type { FileSearchRequest, FileSearchResult } from "./fileSearch.worker";
  import { NEWEST_SAVED } from "./localHistory";
  import { takeVersionRequest, type CommitFile } from "./commitFiles";
  import WorkingCopyPanel from "./WorkingCopyPanel.svelte";

  const scope = useRepoScope();
  const { api, nav, confirm } = scope;

  let {
    rev: requestedRev,
    label = null,
    path: requestedPath = null,
    line,
    lookup,
    copy,
    onPath,
    panelWidth,
    panelMaxWidth,
    onGrip,
    version = 0,
    snapshot = false,
    origin = "commit",
  }: {
    /** The commit whose files these are. */
    rev: string;
    /** The branch or tag it was opened from. */
    label?: string | null;
    /** The file shown. */
    path?: string | null;
    line?: number;
    lookup: (id: string) => HistoryRow | undefined;
    copy: (text: string, done: string) => void;
    /** Another file was picked: Back comes back to it. */
    onPath: (path: string | null) => void;
    panelWidth: number;
    panelMaxWidth: string;
    onGrip: (event: PointerEvent) => void;
    /** Goes up on every reload, so Compare with Working Copy follows the file on disk. */
    version?: number;
    /** A recovery copy, without commit history or actions that replace working files. */
    snapshot?: boolean;
    origin?: BrowseLocation["origin"];
  } = $props();

  // Selecting a file replaces the parent's Browse location, even when its revision stays put.
  const rev = $derived(requestedRev);
  const path = $derived(requestedPath);
  const row = $derived(lookup(rev));
  /** Each folder's entries once read, by its path ("" for the top). */
  let folders = $state.raw(new Map<string, TreeItem[]>());
  // A path listing knows the whole revision. In a lazy tree only count files
  // already read, without walking closed folders just to decide on a control.
  let pathCount = $state<number>();
  const fileCount = $derived.by(() => {
    if (pathCount !== undefined) return pathCount;
    let count = 0;
    for (const entries of folders.values()) {
      for (const item of entries) {
        if (item.kind !== "folder" && ++count >= fileListDefaults.threshold) return count;
      }
    }
    return count;
  });
  let open = $state.raw(new Set<string>());
  let error = $state<string | null>(null);
  let filter = $state.raw<FileFilterState>({ text: "" });
  const query = $derived(filter.text.trim());
  const filtering = $derived(fileFilterActive(filter));
  const paged = $derived(!listView.tree || filtering);
  let counts = $state.raw<FileFilterCounts>();
  let closedMatches = $state.raw(new Set<string>());
  let anchor: { key: string; offset: number } | undefined;
  let mode = $state<"path" | "content">("path");
  const canSearchContent = $derived(!snapshot && origin !== "stash");
  const content = $derived(canSearchContent && mode === "content");
  let contentSearch = $state<BrowseCommitSearch>();
  let field = $state<FileList>();
  let fileRead = $state.raw<{ rev: string; value: FileAt } | null>(null);
  const file = $derived(fileRead?.rev === rev && fileRead.value.path === path ? fileRead.value : null);
  let fileError = $state<string | null>(null);
  let picture = $state<string | null>(null);
  let readGeneration = 0;
  let fileGeneration = 0;
  const lineCount = $derived.by(() => {
    const text = file?.text;
    if (text == null) return null;
    let count = 1;
    for (let at = text.indexOf("\n"); at !== -1 && at < text.length - 1; at = text.indexOf("\n", at + 1)) count++;
    return count;
  });
  let menu = $state<{ x: number; y: number; label: string; entries: MenuEntry[] } | null>(null);
  let list = $state<HTMLDivElement>();
  const fileViewport = fileListViewport();
  let more = $state<HTMLButtonElement>();
  fileViewport.view.onBoundary = by => { if (by > 0) more?.focus(); };
  /** Compare with Working Copy, of the file shown, in place of its text. */
  let comparing = $state(false);
  let picked = $state.raw<(BrowseJump & { rev: string; path: string }) | null>(null);
  const readerText = $derived(file?.text != null && !picture && !comparing ? browseText(file.text) : null);
  const jump = $derived(picked?.rev === rev && picked.path === path ? picked :
    line && path && path === requestedPath ? { rev, path, line, query: "", matchCase: false } : null);
  let findOpen = $state(false);
  let findField = $state<FindField>();
  let find = $state({ text: "", matchCase: false });
  let scrollToFind = $state(true);
  let position = $state.raw<{ matches: BrowseMatches; at: number } | null>(null);
  let matches = $state.raw<BrowseMatches | null>(null);
  let findPending = $state(false);
  const findDocument = $derived({ rev, path, text: readerText });
  const findQuery = $derived.by(() => {
    const doc = findDocument.text;
    return doc !== null && find.text ? { doc, query: find.text, matchCase: find.matchCase } : null;
  });
  let findWorker: { worker: Worker; document: typeof findDocument } | undefined;
  let completedFind: typeof findQuery = null;
  let findRequest = 0;
  let queuedSteps = 0;
  const atMatch = $derived(position && position.matches === matches ? position.at : 0);
  const findModel = {
    get find() { return find; },
    set find(value) {
      find = value;
      position = null;
      scrollToFind = true;
    },
    get found() { return { count: matches?.count ?? 0, at: atMatch }; },
    get pending() { return findPending; },
    findStep: stepFind,
  };

  $effect(() => () => {
    ++findRequest;
    findWorker?.worker.terminate();
  });

  $effect(() => {
    const source = findDocument;
    const request = findQuery;
    const active = scope.isActive();
    const id = ++findRequest;
    queuedSteps = 0;
    if (completedFind !== request) {
      completedFind = null;
      matches = null;
      position = null;
    }
    if (findWorker && findWorker.document !== source) {
      findWorker.worker.terminate();
      findWorker = undefined;
    }
    if (!active || !request || completedFind === request) {
      if (untrack(() => findPending)) {
        findWorker?.worker.postMessage({ id, query: "", matchCase: false } satisfies BrowseFindRequest);
      }
      findPending = false;
      return;
    }

    const { doc, query, matchCase } = request;
    findPending = true;
    const current = () => id === findRequest && findQuery === request && scope.isActive();
    const fail = () => {
      if (!current()) return;
      findWorker?.worker.terminate();
      findWorker = undefined;
      findPending = false;
      confirm.say("Couldn’t search the file.", "error");
    };
    try {
      const first = !findWorker;
      findWorker ??= { worker: new Worker(new URL("./browseFind.worker.ts", import.meta.url), { type: "module" }), document: source };
      const { worker } = findWorker;
      worker.onmessage = (event: MessageEvent<BrowseFindResult>) => {
        if (!current() || event.data.id !== id) return;
        const found = new BrowseMatches(doc, query, matchCase, event.data);
        completedFind = request;
        matches = found;
        if (found.count && queuedSteps) {
          position = { matches: found, at: ((queuedSteps % found.count) + found.count) % found.count };
        }
        findPending = false;
      };
      worker.onerror = fail;
      worker.postMessage({ id, query, matchCase, ...(first ? { text: doc } : {}) } satisfies BrowseFindRequest);
    } catch {
      fail();
    }
  });

  export function findTitle() {
    return readerText === null ? "Find File" : "Find in File";
  }

  export function canStepFind() {
    return findPending || !!matches?.count;
  }

  export function stepFind(by: 1 | -1) {
    if (findPending) {
      queuedSteps += by;
      scrollToFind = true;
      return;
    }
    if (!matches?.count) return;
    scrollToFind = true;
    const at = (atMatch + by + matches.count) % matches.count;
    position = { matches, at };
  }

  export function focusFind() {
    if (readerText === null) {
      mode = "path";
      requestAnimationFrame(() => field?.focus());
    } else {
      findOpen = true;
      requestAnimationFrame(() => findField?.focus());
    }
  }

  async function changeMode(value: "path" | "content") {
    mode = value;
    await tick();
    if (content) contentSearch?.focus();
    else field?.focusControl();
  }

  function pickHit(hit: BrowseSearchHit, query: string, matchCase: boolean) {
    comparing = false;
    // An inherited Find query still updates its count and marks after a Content jump.
    scrollToFind = false;
    picked = { rev, path: hit.path, line: hit.line, query, matchCase };
    if (path !== hit.path) onPath(hit.path);
  }

  // Another file or commit shows its text again.
  $effect(() => {
    rev;
    path;
    untrack(() => (comparing = false));
  });
  /** A file of the commit, as Take This Version and the comparison know it. */
  const asFile = (target: string): CommitFile => ({ path: target, status: "modified" });

  // Another commit starts afresh.
  $effect(() => {
    rev;
    ++readGeneration;
    untrack(() => {
      filter = { text: "" };
      anchor = undefined;
      menu = null;
      closedMatches = new Set();
      folders = new Map();
      pathCount = undefined;
      counts = undefined;
      open = new Set();
      error = null;
      find = { text: "", matchCase: false };
      findOpen = false;
      position = null;
      picked = null;
    });
    return () => { ++readGeneration; };
  });

  // The reader can change while the file tree is hidden by the content results.
  $effect(() => {
    const at = rev;
    const wanted = path;
    const generation = ++fileGeneration;
    untrack(() => void readFile(at, wanted, generation));
    return () => { ++fileGeneration; };
  });

  $effect(() => {
    rev;
    path;
    content;
    listView.tree;
    filter;
    untrack(() => {
      if (content) return;
      if (!paged) void revealTree();
      else if (path && listView.tree) {
        const closed = new Set(closedMatches);
        for (const dir of foldersOf(path)) closed.delete(dir);
        closedMatches = closed;
      }
      if (paged && page) void tick().then(restorePosition);
    });
  });

  async function readFolder(at: string, dir: string, generation = readGeneration) {
    const current = () => rev === at && generation === readGeneration;
    if (!current() || folders.has(dir)) return;
    try {
      const items = await api.treeAt(at, dir);
      if (!current()) return;
      folders = new Map(folders).set(dir, items);
      if (!dir) error = null;
    } catch (err) {
      if (!current()) return;
      if (!dir) error = String(err);
      else confirm.say(String(err), "error");
    }
  }

  async function readFile(at: string, wanted: string | null, generation: number) {
    const current = () => rev === at && path === wanted && generation === fileGeneration;
    if (picture) URL.revokeObjectURL(picture);
    picture = null;
    fileError = null;
    fileRead = null;
    position = null;
    if (!wanted) return;
    try {
      const read = await api.fileAt(at, wanted);
      if (!current()) return;
      fileRead = { rev: at, value: read };
      const type = imageType(wanted);
      if (type && (read.binary || type === "image/svg+xml")) {
        const data = await api.sourceBytes({ kind: "blob", id: read.id });
        if (current()) picture = URL.createObjectURL(new Blob([data as BlobPart], { type }));
      }
    } catch (err) {
      if (current()) {
        fileRead = null;
        fileError = String(err);
      }
    }
  }

  $effect(() => () => {
    if (picture) URL.revokeObjectURL(picture);
  });

  async function revealTree() {
    const at = rev;
    const generation = readGeneration;
    const target = path;
    const current = () => !content && !paged && rev === at && path === target && generation === readGeneration;
    const up = target ? foldersOf(target) : [];
    open = new Set([...open, ...up]);
    for (const dir of ["", ...up]) {
      if (!current()) return;
      await readFolder(at, dir, generation);
    }
    await tick();
    if (current()) restorePosition();
  }

  function restorePosition() {
    if (content || list?.contains(document.activeElement)) return;
    if (path) revealHistoryFile(list, path);
    else if (!filtering && anchor) {
      const top = historyFileTop(fileViewport.view, anchor.key);
      if (top !== undefined) fileViewport.view.scrollTo(top + anchor.offset);
    }
  }

  function filterFiles(next: FileFilterState) {
    if (!filtering && fileFilterActive(next)) {
      const top = fileViewport.view.node?.scrollTop ?? 0;
      const hit = historyFileAt(fileViewport.view, top, true);
      anchor = hit && { key: hit.key, offset: top - hit.top };
    }
    filter = next;
    closedMatches = new Set();
    if (filtering) fileViewport.view.scrollTo(0);
  }

  function toggle(dir: string) {
    const next = new Set(filtering ? closedMatches : open);
    if (!next.delete(dir)) next.add(dir);
    if (filtering) closedMatches = next;
    else {
      open = next;
      if (open.has(dir)) void readFolder(rev, dir);
    }
  }

  function collapseFolders() {
    if (filtering) closedMatches = new Set(matchesTree.keys());
    else open = new Set();
    const parent = path?.split("/")[0];
    focusAfterLayout(entries => entries.find(entry => entry.key === parent) ?? entries[0]);
  }

  // The old control disappears or becomes disabled. Wait for the viewport to settle
  // before moving focus to a newly mounted row, unless the user has moved on.
  function focusAfterLayout(target: (entries: typeof rows) => typeof rows[number] | undefined) {
    const root = list;
    if (!root) return;
    root.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      if (root !== list || document.activeElement !== root) return;
      const next = target(rows);
      if (next) focusFileRow(root, next.key, root);
    });
  }

  function pick(item: TreeItem) {
    if (item.kind === "folder") toggle(item.path);
    else if (item.kind !== "submodule") {
      picked = null;
      onPath(item.path);
    }
  }

  let pathsResult = $state.raw<{ rev: string; filter: FileFilterState; hits: string[]; next: FileSearchCursor | null } | null>(null);
  const page = $derived(pathsResult?.rev === rev && pathsResult.filter === filter ? pathsResult : null);
  const matchesTree = $derived(matchingFolders(page?.hits ?? []));
  const expanded = $derived(filtering ? new Set([...matchesTree.keys()].filter(dir => dir && !closedMatches.has(dir))) : open);
  const rows = $derived.by(() => {
    if (!listView.tree) return (page?.hits ?? []).map(key => ({ key, item: pathItem(key), depth: 0 }));
    return treeRows(filtering ? matchesTree : folders, expanded).map(row => ({ ...row, key: row.item.path }));
  });
  let pathError = $state<string | null>(null);
  let pathBusy = $state(false);
  let worker: Worker | null = null;
  let paths: Promise<string[]> | null = null;
  let searchId = 0;

  $effect(() => {
    rev;
    return () => {
      ++searchId;
      worker?.terminate();
      worker = null;
      paths = null;
    };
  });
  $effect(() => {
    const state = filter;
    const at = rev;
    const suppressed = content || !paged;
    ++searchId;
    pathsResult = null;
    pathError = null;
    pathBusy = false;
    if (!suppressed) untrack(() => void filterPaths(at, state));
  });

  async function filterPaths(at: string, state: FileFilterState, after: FileSearchCursor | null = null) {
    const id = ++searchId;
    pathBusy = true;
    pathError = null;
    const current = () => id === searchId && at === rev && state === filter && !content;
    const fail = (err: unknown) => {
      if (!current()) return;
      pathBusy = false;
      pathError = String(err);
      worker?.terminate();
      worker = null;
      paths = null;
    };
    let listing: Promise<string[]> | null = null;
    let all: string[] | undefined;
    try {
      if (!worker) {
        listing = paths ??= api.filesAt(at);
        all = await listing;
      }
      if (!current()) return;
      if (all) pathCount = all.length;
      worker ??= new Worker(new URL("./fileSearch.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (event: MessageEvent<FileSearchResult>) => {
        if (!current() || event.data.id !== id) return;
        const { hits, next } = event.data;
        if (event.data.counts) counts = event.data.counts;
        pathBusy = false;
        if (!paged) return;
        const focused = more && document.activeElement === more;
        pathsResult = { rev: at, filter: state, hits: after ? [...(page?.hits ?? []), ...hits] : hits, next };
        if (!after) void tick().then(restorePosition);
        else if (focused) {
          const added = new Set(hits);
          focusAfterLayout(entries => current() ? entries.find(entry => added.has(entry.key)) : undefined);
        }
      };
      worker.onerror = (event) => fail(event.message || "Couldn’t filter the files.");
      const reveal = path ?? anchor?.key;
      worker.postMessage({ ...(all ? { paths: all } : {}), filter: state, needCounts: !counts, id, after, reveal } satisfies FileSearchRequest);
    } catch (error) {
      fail(error);
    } finally {
      if (paths === listing) paths = null;
      listing = null;
      all = undefined;
    }
  }

  function filterKey(event: KeyboardEvent) {
    const by = fileFocusDirection(event);
    if (!by || !list || !(event.target instanceof HTMLElement)) return;
    event.preventDefault();
    const next = stepRow(rows.map(row => row.key), path, by);
    if (next) focusFileRow(list, next, event.target);
  }

  function rowKey(event: KeyboardEvent, entry: TreeRow) {
    if (openMenuWithKey(event)) return;
    if (listView.tree && (event.key === "ArrowLeft" || event.key === "ArrowRight")
      && !fileFocusDirection(event) && !pressed("openFileDiff", event)) {
      event.preventDefault();
      const item = entry.item;
      if (event.key === "ArrowRight") {
        if (item.kind !== "folder") return;
        if (!expanded.has(item.path)) toggle(item.path);
        else if (list) {
          const index = rows.findIndex(row => row.key === item.path);
          const child = rows[index + 1];
          if (child?.depth > entry.depth) focusFileRow(list, child.key, event.currentTarget as HTMLElement);
        }
      } else {
        const step = leftOf(entry, expanded);
        if (step && "close" in step) toggle(step.close);
        else if (step && list) focusFileRow(list, step.go, event.currentTarget as HTMLElement);
      }
    } else activateFile(event, () => pick(entry.item), true);
  }

  async function saveAs(target: string) {
    // Keep the tab's bound command and revision even if the user switches while choosing a path.
    const { saveFileAt } = api;
    const at = rev;
    const name = splitPath(target).name;
    try {
      const to = await save({ title: `Save ${name} as it is in ${shortId(at)}`, defaultPath: name });
      if (!to) return;
      await saveFileAt(at, target, to);
      confirm.say(`Saved ${name} of ${shortId(at)}.`, "done");
    } catch (err) {
      confirm.say(String(err), "error");
    }
  }

  function compare(target: string) {
    if (target !== path) onPath(target);
    // After the effect that closes it for another file.
    requestAnimationFrame(() => (comparing = true));
  }

  const fileHistory = (target: string) => nav.openFile(target, rev, { base: rev, at: rev });

  function rowMenu(e: MouseEvent, item: TreeItem) {
    e.preventDefault();
    const entries: MenuEntry[] = [{ kind: "header", label: item.path }];
    const copyPath: MenuEntry = { kind: "item", label: "Copy Path", icon: menuIcons.copy, run: () => copy(item.path, `Copied ${item.path}.`) };
    if (item.kind === "folder") entries.push(...folderEntries(scope, item.path, expanded.has(item.path), () => toggle(item.path)));
    else if (item.kind === "submodule") entries.push(copyPath);
    else {
      if (!snapshot) entries.push(
        { kind: "item", label: "Compare with Working Copy", icon: menuIcons.compare, run: () => compare(item.path) },
        { kind: "item", label: "File History", icon: menuIcons.history, run: () => fileHistory(item.path) },
        { kind: "item", label: "Local History", icon: menuIcons.localHistory, run: () => nav.openFile(item.path, NEWEST_SAVED) },
        { kind: "sep" },
      );
      entries.push(
        copyPath,
        { kind: "item", label: "Save As…", icon: menuIcons.patch, run: () => saveAs(item.path) },
      );
      if (!snapshot) entries.push(
        { kind: "sep" },
        { kind: "item", label: "Take This Version…", icon: menuIcons.undo, run: () => confirm.runner?.(takeVersionRequest(asFile(item.path), rev, row?.summary ?? null)) },
      );
    }
    menu = { x: e.clientX, y: e.clientY, label: `Menu of ${item.name}`, entries };
  }

</script>

{#snippet modeControl()}
  {#if canSearchContent}
    <select class="mode toolbar-control toolbar-picker" aria-label="Search mode" value={mode}
      onchange={(event) => changeMode(event.currentTarget.value === "content" ? "content" : "path")}>
      <option value="path">Files</option>
      <option value="content">Content</option>
    </select>
  {/if}
{/snippet}

{#snippet entry(r: TreeRow)}
  {const item = $derived(r.item)}
  {const folder = $derived(item.kind === "folder")}
  {const submodule = $derived(item.kind === "submodule")}
  {#snippet folderName()}
    <FileTreeFolderIcon path={item.path} open={expanded.has(item.path)} />
    <PathName path={item.path} folders={false} />
  {/snippet}
  <FileListRow fileKey={item.path} target={item} selected={item.path === path}
    identity={folder ? folderName : undefined} data-path={item.path}
    role={listView.tree ? "treeitem" : undefined} aria-level={listView.tree ? r.depth + 1 : undefined}
    aria-expanded={folder ? expanded.has(item.path) : undefined}
    aria-selected={listView.tree ? item.path === path : undefined}
    aria-disabled={submodule || undefined}
    onclick={event => { event.currentTarget.focus({ preventScroll: true }); pick(item); }}
    onkeydown={event => rowKey(event, r)} oncontextmenu={event => rowMenu(event, item)}
    data-tooltip={submodule ? `${item.path}: a submodule, another repository's commit` : item.path}>
    {#snippet metadata()}
      {#if item.size}<span class="size">{bytes(item.size)}</span>{/if}
    {/snippet}
  </FileListRow>
{/snippet}

<div class="screen">
  <section class="side" aria-label="Files at {shortId(rev)}">
    <div class="top">
      <span class="sha mono">{shortId(rev)}</span>
      {#if label}<span class="label" data-tooltip={label}>{label}</span>{/if}
      <span class="summary" data-tooltip={row?.summary}>{row?.summary ?? ""}</span>
    </div>
    {#key rev}
      {#if content}
        <BrowseCommitSearch bind:this={contentSearch} {rev} color={row?.graph.color} picked={jump} onPick={pickHit} {modeControl} />
      {:else}
        <div class="standalone-files expanded-capsule active" style:--cap-lane={lane(row?.graph.color ?? 0)}>
          <FileList bind:this={field} variant={snapshot ? "saved" : "browse"} total={fileCount} {filter}
            source={counts ?? []} noMatches={paged && page?.hits.length === 0}
            partial={counts ? undefined : pathError ? "Couldn’t load file types." : "Reading file types…"}
            onOpenFilters={() => { if (!counts && !pathBusy) void filterPaths(rev, filter); }}
            onFilter={filterFiles} onFilterCleared={restorePosition} onkeydown={filterKey} color={row?.graph.color}>
            {#snippet header(controls)}
              <div class="file-heading">
                <div class="diff-list-row diff-list-group">
                  {@render modeControl()}
                  {#if !canSearchContent}<span class="gtitle">Files</span>{/if}
                </div>
                {#if listView.tree}
                  <CollapseFilesButton label="Collapse All Folders" disabled={!expanded.size} onclick={collapseFolders} />
                {/if}
                {@render controls()}
              </div>
            {/snippet}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex a11y_no_noninteractive_element_interactions -->
            <div class={["list", { "file-tree": listView.tree }]} bind:this={list} {@attach fromAction(fileViewport.attach, () => true)}
              {@attach fromAction(registerHistoryFiles, () => fileViewport.view)} role={listView.tree ? "tree" : "group"}
              aria-label="Folders and files" tabindex="-1" onkeydown={event => moveHistoryFileFocus(event, fileViewport.view)}>
              {#if rows.length}
                <HistoryFileRows {rows} view={fileViewport.view}>
                  {#snippet row(r)}
                    {#if listView.tree}
                      <FileTreeRow depth={r.depth} fileKey={r.key} folderOpen={r.item.kind === "folder" ? expanded.has(r.key) : undefined}>
                        {@render entry(r)}
                      </FileTreeRow>
                    {:else}
                      {@render entry(r)}
                    {/if}
                  {/snippet}
                </HistoryFileRows>
              {:else if !paged && error}
                <p class="error" role="alert">{error}</p>
                <button class="button small" onclick={() => revealTree()}>Retry</button>
              {:else if paged && !page && !pathError}
                <p class="hint" role="status">Listing the files…</p>
              {:else if !paged && !folders.has("")}
                <p class="hint" role="status">Reading the files…</p>
              {:else if !paged || !pathError}
                <p class="hint" role="status">{optionCount(filter) ? "No files match the filter." : query ? `No file of ${shortId(rev)} has “${query}” in its path.` : "This commit has no files."}</p>
              {/if}
              {#if paged && (pathError || page?.next)}
                {#if pathError}<p class="error" role="alert">{pathError}</p>{/if}
                <button class="button small path-more" bind:this={more} aria-disabled={pathBusy} onclick={() => {
                  if (!pathBusy) void filterPaths(rev, filter, page?.next);
                }}>{pathBusy ? "Listing the files…" : pathError ? "Retry" : "Show More"}</button>
              {/if}
            </div>
          </FileList>
        </div>
      {/if}
    {/key}
  </section>

  <section class="main" style:width={`${panelWidth}px`} style:max-width={panelMaxWidth}
    aria-label={comparing ? "Compare with Working Copy" : (path ?? "File")}>
    <button class="vertical-splitter" data-tooltip="Drag to resize" tabindex="-1" onpointerdown={onGrip} aria-label="Resize file tree"></button>
    {#if path && comparing}
      <WorkingCopyPanel commit={rev} summary={row?.summary ?? null} file={asFile(path)} color={row?.graph.color ?? 0} {version} onClose={() => (comparing = false)} />
    {:else if path}
      {const where = $derived(splitPath(path))}
      <div class="head">
        <span class="path" data-tooltip={path}><span class="dir">{where.dir}</span><b>{where.name}</b></span>
        {#if file}<span class="muted">{bytes(file.size)}{lineCount !== null ? ` · ${lineCount.toLocaleString()} ${lineCount === 1 ? "line" : "lines"}` : ""}</span>{/if}
        <span class="spacer"></span>
        {#if !snapshot}<button class="button" onclick={() => fileHistory(path)} data-tooltip="The commits that changed it, from {shortId(rev)} back">
          <LucideIcon name="history" size={13} />File History
        </button>{/if}
        <button class="button" onclick={() => saveAs(path)} data-tooltip="Write it somewhere as it is in {shortId(rev)}">Save As…</button>
      </div>
      {#if fileError}
        <p class="error" role="alert">{fileError}</p>
      {:else if !file}
        <p class="hint pad">Reading {where.name}…</p>
      {:else}
        {#if file.lfs}<p class="note">Kept in Git LFS: this is its pointer. The file itself comes with Git LFS’s download.</p>{/if}
        {#if picture}
          <div class="picture"><img src={picture} alt={where.name} /></div>
        {:else if file.text == null}
          <div class="card">
            <b>{file.binary ? "A binary file" : "Too big to show here"}</b>
            <span>{bytes(file.size)}. Save As writes it where another app can open it.</span>
            <button class="button" onclick={() => saveAs(path)}>Save As…</button>
          </div>
        {/if}
      {/if}
      {#if readerText !== null}
        {#if findOpen}
          <div class="reader-find"><FindField bind:this={findField} model={findModel} /></div>
        {/if}
        <BrowseCode {path} text={readerText} {matches} at={atMatch} {jump} scrollToFind={!jump || scrollToFind} />
      {/if}
    {:else}
      <p class="hint pad">Pick a file on the left to read it as it is in {shortId(rev)}.</p>
    {/if}
  </section>
</div>

{#if menu}
  <Menu x={menu.x} y={menu.y} label={menu.label} entries={menu.entries} onClose={() => (menu = null)} />
{/if}

<style>
  .screen {
    flex-grow: 1;
    display: flex;
    min-width: 0;
    min-height: 0;
    border-top: 1px solid var(--sep);
  }
  .side {
    flex-grow: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--surface-graph);
  }
  .top {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 14px 6px;
    font-size: var(--text-small);
    min-width: 0;
  }
  .sha {
    flex-shrink: 0;
    font-weight: 600;
  }
  .label {
    flex: 0 0 auto;
    max-width: 60%;
    padding: 1px 7px;
    border-radius: var(--radius-pill);
    background: var(--field);
    font-size: var(--text-caption);
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .summary {
    min-width: 0;
    color: var(--text2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .standalone-files { margin: 0 var(--space-1) var(--space-1); }
  .mode {
    --toolbar-control-height: var(--history-file-row-height, 26px);
    display: block;
    max-width: 90px;
    border: 0;
    padding: 0 5px;
    font-size: var(--text-caption);
    color: var(--text);
  }
  .path-more { margin: 0 8px 8px; }
  .list :global([aria-disabled="true"]) { color: var(--text2); }
  .dir,
  .size,
  .muted {
    color: var(--text2);
  }
  .size {
    font-size: var(--text-caption);
    font-weight: 400;
    flex-shrink: 0;
  }
  .main {
    position: relative;
    flex-shrink: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-left: 1px solid var(--sep);
    container-type: inline-size;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: var(--space-3) var(--space-4);
    border-bottom: 1px solid var(--sep);
    flex-shrink: 0;
    min-width: 0;
  }
  .reader-find {
    display: flex;
    justify-content: flex-end;
    padding: 6px var(--space-4);
    border-bottom: 1px solid var(--sep);
    flex-shrink: 0;
  }
  @container (max-width: 420px) {
    .head { gap: var(--space-2); padding-inline: var(--space-2); }
    .muted { display: none; }
    .reader-find { padding-inline: var(--space-2); }
  }
  .path {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .muted {
    font-size: var(--text-small);
    white-space: nowrap;
  }
  .spacer {
    flex-grow: 1;
  }
  .picture {
    flex-grow: 1;
    overflow: auto;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: repeating-conic-gradient(var(--field) 0 25%, transparent 0 50%) 0 0 / 16px 16px;
  }
  .picture img {
    max-width: 100%;
    max-height: 100%;
  }
  .card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    margin: 24px;
    padding: 16px;
    border-radius: var(--radius-l);
    background: var(--field);
    font-size: var(--text-small);
  }
  .note {
    margin: 10px 16px 0;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .hint {
    margin: 12px 8px;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .hint.pad {
    margin: 20px;
  }
  .error {
    margin: 20px;
    color: var(--red);
  }
</style>
