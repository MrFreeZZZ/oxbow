<script module lang="ts">
  import type { ReviewFetch } from "./types";

  // IPC can arrive out of order. The time origin keeps IDs increasing across webview reloads.
  let fetchId = Math.floor(performance.timeOrigin * 1000);
  // A quick return to Files can share the most recent fetch started in this window.
  let filesFetch: { key: string; pending: Promise<ReviewFetch> } | null = null;
</script>

<script lang="ts">
  import Menu from "./Menu.svelte";
  import { diffFileMenu, openMenuWithKey } from "./changesMenu";
  import LucideIcon from "./LucideIcon.svelte";
  import { useRepoScope } from "./repoScope";
  import { cancelDiffEndAnchor, diffScroll } from "./diffScroll";
  import FileFilter from "./FileFilter.svelte";
  // The Files tab of a pull request: what it changes since it split from its base, as GitHub
  // shows it, fetched here and read like any diff. Each file has a Viewed box, kept on GitHub:
  // a viewed file folds, and GitHub unticks it once it changes again. Lines near a change take
  // comments, into the review or sent at once; GitHub's threads show under their lines. After
  // the author pushed again, the changes since the review started can be read on their own.
  // A merge request on GitLab the same, fetched from refs/merge-requests; its Viewed ticks stay
  // on this computer.
  import { untrack } from "svelte";
  import { stopped } from "./api";
  import { diffSettings, wholeByDefault } from "./prefs.svelte";
  import type { Comparison, DiffLine, DiffPage, DraftComment, FileChange, FileDiff, Hunk, ReviewTips, Spot } from "./types";
  import { shortId, splitPath, fileDeletionWidth } from "./format";
  import DiffView, { type LineNotes } from "./DiffView.svelte";
  import FileBadge from "./FileBadge.svelte";
  import Avatar from "./Avatar.svelte";
  import CommentEditor from "./CommentEditor.svelte";
  import DraftNote from "./DraftNote.svelte";
  import ReviewThread from "./ReviewThread.svelte";
  import type { ReviewSession } from "./review.svelte";
  import { addProblem, commentable, covers, liveThreads, lineKey, placeOf, pushedText, spotLabel, spotOf, type Thread, type Writing } from "./reviewDraft";
  import { hunkText, suggestedRange, suggestionBlock, type BodyPart } from "./suggestion";

  const scope = useRepoScope();
  const { api } = scope;

  let {
    session,
    me,
    color,
    refresh,
  }: {
    session: ReviewSession;
    /** The account signed in, which comments here. */
    me: string | null;
    color: number;
    refresh: number;
  } = $props();

  const pr = $derived(session.pr);

  /** Lines of diff a page brings, about what the diff shows at first. */
  const PAGE_LINES = 4000;
  /** Lanes of this view's reads: a newer read in a lane stops the older one. */
  const COUNTS = "pull-counts";
  const DIFF = "pull-diff";
  const MODE_DIFF = "pull-mode-diff";
  const FULL = "pull-full";

  type Snapshot = { request: string; id: number; tips: ReviewTips };
  let shown = $state.raw<{ snapshot: Snapshot; reviewBase: string | null; comparison: Comparison } | null>(null);
  const comparison = $derived(shown?.comparison ?? null);
  const since = $derived(shown?.reviewBase != null);
  let error = $state<string | null>(null);
  /** The fetch failed: what shows is what was fetched before. */
  let stale = $state<string | null>(null);
  let fetching = $state(false);
  let comparing = $state(false);
  const loading = $derived(fetching || comparing);
  let whole = $state(wholeByDefault());
  let diffs = $state.raw<FileDiff[]>([]);
  let next = $state<number | null>(null);
  let counts = $state.raw<FileChange[] | null>(null);
  let filter = $state("");
  let picked = $state<string | null>(null);
  let diffView = $state<DiffView>();
  let scroller = $state<HTMLDivElement>();
  let choice = $state.raw({ since: false });
  const draftCommit = $derived(session.draft?.commit ?? null);
  /** The commit the draft's comments are on, when the pull request moved on from it. */
  const reviewed = $derived(draftCommit !== pr.headSha ? draftCommit : null);
  const revisions = $derived(JSON.stringify([pr.headSha, pr.base, pr.baseSha || null]));
  const request = $derived(JSON.stringify([revisions, refresh]));
  let wantedFetch = $state(0);
  let fetched = $state.raw<Snapshot | null>(null);
  const snapshot = $derived(fetched?.request === request && fetched.id === wantedFetch ? fetched : shown?.snapshot ?? null);
  const comparisons = new Map<string, Promise<Comparison>>();
  let firstPageFailed = false;
  let prepared: { comparison: Comparison; page: DiffPage } | null = null;

  function compare(base: string, head: string, mode: "split" | "tips") {
    const key = JSON.stringify([base, head, mode]);
    const running = comparisons.get(key);
    if (running) return running;
    const pending = api.compare(base, head, mode).finally(() => comparisons.delete(key));
    comparisons.set(key, pending);
    return pending;
  }

  $effect(() => () => {
    api.stopReads([COUNTS, DIFF, MODE_DIFF, FULL]).catch(() => {});
  });

  // The component is keyed by its review session, and only these inputs require a fetch.
  $effect(() => {
    const wanted = request;
    const onto = untrack(() => pr.base);
    const editor = untrack(() => session);
    const key = JSON.stringify([editor.lab, editor.saves.target, editor.number, revisions]);
    if (filesFetch?.key !== key) {
      const fetch = editor.lab ? api.gitlabFetch : api.pullFetch;
      const pending = fetch(editor.number, onto, editor.saves.target, true, ++fetchId).finally(() => {
        if (filesFetch?.pending === pending) filesFetch = null;
      });
      filesFetch = { key, pending };
    }
    const id = fetchId;
    wantedFetch = id;
    let active = true;
    const current = () => active && request === wanted && session === editor && id === fetchId;
    fetching = true;
    error = null;
    filesFetch.pending.then(finish, (err) => {
      if (!stopped(err)) finish({ tips: null, stale: String(err) });
      else if (current()) fetching = false;
    });
    function finish(result: ReviewFetch) {
      if (!current()) return;
      const tips = result.stale ? fetched?.tips ?? result.tips : result.tips;
      stale = result.stale;
      fetching = false;
      if (tips) {
        fetched = { request: wanted, id, tips };
        editor.loadViewing().catch(() => {});
      } else error = stale;
    }
    return () => { active = false; };
  });

  // The comparison uses immutable IDs, even if another view fetches into the same refs.
  $effect(() => {
    const target = snapshot;
    const mode = choice;
    const fromReview = mode.since ? reviewed : null;
    const display = untrack(() => shown);
    comparing = false;
    if (!target || (target === display?.snapshot && fromReview === display.reviewBase && !firstPageFailed)) return;
    const { base, head } = target.tips;
    const editor = untrack(() => session);
    const switching = !!display && !!display.reviewBase !== !!fromReview;
    const wholeFile = switching ? whole : false;
    const settings = switching ? diffSettings() : null;
    let active = true;
    const current = () => active && session === editor && snapshot === target && choice === mode
      && (!mode.since || reviewed === fromReview) && (!switching || (whole === wholeFile && diffSettings() === settings));
    comparing = true;
    compare(fromReview ?? base, head, fromReview ? "tips" : "split").then(async (c) => {
      if (!current()) return;
      const previous = comparison;
      const same = previous?.from === c.from && previous.targetId === c.targetId && !firstPageFailed;
      // Keep the old mode on screen until there is a page ready for the requested mode.
      const page = switching && !same && c.files.length
        ? await api.compareDiffPage(c.from, c.targetId, 0, PAGE_LINES, wholeFile, MODE_DIFF)
        : null;
      if (!current()) return;
      if (!same) {
        prepared = page ? { comparison: c, page } : null;
        diffs = page?.diffs ?? [];
        next = page?.next ?? null;
        counts = null;
      }
      shown = { snapshot: target, reviewBase: fromReview, comparison: same ? previous : c };
      editor.shown = c.targetId;
      if (!fromReview) editor.files = c.files.length;
      error = null;
      comparing = false;
    }).catch((err) => {
      if (!current()) return;
      if (!stopped(err)) error = display ? String(err) : stale ?? String(err);
      comparing = false;
    });
    return () => { active = false; };
  });

  $effect(() => { if (!reviewed && choice.since) choice = { since: false }; });

  // The files changed since the review started, so comments stay off their new lines.
  const shownHead = $derived(shown?.snapshot.tips.head ?? null);
  let changes = $state.raw<{ from: string; head: string; paths: Set<string> } | null>(null);
  const changed = $derived(changes && changes.from === draftCommit && changes.head === shownHead ? changes.paths : null);
  const sameLines = (path: string) => draftCommit === shownHead || (changed !== null && !changed.has(path));
  $effect(() => {
    const from = draftCommit;
    const head = shownHead;
    if (!from || !head || from === head) return;
    let active = true;
    const keep = (files: { path: string }[]) => {
      if (active && draftCommit === from && shownHead === head) {
        changes = { from, head, paths: new Set(files.map((f) => f.path)) };
      }
    };
    compare(from, head, "tips").then(
      (c) => keep(c.files),
      () => keep(comparison?.files ?? []),
    );
    return () => { active = false; };
  });

  let more: Promise<void> | null = null;
  let currentDiff: (() => boolean) | null = null;
  $effect(() => { whole = wholeByDefault(); });
  $effect(() => {
    const c = comparison;
    const wholeFile = whole;
    const settings = diffSettings();
    if (!c) return;
    const page = prepared?.comparison === c ? prepared.page : null;
    prepared = null;
    diffs = page?.diffs ?? [];
    next = page?.next ?? null;
    counts = null;
    more = null;
    firstPageFailed = false;
    const still = () => currentDiff === still && comparison === c && whole === wholeFile && diffSettings() === settings;
    currentDiff = still;
    if (!page && c.files.length) api.compareDiffPage(c.from, c.targetId, 0, PAGE_LINES, wholeFile, DIFF).then(
      (page) => {
        if (!still()) return;
        diffs = page.diffs;
        next = page.next;
      },
      (err) => {
        if (!still() || stopped(err)) return;
        firstPageFailed = true;
        error = String(err);
      },
    );
    api.compareCounts(c.from, c.targetId, 0, COUNTS).then(
      (list) => still() && (counts = list),
      () => {},
    );
    return () => { currentDiff = null; };
  });

  /** The next page of diffs. */
  function loadMore(): Promise<void> {
    const c = comparison;
    const current = currentDiff;
    if (!c || next === null || !current?.()) return Promise.resolve();
    if (more) return more;
    const start = next;
    const wholeFile = whole;
    const pending = api.compareDiffPage(c.from, c.targetId, start, PAGE_LINES, wholeFile, DIFF).then(
      (page) => {
        if (!current() || next !== start) return;
        diffs = [...diffs, ...page.diffs];
        next = page.next;
      },
      (err) => {
        if (current() && !stopped(err)) error = String(err);
      },
    ).finally(() => { if (more === pending) more = null; });
    return more = pending;
  }

  /** The files with their line counts once counted, else as far as their diffs say. */
  const files = $derived.by<FileChange[]>(() => {
    if (!comparison) return [];
    if (counts) return counts;
    const loaded = new Map(diffs.map((d) => [d.file.path, d.file]));
    return comparison.files.map((f) => loaded.get(f.path) ?? f);
  });
  const shownFiles = $derived(filter.trim() ? files.filter((f) => f.path.toLowerCase().includes(filter.trim().toLowerCase())) : files);
  const viewedCount = $derived(files.filter((f) => session.viewed.has(f.path)).length);

  let menu = $state.raw<ReturnType<typeof diffFileMenu> | null>(null);
  $effect(() => { if (!scope.isActive()) menu = null; });

  function fileMenu(event: MouseEvent, path: string) {
    const opened = diffFileMenu(scope, event, path, reveal);
    const viewed = session.viewed.has(path);
    const source = comparison;
    opened.entries.push({ kind: "item", label: viewed ? "Mark as Unviewed" : "Mark as Viewed", icon: viewed ? "square-minus" : "square-check",
      run: () => { if (source === comparison && viewed === session.viewed.has(path)) setViewed(path, !viewed); } });
    menu = opened;
  }

  /** Tick or untick a file's Viewed box, here at once and then on GitHub (GitLab's stay here). */
  function setViewed(path: string, on: boolean) {
    diffView?.fold(path, on);
    session.setViewed(path, on, (err) => (error = `Couldn’t mark ${path} ${on ? "viewed" : "not viewed"}${session.lab ? "" : " on GitHub"}: ${err}`));
  }

  /** Show a file's diff, loading pages of diffs until it is there. */
  async function reveal(path: string) {
    picked = path;
    const current = currentDiff;
    while (!diffs.some((d) => d.file.path === path) && next !== null) {
      const before = next;
      await loadMore();
      if (!current?.()) return;
      if (next === before) break;
    }
    diffView?.fold(path, false);
    requestAnimationFrame(() => {
      if (!current?.()) return;
      const section = scroller?.querySelector<HTMLElement>(`section[data-path="${CSS.escape(path)}"]`);
      if (!section) return;
      cancelDiffEndAnchor(scroller);
      section.scrollIntoView({ block: "start" });
    });
  }

  // --- Comments on lines ---

  /** GitHub's threads on the latest lines, by line. */
  const threads = $derived.by(() => {
    const out = new Map<string, Thread[]>();
    for (const t of liveThreads(pr)) {
      const key = lineKey(t.path, t.side, t.line!);
      out.set(key, [...(out.get(key) ?? []), t]);
    }
    return out;
  });
  /** The draft's comments on lines shown, by line; the others go over their file's code. */
  const drafts = $derived.by(() => {
    const out = new Map<string, DraftComment[]>();
    for (const c of session.draft?.comments ?? []) {
      if (!sameLines(c.spot.path)) continue;
      const key = lineKey(c.spot.path, c.spot.side, c.spot.line);
      out.set(key, [...(out.get(key) ?? []), c]);
    }
    return out;
  });
  const moved = (path: string) => (session.draft?.comments ?? []).filter((c) => c.spot.path === path && !sameLines(path));
  /** Threads and draft comments on each file, for the list. */
  const talk = $derived.by(() => {
    const out = new Map<string, number>();
    for (const t of liveThreads(pr)) out.set(t.path, (out.get(t.path) ?? 0) + 1);
    for (const c of session.draft?.comments ?? []) out.set(c.spot.path, (out.get(c.spot.path) ?? 0) + 1);
    return out;
  });

  /** The line picked first, for Shift-click to make a range of. */
  let anchor: { path: string; hunk: Hunk; index: number } | null = null;
  const writing = $derived(session.editing?.kind === "comment" ? session.editing : null);
  const keyOf = (path: string, line: DiffLine) => {
    const at = placeOf(line);
    return at ? lineKey(path, at.side, at.line) : "";
  };

  const notes: LineNotes = {
    can: (diff, hunk, index) => !since && !!me && pr.state === "open" && commentable(hunk, index),
    start: (diff, hunk, index, range) => {
      const path = diff.file.path;
      const from = range && anchor && anchor.path === path && anchor.hunk === hunk ? anchor.index : index;
      const spot = spotOf(path, hunk, from, index, session.lab);
      if (!spot || !comparison) return;
      if (!range) anchor = { path, hunk, index };
      const body = writing?.body ?? "";
      // The diffs shown are always of `comparison`: the comment is on its head.
      session.editing = { kind: "comment", spot, commit: comparison.targetId, body };
    },
    lit: (diff, line) => {
      const at = placeOf(line);
      return !since && !!at && !!writing && writing.spot.path === diff.file.path && covers(writing.spot, at.side, at.line);
    },
    has: (diff, line) => {
      if (since) return false;
      const key = keyOf(diff.file.path, line);
      if (!key) return false;
      return threads.has(key) || drafts.has(key) || (!!writing && writing.spot.path === diff.file.path && key === lineKey(writing.spot.path, writing.spot.side, writing.spot.line));
    },
    under: lineNotes,
    top: movedNotes,
  };

  /** New lines `start` to `end` of a file as its diff here shows them, or null. */
  function newText(path: string, start: number, end: number): string[] | null {
    for (const hunk of diffs.find((d) => d.file.path === path)?.hunks ?? []) {
      const lines = hunkText(hunk, start, end);
      if (lines) return lines;
    }
    return null;
  }
  /** Suggest Change on the new lines a comment is on. */
  function suggestFor(spot: Spot): (() => string) | null {
    if (spot.side !== "RIGHT") return null;
    const start = Math.min(spot.startLine ?? spot.line, spot.line);
    const lines = newText(spot.path, start, spot.line);
    return lines ? () => suggestionBlock(lines, session.lab, spot.line - start + 1) : null;
  }
  /** The lines a suggestion of the draft goes in place of. */
  const beforeFor = (spot: Spot) => (part: Extract<BodyPart, { kind: "suggestion" }>) => {
    const range = spot.side === "RIGHT" ? suggestedRange(part, spot, session.lab) : null;
    return range ? newText(spot.path, range.start, range.end) : null;
  };

  /** Why the comment being written can't go into the review. */
  const addOff = (writing: Writing) => addProblem(session.draft, writing, pr.headSha, writing.commit !== shownHead || changed === null ? null : !changed.has(writing.spot.path));

  const statusIcon: Record<string, string> = { added: "A", deleted: "D", modified: "M", renamed: "R", copied: "C" };
