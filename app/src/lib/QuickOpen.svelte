<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { activateFile, moveHistoryFileFocus } from "./diffFileNavigation";
  import { compileFileOptions, hasFileFilter, optionCount, type FileFilterState } from "./fileFilter";
  import FileList from "./FileList.svelte";
  import FileListRow from "./FileListRow.svelte";
  import { fileListDefaults } from "./fileListSettings";
  import { fileListViewport } from "./fileListViewport.svelte";
  import FileTree from "./FileTree.svelte";
  import { fileTree, openFileAncestors, type FileTreeFolder } from "./fileTree";
  import HistoryFileRows from "./HistoryFileRows.svelte";
  import HistoryIcon from "./HistoryIcon.svelte";
  import { registerHistoryFiles, revealHistoryFile } from "./historyFiles";
  import { listView } from "./listView.svelte";
  import { useRepoScope } from "./repoScope";
  import { shortcut } from "./keys";
  // Quick Open (⌘P): pick any file in HEAD to open its File History, by typing a few letters of
  // its path. Files opened lately and the ones the selected commit changed come first. A ">"
  // typed first turns it into the Command Palette, as in VS Code.

  import { shortId, splitPath } from "./format";
  import { matches } from "./lfs.svelte";

  const scope = useRepoScope();
  const { api, nav } = scope;

  let {
    commit,
    initial = "",
    onClose,
    onCommands,
  }: {
    /** The commit selected in History, whose files are offered first; none for the working copy. */
    commit: { id: string; summary: string } | null;
    /** What the field starts with, from the Command Palette. */
    initial?: string;
    onClose: () => void;
    /** A ">" was typed first: the Command Palette, with what follows it. */
    onCommands: (query: string) => void;
  } = $props();

  type Item = { path: string; hits: number[]; from: "recent" | "commit" | "all" };

  let files = $state.raw<string[] | null>(null);
  let changed = $state.raw<string[]>([]);
  let error = $state<string | null>(null);
  // svelte-ignore state_referenced_locally
  let filter = $state.raw<FileFilterState>({ text: initial });
  const query = $derived(filter.text);
  let field = $state<FileList>();
  let activePath = $state<string | null>(null);
  let beforeFilter: string | null = null;
  let listEl = $state<HTMLDivElement>();
  const LIMIT = 200;

  $effect(() => {
    api.files().then(
      (f) => (files = f),
      (err) => (error = String(err)),
    );
    void field?.focus();
  });
  // Show Matching Files lasts until Quick Open closes, and so does reading the commit's files.
  const QUICK_LANE = "quick-open";
  $effect(() => () => {
    nav.quickPattern = null;
    api.stopReads([QUICK_LANE]).catch(() => {});
  });

  $effect(() => {
    const id = commit?.id;
    changed = [];
    if (!id) return;
    // Only the paths are wanted: the quick detail lists them without counting lines.
    api.commitDetail(id, true, QUICK_LANE).then(
      (d) => {
        if (commit?.id === id) changed = d.files.filter((f) => f.status !== "deleted").map((f) => f.path);
      },
      () => {},
    );
  });

  $effect(() => {
    if (query.startsWith(">")) onCommands(query.slice(1));
  });

  const source = $derived.by(() => {
    const pattern = nav.quickPattern;
    return pattern ? files?.filter(path => matches(pattern, path)) ?? [] : files ?? [];
  });
  const candidates = $derived.by(() => {
    if (!optionCount(filter)) return source;
    const match = compileFileOptions(filter);
    return source.filter(path => match({ path }));
  });
  const present = $derived(new Set(candidates));
  const recent = $derived((nav.recentFiles[nav.repo] ?? []).filter((p) => present.has(p)));
  const recentSet = $derived(new Set(recent));
  const changedSet = $derived(new Set(changed));

  /** Letters of the query in order inside the path; a run inside the file name ranks first. */
  function fuzzy(path: string, q: string): { score: number; hits: number[] } | null {
    const p = path.toLowerCase();
    const name = path.lastIndexOf("/") + 1;
    const run = (at: number) => Array.from({ length: q.length }, (_, k) => at + k);
    let at = p.indexOf(q, name);
    if (at >= 0) return { score: 3000 + (at === name ? 500 : 0) - path.length, hits: run(at) };
    at = p.indexOf(q);
    if (at >= 0) return { score: 2000 - path.length, hits: run(at) };
    // Letters spread out: inside the file name alone if they fit there, else across the path.
    return subsequence(p, q, name, 1300 - path.length) ?? subsequence(p, q, 0, 1000 - path.length);
  }

  function subsequence(p: string, q: string, start: number, base: number): { score: number; hits: number[] } | null {
    const name = p.lastIndexOf("/") + 1;
    const hits: number[] = [];
    let score = base;
    let from = start;
    for (const ch of q) {
      const i = p.indexOf(ch, from);
      if (i < 0) return null;
      const prev = hits[hits.length - 1];
      if (prev !== undefined && i === prev + 1) score += 15;
      else if (prev !== undefined) score -= Math.min(i - prev, 20);
      if (i === 0 || "/._- ".includes(p[i - 1])) score += 10;
      if (i >= name) score += 5;
      hits.push(i);
      from = i + 1;
    }
    return { score, hits };
  }

  /** What is listed, and how many files match in all. */
  const found = $derived.by<{ items: Item[]; total: number }>(() => {
    if (!files) return { items: [], total: 0 };
    const q = query.toLowerCase().replace(/\s+/g, "");
    const pattern = nav.quickPattern;
    if (pattern) {
      const ranked = candidates.flatMap((path) => {
        const m = q ? fuzzy(path, q) : { score: 0, hits: [] };
        return m ? [{ path, hits: m.hits, from: "all" as const, score: m.score }] : [];
      });
      if (q) ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
      return { items: ranked.slice(0, LIMIT), total: ranked.length };
    }
    if (!q) {
      const seen = new Set<string>();
      const take = (paths: string[], from: Item["from"]) =>
        paths.filter((p) => !seen.has(p) && seen.add(p)).map((path) => ({ path, hits: [], from }));
      const first = take(recent.slice(0, 5), "recent");
      const second = take(changed.filter((p) => present.has(p)).slice(0, 8), "commit");
      return { items: [...first, ...second, ...take(candidates.slice(0, LIMIT), "all")], total: candidates.length };
    }
    const ranked: (Item & { score: number })[] = [];
    for (const path of candidates) {
      const m = fuzzy(path, q);
      if (!m) continue;
      // Files opened lately or in the selected commit are the likelier ones.
      const bonus = recentSet.has(path) ? 40 : changedSet.has(path) ? 20 : 0;
      ranked.push({ path, hits: m.hits, from: "all", score: m.score + bonus });
    }
    ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return { items: ranked.slice(0, LIMIT), total: ranked.length };
  });
  const items = $derived(found.items);
  const total = $derived(found.total);

  const folders = new SvelteSet<string>();
  const filteredFolders = new SvelteSet<string>();
  const closed = $derived(hasFileFilter(filter) ? filteredFolders : folders);
  const keyOf = (item: Item) => item.path;
  const groups = $derived.by(() => {
    const sections = new Map<Item["from"], Item[]>();
    for (const item of items) {
      if (!sections.has(item.from)) sections.set(item.from, []);
      sections.get(item.from)!.push(item);
    }
    return [...sections].map(([from, files]) => ({
      from,
      tree: listView.tree ? fileTree(files, from, closed, keyOf, "source") : null,
      rows: listView.tree ? [] : files.map(file => ({ key: file.path, file })),
    }));
  });
  const visible = $derived(groups.flatMap(({ tree, rows }) =>
    tree ? tree.flatMap(row => row.kind === "file" ? [row.file] : []) : rows.map(row => row.file)));
  const active = $derived(visible.find(item => item.path === activePath) ?? visible[0]);
  const viewport = fileListViewport(undefined, () => groups);

  function toggle(key: string) {
    if (!closed.delete(key)) closed.add(key);
  }

  function filterFiles(next: FileFilterState) {
    if (!hasFileFilter(filter) && hasFileFilter(next)) beforeFilter = active?.path ?? null;
    activePath = hasFileFilter(next) ? null : beforeFilter;
    filteredFolders.clear();
    filter = next;
    viewport.view.scrollTo(0);
  }

  function reveal() {
    const item = active;
    if (item) revealHistoryFile(listEl, item.path);
  }

  $effect(() => {
    const item = active;
    if (item) void tick().then(() => { if (item === active) reveal(); });
  });

  // Preserve the highlighted file when the menu returns to a previously folded tree.
  $effect(() => {
    const tree = listView.tree;
    untrack(() => {
      const item = items.find(item => item.path === activePath) ?? items[0];
      if (tree && item) openFileAncestors(closed, item.from, item.path);
      void tick().then(reveal);
    });
  });

  function open(item: Item) {
    onClose();
    nav.focusFind = true;
    nav.openFile(item.path, item.from === "commit" && commit ? commit.id : null);
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = visible[visible.indexOf(active) + (event.key === "ArrowDown" ? 1 : -1)];
      if (next) activePath = next.path;
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (active) open(active);
    }
  }

  // Escape in a nonempty field is handled by FileFilter. Keep the same two
  // steps when focus has moved to a folder, a file or the view button.
  function escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented || (event.target as Element).closest('[role="menu"]')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!hasFileFilter(filter)) return onClose();
    filterFiles(query ? { ...filter, text: "" } : { text: "" });
    void field?.focus();
  }

  function pieces(text: string, hits: number[], start: number) {
    const set = new Set(hits);
    const out: { text: string; hit: boolean }[] = [];
    for (let i = 0; i < text.length; i++) {
      const hit = set.has(start + i);
      const last = out[out.length - 1];
      if (last && last.hit === hit) last.text += text[i];
      else out.push({ text: text[i], hit });
    }
    return out;
  }

  const heading: Record<Item["from"], string> = { recent: "Recently opened", commit: "", all: "All files" };
