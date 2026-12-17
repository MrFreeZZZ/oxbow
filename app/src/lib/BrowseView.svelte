<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  import { useRepoScope } from "./repoScope";
  import BrowseCode from "./BrowseCode.svelte";
  import BrowseCommitSearch from "./BrowseCommitSearch.svelte";
  import CollapseFilesButton from "./CollapseFilesButton.svelte";
  import FileFilter from "./FileFilter.svelte";
  import FileTreeFolderIcon from "./FileTreeFolderIcon.svelte";
  import FileTreeRow from "./FileTreeRow.svelte";
  import FindField from "./FindField.svelte";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import HistoryIcon from "./HistoryIcon.svelte";
  import PathName from "./PathName.svelte";
  import { fileListViewport } from "./fileListViewport.svelte";
  import { HISTORY_FILE_ROW, registerHistoryFiles, revealHistoryFile } from "./historyFiles";
  // Browse Files at This Commit: the repository as one commit has it, its folders on the left,
  // read one at a time, and the picked file on the right as text or a picture. A file is saved
  // elsewhere as it is there, followed back through File History from that commit, compared
  // with the file on disk, or taken onto disk as it is there.

  import { tick, untrack } from "svelte";
  import { save } from "@tauri-apps/plugin-dialog";
  import type { BrowseSearchHit, FileAt, HistoryRow, TreeItem } from "./types";
  import { shortId, splitPath } from "./format";
  import { bytes, imageType } from "./unusual";
  import { folderEntries, openMenuWithKey } from "./changesMenu";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import { BrowseMatches, browseText, foldersOf, leftOf, stepRow, treeRows, type BrowseJump, type BrowseLocation, type FileSearchCursor } from "./browseTree";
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
  let open = $state.raw(new Set<string>());
  let error = $state<string | null>(null);
  let query = $state("");
  let mode = $state<"path" | "content">("path");
  const canSearchContent = $derived(!snapshot && origin !== "stash");
  const content = $derived(canSearchContent && mode === "content");
  let contentSearch = $state<BrowseCommitSearch>();
  let filter = $state<FileFilter>();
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
  /** The row the arrows are on: a folder or the file shown. */
  let cursor = $state<string | null>(null);
  /** Compare with Working Copy, of the file shown, in place of its text. */
  let comparing = $state(false);
  let picked = $state.raw<(BrowseJump & { rev: string; path: string }) | null>(null);
  const readerText = $derived(file?.text != null && !picture && !comparing ? browseText(file.text) : null);
  const jump = $derived(picked?.rev === rev && picked.path === path ? picked : null);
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
      requestAnimationFrame(() => filter?.focus());
    } else {
      findOpen = true;
      requestAnimationFrame(() => findField?.focus());
    }
  }

  async function changeMode(value: "path" | "content") {
    mode = value;
    await tick();
    if (content) contentSearch?.focus();
    else filter?.focus();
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
      folders = new Map();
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
    const at = rev;
    if (!content) untrack(() => void readFolder(at, ""));
  });

  $effect(() => {
    rev;
    const wanted = path;
    if (wanted && !content) untrack(() => void reveal(wanted));
  });

  async function readFolder(at: string, dir: string, generation = readGeneration) {
    const current = () => rev === at && generation === readGeneration;
    if (!current() || folders.has(dir)) return;
    try {
      const items = await api.treeAt(at, dir);
      if (!current()) return;
      folders = new Map(folders).set(dir, items);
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

  /** Open the folders a file is in, and show it. */
  async function reveal(target: string) {
    const at = rev;
    const generation = readGeneration;
    const up = foldersOf(target);
    open = new Set([...open, ...up]);
    cursor = target;
    for (const dir of up) {
      if (content || path !== target) return;
      await readFolder(at, dir, generation);
    }
    requestAnimationFrame(() => {
      if (!content && rev === at && cursor === target && generation === readGeneration) revealRow(target);
    });
  }

  function revealRow(target: string) {
    if (query.trim()) revealHistoryFile(list, target);
    else list?.querySelector(`[data-path="${CSS.escape(target)}"]`)?.scrollIntoView({ block: "nearest" });
  }

  function toggle(dir: string, on = !open.has(dir)) {
    const next = new Set(open);
    if (on) next.add(dir);
    else next.delete(dir);
    open = next;
    if (on) readFolder(rev, dir);
  }

  function collapseFolders() {
    open = new Set();
    if (cursor && !query.trim()) cursor = cursor.split("/")[0];
    list?.focus({ preventScroll: true });
  }

  function pick(item: TreeItem) {
    cursor = item.path;
    if (item.kind === "folder") toggle(item.path);
    else if (item.kind !== "submodule") {
      picked = null;
      onPath(item.path);
    }
  }

  const rows = $derived(treeRows(folders, open));
  let pathsResult = $state.raw<{ rev: string; query: string; rows: { key: string }[]; next: FileSearchCursor | null } | null>(null);
  const page = $derived(pathsResult?.rev === rev && pathsResult.query === query.trim() ? pathsResult : null);
  const found = $derived(page?.rows ?? null);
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
    const text = query.trim();
    const at = rev;
    const suppressed = content;
    ++searchId;
    pathsResult = null;
    pathError = null;
    pathBusy = false;
    if (text && !suppressed) untrack(() => void filterPaths(at, text));
  });

  async function filterPaths(at: string, text: string, after: FileSearchCursor | null = null) {
    const id = ++searchId;
    pathBusy = true;
    pathError = null;
    const current = () => id === searchId && at === rev && text === query.trim() && !content;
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
      worker ??= new Worker(new URL("./fileSearch.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (event: MessageEvent<FileSearchResult>) => {
        if (!current() || event.data.id !== id) return;
        const added = event.data.hits.map((key) => ({ key }));
        pathsResult = { rev: at, query: text, rows: after ? [...(found ?? []), ...added] : added, next: event.data.next };
        pathBusy = false;
        if (!event.data.next && document.activeElement?.matches(".path-more")) list?.focus({ preventScroll: true });
      };
      worker.onerror = (event) => fail(event.message || "Couldn’t filter the files.");
      worker.postMessage({ ...(all ? { paths: all } : {}), query: text, id, after } satisfies FileSearchRequest);
    } catch (error) {
      fail(error);
    } finally {
      if (paths === listing) paths = null;
      listing = null;
      all = undefined;
    }
  }

  /** The rows the arrows go through: the files found, or the tree. */
  const order = $derived(query.trim() ? found?.map(({ key }) => key) ?? [] : rows.map((r) => r.item.path));

  function keydown(e: KeyboardEvent) {
    if (e.currentTarget === list && cursor) {
      const row = list?.querySelector<HTMLElement>(`[data-path="${CSS.escape(cursor)}"]`);
      if (row && openMenuWithKey(e, row)) return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = stepRow(order, cursor, e.key === "ArrowDown" ? 1 : -1);
      if (!next) return;
      cursor = next;
      const item = rows.find((r) => r.item.path === next)?.item;
      if (found || (item && item.kind !== "folder" && item.kind !== "submodule")) {
        picked = null;
        onPath(next);
      }
      requestAnimationFrame(() => revealRow(next));
    } else if (!query.trim() && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
      const at = rows.find((r) => r.item.path === cursor);
      if (!at) return;
      e.preventDefault();
      if (e.key === "ArrowRight") {
        if (at.item.kind === "folder") toggle(at.item.path, true);
        return;
      }
      const step = leftOf(at, open);
      if (step && "close" in step) toggle(step.close, false);
      else if (step) cursor = step.go;
    } else if (e.key === "Enter" && cursor && !e.defaultPrevented && !(e.target instanceof HTMLButtonElement)) {
      if (found) {
        if (order.includes(cursor)) {
          picked = null;
          onPath(cursor);
        }
        return;
      }
      const item = rows.find((r) => r.item.path === cursor)?.item;
      if (item) pick(item);
    }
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
    if (item.kind === "folder") entries.push(...folderEntries(scope, item.path, open.has(item.path), () => toggle(item.path)));
    else if (item.kind === "submodule") entries.push(copyPath);
    else {
      if (!snapshot) entries.push(
        { kind: "item", label: "Compare with Working Copy", icon: menuIcons.compare, run: () => compare(item.path) },
        { kind: "item", label: "File History", icon: menuIcons.history, run: () => fileHistory(item.path) },
      );
      entries.push(
        { kind: "item", label: "Local History", icon: menuIcons.localHistory, run: () => nav.openFile(item.path, NEWEST_SAVED) },
        { kind: "sep" }, copyPath,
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

{#snippet entry(item: TreeItem, depth: number, flat = false)}
  {@const folder = item.kind === "folder"}
  <button
    type="button"
    class="entry diff-list-row diff-list-file"
    class:tree-folder-label={folder}
    class:cursor={item.path === cursor}
    class:dim={item.kind === "submodule"}
    data-path={item.path}
    role="treeitem"
    aria-level={depth + 1}
    aria-expanded={folder ? open.has(item.path) : undefined}
    aria-selected={item.path === path}
    aria-current={item.path === path ? "true" : undefined}
    tabindex="-1"
    onclick={() => pick(item)}
    oncontextmenu={(e) => rowMenu(e, item)}
    title={item.kind === "submodule" ? `${item.path}: a submodule, another repository's commit` : item.path}
  >
    {#if folder}
      <FileTreeFolderIcon path={item.path} open={open.has(item.path)} />
    {:else}
      <HistoryIcon path={item.path} />
    {/if}
    <PathName path={item.path} folders={flat} nameFirst />
    {#if item.size}<span class="size">{bytes(item.size)}</span>{/if}
  </button>
{/snippet}

<div class="screen">
  <section class="side" aria-label="Files at {shortId(rev)}">
    <div class="top">
      <span class="sha mono">{shortId(rev)}</span>
      {#if label}<span class="label" title={label}>{label}</span>{/if}
      <span class="summary" title={row?.summary}>{row?.summary ?? ""}</span>
    </div>
    {#if content}
      <BrowseCommitSearch bind:this={contentSearch} {rev} picked={jump} onPick={pickHit} {modeControl} />
    {:else}
      <div class="find">
        <div class="filter"><FileFilter bind:this={filter} bind:value={query} onkeydown={keydown} color={row?.graph.color} /></div>
        {@render modeControl()}
        <CollapseFilesButton label="Collapse All Folders" disabled={!open.size} onclick={collapseFolders} />
      </div>
      <div class="file-scroll" use:fileViewport.attach>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="list file-tree history-file-list" bind:this={list} use:registerHistoryFiles={fileViewport.view} role="tree" aria-label="Folders and files" tabindex="0" onkeydown={keydown}
          style:--history-file-row-height={`${HISTORY_FILE_ROW}px`}>
          {#if query.trim()}
            {#if found?.length}
              <HistoryFileRows rows={found} view={fileViewport.view}>
                {#snippet row({ key })}
                  {@render entry({ name: splitPath(key).name, path: key, kind: "file", size: 0 }, 0, true)}
                {/snippet}
              </HistoryFileRows>
            {:else if pathBusy || !found && !pathError}
              <p class="hint" role="status">Listing the files…</p>
            {:else if !pathError}
              <p class="hint" role="status">No file of {shortId(rev)} has “{query.trim()}” in its path.</p>
            {/if}
          {:else if error}
            <p class="error" role="alert">{error}</p>
          {:else if !folders.has("")}
            <p class="hint" role="status">Reading the files…</p>
          {:else if !rows.length}
            <p class="hint">This commit has no files.</p>
          {:else}
            {#each rows as r (r.item.path)}
              <FileTreeRow depth={r.depth} folderOpen={r.item.kind === "folder" ? open.has(r.item.path) : undefined}>
                {@render entry(r.item, r.depth)}
              </FileTreeRow>
            {/each}
          {/if}
        </div>
        {#if query.trim() && pathError}
          <p class="error" role="alert">{pathError}</p>
          <button class="button small path-more" onclick={() => filterPaths(rev, query.trim(), page?.next)}>Retry</button>
        {:else if page?.next}
          <button class="button small path-more" aria-disabled={pathBusy} onclick={() => {
            if (!pathBusy && page?.next) void filterPaths(rev, query.trim(), page.next);
          }}>{pathBusy ? "Listing the files…" : "Show More"}</button>
        {/if}
      </div>
    {/if}
  </section>

  <section class="main" style:width={`${panelWidth}px`} style:max-width={panelMaxWidth}
    aria-label={comparing ? "Compare with Working Copy" : (path ?? "File")}>
    <button class="vertical-splitter" title="Drag to resize" tabindex="-1" onpointerdown={onGrip} aria-label="Resize file tree"></button>
    {#if path && comparing}
      <WorkingCopyPanel commit={rev} summary={row?.summary ?? null} file={asFile(path)} color={row?.graph.color ?? 0} {version} onClose={() => (comparing = false)} />
    {:else if path}
      {@const where = splitPath(path)}
      <div class="head">
        <span class="path" title={path}><span class="dir">{where.dir}</span><b>{where.name}</b></span>
        {#if file}<span class="muted">{bytes(file.size)}{lineCount !== null ? ` · ${lineCount.toLocaleString()} ${lineCount === 1 ? "line" : "lines"}` : ""}</span>{/if}
        <span class="spacer"></span>
        {#if !snapshot}<button class="button" onclick={() => fileHistory(path)} title="The commits that changed it, from {shortId(rev)} back">
          <LucideIcon name="history" size={13} />File History
        </button>{/if}
        <button class="button" onclick={() => saveAs(path)} title="Write it somewhere as it is in {shortId(rev)}">Save As…</button>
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
  .find {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    margin: 4px 8px 6px;
    flex-shrink: 0;
    min-width: 0;
  }
  .filter {
    flex: 1;
    min-width: 0;
  }
  .mode {
    --toolbar-control-height: 26px;
    display: block;
    max-width: 90px;
    border: 0;
    padding: 0 5px;
    font-size: var(--text-caption);
    color: var(--text);
  }
  .file-scroll {
    flex-grow: 1;
    overflow-y: auto;
  }
  .list {
    --diff-header-height: var(--history-file-row-height);
    padding: 0 var(--space-2) var(--space-2) 0;
    outline: none;
  }
  .path-more { margin: 0 8px 8px; }
  .list:focus-visible .entry.cursor {
    box-shadow: inset 0 0 0 1.5px var(--accent);
  }
  .entry.dim {
    color: var(--text2);
  }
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
