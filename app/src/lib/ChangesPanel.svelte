<script lang="ts" module>
  /** Untracked files start folded away, apart from the edits, and stay open once opened until
   *  the app quits; every window and repository shares that. */
  const view = $state({ untracked: false, untrackedTouched: false });
</script>

<script lang="ts">
  import { useRepoScope } from "./repoScope";
  import FileFilter from "./FileFilter.svelte";
  import { tick, untrack, type Snippet } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { pressed } from "./shortcuts";
  import { stopped } from "./api";
  import { diffSettings, filePaneMode, wholeByDefault } from "./prefs.svelte";
  import { type Part, type Request } from "./confirm.svelte";
  import type { Action, ChangelistEdit, FileChange, FileDiff, FilePart, Hunk, HistoryRow, Moving, Side, WorkingTree } from "./types";
  import { lane, plate, splitPath, tint, fileDeletionWidth } from "./format";
  import { keyFocus as focusByKey, tabStepper } from "./tabs";
  import ChangesDiff from "./ChangesDiff.svelte";
  import CommitChain from "./CommitChain.svelte";
  import FilePaneButtons from "./FilePaneButtons.svelte";
  import { diffScroll, diffTopBehavior } from "./diffScroll";
  import DiffSectionHeading from "./DiffSectionHeading.svelte";
  import {
    needsScrollToSection,
    commitReviewSection,
    commitReviewFolds,
    type DiffSectionKey,
  } from "./diffFoldState";
  import DiffTools from "./DiffTools.svelte";
  import FoldAll from "./FoldAll.svelte";
  import DiffView, { type LinePicker } from "./DiffView.svelte";
  import ChangesAmendFiles from "./ChangesAmendFiles.svelte";
  import ChangesGroupHeading from "./ChangesGroupHeading.svelte";
  import CommitForm from "./CommitForm.svelte";
  import Menu, { menuIcons, type MenuEntry, type SubEntry } from "./Menu.svelte";
  import { fileMenu as fileMenuInRepo, fileMenuAnchor, filesMenu as filesMenuInRepo, openMenuWithKey, type FileMenuActions } from "./changesMenu";
  import ChangesFileRow from "./ChangesFileRow.svelte";
  import ChangesCheckbox from "./ChangesCheckbox.svelte";
  import FileLineCounts from "./FileLineCounts.svelte";
  import ChangesFileList from "./ChangesFileList.svelte";
  import FileListMode from "./FileListMode.svelte";
  import { fileTree, type FileTreeFolder } from "./fileTree";
  import { changeBadge as badge, keysTo } from "./changesList";
  import { discardRequest, stageRequest, stashFilesRequest, unstageRequest } from "./changes";
  import { discardPartRequest, groupFiles, hunkLists, idOf, keyOf, listName, nameRequest, originalHunk, runList, runsOfLines, shareOf, stagePartRequest, type ListKey } from "./changelists";
  import type { Changelist } from "./types";
  import { countedFile, keepShown, lineCounts, nextAfter, pickRange, sameShown, stepShown, worktreeCountParts, type Shown, type WorktreeCounts } from "./changesView";
  import { draftFor, saveDraft } from "./commitDrafts.svelte";
  import { ChangesReads } from "./changesReads.svelte";
  import type { HistoryFileSelection } from "./backStack";
  import { historyFileKey, registerHistoryFiles, revealHistoryFile, type HistoryFilesViewport } from "./historyFiles";
  import { filesWidth, listView, resizeFiles } from "./listView.svelte";

  const scope = useRepoScope();
  const fileHelpId = $props.id();
  const { api, confirm } = scope;
  const fileMenu = fileMenuInRepo.bind(null, scope);
  const filesMenu = filesMenuInRepo.bind(null, scope);

  let {
    repo,
    row,
    operationInProgress = false,
    branch,
    head,
    lookup,
    onSelect,
    locked = null,
    version,
    changes,
    snapshot,
    showSummary = true,
    onCounts,
    searchNote,
    panelActions,
    onChanged,
    onResolve,
    inHistory = false,
    historyOpen = false,
    showListMode = true,
    filesInHistory = $bindable(),
    restoreFile = null,
    onFileSelection,
    showDetails = true,
    onActivate,
  }: {
    inHistory?: boolean;
    historyOpen?: boolean;
    showListMode?: boolean;
    filesInHistory?: Snippet<[HistoryFilesViewport]>;
    restoreFile?: { id: string; selection: HistoryFileSelection | null } | null;
    onFileSelection?: (selection: HistoryFileSelection) => void;
    showDetails?: boolean;
    onActivate?: () => void;
    /** Path of the repository, whose commit message draft the panel shows. */
    repo: string;
    row: HistoryRow | null;
    operationInProgress?: boolean;
    branch: string | null;
    /** The checked-out commit, for Amend. */
    head: HistoryRow | null;
    lookup: (id: string) => HistoryRow | undefined;
    onSelect: (id: string) => void;
    /** The protected branch whose last commit is already pushed: Amend stays off. */
    locked?: string | null;
    /** Goes up whenever the history is reloaded; the panel reloads with it. */
    version: number;
    /** The files the reload read, and which reading that was: the panel shows those, so git
     *  lists them once per reload. Null when git could not list them; the panel then asks itself
     *  to show why. */
    changes: WorkingTree | null;
    snapshot: number;
    /** The History status line usually carries the counts. */
    showSummary?: boolean;
    onCounts?: (reading: number, counts: WorktreeCounts) => void;
    searchNote?: Snippet;
    panelActions?: Snippet;
    /** Called after an action changed the repository; index actions need the updated snapshot. */
    onChanged: (afterPaging?: boolean) => void | Promise<void>;
    /** Opens the Conflicts screen. */
    onResolve?: () => void;
  } = $props();
  const color = $derived(row?.graph.color ?? head?.graph.color ?? 0);

  // What the panel reads from git: changesReads.svelte.ts.
  const reads = new ChangesReads(
    api,
    (next) => {
      // A file staged or unstaged whole is shown where it went; a selection keeps the files still there.
      const first = shown === null;
      const opened = inItsList(keepShown(shown, next));
      if (!overview) shown = opened;
      // The initial diff must have a visible row, unless the user folded this group.
      if (first && opened?.kind === "file" && opened.side === "unstaged" && !opened.list &&
          next.unstaged.some((f) => f.path === opened.path && f.status === "untracked") && !view.untrackedTouched) {
        view.untracked = true;
      }
      // Ticks go with the files that left their list.
      pruneTicks();
    },
    // Picked lines belong to the hunks they were picked in.
    () => (sel = null),
  );
  const paneMode = $derived.by(filePaneMode);
  let formOpen = $state(false);
  let emptyCommit = $state(false);
  $effect(() => {
    if (showDetails) return;
    formOpen = false;
    emptyCommit = false;
  });
  let overview = $state(false);
  let sectionReview = $state(false);
  const allDiffs = $derived(showDetails && (paneMode === "diff" || paneMode === "both" && (overview || inHistory && formOpen && !emptyCommit && sectionReview)));
  const mainDiff = $derived(showDetails && paneMode === "both" && !allDiffs);
  $effect(() => { if (!formOpen) sectionReview = false; });
  $effect(() => {
    if (!inHistory) return;
    filesInHistory = filesPane;
    return () => { filesInHistory = undefined; };
  });

  const sectionReads = {
    Conflicted: reads.section("conflicted"),
    Unstaged: reads.section("unstaged"),
    Untracked: reads.section("untracked"),
    Staged: reads.section("staged"),
  };
  const tree = $derived(reads.tree);
  const lists = $derived(reads.lists);
  /** The unstaged files sorted into Unstaged, Untracked and the changelists. */
  const grouped = $derived(groupFiles(tree?.unstaged ?? [], lists));
  /** What the diff column shows: a file on one side, or every file of a side. */
  let shown = $state<Shown | null>(null);
  const diffs = $derived(reads.diffs);
  const diffsOf = $derived(reads.diffsOf);
  /** The lists of files: untracked files are unstaged ones listed apart, and each changelist
   *  holds some of the unstaged ones. */
  type List = ListKey;
  let whole = $state(wholeByDefault());
  // Diff & Text's default view applies again when it changes.
  $effect(() => {
    whole = wholeByDefault();
  });
  const error = $derived(reads.error);
  type IndexAction = Extract<Action, { kind: "stage" | "stageHunk" | "stageChangelist" | "unstage" | "unstageHunk" }>;
  let indexFeedback = $state.raw<{ action: IndexAction; group?: List; read?: ChangesReads; updatingFrom: number | null } | null>(null);
  const indexBlocked = $derived(confirm.indexUpdate === "running" || confirm.indexUpdate === snapshot || reads.snapshot !== snapshot);

  $effect(() => {
    const feedback = indexFeedback;
    if (!feedback || feedback.updatingFrom === null || reads.snapshot === feedback.updatingFrom || reads.snapshot !== snapshot) return;
    if (!feedback.read || feedback.read.diffSettled) indexFeedback = null;
  });

  function indexFeedbackIn(group: List | "conflicted" | null, read?: ChangesReads) {
    const feedback = indexFeedback;
    if (!feedback || (feedback.group !== undefined && feedback.group !== group)) return null;
    if (read && feedback.read && feedback.read !== read) return null;
    if (confirm.request && confirm.phase === "failed") return null;
    const updating = feedback.updatingFrom !== null;
    if (updating && snapshot !== feedback.updatingFrom && reads.snapshot === snapshot && (!read || read.diffSettled)) return null;
    const action = feedback.action;
    const label = updating ? "Updating diff…" : action.kind === "unstage" || action.kind === "unstageHunk" ? "Unstaging…" : "Staging…";
    return { action, label };
  }

  function groupFeedback(group: List | "conflicted") {
    if (indexFeedback?.group !== group) return null;
    const feedback = indexFeedbackIn(group);
    return feedback && "paths" in feedback.action ? feedback.label : null;
  }
  /** Lines picked in one hunk, with the one clicked last for Shift-click. */
  let sel = $state.raw<{ hunk: Hunk; lines: number[]; anchor: number } | null>(null);
  let menu = $state<{ x: number; y: number; alignRight?: boolean; owner?: string; path?: string; entries: MenuEntry[]; label: string } | null>(null);
  let diffScroller = $state<HTMLDivElement>();
  let diffHeaderHeight = $state(46);

  const staged = $derived(tree?.staged ?? []);
  const unstaged = $derived(tree?.unstaged ?? []);
  const conflicted = $derived(tree?.conflicted ?? []);
  const listSectionReads = new Map<string, ChangesReads>();
  function listSectionRead(id: string) {
    let read = listSectionReads.get(id);
    if (!read) {
      read = reads.section(keyOf(id));
      listSectionReads.set(id, read);
    }
    return read;
  }
  const sections = $derived([
    { key: "Conflicted", title: "Conflicted", side: "unstaged", group: "conflicted", files: conflicted, read: sectionReads.Conflicted },
    { key: "Unstaged", title: "Unstaged", side: "unstaged", group: "unstaged", files: grouped.tracked, read: sectionReads.Unstaged },
    ...grouped.lists.map(({ list, files }) => ({
      key: keyOf(list.id), title: list.name, side: "unstaged" as const, group: keyOf(list.id),
      files, read: listSectionRead(list.id),
    })),
    { key: "Untracked", title: "Untracked", side: "unstaged", group: "untracked", files: grouped.untracked, read: sectionReads.Untracked },
    { key: "Staged", title: "Staged", side: "staged", group: "staged", files: staged, read: sectionReads.Staged },
  ] as const);
  type FoldGroup = DiffSectionKey | "Unstaged with conflicts";
  // Keep the choices even while the filter or the layout hides the section.
  const foldContext = $derived(JSON.stringify([repo, branch, head?.id]));
  const workingFolds = $derived.by(() => {
    foldContext;
    return new Map<FoldGroup, SvelteMap<string, boolean>>();
  });
  let reviewChoice = 0;
  function fileFoldsFor(group: FoldGroup) {
    let files = workingFolds.get(group);
    if (!files) {
      files = new SvelteMap<string, boolean>();
      workingFolds.set(group, files);
    }
    return files;
  }
  $effect(() => {
    if (!tree || !lists) return;
    const groups = [...sections, { key: "Unstaged with conflicts" as const, files: [...conflicted, ...grouped.tracked] }];
    const folds = workingFolds;
    untrack(() => {
      for (const [group, choices] of folds) {
        const files = groups.find(({ key }) => key === group)?.files;
        if (!files) folds.delete(group);
        else {
          const paths = new Set(files.map((file) => file.path));
          for (const path of choices.keys()) if (!paths.has(path)) choices.delete(path);
        }
      }
    });
  });
  const mainFileFolds = $derived.by(() => {
    if (diffsOf?.kind !== "all") return undefined;
    if (diffsOf.side === "staged") return fileFoldsFor("Staged");
    if (diffsOf.list) return fileFoldsFor(keyOf(diffsOf.list));
    return fileFoldsFor(diffsOf.untracked ? "Untracked" : "Unstaged with conflicts");
  });

  let sectionDiffs = $state<Partial<Record<DiffSectionKey, ChangesDiff>>>({});
  let allDiffsScroller = $state<HTMLDivElement>();
  let sectionEls = $state<Partial<Record<DiffSectionKey, HTMLDivElement>>>({});
  let sectionHeadEls = $state<Partial<Record<DiffSectionKey, HTMLDivElement>>>({});
  const partsByList = $derived.by(() => {
    const byList = new Map<string | null, Map<string, FilePart>>();
    for (const { path, parts } of lists?.split ?? []) {
      for (const part of parts) {
        const files = byList.get(part.list) ?? new Map<string, FilePart>();
        files.set(path, part);
        byList.set(part.list, files);
      }
    }
    return byList;
  });
  /** Unstaged files split as Sublime Merge does: edits to tracked files, and new files git does
   *  not track yet; those in a changelist are listed in it. */
  const tracked = $derived(grouped.tracked);
  const untracked = $derived(grouped.untracked);
  /** Only files whose path has this text are listed, and their diffs shown with every file of a side. */
  let filter = $state("");
  const needle = $derived(filter.trim().toLowerCase());
  const matchesPath = (file: FileChange, search: string) => file.path.toLowerCase().includes(search) || !!file.oldPath?.toLowerCase().includes(search);
  const matches = (file: FileChange) => !needle || matchesPath(file, needle);
  let shut = $state<Record<string, boolean>>({});
  $effect(() => {
    if (historyOpen) shut = {};
  });
  /** Untracked files show while a filter is typed, so it finds them too. */
  const untrackedOpen = $derived((inHistory ? !shut.untracked : view.untracked) || !!needle);
  /** Each list's files by path, for the other side of a file staged in part. */
  const stagedByPath = $derived(new Map(staged.map((f) => [f.path, f])));
  const unstagedByPath = $derived(new Map(unstaged.map((f) => [f.path, f])));
  /** Unstaged files in a changelist. */
  const listedCount = $derived(new Set(grouped.lists.flatMap((g) => g.files.map((f) => f.path))).size);
  const fileCount = $derived(new Set([...conflicted, ...unstaged, ...staged].map((f) => f.path)).size);
  const summaryCounts = $derived({
    files: fileCount,
    staged: staged.length,
    unstaged: tracked.length,
    untracked: untracked.length,
    conflicted: conflicted.length,
    listed: listedCount,
    lists: grouped.lists.length,
  });
  $effect(() => {
    if (reads.reading !== null) onCounts?.(reads.reading, summaryCounts);
  });
  const branchPart = $derived<Part>(branch ? { branch, color } : { code: "HEAD" });

  const pending = $derived(reads.pending);

  const draft = $derived(draftFor(repo));

  $effect(() => {
    const { summary, description, amend, amendOn, prefilled, signOff, changelist } = draft;
    saveDraft(repo, { summary, description, amend, amendOn, prefilled, signOff, changelist });
  });

  const shownConflicted = $derived(conflicted.filter(matches));
  const shownTracked = $derived(tracked.filter(matches));
  const shownUntracked = $derived(untracked.filter(matches));
  const shownStaged = $derived(staged.filter(matches));
  /** Each changelist with its files, and those of them the filter lets through. */
  const shownLists = $derived(grouped.lists.map((g) => ({ ...g, shown: g.files.filter(matches) })));
  /** The filter the diffs of a whole side follow, a moment after typing stops. */
  let diffNeedle = $state("");
  $effect(() => {
    const next = needle;
    const timer = setTimeout(() => (diffNeedle = next), 200);
    return () => clearTimeout(timer);
  });
  const filteredSections = $derived(diffNeedle
    ? sections.map((section) => ({ ...section, files: section.files.filter((file) => matchesPath(file, diffNeedle)) }))
    : sections);
  const visibleSections = $derived(filteredSections.filter(({ files }) => files.length > 0));
  const diffFileCount = $derived(diffNeedle ? new Set(visibleSections.flatMap(({ files }) => files.map((file) => file.path))).size : fileCount);
  const diffLineTotals = $derived.by(() => {
    if (!allDiffs || !tree?.counted) return null;
    const totals = { add: 0, del: 0, uncounted: false };
    // Changelists can split an unstaged file. The raw lists count it once on each side.
    for (const file of [...staged, ...unstaged]) {
      if (diffNeedle && !matchesPath(file, diffNeedle)) continue;
      if (file.binary || file.submodule) continue;
      if (file.uncounted) {
        totals.uncounted = true;
        continue;
      }
      totals.add += file.additions;
      totals.del += file.deletions;
    }
    return totals;
  });
  const totalLoadedSectionDiffs = $derived(visibleSections.reduce((count, { read }) => count + read.diffs.length, 0));
  const visibleSectionKeys = $derived(visibleSections.map(({ key }) => key));
  const anySectionExpanded = $derived(visibleSections.some(({ key }) => sectionDiffs[key]?.hasExpanded() ?? false));
  function foldAllSections(fold: boolean) {
    for (const { key } of visibleSections) sectionDiffs[key]?.setAll(fold);
  }
  function scrollToSection(scroller: HTMLDivElement, offset: number) {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + offset), behavior: diffTopBehavior(reduced) });
  }
  function jumpToSection(key: DiffSectionKey) {
    const scroller = allDiffsScroller;
    const heading = sectionHeadEls[key];
    if (!scroller || !heading) return;
    heading.focus({ preventScroll: true });
    scrollToSection(scroller, heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
  }
  let reviewScroll = $state<{ key: DiffSectionKey; revision: number } | null>(null);
  function onCommitOpen(context: { changelist: string | null }) {
    if (paneMode === "files") return;
    const target = commitReviewSection(paneMode === "diff" || inHistory, context.changelist, visibleSectionKeys);
    const revision = ++reviewChoice;
    sectionReview = !!target;
    reviewScroll = target ? { key: target, revision } : null;
    if (!target) return;
    const folds = commitReviewFolds(visibleSectionKeys, target);
    for (const { key, files } of visibleSections) {
      const byPath = fileFoldsFor(key);
      for (const file of files) byPath.set(file.path, !!folds[key]);
      sectionDiffs[key]?.setAll(!!folds[key]);
    }
  }
  $effect(() => {
    const review = reviewScroll;
    const scroller = allDiffsScroller;
    const section = review && visibleSections.find(({ key }) => key === review.key);
    const sectionEl = review && sectionEls[review.key];
    const headEl = review && sectionHeadEls[review.key];
    if (!review || !section || !scroller || !sectionEl || !headEl) return;
    const loaded = section.read.diffs.length > 0;
    void tick().then(() => {
      if (!scope.isActive() || !allDiffs || review.revision !== reviewChoice || reviewScroll !== review) return;
      const containerRect = scroller.getBoundingClientRect();
      const sectionRect = sectionEl.getBoundingClientRect();
      const headRect = headEl.getBoundingClientRect();
      if (needsScrollToSection(headRect, sectionRect, containerRect)) scrollToSection(scroller, headRect.top - containerRect.top);
      if (loaded) reviewScroll = null;
    });
  });

  /** Rows drawn at first in each list, and more on each request: thousands of files draw the
   *  rest when asked. */
  const LIST_STEP = 300;
  let listed = $state<Record<string, number>>({});

  /** The files of the diffs on screen by "side:path": their rows take the counts from them
   *  while the list is not counted yet, so the file open shows its counts first. */
  const diffFiles = $derived(new Map(diffsOf ? diffs.map((d) => [`${diffsOf!.side}:${d.file.path}`, d.file]) : []));
  /** `file` of a list with its changed lines, or null while they are being counted. */
  const lined = (file: FileChange, side: Side) => countedFile(file, tree?.counted !== false, diffFiles, side);

  const deletionWidth = $derived(fileDeletionWidth([
    ...unstaged.map((file) => lined(file, "unstaged")),
    ...staged.map((file) => lined(file, "staged")),
  ]));

  /** All the files of a list, the filter aside. */
  function filesOf(group: List | "conflicted"): FileChange[] {
    if (group === "conflicted") return conflicted;
    if (group === "staged") return staged;
    if (group === "untracked") return untracked;
    if (group === "unstaged") return tracked;
    return grouped.lists.find((g) => keyOf(g.list.id) === group)?.files ?? [];
  }

  /** Ticks of files that left their list go. */
  function pruneTicks() {
    const kept: Record<string, string[]> = {};
    for (const [group, paths] of Object.entries(ticked)) {
      const there = new Set(filesOf(group as List).map((f) => f.path));
      kept[group] = paths.filter((p) => there.has(p));
    }
    ticked = kept;
  }

  /** What is shown, with the changelist it is in now: a file moved to another list is shown in
   *  that one, and every file of a deleted list gives way to Unstaged. */
  function inItsList(next: Shown | null): Shown | null {
    if (!next || next.side !== "unstaged") return next;
    if (next.kind === "all") return next.list && !lists?.lists.some((l) => l.id === next.list) ? { kind: "all", side: "unstaged" } : next;
    if (next.kind === "files") return next;
    const group = groupOf(next.path, "unstaged", next.list ?? null);
    const list = group ? idOf(group) : null;
    return (next.list ?? null) === list ? next : { ...next, list };
  }

  /** Change the changelists; `said` goes to the toast. */
  async function editLists(edit: ChangelistEdit, said?: string): Promise<boolean> {
    if (indexBlocked) return false;
    try {
      reads.lists = await api.editChangelists(edit);
      shown = inItsList(shown);
      pruneTicks();
      if (said) confirm.say(said, "done");
      return true;
    } catch (err) {
      confirm.fail(err);
      return false;
    }
  }

  $effect(() => {
    version;
    // The files often come with the reload, so `load` runs at once: what it reads must not tie
    // this effect to it.
    untrack(() => reads.load(changes, snapshot));
  });

  $effect(() => {
    if (mainDiff) reads.show(shown, whole, diffSettings(), grouped, () => diffNeedle);
  });

  $effect(() => {
    if (!allDiffs) return;
    for (const { files, side, group, read } of filteredSections) {
      const target: Shown | null = files.length ? { kind: "files", side, list: idOf(group), paths: files.map((f) => f.path) } : null;
      read.show(target, whole, diffSettings(), grouped, () => "");
    }
  });

  $effect(() => {
    const ids = new Set((lists?.lists ?? []).map(({ id }) => id));
    for (const [id, read] of listSectionReads) {
      if (!ids.has(id)) {
        read.stop();
        listSectionReads.delete(id);
      }
    }
  });

  $effect(() => {
    if (allDiffs) return () => {
      Object.values(sectionReads).forEach((read) => read.stop());
      listSectionReads.forEach((read) => read.stop());
    };
  });

  // The panel's reads stop when it closes: their answers would go nowhere.
  $effect(() => () => reads.stop());

  let filesBox = $state<HTMLDivElement>();

  function show(next: Shown) {
    reviewChoice++;
    overview = false;
    sectionReview = false;
    if ((lastOpen || !sameShown(next, shown)) && diffScroller) diffScroller.scrollTop = 0;
    lastOpen = null;
    shown = next;
    if (next.kind === "file") {
      const group = groupOf(next.path, next.side, next.list ?? null);
      anchor = group ? { group, path: next.path } : null;
      revealHistoryFile(filesBox, historyFileKey(group ?? "conflicted", next.path));
    }
    // Stepped to with the keys, the file may be scrolled out of its list.
    if (!inHistory) requestAnimationFrame(() => filesBox?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" }));
  }

  const sideOf = (group: List | "conflicted"): Side => (group === "staged" ? "staged" : "unstaged");
  /** Unstaged, Untracked or a changelist: the lists whose files can be staged, moved and discarded. */
  const unstagedList = (group: List | "conflicted"): group is List => group !== "staged" && group !== "conflicted";
  /** The list a file on a side is in, `prefer` (a changelist's id; null: Unstaged) when it holds
   *  part of a shared file; null for a conflicted file, which is never selected with others. */
  function groupOf(path: string, side: Side, prefer: string | null = null): List | null {
    if (side === "staged") return "staged";
    const file = unstagedByPath.get(path);
    if (!file || file.status === "conflicted") return null;
    const holding = grouped.lists.filter((g) => g.files.some((f) => f.path === path)).map((g) => keyOf(g.list.id));
    if (prefer !== null && holding.includes(keyOf(prefer))) return keyOf(prefer);
    const free = (file.status === "untracked" ? untracked : tracked).some((f) => f.path === path);
    if (free) return file.status === "untracked" ? "untracked" : "unstaged";
    return holding[0] ?? null;
  }
  /** One file of a list, as the diff shows it. */
  const fileShown = (path: string, group: List | "conflicted"): Shown => ({ kind: "file", path, side: sideOf(group), list: group === "staged" ? undefined : idOf(group) });
  /** Every file of a list. */
  function allOf(group: List): Shown {
    if (group === "staged") return { kind: "all", side: "staged" };
    if (group === "untracked") return { kind: "all", side: "unstaged", untracked: true };
    const list = idOf(group);
    return list ? { kind: "all", side: "unstaged", list } : { kind: "all", side: "unstaged" };
  }
  function showSide(side: Side) {
    if (toolbarFile) show({ ...toolbarFile, side });
    else if (lastOpen || shown?.side !== side) show(allOf(side));
  }
  /** The list the diff column shows, or the open file's. */
  const shownGroup = $derived.by((): List | null => {
    if (!shown) return null;
    if (shown.kind === "file") return groupOf(shown.path, shown.side, shown.list ?? null);
    if (shown.side === "staged") return "staged";
    if (shown.list) return keyOf(shown.list);
    return shown.untracked ? "untracked" : "unstaged";
  });

  /** The files ticked in each list, for Stage, Unstage and Discard of several at once: apart
   *  from the file open, as in any list with checkboxes. */
  let ticked = $state<Record<string, string[]>>({ unstaged: [], staged: [], untracked: [] });
  /** The same ticks as sets, so a list of thousands of files checks each one at once. */
  const tickedSet = $derived(Object.fromEntries(Object.entries(ticked).map(([group, paths]) => [group, new Set(paths)])) as Record<string, Set<string>>);
  const NONE = new Set<string>();
  const ticksOf = (group: List | "conflicted") => tickedSet[group] ?? NONE;

  /** A clicked row or heading takes the keyboard, so ↑ ↓ and Space go on from it: WebKit on
   *  macOS doesn't focus a button on a click. */
  const keyFocus = (event: MouseEvent) => (event.currentTarget as HTMLElement).focus({ preventScroll: true });
  /** A list's name shows every file of it; once shown, it folds or unfolds the list, as its
   *  chevron does. */
  function toggleUntracked() {
    if (inHistory) {
      shut.untracked = !shut.untracked;
      return;
    }
    view.untracked = !view.untracked;
    view.untrackedTouched = true;
  }
  function openGroup(event: MouseEvent, group: List) {
    keyFocus(event);
    const fresh = group === "untracked";
    const list = idOf(group);
    if (!isAll(sideOf(group), fresh, list)) {
      onActivate?.();
      return show(allOf(group));
    }
    if (group === "untracked") {
      if (!needle) {
        toggleUntracked();
      }
    } else shut[group] = !shut[group];
  }
  const isOpen = (file: FileChange, group: List | "conflicted") =>
    showDetails && !lastOpen && shown?.kind === "file" && shown.path === file.path && shown.side === sideOf(group) && (group === "staged" || (shown.list ?? null) === idOf(group));
  const isAll = (side: Side, fresh = false, list: string | null = null) => showDetails && !lastOpen && shown?.kind === "all" && shown.side === side && !!shown.untracked === fresh && (shown.list ?? null) === list;

  /** The side and file each hunk shown belongs to. */
  const hunkFile = $derived.by(() => {
    const map = new Map<Hunk, FileChange>();
    const visible = allDiffs ? sections.flatMap(({ read }) => read.diffs) : diffs;
    for (const d of visible) for (const h of d.hunks) map.set(h, d.file);
    return map;
  });

  /** The file opened, ticked or unticked last, where Shift-click starts a range. */
  let anchor: { group: List; path: string } | null = null;

  /** The files a list shows, the filter applied. */
  const listOf = (group: List): FileChange[] =>
    group === "staged" ? shownStaged : group === "untracked" ? shownUntracked : group === "unstaged" ? shownTracked : (shownLists.find((g) => keyOf(g.list.id) === group)?.shown ?? []);

  const closedFolders = new SvelteSet<string>();
  const groupTreeRows = $derived.by(() => {
    const groups: (List | "conflicted")[] = ["conflicted", "unstaged", "untracked", "staged", ...grouped.lists.map(({ list }) => keyOf(list.id))];
    return new Map(listView.tree ? groups.map((group) => [group, fileTree(group === "conflicted" ? shownConflicted : listOf(group), group, closedFolders)]) : []);
  });
  function toggleFolder(key: string) {
    if (!closedFolders.delete(key)) closedFolders.add(key);
  }

  /** The visible paths in each group, in keyboard and selection order. */
  const order = (group: List | "conflicted") => groupTreeRows.get(group)?.flatMap((entry) => entry.kind === "file" ? [entry.file.path] : []) ??
    (group === "conflicted" ? shownConflicted : listOf(group)).map((file) => file.path);

  /** A file's name opens its diff; ⌘-click (Ctrl) ticks or unticks it instead, Shift-click
   *  ticks every file from the one clicked last. */
  function rowClick(event: MouseEvent, file: FileChange, group: List | "conflicted") {
    keyFocus(event);
    if (dragged) return;
    if (group !== "conflicted" && (event.metaKey || event.ctrlKey || event.shiftKey)) {
      event.preventDefault();
      tickFile(group, file.path, event.shiftKey);
      return;
    }
    onActivate?.();
    show(fileShown(file.path, group));
  }

  /** A file's checkbox, ⌘-click or Space ticks or unticks it; with `range`, ticks every file
   *  from the one clicked last to it. */
  function tickFile(group: List, path: string, range = false) {
    const list = ticked[group] ?? [];
    const on = ticksOf(group);
    ticked = {
      ...ticked,
      [group]: range ? pickRange(order(group), list, anchor?.group === group ? anchor.path : null, path) : on.has(path) ? list.filter((p) => p !== path) : [...list, path],
    };
    anchor = { group, path };
  }

  /** The checkbox of a group ticks its visible files, or unticks them when they all are. */
  function tickAll(group: List, paths: string[]) {
    const list = ticked[group] ?? [];
    const on = ticksOf(group);
    const these = new Set(paths);
    const all = paths.length > 0 && paths.every((p) => on.has(p));
    ticked = { ...ticked, [group]: all ? list.filter((p) => !these.has(p)) : [...list, ...paths.filter((p) => !on.has(p))] };
  }

  /** Every file shown once, in the order of the lists, each side led by all of its files: the
   *  steps of Next Tab and Previous Tab. */
  const steps = $derived.by((): Shown[] => {
    const out: Shown[] = [];
    const add = (group: List | "conflicted") => out.push(...order(group).map((path) => fileShown(path, group)));
    if (conflicted.length || tracked.length) out.push({ kind: "all", side: "unstaged" });
    add("conflicted");
    if (!shut.unstaged) add("unstaged");
    for (const g of grouped.lists) {
      const key = keyOf(g.list.id);
      if (g.files.length) out.push(allOf(key));
      if (!shut[key]) add(key);
    }
    if (untracked.length) out.push({ kind: "all", side: "unstaged", untracked: true });
    if (untrackedOpen) add("untracked");
    if (staged.length) out.push({ kind: "all", side: "staged" });
    if (!shut.staged) add("staged");
    return out;
  });
  const stepper = $derived((by: 1 | -1, wrap: boolean) => {
    // From several files, the keys go on from the one clicked last.
    const from: Shown | null = shown?.kind === "files" && anchor ? fileShown(anchor.path, anchor.group) : shown;
    const next = stepShown(steps, from, by, wrap);
    if (!next) return false;
    onActivate?.();
    show(next);
    return true;
  });

  /** The files Stage & Next File goes through: the unstaged edits, each changelist's, then the
   *  new files; each as its list and its path. */
  const unstagedOrder = () => {
    const groups: List[] = ["unstaged", ...grouped.lists.map((g) => keyOf(g.list.id)), ...(untrackedOpen ? (["untracked"] as const) : [])];
    return groups.flatMap((group) => order(group).map((path) => `${group}\n${path}`));
  };

  /** Stages the open unstaged file and opens the one after it; the next commit when none is left. */
  async function stageAndNext(file: FileChange) {
    const group = shownGroup ?? "unstaged";
    const here = `${group}\n${file.path}`;
    const next = nextAfter(unstagedOrder(), here);
    const review = reviewChoice;
    // The last stage may already have opened the grouped diff.
    if (!(await stageIn(group, [file])) || review !== reviewChoice) return;
    if (!next || next === here) return show({ kind: "all", side: "staged" });
    const at = next.indexOf("\n");
    show(fileShown(next.slice(at + 1), next.slice(0, at) as List));
  }

  /** Enter: the ticked files of a list, else the open file, else every file of the open side,
   *  go to the other side. */
  function stageOrUnstage() {
    for (const group of Object.keys(ticked) as List[]) if (pickedFiles(group).length) return actOnPicked(group);
    const group = shownGroup;
    if (shown?.kind === "all" && group) {
      const files = listOf(group);
      return files.length && (group === "staged" ? unstage(files) : stageIn(group, files));
    }
    if (shown?.kind !== "file") return;
    if (shown.side === "staged") return openStaged && unstage([openStaged]);
    if (openUnstaged && openUnstaged.status !== "conflicted") return stageIn(group ?? "unstaged", [openUnstaged]);
  }

  /** The list's own keys, on a file's row or a list's heading (each of them has these two
   *  handlers): the filter field and the other buttons keep theirs. Esc unticks every file, then
   *  shows the open file's list whole. */
  function onFilesKey(event: KeyboardEvent) {
    if (openMenuWithKey(event)) return;
    const target = event.currentTarget as HTMLElement;
    keysInList = true;
    const by = pressed("nextFile", event) ? 1 : pressed("previousFile", event) ? -1 : 0;
    if (by) {
      event.preventDefault();
      if (stepper(by, false)) {
        requestAnimationFrame(() => {
          const open = filesBox?.querySelector<HTMLElement>('[aria-current="true"]');
          if (open) focusByKey(open);
        });
      }
    } else if (pressed("stageAndNext", event)) {
      event.preventDefault();
      if (shown?.kind === "file" && shown.side === "unstaged" && openUnstaged && openUnstaged.status !== "conflicted") stageAndNext(openUnstaged);
    } else if (pressed("stageFile", event)) {
      event.preventDefault();
      stageOrUnstage();
    } else if (pressed("tickFile", event) || pressed("selectAllFiles", event)) {
      // On a file, Space ticks it; on a list's heading, all of the list, as its checkbox does.
      event.preventDefault();
      const group = target.closest<HTMLElement>("[data-group]")?.dataset.group as List | "conflicted" | undefined;
      if (!group || group === "conflicted") return;
      const path = target.closest<HTMLElement>("[data-path]")?.dataset.path;
      if (pressed("selectAllFiles", event)) ticked = { ...ticked, [group]: listOf(group).map((f) => f.path) };
      else if (path) tickFile(group, path);
      else tickAll(group, listOf(group).map((f) => f.path));
    } else if (event.key === "Escape" && Object.values(ticked).some((paths) => paths.length)) {
      event.preventDefault();
      ticked = { unstaged: [], staged: [], untracked: [] };
    } else if (event.key === "Escape" && shown && shown.kind !== "all" && !lastOpen) {
      // As in a Finder list, the selection goes; its list is shown whole, with Stage All.
      event.preventDefault();
      const group = shown.kind === "files" ? (shown.list ? keyOf(shown.list) : shown.untracked ? "untracked" : shown.side) : shownGroup;
      if (group) show(allOf(group));
    }
  }

  /** Space ticks: the row or heading it is pressed on must not take it as a click too. */
  function onFilesKeyUp(event: KeyboardEvent) {
    if (event.key === " ") event.preventDefault();
  }

  /** Whether the list's keys were used: a file staged with them leaves its row, and the keys go
   *  on from the row of the file open next. */
  let keysInList = false;
  $effect(() => {
    shown;
    tree;
    tick().then(() => {
      const lost = !document.activeElement || document.activeElement === document.body;
      if (keysInList && lost && scope.isActive()) filesBox?.querySelector<HTMLElement>('[aria-current="true"]')?.focus({ preventScroll: true });
    });
  });

  /** The files being dragged to the other side, and where the pointer is. Pointer events, not the
   *  page's drag and drop, which the window's own file drop takes over on Windows. */
  let dragging = $state<{ group: List; files: FileChange[]; x: number; y: number } | null>(null);
  /** Where the files would be dropped: a list they can go to, under the pointer. */
  let dropOn = $state<List | null>(null);
  /** A drag ends with a click on the row it started from, which must not open the file. */
  let dragged = false;

  function dragFile(event: PointerEvent, file: FileChange, group: List | "conflicted") {
    if (group === "conflicted" || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const from = { x: event.clientX, y: event.clientY };
    const files = () => (ticksOf(group).has(file.path) ? pickedFiles(group) : [file]);
    const move = (e: PointerEvent) => {
      if (!scope.isActive()) return;
      if (!dragging && Math.hypot(e.clientX - from.x, e.clientY - from.y) < 5) return;
      dragging = { group, files: dragging?.files ?? files(), x: e.clientX, y: e.clientY };
      dropOn = dropTarget(e.clientX, e.clientY, group);
    };
    const end = (drop: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      const done = dragging;
      dragging = null;
      const to = dropOn;
      dropOn = null;
      if (!done) return;
      dragged = true;
      setTimeout(() => (dragged = false));
      if (!drop || !to) return;
      if (done.group === "staged") unstageInto(done.files, idOf(to));
      else if (to === "staged") stageIn(done.group, done.files);
      else moveFiles(done.files, done.group, idOf(to));
    };
    const up = () => end(true);
    const cancel = () => end(false);
    const key = (e: KeyboardEvent) => {
      if (!scope.isActive()) return;
      if (e.key !== "Escape" || !dragging) return;
      e.preventDefault();
      e.stopPropagation();
      end(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
  }

  /** The list files dragged from `from` would go to with the pointer at `x`, `y`: Staged, a
   *  changelist, or Unstaged; null where they can't be dropped. */
  function dropTarget(x: number, y: number, from: List): List | null {
    const to = (document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop]")?.dataset.drop as List | undefined) ?? null;
    return to && canGo(from, to) ? to : null;
  }

  /** Whether files can go from list `from` to list `to`: Unstaged and Untracked are both in no
   *  changelist, so neither takes the other's files. */
  const canGo = (from: List, to: List) => to !== from && (from === "staged" || to === "staged" || idOf(from) !== idOf(to));
  /** Whether files being dragged can be dropped on list `group`. */
  const canDrop = (group: List) => !!dragging && canGo(dragging.group, group);

  /** Move what list `from` holds of `files` to the changelist `to` (null: Unstaged). */
  function moveFiles(files: FileChange[], from: List, to: string | null) {
    const what = files.length === 1 ? splitPath(files[0].path).name : `${files.length} files`;
    return editLists({ kind: "move", moving: { kind: "part", paths: files.map((f) => f.path), from: idOf(from) }, to }, `Moved ${what} to ${listName(lists, to)}.`);
  }

  /** Unstage `files` into the changelist `to` (null: Unstaged). */
  async function unstageInto(files: FileChange[], to: string | null) {
    if (!to) return unstage(files);
    // Into the list first: the unstaged changes land there.
    if (await editLists({ kind: "move", moving: { kind: "files", paths: files.map((f) => f.path) }, to })) await unstage(files);
  }

  /** Only picked files that are listed: the filter can hide some. */
  const pickedFiles = (group: List) => listOf(group).filter((f) => ticksOf(group).has(f.path));
  const pickedUnstaged = $derived(pickedFiles("unstaged"));
  const pickedUntracked = $derived(pickedFiles("untracked"));
  const pickedStaged = $derived(pickedFiles("staged"));
  /** The heading's button for the selected files of its list. */

  /** Changed lines of `file` on `side`, "+12 −3", or what the change is when it has none. */
  const counts = (file: FileChange, side: Side): string => lineCounts(lined(file, side));

  async function act(request: Request, group?: List, read?: ChangesReads): Promise<boolean> {
    if (indexBlocked || confirm.request || (read && !read.diffReady)) return false;
    const action = request.action;
    const editsIndex = action?.kind === "stage" || action?.kind === "stageHunk" || action?.kind === "stageChangelist" ||
      action?.kind === "unstage" || action?.kind === "unstageHunk";
    const paths = action?.kind === "stage" || action?.kind === "stageChangelist" ? new Set(action.paths)
      : action?.kind === "stageHunk" ? new Set([action.path]) : null;
    const lastStage = paths && !conflicted.length && unstaged.length > 0 && unstaged.every((file) => paths.has(file.path));
    const before = snapshot;
    const folds = workingFolds;
    const review = reviewChoice;
    if (editsIndex) {
      confirm.indexUpdate = "running";
      indexFeedback = { action, group, read, updatingFrom: null };
    }
    let done: boolean;
    try {
      done = await confirm.run(request);
      if (editsIndex) {
        const updatingFrom = snapshot;
        indexFeedback = done ? { action, group, read, updatingFrom } : null;
        // A failed bulk operation can have written part of the index. Reconcile it as well.
        await onChanged(true);
        if (snapshot === updatingFrom) {
          confirm.indexUpdate = updatingFrom;
          indexFeedback = null;
        }
      }
    } finally {
      if (editsIndex && confirm.indexUpdate === "running") confirm.indexUpdate = null;
    }
    if (!done) return false;
    if (!editsIndex) void onChanged();
    if (lastStage) {
      await tick();
      if (review === reviewChoice && folds === workingFolds && snapshot !== before &&
          changes?.staged.length && !changes.unstaged.length && !changes.conflicted.length) {
        for (const file of changes.staged) fileFoldsFor("Staged").set(file.path, true);
        if (!overview) show(allOf("staged"));
      }
    }
    return done;
  }

  /** Stage, Unstage or Discard the selected files of one list: once they leave it, the
   *  selection lets them go. */
  async function actOnPicked(group: List, how: "move" | "discard" = "move") {
    const files = pickedFiles(group);
    if (!files.length) return;
    await (how === "discard" ? discardIn(group, files) : group === "staged" ? unstage(files) : stageIn(group, files));
  }

  const stage = (files: FileChange[], group?: List) => act(stageRequest(files, branchPart), group);
  const unstage = (files: FileChange[]) => act(unstageRequest(files), "staged");
  const discard = (files: FileChange[]) => act(discardRequest(files));
  /** Whether list `group` holds only part of one of `files`, which it shares with another. */
  const shares = (group: List | "conflicted", files: FileChange[]) => unstagedList(group) && files.some((f) => !!shareOf(lists, f.path, idOf(group)));
  /** Stage or discard files of a list: of a file it shares with another list, only its part. */
  const stageIn = (group: List | "conflicted", files: FileChange[]) => {
    const origin = group === "conflicted" ? undefined : group;
    return idOf(group) || shares(group, files) ? act(stagePartRequest(files, idOf(group), lists, branchPart), origin) : stage(files, origin);
  };
  const discardIn = (group: List | "conflicted", files: FileChange[]) => (idOf(group) || shares(group, files) ? act(discardPartRequest(files, idOf(group), lists)) : discard(files));
  /** Stage and discard in the diff column: of the list it shows. */
  const stageShown = (files: FileChange[]) => stageIn(shownGroup ?? "unstaged", files);
  const discardShown = (files: FileChange[]) => discardIn(shownGroup ?? "unstaged", files);

  /** Changed lines can be picked in the hunks of a tracked file, not in the whole-file view. */
  const picker: LinePicker = {
    enabled: (hunk) => {
      const f = hunkFile.get(originalHunk(hunk, []).hunk);
      return !whole && !!f && f.status !== "untracked" && f.status !== "conflicted";
    },
    picked: (hunk) => (sel?.hunk === hunk ? sel.lines : []),
    toggle: (hunk, index, range) => {
      if (indexBlocked) return;
      const current = sel?.hunk === hunk ? sel : null;
      let lines = current?.lines ?? [];
      if (range && current) {
        const [from, to] = current.anchor < index ? [current.anchor, index] : [index, current.anchor];
        const span = hunk.lines.flatMap((l, i) => (i >= from && i <= to && l.kind !== "context" ? [i] : []));
        lines = [...new Set([...lines, ...span])];
      } else lines = lines.includes(index) ? lines.filter((i) => i !== index) : [...lines, index];
      sel = lines.length ? { hunk, lines, anchor: index } : null;
    },
  };

  /** Every file with changes once, for a stash of a few of them. */
  function stashCandidates() {
    const seen = new Map<string, { path: string; untracked: boolean; staged: boolean; unstaged: boolean }>();
    for (const f of unstaged) seen.set(f.path, { path: f.path, untracked: f.status === "untracked", staged: stagedByPath.has(f.path), unstaged: true });
    for (const f of staged) if (!seen.has(f.path)) seen.set(f.path, { path: f.path, untracked: false, staged: true, unstaged: false });
    return [...seen.values()];
  }

  const modClick = navigator.platform.startsWith("Mac") ? "⌘-click" : "Ctrl-click";

  $effect(() => {
    if (!scope.isActive()) menu = null;
  });

  function openFileMenu(event: MouseEvent, file: FileChange, group: List | "conflicted", folderFiles?: FileChange[]) {
    event.preventDefault();
    // A right-click on one of several picked files acts on all of them.
    const several = folderFiles ?? (group !== "conflicted" && ticksOf(group).has(file.path) ? pickedFiles(group) : []);
    const list = idOf(group);
    const actions: FileMenuActions = {
      stage: (files) => stageIn(group, files),
      unstage,
      discard: (files) => discardIn(group, files),
      act,
      actOnPicked: (how) => {
        if (group === "conflicted") return;
        if (!folderFiles) return actOnPicked(group, how);
        if (how === "discard") return discardIn(group, folderFiles);
        return group === "staged" ? unstage(folderFiles) : stageIn(group, folderFiles);
      },
      stashCandidates,
      stagedCount: () => staged.length,
      extra: group === "conflicted" ? [] : [moveEntry(several.length > 1 ? several : [file], group)],
      where: list ? `in ${listName(lists, list)}` : undefined,
    };
    // The menus of Unstaged and Untracked serve the changelists' files too.
    const kind = group === "staged" || group === "conflicted" ? group : file.status === "untracked" ? "untracked" : "unstaged";
    const opened = several.length > 1 && kind !== "conflicted" ? filesMenu(repo, several, kind, actions) : fileMenu(repo, file, kind, actions);
    menu = { x: event.clientX, y: event.clientY, ...opened };
  }

  /** Opens a single file's menu from its diff header bar (right-click or ⋯ button). */
  function openDiffFileMenu(event: MouseEvent, diff: FileDiff, side: Side, owner: string, sectionGroup?: List | "conflicted") {
    event.preventDefault();
    const file = diff.file;
    const prefer = diffsOf?.list ?? null;
    const group: List | "conflicted" = sectionGroup ?? (
      side === "staged"
        ? "staged"
        : file.status === "conflicted"
          ? "conflicted"
          : (groupOf(file.path, "unstaged", prefer) ?? (file.status === "untracked" ? "untracked" : "unstaged")));
    const list = idOf(group);
    const actions: FileMenuActions = {
      stage: (files) => stageIn(group, files),
      unstage,
      discard: (files) => discardIn(group, files),
      act,
      actOnPicked: () => {},
      stashCandidates,
      stagedCount: () => staged.length,
      extra: group === "conflicted" ? [] : [moveEntry([file], group)],
      where: list ? `in ${listName(lists, list)}` : undefined,
    };
    const kind = group === "staged" || group === "conflicted" ? group : file.status === "untracked" ? "untracked" : "unstaged";
    const at = fileMenuAnchor(event);
    menu = {
      x: at.x,
      y: at.y,
      alignRight: at.alignRight,
      owner: at.fromButton ? owner : undefined,
      path: at.fromButton ? file.path : undefined,
      ...fileMenu(repo, file, kind, actions),
    };
  }

  /** Move to Changelist ▸: the other lists, Unstaged, and a new one. A staged file is unstaged into it. */
  function moveEntry(files: FileChange[], group: List): MenuEntry {
    const paths = files.map((f) => f.path);
    const what = files.length === 1 ? splitPath(files[0].path).name : `${files.length} files`;
    const to = (list: string | null) => group === "staged" ? unstageInto(files, list) : moveFiles(files, group, list);
    const entries: SubEntry[] = [];
    if (group !== "unstaged" && group !== "untracked") entries.push({ label: "Unstaged", hint: group === "staged" ? "unstage" : undefined, run: () => to(null) });
    for (const l of lists?.lists ?? []) if (keyOf(l.id) !== group) entries.push({ label: l.name, hint: lists?.active === l.id ? "active" : undefined, run: () => to(l.id) });
    const moving: Moving = group === "staged" ? { kind: "files", paths } : { kind: "part", paths, from: idOf(group) };
    entries.push({ label: "New Changelist…", run: () => newList(moving, what, group === "staged" ? () => unstage(files) : null) });
    return { kind: "sub", label: "Move to Changelist", icon: menuIcons.changelist, entries };
  }

  /** Ask for a new list's name and make it, with `moving` in it; `then` runs once it is made. */
  async function newList(moving: Moving | null = null, what = "", then: (() => unknown) | null = null) {
    const made = await confirm.run(
      nameRequest(lists?.lists ?? [], null, "", async (name) => {
        reads.lists = await api.editChangelists({ kind: "create", name, moving });
        shown = inItsList(shown);
        pruneTicks();
        return moving ? `Made the changelist “${name}” with ${what}.` : `Made the changelist “${name}”.`;
      }, what),
    );
    if (made && then) await then();
  }

  /** A list's menu, from its ⋯ button or a right-click on its heading. */
  function openListMenu(event: MouseEvent, g: { list: Changelist; files: FileChange[] }) {
    event.preventDefault();
    const { list, files } = g;
    const key = keyOf(list.id);
    const n = files.length;
    const none = n ? {} : { off: true, detail: "It has no changes" };
    const active = lists?.active === list.id;
    const entries: MenuEntry[] = [
      { kind: "header", label: `${list.name} · ${n === 1 ? "1 file" : `${n} files`}` },
      { kind: "item", label: `Commit “${list.name}”…`, icon: menuIcons.commit, run: () => commitList(list.id), ...none },
      { kind: "item", label: n === 1 ? "Stage File" : `Stage All ${n} Files`, icon: menuIcons.stage, run: () => stageIn(key, files), ...none },
      { kind: "item", label: "Stash These Files…", icon: menuIcons.stash, run: () => act(stashFilesRequest(stashCandidates(), files.map((f) => f.path), list.name)), ...none },
      { kind: "sep" },
      {
        kind: "item",
        label: active ? "Stop Taking New Changes" : "New Changes Go Here",
        icon: menuIcons.good,
        detail: active ? "Files that start changing go to Unstaged again" : "Files that start changing go to this list",
        run: () => editLists({ kind: "activate", id: active ? null : list.id }, active ? "New changes go to Unstaged." : `New changes go to “${list.name}”.`),
      },
      { kind: "item", label: "Rename…", icon: menuIcons.edit, run: () => renameList(list) },
      { kind: "item", label: "New Changelist…", icon: menuIcons.changelist, run: () => newList() },
      { kind: "sep" },
      { kind: "item", label: "Delete Changelist", icon: menuIcons.bad, detail: "Its changes go back to Unstaged", run: () => editLists({ kind: "delete", id: list.id }, `Deleted “${list.name}”: its changes are in Unstaged.`) },
      { kind: "item", label: "Discard All Changes…", icon: menuIcons.drop, danger: true, run: () => discardIn(key, files), ...none },
    ];
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const at = event.type === "contextmenu" ? { x: event.clientX, y: event.clientY } : { x: box.right - 240, y: box.bottom + 4 };
    menu = { ...at, entries, label: `${list.name} menu` };
  }

  /** The menu of Unstaged's heading. */
  function openUnstagedMenu(event: MouseEvent) {
    event.preventDefault();
    const entries: MenuEntry[] = [{ kind: "header", label: "Unstaged" }];
    if (shownTracked.length) entries.push({ kind: "item", label: "Stage All", icon: menuIcons.stage, run: () => stageIn("unstaged", shownTracked) });
    entries.push({ kind: "item", label: "New Changelist…", icon: menuIcons.changelist, run: () => newList() });
    if (lists?.active) entries.push({ kind: "item", label: "New Changes Go Here", icon: menuIcons.good, detail: `Instead of to “${listName(lists, lists.active)}”`, run: () => editLists({ kind: "activate", id: null }, "New changes go to Unstaged.") });
    menu = { x: event.clientX, y: event.clientY, entries, label: "Unstaged menu" };
  }

  function renameList(list: Changelist) {
    confirm.run(
      nameRequest(lists?.lists ?? [], list, list.name, async (name) => {
        reads.lists = await api.editChangelists({ kind: "rename", id: list.id, name });
        return `Renamed “${list.name}” to “${name}”.`;
      }),
    );
  }

  let commitForm = $state<CommitForm>();
  export function openCommit() {
    void commitForm?.openForm();
  }
  /** Commit takes list `id`, and the cursor goes to the message. */
  async function commitList(id: string) {
    onActivate?.();
    await tick();
    commitForm?.pickList(id, true);
  }

  /** The chip on an unstaged hunk's bar: the list its changes are in. */
  function hunkChip(d: FileDiff, hunk: Hunk): { label: string; listed: boolean } {
    const ids = hunkLists(lists, d.file.path, hunk);
    return { label: ids.map((id) => listName(lists, id)).join(" + "), listed: ids.some((id) => id !== null) };
  }

  /** The chip's menu: move the hunk's changes to another list, or only those of the lines
   *  picked in it. */
  function openHunkMenu(event: MouseEvent, d: FileDiff, hunk: Hunk) {
    const path = d.file.path;
    const picked = sel?.hunk === hunk && sel.lines.length ? sel.lines : null;
    const keys = picked ? runsOfLines(hunk, picked) : (hunk.runs ?? []);
    const ids = picked ? [...new Set(keys.map((k) => runList(lists, path, k)))] : hunkLists(lists, path, hunk);
    const what = picked ? (keys.length === 1 ? "the change" : "the changes") : "the change";
    const move = async (to: string | null) => {
      if (await editLists({ kind: "move", moving: { kind: "runs", path, keys }, to }, `Moved ${what} to ${listName(lists, to)}.`)) sel = null;
    };
    const entries: MenuEntry[] = [{ kind: "header", label: picked ? `Move the picked lines’ ${keys.length === 1 ? "change" : "changes"} to` : "Move this change to" }];
    const off = keys.length ? {} : { off: true, detail: "Its lines aren't shown, so it goes with its file" };
    const here = (id: string | null) => ids.length === 1 && ids[0] === id;
    entries.push({ kind: "item", label: "Unstaged", icon: here(null) ? menuIcons.good : menuIcons.changelist, run: () => move(null), ...(here(null) ? { off: true, detail: "It is here" } : off) });
    for (const l of lists?.lists ?? []) entries.push({ kind: "item", label: l.name, icon: here(l.id) ? menuIcons.good : menuIcons.changelist, run: () => move(l.id), ...(here(l.id) ? { off: true, detail: "It is here" } : off) });
    entries.push({ kind: "sep" });
    entries.push({ kind: "item", label: "New Changelist…", icon: menuIcons.changelist, run: () => newList({ kind: "runs", path, keys }, `a change of ${splitPath(path).name}`), ...off });
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    menu = { x: box.left, y: box.bottom + 4, entries, label: "Move this change menu" };
  }

  /** Explains which changes of a shared file belong to the selected changelist. */
  const fileCaption = $derived.by(() => {
    if (shown?.kind !== "file" || shown.side !== "unstaged" || !lists?.lists.length) return null;
    const list = shown.list ?? null;
    const share = shareOf(lists, shown.path, list);
    if (!share) return list ? `In ${listName(lists, list)}: stays out of the commit until staged or committed with the list` : null;
    const rest = share.total - share.runs;
    const others = share.others.map((id) => listName(lists, id)).join(" and ");
    return `In ${listName(lists, list)}: ${share.runs} of its ${share.total} changes. The other${rest === 1 ? " is" : "s are"} in ${others}`;
  });

  /** The files of the commit Amend replaces, under Staged: they stay in it with the staged ones. */
  let lastFiles = $state<FileChange[]>([]);
  let lastExpanded = $state(false);
  const wideLastFiles = $derived(lastFiles.filter((file) => !diffNeedle || matchesPath(file, diffNeedle)));
  /** One of them, its diff in that commit shown instead of the working copy's. */
  let lastOpen = $state<string | null>(null);
  const toolbarFile = $derived(!lastOpen && shown?.kind === "file" ? shown : null);
  const toolbarSide = $derived(lastOpen ? "staged" : shown?.side ?? "unstaged");
  let lastDiffs = $state<FileDiff[]>([]);
  const amending = $derived(draft.amend && !!head && head.id === draft.amendOn ? head.id : null);
  $effect(() => {
    const id = amending;
    lastFiles = [];
    lastExpanded = false;
    lastOpen = null;
    if (!id) return;
    let live = true;
    api.commitDetail(id, true).then(
      (detail) => {
        if (live) lastFiles = detail.files;
      },
      () => {},
    );
    return () => (live = false);
  });
  $effect(() => {
    const id = amending;
    const path = lastOpen;
    const wholeFile = whole;
    diffSettings();
    lastDiffs = [];
    if (!id || !path) return;
    let live = true;
    api.commitDiff(id, path, wholeFile).then(
      (d) => {
        if (live) lastDiffs = d;
      },
      (err) => {
        if (live && !stopped(err)) reads.error = String(err);
      },
    );
    return () => (live = false);
  });
  function openLast(path: string | null) {
    reviewChoice++;
    overview = false;
    sectionReview = false;
    if (paneMode === "both" && lastOpen !== path && diffScroller) diffScroller.scrollTop = 0;
    lastOpen = path;
  }
  let restored: typeof restoreFile = null;
  $effect(() => {
    const saved = restoreFile;
    if (!saved || saved === restored) return;
    const selection = saved.selection;
    if (selection && "overview" in selection) {
      restored = saved;
      untrack(() => {
        reviewChoice++;
        sectionReview = false;
        reviewScroll = null;
        lastOpen = null;
        shown = null;
        sel = null;
        overview = true;
        if (allDiffsScroller) allDiffsScroller.scrollTop = 0;
      });
      return;
    }
    const currentTree = tree;
    if (!currentTree) return;
    if (selection && "shown" in selection && selection.amend && amending && !lastFiles.length) return;
    restored = saved;
    untrack(() => {
      if (!selection || !("shown" in selection)) return;
      overview = false;
      shown = inItsList(keepShown(selection.shown, currentTree));
      if (selection.amend && lastFiles.some(({ path }) => path === selection.amend)) openLast(selection.amend);
    });
  });
  $effect(() => { if (showDetails) onFileSelection?.(overview ? { overview: true } : { shown, amend: lastOpen }); });

  /** Files the amended commit will have: its own and the staged ones. */
  const amendedCount = $derived(new Set([...lastFiles, ...staged].map((f) => f.path)).size);

  /** Two columns, the files beside their diff, from this width of the panel; under it the files
   *  sit over the diff, with a border to drag between them. */
  const TWO_COLUMNS = 600;
  let bodyWidth = $state(0);
  let bodyHeight = $state(0);
  const stacked = $derived(!inHistory && paneMode === "both" && bodyWidth > 0 && bodyWidth < TWO_COLUMNS);
  /** In one column, the share of the height the files take over the diff. */
  const SHARE_KEY = "oxbow.changes.filesShare";
  let filesShare = $state(readNumber(SHARE_KEY, 0.6));

  function readNumber(key: string, fallback: number): number {
    try {
      const value = Number(localStorage.getItem(key));
      return localStorage.getItem(key) !== null && Number.isFinite(value) && value > 0 ? value : fallback;
    } catch {
      return fallback;
    }
  }

  function keepNumber(key: string, value: number) {
    try {
      localStorage.setItem(key, String(value));
    } catch {
      // Lasts until the app quits.
    }
  }

  /** A border dragged up or down: `onMove` gets how far the pointer went, and the value is kept once it is let go. */
  function drag(event: PointerEvent, onMove: (dy: number) => void, onDone: () => void) {
    const startY = event.clientY;
    const target = event.currentTarget as HTMLElement;
    target.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => onMove(e.clientY - startY);
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      onDone();
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
  }

  function dragShare(event: PointerEvent) {
    const from = filesShare;
    const height = bodyHeight || 1;
    drag(
      event,
      (dy) => (filesShare = Math.min(Math.max(from + dy / height, 0.2), 0.8)),
      () => keepNumber(SHARE_KEY, Math.round(filesShare * 1000) / 1000),
    );
  }

  /** The part of the open file staged in part that the other side holds. */
  const openFile = $derived(shown?.kind === "file" ? shown : null);
  const openUnstaged = $derived(openFile ? ([...conflicted, ...unstaged].find((f) => f.path === openFile.path) ?? null) : null);
  const openStaged = $derived(openFile ? (stagedByPath.get(openFile.path) ?? null) : null);
  /** Files of every file of a side shown, with their lines, for the heading over them. */
  const sideFiles = $derived.by(() => {
    if (shown?.kind !== "all" && shown?.kind !== "files") return [];
    if (shown.kind === "files") {
      const chosen = new Set(shown.paths);
      return (shown.side === "staged" ? staged : shown.list ? filesOf(keyOf(shown.list)) : shown.untracked ? untracked : tracked).filter((f) => chosen.has(f.path));
    }
    return shown.side === "staged" ? shownStaged : shown.list ? listOf(keyOf(shown.list)) : shown.untracked ? shownUntracked : [...shownConflicted, ...shownTracked];
  });
  const diffProps = $derived({
    color, counted: tree?.counted !== false, staged, tracked, untracked, conflicted, stagedByPath,
    picker, onShow: show, onResolve, unstage, stageAndNext,
    hunkChip: lists?.lists.length ? hunkChip : null, onHunkChip: openHunkMenu,
  });
</script>

{#snippet fileRow(file: FileChange, group: List | "conflicted", inline: boolean)}
  {@const other = group === "staged" ? unstagedByPath.get(file.path) : unstagedList(group) ? stagedByPath.get(file.path) : undefined}
  {@const share = unstagedList(group) ? shareOf(lists, file.path, idOf(group)) : null}
  <ChangesFileRow {file} {group} {inline}
    strong={inline && (!formOpen || !emptyCommit) && (formOpen && draft.changelist ? group === keyOf(draft.changelist) : group === "staged")} on={group !== "conflicted" && ticksOf(group).has(file.path)}
    open={isOpen(file, group)} moving={dragging?.group === group && dragging.files.includes(file)}
    dragging={!!dragging} counted={lined(file, sideOf(group))} {modClick}
    stageBlocked={indexBlocked || !!confirm.request}
    partialTitle={other ? (group === "staged" ? `Staged in part: ${counts(file, "staged")} go into the commit, ${counts(other, "unstaged")} stay out` : `Staged in part: ${counts(other, "staged")} go into the commit, ${counts(file, "unstaged")} stay out`) : null}
    share={share ? { runs: share.runs, total: share.total, title: `${share.runs} of its ${share.total} changes are here; the other${share.total - share.runs === 1 ? " is" : "s are"} in ${share.others.map((id) => listName(lists, id)).join(" and ")}` } : null}
    events={{
      tick: (e) => { if (group !== "conflicted" && !dragged) tickFile(group, file.path, e.shiftKey); },
      open: (e) => rowClick(e, file, group), drag: (e) => dragFile(e, file, group),
      stageAction: group === "staged" ? () => unstage([file])
        : group === "unstaged" || group === "untracked" ? () => stageIn(group, [file]) : undefined,
      menu: (e) => openFileMenu(e, file, group), discard: () => discardIn(group, [file]),
      keyDown: onFilesKey, keyUp: onFilesKeyUp,
    }} />
{/snippet}

{#snippet fileList(files: FileChange[], group: List | "conflicted", view?: HistoryFilesViewport)}
  {@const limit = listed[group] ?? LIST_STEP}
  {@const rows = groupTreeRows.get(group)}
  {#snippet controls(folder: FileTreeFolder<FileChange>)}
    {#if group !== "conflicted"}
      {@const paths = folder.files.map((file) => file.path)}
      {@const count = paths.filter((path) => ticksOf(group).has(path)).length}
      <ChangesCheckbox on={count === paths.length} some={count > 0 && count < paths.length}
        label={`Select files in ${folder.path}`} title={`Select files in ${folder.path}`}
        onclick={(event) => {
          keysTo(event, ".folder-name");
          tickAll(group, paths);
        }} />
    {/if}
  {/snippet}
  <ChangesFileList {files} {group} {view} {limit} step={LIST_STEP}
    tree={rows ? {
      rows, controls, onToggle: toggleFolder,
      onOpen: (file) => { onActivate?.(); show(fileShown(file.path, group)); },
      onSelect: group === "conflicted" ? undefined : (folder) => tickAll(group, folder.files.map((file) => file.path)),
      onMenu: group === "conflicted" ? undefined : (event, folder) => openFileMenu(event, folder.files[0], group, folder.files),
    } : undefined}
    onMore={() => (listed = { ...listed, [group]: (listed[group] ?? LIST_STEP) + LIST_STEP })}>
    {#snippet row(file)}{@render fileRow(file, group, !!view)}{/snippet}
  </ChangesFileList>
{/snippet}

{#snippet dropRow(label: string)}
  <div class="drop-row" aria-hidden="true">
    <svg class="icon" viewBox="0 0 16 16"><path d="M8 3v9M4.5 8.5 8 12l3.5-3.5" /></svg>{label}
  </div>
{/snippet}

{#if showDetails}
<div class="panel">
  <div class="head">
    <div class="heading">
      <h1>
        <span class="head-title" title={row?.summary}>{row?.summary ?? "Changes"}</span>
        {#if branch}
          <span class="branch" style:color={plate(color)} style:background={tint(color, "head")} style:box-shadow={`inset 0 0 0 1px color-mix(in srgb, ${lane(color)} var(--tint-head-border), transparent)`} title={branch}>
            <svg class="icon tiny" viewBox="0 0 16 16"><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5.5" r="1.5" /><path d="M4.5 5v6M11.5 7c0 3-7 2-7 4" /></svg>
            <span class="branch-name">{branch}</span>
          </span>
        {/if}
      </h1>
      {#if showSummary && tree}
        <span class="sub">{worktreeCountParts(summaryCounts).map((part) => part.text).join(" · ")}</span>
      {/if}
      {#if mainDiff}
        <div class="segmented part-switch" role="radiogroup" aria-label={toolbarFile ? `Which part of ${toolbarFile.path}` : "Which changes to review"}>
          <button role="radio" aria-checked={toolbarSide === "unstaged"} class:on={toolbarSide === "unstaged"} disabled={!!toolbarFile && !openUnstaged}
            onclick={() => showSide("unstaged")}
            aria-describedby={toolbarFile && fileCaption ? fileHelpId : undefined}
            title={!toolbarFile ? "Show unstaged changes" : openUnstaged ? fileCaption ?? "What stays out of the commit" : "Nothing of this file is left out of the commit"}>Unstaged</button>
          <button role="radio" aria-checked={toolbarSide === "staged"} class:on={toolbarSide === "staged"} disabled={!!toolbarFile && !openStaged}
            onclick={() => showSide("staged")}
            title={!toolbarFile ? "Show the next commit" : openStaged ? "What goes into the commit" : "Nothing of this file is staged yet"}>Staged</button>
          {#if toolbarFile && fileCaption}<span id={fileHelpId} hidden>{fileCaption}</span>{/if}
        </div>
      {/if}
    </div>
    <div class="panel-actions">
      {#if mainDiff && toolbarFile}
        <div class="file-tools"><DiffTools {whole} onToggleWhole={() => (whole = !whole)} working /></div>
      {/if}
      <FilePaneButtons bind:filter {color} />
      {#if panelActions}<div class="history-chrome">{@render panelActions()}</div>{/if}
    </div>
    {#if row}<div class="head-chain"><CommitChain {row} childIds={[]} {lookup} {onSelect} /></div>{/if}
  </div>
  {@render searchNote?.()}

  {#snippet commitPane()}
    <div class="commit-slot">
      <CommitForm bind:this={commitForm} bind:empty={emptyCommit} bind:formOpen compact={inHistory || paneMode === "diff"} onOpen={onCommitOpen} {draft} {branch} {color} {head} {locked} {staged} {unstaged} {conflicted} {amendedCount} {stage} {onChanged} {onResolve} {operationInProgress} blockCommit={indexBlocked} lists={lists?.lists ?? null} listFiles={grouped.lists} />
    </div>
  {/snippet}

  <div class="body" class:stacked class:files-only={!inHistory && paneMode === "files"} class:diff-only={inHistory || paneMode === "diff"} bind:clientWidth={bodyWidth} bind:clientHeight={bodyHeight}
    style:--files-share={`${Math.round(filesShare * 100)}%`}
    style:--selection-fill={tint(color, "head")} style:--selection-border={`color-mix(in srgb, ${lane(color)} var(--tint-head-border), transparent)`}>
    {#each (inHistory ? [commitPane] : paneMode === "files" ? [commitPane, filesPane] : [filesPane, commitPane]) as pane (pane)}
      {@render pane()}
    {/each}
    {#if !inHistory && paneMode === "both" && !stacked}<button class="vertical-splitter" title="Drag to resize" tabindex="-1" style:left={`${filesWidth(bodyWidth) - 4}px`} onpointerdown={(e) => resizeFiles(e, bodyWidth)} aria-label="Resize the files"></button>{/if}
    {#if allDiffs}
      <div class="diff" aria-label="Diff" style:--lane={lane(color)}>
        <div class="all-changes diff-toolbar">
          <div class="heading-slot" style:--file-deletion-width={fileDeletionWidth([], diffLineTotals?.del)}>
            <DiffSectionHeading
              label="All Changes"
              expanded={anySectionExpanded}
              disabled={totalLoadedSectionDiffs === 0}
              onToggle={foldAllSections}
            >
              {#snippet meta()}
                <span>{diffFileCount.toLocaleString()}</span>
                {#if diffLineTotals}
                  <span title={diffLineTotals.uncounted ? "Some new files still have no line counts" : undefined}>
                    <FileLineCounts add={diffLineTotals.add} del={diffLineTotals.del} />
                  </span>
                {:else if diffFileCount}
                  <span>Counting…</span>
                {/if}
              {/snippet}
            </DiffSectionHeading>
          </div>
          {#if visibleSections.length}
            <nav class="section-jumps" aria-label="Jump to diff section">
              {#each visibleSections as { key, title, files } (key)}
                <button class="button mini text" type="button" title={title} onclick={() => jumpToSection(key)}>
                  <span class="jump-name">{title}</span> <span>{files.length.toLocaleString()}</span>
                </button>
              {/each}
            </nav>
          {/if}
          <FoldAll onFold={foldAllSections} disabled={totalLoadedSectionDiffs === 0} />
          <DiffTools {whole} onToggleWhole={() => (whole = !whole)} working />
        </div>
        <div class="all-diffs" bind:this={allDiffsScroller} use:diffScroll={color}>
          {#if error}<p class="empty" role="alert">{error}</p>{/if}
          {#if amending}
            <div class="wide-amend">
              <div class="amend-files">
                <ChangesAmendFiles files={wideLastFiles} total={lastFiles.length} opened={lastOpen}
                  expanded={lastExpanded} onToggle={() => (lastExpanded = !lastExpanded)}
                  onOpen={(path) => openLast(lastOpen === path ? null : path)} />
              </div>
              {#if lastExpanded && lastOpen && wideLastFiles.some((file) => file.path === lastOpen)}
                <DiffView diffs={lastDiffs} {color} {whole} onToggleWhole={() => (whole = !whole)} tools={false} compactFileHeaders />
              {/if}
            </div>
          {/if}
          {#if tree && !diffFileCount && !(diffNeedle && amending && wideLastFiles.length)}
            <p class="empty">{fileCount ? "No files match the filter." : "No uncommitted changes."}</p>
          {/if}
          {#each visibleSections as { key, title, group, files, read } (key)}
            {@const list = idOf(group)}
            {@const progress = groupFeedback(group)}
            {@const sectionExpanded = sectionDiffs[key]?.hasExpanded() ?? false}
            <div class="diff-section" bind:this={sectionEls[key]}>
              <div class="section-head" role="group" aria-label={`${title} changes`} tabindex="-1" bind:this={sectionHeadEls[key]}>
                <DiffSectionHeading
                  label={title}
                  expanded={sectionExpanded}
                  disabled={read.diffs.length === 0}
                  title={sectionExpanded ? `Collapse all ${title} files` : `Expand all ${title} files`}
                  onToggle={(fold) => sectionDiffs[key]?.setAll(fold)}
                >
                  {#snippet meta()}{files.length.toLocaleString()}{/snippet}
                </DiffSectionHeading>
                {#if key === "Conflicted"}
                  {#if onResolve}<button class="button mini text section-action" onclick={onResolve}>Resolve…</button>{/if}
                {:else if key === "Staged"}
                  <button class="button mini text section-action" disabled={indexBlocked || needle !== diffNeedle}
                    onclick={() => unstage(files)}>{progress ?? "Unstage All"}</button>
                {:else}
                  <button class="button mini text section-action" disabled={indexBlocked || needle !== diffNeedle}
                    aria-label={progress ?? `Stage all visible files in ${title}`} onclick={() => stageIn(group, files)}>{progress ?? "Stage All"}</button>
                  {#if list}<button class="button mini text section-commit" disabled={indexBlocked} aria-label={`Commit “${title}”…`} onclick={() => commitList(list)}>Commit…</button>{/if}
                {/if}
              </div>
              <ChangesDiff
                {...diffProps}
                bind:this={sectionDiffs[key]}
                embedded
                blocked={indexBlocked || !read.diffReady}
                feedback={indexFeedbackIn(group, read)}
                act={(request) => act(request, group === "conflicted" ? undefined : group, read)}
                shown={read.diffsOf}
                diffs={read.diffs}
                diffsOf={read.diffsOf}
                pending={read.pending}
                error={null}
                diffError={read.diffError}
                onRetry={read.canRetry ? () => read.retry() : undefined}
                lastOpen={null}
                lastDiffs={[]}
                needle=""
                bind:whole
                bind:sel
                openUnstaged={null}
                openStaged={null}
                sideFiles={files}
                fileFolds={fileFoldsFor(key)}
                onMore={() => read.loadMore()}
                stage={(chosen) => stageIn(group, chosen)}
                discard={(chosen) => discardIn(group, chosen)}
                listParts={key === "Unstaged" || list ? partsByList.get(list) : undefined}
                onFileMenu={(e, d, s) => openDiffFileMenu(e, d, s, key, group)}
                menuPath={menu?.owner === key ? (menu.path ?? null) : null}
              />
            </div>
          {/each}
        </div>
      </div>
    {/if}
    <div class="diff" class:pane-hidden={!mainDiff} aria-label="Diff">
      <ChangesDiff
        {...diffProps}
        blocked={indexBlocked || !reads.diffReady}
        feedback={indexFeedbackIn(shownGroup, reads)}
        act={(request) => act(request, shownGroup ?? undefined, reads)}
        {shown}
        {diffs}
        {diffsOf}
        {pending}
        {error}
        diffError={reads.diffError}
        onRetry={reads.canRetry ? () => reads.retry() : undefined}
        lastOpen={paneMode === "both" ? lastOpen : null}
        {lastDiffs}
        {needle}
        bind:whole
        bind:sel
        bind:scroller={diffScroller}
        bind:headerHeight={diffHeaderHeight}
        {openUnstaged}
        {openStaged}
        {sideFiles}
        fileFolds={mainFileFolds}
        onMore={() => reads.loadMore()}
        stage={stageShown}
        discard={discardShown}
        listTitle={shown?.kind === "all" && shown.list ? listName(lists, shown.list) : null}
        onFileMenu={(e, d, s) => openDiffFileMenu(e, d, s, "main")}
        menuPath={menu?.owner === "main" ? (menu.path ?? null) : null}
      />
    </div>
  </div>
</div>
{/if}

{#if dragging}
  {@const one = dragging.files.length === 1 ? splitPath(dragging.files[0].path) : null}
  <div class="ghost" aria-hidden="true" style:left="{dragging.x + 12}px" style:top="{dragging.y - 14}px">
    {#if one}
      {@const b = badge[dragging.files[0].status]}
      <span class="badge {b.tone}">{b.text}</span><span class="path"><span class="dir">{one.dir}</span>{one.name}</span>
    {:else}
      <span class="path">{dragging.files.length} files</span>
    {/if}
  </div>
{/if}

{#if menu}
  <Menu x={menu.x} y={menu.y} alignRight={menu.alignRight} label={menu.label} entries={menu.entries} onClose={() => (menu = null)} />
{/if}

  {#snippet filesPane(view?: HistoryFilesViewport)}
    <div class="files" class:pane-hidden={paneMode === "diff"} class:history-file-list={!!view} use:registerHistoryFiles={view} bind:this={filesBox} aria-label="Working copy" data-steps use:tabStepper={stepper} class:dragging={!!dragging} style:--file-deletion-width={deletionWidth} style:--changes-row-cursor={dragging ? "grabbing" : null} style:width={view || stacked || paneMode !== "both" ? null : `${filesWidth(bodyWidth)}px`}>
      <div class="tools" style:height={!view && paneMode === "both" && !stacked && !toolbarFile && (shown || lastOpen) ? `${diffHeaderHeight}px` : null}>
        {#if paneMode !== "diff"}<div class="filter"><FileFilter bind:value={filter} {color} /></div>{/if}
        {#if showListMode}<FileListMode />{/if}
        <button class="button icon-only small" onclick={() => newList()} aria-label="New Changelist…" title="New Changelist: a named group of unstaged changes, committed on its own">
          <svg class="icon" viewBox="0 0 16 16"><path d="M2.5 4h7M2.5 8h7M2.5 12h4.5M12 9.5v5M9.5 12h5" /></svg>
        </button>
      </div>

      <div class="lists" class:history-file-guide={!!view && !listView.tree} data-drop={dragging?.group === "staged" ? "unstaged" : undefined}>
        {#if (view || paneMode === "files") && error}<p class="empty" role="alert">{error}</p>{/if}
        {#if view && !tree && !error}<p class="empty" role="status">Reading working copy…</p>{/if}
        {#if shownConflicted.length}
          <div class="group">
            <div class="ghead diff-list-row diff-list-group"><span class="gtitle conflicted">Conflicted</span><span class="n">{shownConflicted.length}</span></div>
            {@render fileList(shownConflicted, "conflicted", view)}
          </div>
        {/if}
        <div class="group" class:drop={canDrop("unstaged")} class:over={dropOn === "unstaged"} data-drop="unstaged">
          <ChangesGroupHeading group={"unstaged"} files={shownTracked} total={tracked.length} {color} {needle}
            blocked={indexBlocked} feedback={groupFeedback("unstaged")}
            expanded={!shut.unstaged} selected={isAll("unstaged")} ticked={ticksOf("unstaged")} picked={pickedUnstaged}
            events={{ open: (e) => openGroup(e, "unstaged"), toggle: () => { shut.unstaged = !shut.unstaged; },
              selectAll: () => tickAll("unstaged", shownTracked.map((f) => f.path)), keyDown: onFilesKey, keyUp: onFilesKeyUp,
              picked: () => actOnPicked("unstaged"), all: () => stageIn("unstaged", shownTracked),
              discard: () => discardIn("unstaged", pickedUnstaged),
              menu: openUnstagedMenu,
            }} />
          {#if dragging?.group === "staged"}{@render dropRow("Drop to Unstage")}{/if}
          {#if !shut.unstaged}
            {@render fileList(shownTracked, "unstaged", view)}
            {#if !shownTracked.length}
              <p class="empty">{needle && tracked.length ? "No unstaged files match the filter." : grouped.lists.some((g) => g.files.length) ? "Every edit is in a changelist." : untracked.length ? "No edits to tracked files." : "Nothing left to stage."}</p>
            {/if}
          {/if}
        </div>
        {#each shownLists as g (g.list.id)}
          <!-- A changelist: some of the unstaged changes, under the name it was given. -->
          {@const key = keyOf(g.list.id)}
          {@const all = isAll("unstaged", false, g.list.id)}
          {@const open = !shut[key]}
          {@const picked = pickedFiles(key)}
          <div class="group" class:drop={canDrop(key)} class:over={dropOn === key} data-drop={key}>
            <ChangesGroupHeading group={key} files={g.shown} total={g.files.length} {color} {needle}
            blocked={indexBlocked} feedback={groupFeedback(key)}
            expanded={open} selected={all} ticked={ticksOf(key)} picked={picked} changelist={g.list} active={lists?.active === g.list.id}
            events={{ open: (e) => openGroup(e, key), toggle: () => { shut = { ...shut, [key]: open }; },
              selectAll: () => tickAll(key, g.shown.map((f) => f.path)), keyDown: onFilesKey, keyUp: onFilesKeyUp,
              picked: () => actOnPicked(key), all: () => commitList(g.list.id),
              discard: () => discardIn(key, picked),
              menu: (e) => openListMenu(e, g),
            }} />
            {#if open}
              {@render fileList(g.shown, key, view)}
              {#if !g.shown.length}
                <p class="empty">{needle && g.files.length ? "No files of this list match the filter." : "No changes yet: drag files here, or use Move to Changelist."}</p>
              {/if}
            {/if}
          </div>
        {/each}
        {#if untracked.length}
          <!-- New files Git does not track yet, apart from modifications to tracked files. -->
          <div class="group">
            <ChangesGroupHeading group={"untracked"} files={shownUntracked} total={untracked.length} {color} {needle}
            blocked={indexBlocked} feedback={groupFeedback("untracked")}
            expanded={untrackedOpen} selected={isAll("unstaged", true)} ticked={ticksOf("untracked")} picked={pickedUntracked} foldDisabled={!!needle}
            events={{ open: (e) => openGroup(e, "untracked"), toggle: toggleUntracked,
              selectAll: () => tickAll("untracked", shownUntracked.map((f) => f.path)), keyDown: onFilesKey, keyUp: onFilesKeyUp,
              picked: () => actOnPicked("untracked"), all: () => stageIn("untracked", shownUntracked),
              discard: () => discardIn("untracked", pickedUntracked),

            }} />
            {#if untrackedOpen}
              {@render fileList(shownUntracked, "untracked", view)}
              {#if !shownUntracked.length}<p class="empty">No untracked files match the filter.</p>{/if}
            {/if}
          </div>
        {/if}
        <div class="group" class:drop={canDrop("staged")} class:over={dropOn === "staged"} data-drop="staged">
          <ChangesGroupHeading group={"staged"} files={shownStaged} total={staged.length} {color} {needle}
            blocked={indexBlocked} feedback={groupFeedback("staged")}
            expanded={!shut.staged} selected={isAll("staged")} ticked={ticksOf("staged")} picked={pickedStaged}
            events={{ open: (e) => openGroup(e, "staged"), toggle: () => { shut.staged = !shut.staged; },
              selectAll: () => tickAll("staged", shownStaged.map((f) => f.path)), keyDown: onFilesKey, keyUp: onFilesKeyUp,
              picked: () => actOnPicked("staged"), all: () => unstage(shownStaged),

            }} />
          {#if dragging && dragging.group !== "staged"}{@render dropRow("Drop to Stage")}{/if}
          {#if !shut.staged}
            {@render fileList(shownStaged, "staged", view)}
            {#if !shownStaged.length && !lastFiles.length}
              <p class="empty">{needle && staged.length ? "No staged files match the filter." : "Stage files or lines to add them to the next commit."}</p>
            {/if}
            {#if lastFiles.length}
              <ChangesAmendFiles files={lastFiles.filter(matches)} total={lastFiles.length} opened={showDetails ? lastOpen : null}
                {view} strong={!formOpen || !emptyCommit && !draft.changelist} onOpen={(path) => { onActivate?.(); openLast(path); }} onKeyDown={onFilesKey} onKeyUp={onFilesKeyUp} />
            {/if}
          {/if}
        </div>
      </div>
    </div>

    {#if stacked}
      <button class="grip" tabindex="-1" onpointerdown={dragShare} aria-label="Resize the files and the diff" title="Drag to resize"></button>
    {/if}
  {/snippet}

<style>
  .files.history-file-list {
    --history-group-action-inset: calc(var(--space-2) + 22px);
    border: 0;
  }
  .history-file-list .lists { overflow: visible; scrollbar-gutter: auto; padding: 0; }
  .history-file-list .lists :global(.diff-list-row:has(> [role="checkbox"])) {
    position: relative;
    padding-inline-end: var(--history-group-action-inset);
  }
  .history-file-list .lists :global(.diff-list-row > [role="checkbox"]) {
    position: absolute;
    inset-inline: auto var(--space-2);
    inset-block-start: calc(50% - 7px);
    margin: 0;
  }
  .history-file-list .lists :global(.diff-list-file > .row-actions) {
    inset-inline-end: calc(var(--space-2) + 18px);
  }
  .history-file-list .tools {
    padding: 3px var(--space-1) 1px;
    gap: calc(var(--history-group-action-inset) - var(--space-1) - var(--history-file-row-height));
  }
  .history-file-list .tools .button {
    width: var(--history-file-row-height);
    height: var(--history-file-row-height);
  }
  .history-file-list .group + .group { margin-top: 0; }
  .history-file-list .empty {
    display: flex;
    align-items: center;
    min-height: var(--history-file-row-height);
    padding-block: 0;
  }
  .panel {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    container: changes-panel / size;
  }
  .history-chrome {
    display: flex;
    gap: 2px;
    margin-inline-start: var(--space-1);
    padding-inline-start: var(--space-1);
    border-inline-start: 1px solid var(--sep);
  }
  .head {
    min-height: 40px;
    padding: var(--space-2) var(--space-2) var(--space-2) var(--space-4);
    display: grid;
    grid-template: "meta chain actions" / fit-content(45%) minmax(0, 1fr) max-content;
    align-items: center;
    flex-shrink: 0;
    gap: var(--space-2) var(--space-4);
    border-bottom: 1px solid var(--sep);
  }
  .heading {
    grid-area: meta;
    min-width: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1) var(--space-3);
    min-height: 22px;
  }
  .panel-actions {
    grid-area: actions;
    display: flex;
    align-items: center;
    gap: 2px;
    justify-self: end;
  }
  .head-chain {
    grid-area: chain;
    min-width: 0;
  }
  @container changes-panel (width < 900px) {
    .head {
      grid-template: "meta actions" "chain chain" / minmax(0, 1fr) max-content;
    }
  }
  @container changes-panel (width < 460px) {
    .head {
      grid-template: "meta" "actions" "chain" / minmax(0, 1fr);
    }
  }
  .file-tools {
    padding-right: var(--space-2);
    margin-right: var(--space-1);
    border-right: 1px solid var(--sep);
  }
  .part-switch {
    flex-shrink: 0;
  }
  .part-switch button:disabled {
    opacity: 0.45;
    cursor: default;
  }
  h1 {
    display: flex;
    align-items: center;
    min-width: 0;
    white-space: nowrap;
    margin: 0;
    font-size: var(--text-heading);
    font-weight: 600;
    line-height: 1.3;
  }
  .head-title {
    min-width: 0;
  }
  .head-title, .branch-name {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .branch {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    gap: 4px;
    height: 20px;
    margin-left: 6px;
    padding: 0 8px;
    border-radius: var(--radius-pill);
    font-size: var(--text-small);
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
  }
  .tiny {
    width: 12px;
    height: 12px;
    flex-shrink: 0;
  }
  .sub {
    min-width: 0;
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .body {
    position: relative;
    flex: 1;
    min-height: 0;
    min-height: min(120px, 30cqh);
    display: grid;
    --commit-row: minmax(0, max-content);
    --content-row: minmax(min(88px, 30cqh), 1fr);
    grid-template-columns: auto minmax(0, 1fr);
    grid-template-rows: var(--commit-row) var(--content-row);
    grid-template-areas: "files commit" "files diff";
  }
  .body:is(.stacked, .files-only, .diff-only) {
    grid-template-columns: minmax(0, 1fr);
  }
  .body.files-only {
    grid-template-areas: "commit" "files";
  }
  .body.diff-only {
    grid-template-areas: "commit" "diff";
  }
  .body.stacked {
    --review-space: 138px;
    grid-template-areas: "files" "splitter" "commit" "diff";
    grid-template-rows: clamp(36px, calc(100% - var(--review-space)), var(--files-share)) auto var(--commit-row) var(--content-row);
  }
  .stacked:has(.commit-slot > :global(.commit)) {
    --review-space: 240px;
  }
  .body:not(.stacked) {
    --changes-content-top: var(--space-2);
  }
  .files {
    grid-area: files;
    min-height: 0;
    display: flex;
    flex-direction: column;
    border-right: 1px solid var(--sep);
  }
  .files-only .files {
    width: 100%;
    border-right: 0;
  }
  .files.pane-hidden, .diff.pane-hidden {
    display: none;
  }
  .commit-slot {
    grid-area: commit;
    min-height: 0;
    container: commit-pane / inline-size;
    display: flex;
    flex-direction: column;
  }
  .stacked .commit-slot {
    border-top: 1px solid var(--sep);
  }
  .all-diffs {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    --diff-first-file-top: 6px;
  }
  .all-changes, .section-head {
    display: flex;
    align-items: center;
  }
  .all-changes {
    gap: 10px;
    min-height: 34px;
    padding-top: var(--space-2);
    padding-bottom: var(--space-1);
    flex-shrink: 0;
  }
  .heading-slot {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
  }
  .section-jumps {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
    min-width: 0;
  }
  .section-jumps .button {
    gap: 5px;
    border-radius: var(--radius-m);
    font-size: var(--text-caption);
  }
  .section-jumps .button .jump-name {
    min-width: 0;
    max-width: 18ch;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .section-jumps .button span {
    color: var(--text2);
  }
  .section-head:focus {
    outline: none;
  }
  .section-jumps .button:focus-visible,
  .section-head:focus-visible :global(.diff-section-heading) {
    outline: 1px solid color-mix(in srgb, var(--lane) var(--diff-bar-border), transparent);
    outline-offset: -1px;
    box-shadow: none;
    background-color: color-mix(in srgb, var(--lane) var(--diff-bar-fill), transparent);
  }
  @media (forced-colors: active) {
    .section-jumps .button:focus-visible,
    .section-head:focus-visible :global(.diff-section-heading) {
      outline-color: Highlight;
    }
  }
  .wide-amend {
    border-bottom: 1px solid var(--sep);
  }
  .amend-files {
    padding: 2px var(--diff-file-inset);
  }
  .section-head {
    min-height: 22px;
    padding: 0 var(--diff-file-inset);
  }
  .section-action {
    flex-shrink: 0;
    margin-left: auto;
  }
  .section-commit {
    flex-shrink: 0;
    margin-left: var(--space-1);
  }
  .diff-section:not(:last-child) {
    --diff-last-file-bottom: 1px;
  }
  .diff-section + .diff-section {
    margin-top: 5px;
  }
  @container changes-panel (width < 620px) {
    .all-changes {
      flex-wrap: wrap;
      row-gap: var(--space-1);
    }
    .section-jumps {
      flex-basis: 100%;
      order: 1;
    }
  }
  @container changes-panel (width < 420px) {
    .all-changes {
      --diff-tool-width: 22px;
      gap: 0;
      padding-inline-end: var(--space-2);
    }
    .all-changes .heading-slot {
      flex-basis: 100%;
    }
    .all-changes :global(.label) {
      font-size: var(--text-caption);
      letter-spacing: normal;
    }
  }
  .stacked .files {
    border-right: 0;
    overflow-y: auto;
  }
  .stacked .lists {
    flex: none;
    overflow: visible;
  }
  .diff {
    grid-area: diff;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .lists {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    scrollbar-gutter: stable;
    padding: var(--changes-content-top, 0px) var(--space-2) var(--space-1);
  }
  .group {
    display: flex;
    flex-direction: column;
  }
  .group + .group {
    margin-top: var(--space-2);
  }
  .drop {
    outline: 1.5px dashed var(--accent);
    outline-offset: -1px;
    border-radius: var(--radius-m);
  }
  .drop.over {
    background: var(--accent-quiet);
  }
  .drop-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    height: 28px;
    padding: 0 var(--space-3);
    font-size: var(--text-small);
    font-weight: 600;
    color: var(--accent-ink);
  }
  .drop-row .icon {
    width: 14px;
    height: 14px;
  }
  .files.dragging {
    cursor: grabbing;
    user-select: none;
  }
  .ghost {
    position: fixed;
    z-index: 50;
    display: flex;
    align-items: center;
    gap: 8px;
    max-width: 280px;
    height: 28px;
    padding: 0 14px 0 10px;
    border-radius: var(--radius-m);
    background: var(--sheet);
    box-shadow: var(--shadow-pop);
    font-size: var(--text-body);
    color: var(--text);
    pointer-events: none;
  }
  .grip {
    grid-area: splitter;
    height: 9px;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: row-resize;
  }
  .grip::after {
    content: "";
    width: 28px;
    height: 3px;
    border-radius: var(--radius-pill);
    background: var(--sep);
  }
  .grip:hover::after {
    background: var(--text2);
  }
  .ghead {
    gap: 2px;
    padding: 0 var(--space-1) 0 2px;
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }
  .gtitle {
    font-weight: 700;
  }
  .gtitle.conflicted {
    color: var(--red);
    padding-left: 44px;
  }
  .ghead .n {
    letter-spacing: normal;
    text-transform: none;
  }
  .ghead {
    container-type: inline-size;
  }
  .n {
    font-weight: 400;
  }
  .empty {
    margin: 0;
    padding: var(--space-1) var(--space-3) var(--space-1) 26px;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .ghead {
    position: relative;
  }
  .tools {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: var(--space-3) var(--space-3) var(--space-1);
    flex-shrink: 0;
  }
  .filter {
    flex-grow: 1;
    min-width: 0;
  }
  .segmented button {
    height: 22px;
    min-width: 58px;
    padding: 0 10px;
    font-size: var(--text-small);
    font-weight: 500;
    white-space: nowrap;
  }
  .badge {
    width: 16px;
    height: 16px;
    border-radius: var(--radius-xs);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: var(--text-caption);
    font-weight: 700;
    flex-shrink: 0;
  }
  .badge.orange {
    background: var(--orange-soft);
    color: var(--orange);
  }
  .badge.green {
    background: var(--green-soft);
    color: var(--green);
  }
  .badge.red {
    background: var(--red-soft);
    color: var(--red);
  }
  .path {
    flex-grow: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: left;
  }
  .dir {
    color: var(--text2);
  }
</style>