</script>

{#snippet lineNotes(diff: FileDiff, line: DiffLine)}
  {@const key = keyOf(diff.file.path, line)}
  {#each threads.get(key) ?? [] as t (t.id)}
    <ReviewThread thread={t} {session} {me} />
  {/each}
  {#each drafts.get(key) ?? [] as c (c.id)}
    <DraftNote {session} id={c.id} body={c.body} time={c.time} me={me ?? ""} label={c.spot.startLine ? spotLabel(c.spot) : ""} before={beforeFor(c.spot)} suggest={suggestFor(c.spot)} />
  {/each}
  {#if writing && writing.spot.path === diff.file.path && key === lineKey(writing.spot.path, writing.spot.side, writing.spot.line)}
    <div class="write">
      <div class="write-head"><Avatar login={me ?? "?"} size={22} /><b>Comment on {spotLabel(writing.spot)}</b></div>
      <CommentEditor
        bind:value={writing.body}
        now="Comment Now"
        addOff={addOff(writing)}
        onCancel={() => (session.editing = null)}
        onNow={() => session.commentNow(writing)}
        onAdd={() => session.addComment(writing)}
        suggest={suggestFor(writing.spot)}
      />
    </div>
  {/if}
{/snippet}

{#snippet movedNotes(diff: FileDiff)}
  {@const list = since ? [] : moved(diff.file.path)}
  {#if list.length}
    <div class="moved">
      <span class="moved-head">On {shortId(draftCommit ?? "")}, the version you read: the file changed since</span>
      {#each list as c (c.id)}
        <DraftNote {session} id={c.id} body={c.body} time={c.time} me={me ?? ""} label="{c.spot.path.split('/').pop()} {spotLabel(c.spot)}" />
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet viewedBox(path: string, label: boolean)}
  {@const on = session.viewed.has(path)}
  <button
    class="viewed"
    class:labelled={label}
    role="checkbox"
    aria-checked={on}
    aria-label="Viewed"
    title={on ? "Viewed: click when it needs another look" : session.dismissed.has(path) ? "Changed since you viewed it" : `Mark viewed: it folds, and ${session.lab ? "the tick stays on this computer" : "GitHub keeps the tick"}`}
    onclick={(e) => {
      e.stopPropagation();
      setViewed(path, !on);
    }}
  >
    <span class="box" class:on><svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7" /></svg></span>
    {#if label}<span>Viewed</span>{/if}
  </button>
{/snippet}

{#snippet fileActions(diff: FileDiff)}
  {@render viewedBox(diff.file.path, true)}
{/snippet}

<div class="files-tab">
  <div class="list">
    <div class="filter"><FileFilter bind:value={filter} {color} /></div>
    {#if files.length}
      <div class="progress" title={session.lab ? "Files ticked Viewed, on this computer" : "Files ticked Viewed, here and on GitHub"}>
        <span>Viewed {viewedCount} of {files.length}</span>
        <span class="bar"><span style:width="{(viewedCount * 100) / files.length}%"></span></span>
      </div>
      {#if session.lab}<div class="kept">GitLab keeps no Viewed ticks: these stay on this computer.</div>{/if}
    {/if}
    <div class="rows" style:--file-deletion-width={fileDeletionWidth(files)}>
      {#each shownFiles as file (file.path)}
        {@const p = splitPath(file.path)}
        <div class="file" class:on={picked === file.path} class:done={session.viewed.has(file.path)}>
          {@render viewedBox(file.path, false)}
          <button class="name" onclick={() => reveal(file.path)} title={file.path}
            oncontextmenu={event => fileMenu(event, file.path)} onkeydown={openMenuWithKey}>
            <span class="letter {file.status}">{statusIcon[file.status] ?? "M"}</span>
            <span class="path"><span class="dir">{p.dir}</span>{p.name}</span>
            {#if session.dismissed.has(file.path)}<span class="changed" title="Changed since you viewed it">changed</span>{:else if reviewed && changed?.has(file.path)}<span class="changed" title="Changed since your review started">changed</span>{/if}
          </button>
          {#if talk.get(file.path)}
            <span class="talk" title="Comments on it"><LucideIcon name="message-square" size={12} />{talk.get(file.path)}</span>
          {/if}
          <span class="counts"><FileBadge {file} /></span>
        </div>
      {/each}
    </div>
  </div>
  <div class="diff diff-paint-contained" bind:this={scroller} use:diffScroll={color}>
    {#if reviewed}
      <div class="pushed">
        <LucideIcon name="arrow-up" size={14} color="var(--accent-ink)" />
        <div class="pushed-text">
          <span><b>{pushedText(pr, reviewed)}</b> Your comments stay on {shortId(reviewed)}, the version you read.</span>
          <div class="segmented" role="radiogroup" aria-label="Changes shown">
            <button role="radio" aria-checked={!since} class:on={!since} onclick={() => (choice = { since: false })}>All Changes</button>
            <button role="radio" aria-checked={since} class:on={since} onclick={() => (choice = { since: true })}>Since Your Review</button>
          </div>
        </div>
      </div>
    {/if}
    {#if stale && comparison}<p class="note">Couldn’t fetch the latest of #{pr.number}, so this is what was fetched before. {stale}</p>{/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if loading && !comparison}
      <p class="wait">Fetching #{pr.number}…</p>
    {:else if comparison && !comparison.files.length}
      <p class="wait">No changes.</p>
    {/if}
    {#if comparison}
      <DiffView
        bind:this={diffView}
        foldable
        {diffs}
        {color}
        {whole}
        {fileActions}
        commit={comparison.targetId}
        shut={(d) => session.viewed.has(d.file.path)}
        notes={me ? notes : null}
        pending={next !== null ? comparison.files.length - diffs.length : 0}
        onMore={() => void loadMore()}
        onToggleWhole={() => (whole = !whole)}
        loadFull={(d) => api.compareDiff(comparison!.from, comparison!.targetId, d.file.path, whole, true, FULL).then((all) => all[0])}
        command={(d) => `git diff ${comparison!.from.slice(0, 7)} ${comparison!.targetId.slice(0, 7)} -- ${d.file.path}`}
      />
    {/if}
  </div>
</div>

{#if menu}
  <Menu x={menu.x} y={menu.y} label={menu.label} entries={menu.entries} onClose={() => (menu = null)} />
{/if}

<style>
  .files-tab {
    flex-grow: 1;
    min-height: 0;
    display: flex;
    gap: 0;
    margin: 0 -22px -16px;
    border-top: 1px solid var(--sep);
  }
  .list {
    width: 300px;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 10px 10px 16px;
    border-right: 1px solid var(--sep);
    min-height: 0;
  }
  .filter {
    min-width: 0;
    flex-shrink: 0;
  }
  .kept {
    margin: 0 6px 4px;
    color: var(--text2);
    font-size: var(--text-caption);
  }
  .progress {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin: 6px 6px 2px;
    font-size: var(--text-caption);
    font-weight: 600;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    color: var(--text2);
  }
  .bar {
    width: 90px;
    height: 4px;
    border-radius: 2px;
    background: var(--field);
    overflow: hidden;
  }
  .bar span {
    display: block;
    height: 100%;
    background: var(--accent);
  }
  .rows {
    flex-grow: 1;
    min-height: 0;
    overflow-y: auto;
  }
  .file {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 8px 0 6px;
    border-radius: var(--radius-m);
  }
  .file:hover {
    background: var(--row-hover);
  }
  .file.on {
    background: var(--side-sel);
  }
  .file.done .path {
    color: var(--text2);
  }
  .name {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 100%;
    text-align: left;
  }
  .path {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dir {
    color: var(--text2);
  }
  .letter {
    width: 16px;
    height: 16px;
    border-radius: var(--radius-xs);
    font-size: 10px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    color: var(--orange);
    background: var(--orange-soft);
  }
  .letter.added {
    color: var(--green);
    background: var(--green-soft);
  }
  .letter.deleted {
    color: var(--red);
    background: var(--red-soft);
  }
  .changed {
    font-size: var(--text-caption);
    color: var(--orange);
    flex-shrink: 0;
  }
  .talk {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    font-size: var(--text-caption);
    color: var(--text2);
    flex-shrink: 0;
  }
  .write {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-top: 1px solid var(--sep);
  }
  .write:first-child {
    border-top: none;
  }
  .write-head {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: var(--text-small);
  }
  .moved {
    margin: 4px 0 10px;
    border: 1px dashed var(--sep);
    border-radius: var(--radius-l);
  }
  .moved-head {
    display: block;
    padding: 8px 12px 0;
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .pushed {
    display: flex;
    gap: 10px;
    margin: 0 var(--space-3) 10px;
    padding: 12px 14px;
    border-radius: var(--radius-l);
    background: var(--accent-quiet);
    font-size: var(--text-small);
    line-height: 1.4;
  }
  .pushed > :global(svg) {
    margin-top: 1px;
  }
  .pushed-text {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
  }
  .segmented button {
    height: 22px;
    padding: 0 10px;
    font-size: var(--text-small);
  }
  .counts {
    display: flex;
    gap: 4px;
    font-size: var(--text-small);
    flex-shrink: 0;
  }
  .viewed {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    font-size: var(--text-small);
    color: var(--text);
  }
  .viewed.labelled {
    padding: 0 6px;
  }
  .box {
    width: 15px;
    height: 15px;
    border-radius: var(--radius-xs);
    border: 1.3px solid var(--lead-in);
    background: var(--win);
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .box svg {
    width: 11px;
    height: 11px;
    fill: none;
    stroke: #fff;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
    visibility: hidden;
  }
  .box.on {
    background: var(--accent);
    border-color: var(--accent);
  }
  .box.on svg {
    visibility: visible;
  }
  .diff {
    flex-grow: 1;
    min-width: 0;
    overflow-y: auto;
    padding: 10px 16px 16px 14px;
  }
  .note,
  .error,
  .wait {
    margin: 0 0 10px;
    font-size: var(--text-small);
  }
  .note,
  .wait {
    color: var(--text2);
  }
  .error {
    color: var(--red);
  }
</style>