</script>

{#snippet highlight(text: string, hits: number[], start = 0, compact = false)}
  {#each pieces(text, hits, start) as piece, k (k)}
    <span class={{ hit: piece.hit }}>{compact ? piece.text.replaceAll("/", " / ") : piece.text}</span>
  {/each}
{/snippet}

{#snippet folderName(folder: FileTreeFolder<Item>)}
  {const path = $derived(folder.name.replaceAll(" / ", "/"))}
  {@render highlight(path, folder.files[0].hits, folder.path.length - path.length, true)}
{/snippet}

{#snippet leaf(item: Item)}
  {#snippet identity()}
    {const path = $derived(splitPath(item.path))}
    <HistoryIcon path={item.path} />
    <span class="path">
      <span class="name">{@render highlight(path.name, item.hits, path.dir.length)}</span>
      {#if !listView.tree && fileListDefaults.folders && path.dir}
        <span class="dir">{@render highlight(path.dir, item.hits)}</span>
      {/if}
    </span>
  {/snippet}
  <FileListRow fileKey={item.path} selected={active === item} target={item} identity={item.hits.length ? identity : undefined}
    role="option" aria-selected={active === item} aria-label={item.path}
    onmousemove={() => activePath = item.path} onclick={() => open(item)}
    onkeydown={event => activateFile(event, () => open(item), true)}>
    {#snippet metadata()}{#if active === item}<span class="enter">History ↵</span>{/if}{/snippet}
  </FileListRow>
{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="catcher" onclick={onClose}></div>
<div class="pop" role="dialog" tabindex="-1" aria-label="Open file history" onkeydown={escape}>
  <div class="standalone-files expanded-capsule active">
    <FileList bind:this={field} variant="quick" {source} noMatches={!!files && !items.length} {total} {filter} onFilter={filterFiles} onFilterCleared={reveal} onkeydown={onKey}>
      {#snippet tools()}
        {#if shortcut("quickOpen")}<span class="keys">{shortcut("quickOpen")}</span>{/if}
      {/snippet}
      <div class="list" bind:this={listEl} role="listbox" tabindex="-1" aria-label="Files" {@attach fromAction(viewport.attach, () => true)} {@attach fromAction(registerHistoryFiles, () => viewport.view)}
        onkeydown={event => moveHistoryFileFocus(event, viewport.view)}>
        {#if error}
          <p class="note error">{error}</p>
        {:else if !files}
          <p class="note">Reading the files…</p>
        {:else if !items.length}
          <p class="note">{optionCount(filter) ? "No files match the filter." : nav.quickPattern && !query ? `No committed file matches ${nav.quickPattern} yet.` : files.length ? `No file matches “${query}”.` : "This repository has no commits yet."}</p>
        {:else}
          {#each groups as { from, tree, rows } (from)}
            {#if !query.trim()}
              <div class="heading">
                {#if from === "commit" && commit}
                  In the selected commit <span class="mono">{shortId(commit.id)}</span> · {commit.summary}
                {:else if nav.quickPattern}
                  Committed files <span class="mono">{nav.quickPattern}</span> matches
                {:else}
                  {heading[from]}
                {/if}
              </div>
            {/if}
            {#if tree}
              <FileTree rows={tree} view={viewport.view} row={leaf} unit="file" folderName={query ? folderName : undefined} onToggle={toggle} enterToggles />
            {:else}
              <HistoryFileRows {rows} view={viewport.view}>
                {#snippet row(entry)}{@render leaf(entry.file)}{/snippet}
              </HistoryFileRows>
            {/if}
          {/each}
          {#if total > items.length}
            <p class="note">{(total - items.length).toLocaleString()} more {query.trim() ? "matches" : "files"}. Type more of the name to narrow it down.</p>
          {/if}
        {/if}
      </div>
    </FileList>
  </div>
</div>

<style>
  .catcher {
    position: fixed;
    inset: 0;
    z-index: 40;
    background: rgba(0, 0, 0, 0.08);
  }
  .pop {
    position: fixed;
    top: 64px;
    inset-inline: 0;
    margin-inline: auto;
    z-index: 41;
    width: min(600px, calc(100vw - 48px));
    max-height: min(520px, calc(100vh - 120px));
    display: flex;
    flex-direction: column;
    border-radius: var(--radius-xl);
    box-shadow: var(--shadow-sheet);
    color: var(--text);
    padding: var(--space-1);
  }
  /* Keep the fixed File List View menu positioned against the window. */
  .pop::before {
    content: "";
    position: absolute;
    inset: 0;
    z-index: -1;
    border-radius: inherit;
    background: var(--sheet);
    -webkit-backdrop-filter: blur(30px) saturate(1.8);
    backdrop-filter: blur(30px) saturate(1.8);
    border: 0.5px solid var(--glass-border);
  }
  .standalone-files { --cap-lane: var(--accent); }
  .keys {
    font-size: var(--text-caption);
    color: var(--text2);
    background: var(--field);
    border-radius: var(--radius-s);
    padding: 2px 7px;
    flex-shrink: 0;
  }
  .heading {
    padding: 8px 10px 4px;
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .heading .mono {
    font-family: var(--mono);
    font-weight: 400;
  }
  .path {
    display: flex;
    gap: var(--space-1);
    flex: 1;
    min-width: 0;
    white-space: nowrap;
  }
  .name, .dir { overflow: hidden; text-overflow: ellipsis; }
  .name { flex: none; max-width: 100%; }
  .dir { color: var(--text2); }
  .hit {
    font-weight: 700;
    color: var(--text);
  }
  .enter {
    font-size: var(--text-caption);
    color: var(--text2);
    flex-shrink: 0;
  }
  .note {
    margin: 0;
    padding: 10px 12px;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .error {
    color: var(--red);
  }
</style>
