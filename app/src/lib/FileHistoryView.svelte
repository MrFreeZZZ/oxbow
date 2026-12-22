<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import LucideIcon from "./LucideIcon.svelte";
  import { canAlignReplacements } from "./diffRows";
  import { useRepoScope } from "./repoScope";
  import { cancelDiffEndAnchor, diffScroll } from "./diffScroll";
  // File History: the commits that changed one file, across renames, with either what each one
  // changed (Changes) or who last changed every line (Blame). A line number shows every commit
  // that changed that line (git log -L).

  import { tick, untrack } from "svelte";
  import { stopped } from "./api";
  import { FindQuery } from "./findQuery.svelte";
  import { EMPTY_RANGES, SYNTAX_BLOCK_LINES, syntaxLanguage } from "./browseCodeSyntax";
  import { blameHighlight } from "./blameHighlight";
  import { reactiveSlot } from "./syntaxSlot.svelte";
  import { ancestors } from "./commits";
  import { diffSyntaxTheme, diffSettings, prefs, wholeByDefault } from "./prefs.svelte";
  import { syntaxClass, tokenClass } from "./syntaxPaint";
  import type { Blame, FileCommit, FileDiff, FileHistory, History, HistoryRow, LocalVersion } from "./types";
  import { initials, lane, person, relativeTime, shortId, splitPath, tint } from "./format";
  import { occurrences, paintWithSyntax } from "./syntax";
  import TextFilterNotice from "./TextFilterNotice.svelte";
  import DiffView from "./DiffView.svelte";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import WorkingCopyPanel from "./WorkingCopyPanel.svelte";
  import { commitFileEntries as commitFileEntriesInRepo, copyMenu, openMenuWithKey, saveFilePatchItem } from "./changesMenu";
  import Lazy, { BLOCK, matchesIn, placeOf, type FindHits } from "./Lazy.svelte";
  import LocalVersionView from "./LocalVersionView.svelte";
  import { countsOf, keyOf, NEWEST_SAVED, whenSaved } from "./localHistory";
  import { localVersionEntries as localVersionEntriesInRepo } from "./localHistoryMenu";
  import { bytes } from "./unusual";
  import { workingFileAction } from "./openFile";
  import { openWorkingFile as openWorkingFileInRepo, watchWorkingFiles as watchWorkingFilesInRepo } from "./openFile.svelte";

  const scope = useRepoScope();
  const { api, nav, confirm } = scope;
  const commitFileEntries = commitFileEntriesInRepo.bind(null, scope);
  const localVersionEntries = localVersionEntriesInRepo.bind(null, scope);
  const openWorkingFile = openWorkingFileInRepo.bind(null, scope);
  const watchWorkingFiles = watchWorkingFilesInRepo.bind(null, scope);

  let {
    history,
    path,
    base,
    start,
    lookup,
    copy,
    version = 0,
  }: {
    history: History;
    path: string;
    /** The revision the list walks back from; null for HEAD. */
    base: string | null;
    /** The commit to select first; the latest change in the list when missing. */
    start: string | null;
    lookup: (id: string) => HistoryRow | undefined;
    copy: (text: string) => void;
    /** Goes up on every reload, so Compare with Working Copy follows the file on disk. */
    version?: number;
  } = $props();

  let file = $state<FileHistory | null>(null);
  let error = $state<string | null>(null);
  let selected = $state<string | null>(null);
  let showElsewhere = $state(false);
  /** Blame's revision: HEAD, or a commit (Blame Before / Blame Here), and the file's path there. */
  let at = $state<{ rev: string; path: string } | null>(null);
  let blameCode = $state.raw<ReturnType<typeof blameHighlight> | undefined>();
  let blameError = $state<string | null>(null);
  /** A line picked for its history, and the commits that changed it. */
  let line = $state<{ no: number; ids: string[] } | null>(null);
  /** Counts the asks for a line's history, so only the latest one lands. */
  let lineAsk = 0;
  /** The request of `nav.file` the file has been brought back to. */
  let brought = $state(-1);
  let diffs = $state.raw<FileDiff[]>([]);
  let whole = $state(wholeByDefault());
  let list = $state<HTMLDivElement>();
  let main = $state<HTMLElement>();
  /** Commits that added or removed the text being found (git log -S); null while there is none. */
  let finding = $state<{ text: string; ids: string[] } | null>(null);
  /** Local History: the versions saved since the file was committed, newest first. */
  let saved = $state<LocalVersion[]>([]);
  /** The saved version shown in place of a commit's change. */
  let savedPick = $state<LocalVersion | null>(null);
  let savedComparing = $state(false);
  let allSaved = $state(false);
  /** Saved versions listed before Show All. */
  const SAVED_SHOWN = 5;

  const mode = $derived(nav.fileMode);
  // Changes or Blame shows its own again.
  $effect(() => {
    mode;
    untrack(() => {
      comparing = null;
      closeVersionComparison();
    });
  });
  const all = $derived(file ? [...(showElsewhere ? file.elsewhere : []), ...file.commits] : []);
  const byId = $derived(new Map(all.map((c) => [c.id, c])));
  const pick = $derived(selected ? (byId.get(selected) ?? null) : null);
  const headName = $derived(history.head.branch ? `${history.head.branch} (HEAD)` : "HEAD");

  // Every reload hands over a new history object; these change only when what they stand for does.
  const historyKey = $derived(history.key);
  const headCommit = $derived(history.head.commit);

  // A new file, or a reload that moved a branch, a tag or HEAD, reads the history again. A reload
  // that only saw other files change (focus, staging) leaves it: `key` stays the same.
  $effect(() => {
    const p = path;
    historyKey;
    const rev = base;
    let current = true;
    error = null;
    api.fileHistory(p, rev, LOG).then(
      (h) => {
        if (!current) return;
        file = h;
        if (compareSelection) {
          const id = compareSelection.id;
          const onBranch = h.commits.find((c) => c.id === id);
          compareSelection = onBranch ?? h.elsewhere.find((c) => c.id === id) ?? null;
          if (compareSelection && !onBranch) showElsewhere = true;
        }
        menu = null;
        if (!selected || (!h.commits.some((c) => c.id === selected) && !h.elsewhere.some((c) => c.id === selected))) {
          const wanted = start && (h.commits.some((c) => c.id === start) || h.elsewhere.some((c) => c.id === start)) ? start : h.commits[0]?.id ?? null;
          if (wanted && h.elsewhere.some((c) => c.id === wanted)) showElsewhere = true;
          selected = wanted;
        }
      },
      (err) => {
        if (current && !stopped(err)) error = String(err);
      },
    );
    return () => { current = false; };
  });

  // The saved versions, again on every reload: a save in an editor is told as one. File History
  // opened for them starts on the newest.
  let startSaved = false;
  $effect(() => {
    if (start !== NEWEST_SAVED) return;
    nav.file?.seq;
    untrack(() => {
      // The list may still be another file's, read before this one was opened.
      const ready = saved.length > 0 && saved[0].path === path;
      startSaved = !ready;
      if (ready) pickSaved(saved[0]);
    });
  });
  $effect(() => {
    const p = path;
    version;
    api.localHistory(p).then(
      (list) => {
        if (path !== p) return;
        saved = list;
        if (startSaved && list.length) {
          startSaved = false;
          pickSaved(list[0]);
        } else if (savedPick) {
          // The same version, as read again; gone once it is no longer kept.
          const key = keyOf(savedPick);
          savedPick = list.find((v) => keyOf(v) === key) ?? null;
        }
      },
      () => {},
    );
  });

  function pickSaved(v: LocalVersion, compare = false) {
    savedPick = v;
    savedComparing = compare;
    comparing = null;
    closeVersionComparison();
  }

  // Another file starts over at HEAD.
  $effect(() => {
    path;
    at = null;
    line = null;
    lineAsk++;
  });

  const blameAt = $derived(at ?? { rev: "HEAD", path });

  // Back and Forward bring the file back as it was left: its commit, Blame's revision and the
  // line that was followed.
  $effect(() => {
    const goal = nav.file;
    if (!goal || goal.path !== path) return;
    untrack(() => {
      closeVersionComparison();
      if (goal.commit && file) {
        if (file.elsewhere.some((c) => c.id === goal.commit)) showElsewhere = true;
        if (byId.has(goal.commit)) selected = goal.commit;
      }
      at = goal.at ?? null;
      if (!goal.line) {
        line = null;
        lineAsk++;
        brought = goal.seq;
        return;
      }
      // The line's history loads first: until then the file isn't where Back brought it, and
      // saying so would make that in-between state a new place, dropping the ones ahead.
      void followLine(goal.line, goal.commit).finally(() => {
        if (nav.file?.seq === goal.seq) brought = goal.seq;
      });
    });
  });

  // How the file is now, for Back to come back to.
  $effect(() => {
    nav.fileHere = { path, commit: selected, at: at ? { ...at } : null, line: line?.no ?? null, seq: brought };
  });

  let loadedBlame = $state.raw<{ key: string; data: Blame } | null>(null);
  const blameSpaces = $derived(prefs.get("oxbow.blame.ignoreWhitespace"));
  const skipRevs = $derived(prefs.get("oxbow.blame.ignoreRevs"));
  const blameOptions = $derived({ ignoreWhitespace: blameSpaces, ignoreRevs: skipRevs });
  const blameKey = $derived(JSON.stringify([nav.repo, blameAt.path, blameAt.rev, blameAt.rev === "HEAD" ? headCommit : null, blameOptions]));
  const blame = $derived(loadedBlame?.key === blameKey ? loadedBlame.data : null);

  function clearBlame() {
    loadedBlame = null;
    // Drop the derived value even if the Blame pane stopped reading it.
    untrack(() => blame);
  }

  $effect(() => {
    if (mode !== "blame" || !scope.isActive()) {
      if (mode !== "blame" || untrack(() => loadedBlame?.key) !== blameKey) clearBlame();
      blameCode = undefined;
      return;
    }
    const target = blameAt;
    const options = blameOptions;
    const key = blameKey;
    const request = new AbortController();
    let frame = 0;
    let syntax: ReturnType<typeof blameHighlight> | undefined;
    blameError = null;
    const current = () => !request.signal.aborted && mode === "blame" && scope.isActive() && key === blameKey;
    function showCode(b: Blame) {
      if (b.lines.length && syntaxLanguage(b.path)) {
        syntax = blameHighlight(b, (block) => {
          const row = matchLine;
          if (!row || Math.floor((row - 1) / SYNTAX_BLOCK_LINES) !== block) return;
          void tick().then(() => {
            if (!request.signal.aborted && matchLine === row) markMatch(placeOf(hits, shownAt));
          });
        }, { slot: reactiveSlot, theme: untrack(diffSyntaxTheme) });
        // Lazy collects visible ranges first. Index them after the plain text paints.
        frame = requestAnimationFrame(syntax.enable);
      }
      blameCode = syntax;
    }
    const cached = untrack(() => blame);
    if (cached) showCode(cached);
    else {
      clearBlame();
      blameCode = undefined;
      void scope.blameRead.run(
        () => api.blame(target.path, target.rev, options, BLAME),
        (b) => {
          if (!current()) return;
          showCode(b);
          loadedBlame = { key, data: b };
        },
        (err) => {
          if (current() && !stopped(err)) blameError = String(err);
        },
        request,
      );
    }
    return () => {
      request.abort();
      scope.blameRead.cancel(request);
      cancelAnimationFrame(frame);
      syntax?.dispose();
    };
  });

  $effect(() => {
    const theme = diffSyntaxTheme();
    blameCode?.setTheme(theme);
  });

  $effect(() => {
    if (mode !== "changes" || !pick || versionComparison) return;
    const commit = pick;
    const wholeFile = whole;
    diffSettings();
    diffs = [];
    api.commitDiff(commit.id, commit.path, wholeFile, false, DIFF).then(
      (d) => {
        if (selected === commit.id && whole === wholeFile) diffs = d;
      },
      // A newer pick stopped it.
      () => {},
    );
  });

  /** Lanes of this view's reads: a newer read in a lane stops the older one. */
  const DIFF = "history-diff";
  const FULL = "history-full";
  const LOG = "history-log";
  const BLAME = "history-blame";
  const LINE = "history-line";
  const PICKAXE = "history-pickaxe";
  const VERSIONS = "history-versions";
  // Its reads stop when it closes, and Show Diff Anyway's when another commit is picked.
  $effect(() => () => {
    api.stopReads([DIFF, FULL, LOG, LINE, PICKAXE, VERSIONS]).catch(() => {});
  });
  $effect(() => {
    selected;
    untrack(() => api.stopReads([FULL]).catch(() => {}));
  });

  // Keep the selected commit in view in the list.
  $effect(() => {
    selected;
    requestAnimationFrame(() => list?.querySelector<HTMLElement>(".commit.on")?.scrollIntoView({ block: "nearest" }));
  });

  // Blame lines in runs of the same commit. `from` is the first line number (one-based).
  type Run = { commit: number; from: number; count: number };
  const blameIndex = $derived.by(() => {
    const runs: Run[] = [];
    const counts = new Map<string, number>();
    if (blame) {
      const { lines, commits } = blame;
      for (let from = 0; from < lines.length;) {
        const commit = lines[from].commit;
        let to = from + 1;
        while (to < lines.length && lines[to].commit === commit) to++;
        const count = to - from;
        runs.push({ commit, from: from + 1, count });
        const id = commits[commit].id;
        counts.set(id, (counts.get(id) ?? 0) + count);
        from = to;
      }
    }
    return { runs, counts };
  });
  /** Runs drawn together, near the visible part only: a few short ones make up a group of about
   *  a block's lines, and a long one is a group of its own, its lines drawn a block at a time. */
  const groups = $derived.by(() => {
    const out: { runs: Run[]; lines: number; long: boolean }[] = [];
    let open: (typeof out)[number] | null = null;
    for (const run of blameIndex.runs) {
      if (run.count > BLOCK) {
        out.push({ runs: [run], lines: run.count, long: true });
        open = null;
        continue;
      }
      if (!open || open.lines >= BLOCK) {
        open = { runs: [], lines: 0, long: false };
        out.push(open);
      }
      open.runs.push(run);
      open.lines += run.count;
    }
    return out;
  });

  /** Starts of the blocks a run of `count` lines is drawn in. */
  function starts(count: number): number[] {
    const out: number[] = [];
    for (let at = 0; at < count; at += BLOCK) out.push(at);
    return out;
  }

  const ages = $derived.by(() => {
    let min = Infinity;
    let max = -Infinity;
    for (const { time } of blame?.commits ?? []) {
      if (time < min) min = time;
      if (time > max) max = time;
    }
    return (time: number) => (max > min ? 0.2 + (0.8 * (time - min)) / (max - min) : 1);
  });
  const linesHere = $derived(selected ? (blameIndex.counts.get(selected) ?? 0) : 0);

  function colorOfCommit(id: string): number {
    return lookup(id)?.graph.color ?? 0;
  }

  function select(id: string) {
    selected = id;
    comparing = null;
    savedPick = null;
    closeVersionComparison();
  }

  /** Blame as of the commit before this one: who wrote the lines it changed. */
  function blameBefore(c: FileCommit) {
    const parent = c.parents[0];
    if (!parent) return;
    at = { rev: parent, path: c.oldPath ?? c.path };
    line = null;
    nav.fileMode = "blame";
  }

  function blameHere(c: FileCommit) {
    at = { rev: c.id, path: c.path };
    line = null;
    nav.fileMode = "blame";
  }

  async function lineHistory(no: number) {
    if (line?.no === no) {
      line = null;
      lineAsk++;
      return;
    }
    await followLine(no);
  }

  /** The commits that changed line `no`, with `prefer` selected if it is one of them, else the newest. */
  async function followLine(no: number, prefer: string | null = null) {
    if (line?.no === no) return;
    const ask = ++lineAsk;
    try {
      const ids = await api.lineHistory(blameAt.path, no, blameAt.rev, LINE);
      // Another line was asked for meanwhile.
      if (ask !== lineAsk) return;
      line = { no, ids };
      const first = prefer && ids.includes(prefer) ? prefer : ids[0];
      if (first) selected = first;
    } catch (err) {
      if (!stopped(err)) blameError = String(err);
    }
  }

  /** The menu of a change to the file: Revert or Cherry-Pick This File, Take This Version,
   *  Compare with Working Copy; `inHead` when the commit is on the checked-out branch. */
  let menu = $state<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  /** Compare with Working Copy: a commit's file beside the file on disk, in place of the diff. */
  let comparing = $state<FileCommit | null>(null);
  let compareSelection = $state.raw<FileCommit | null>(null);
  type VersionPair = { left: FileCommit; right: FileCommit };
  let versionComparison = $state.raw<VersionPair | null>(null);
  let versionDiffs = $state.raw<FileDiff[]>([]);
  let versionError = $state<string | null>(null);
  let closeButton = $state<HTMLButtonElement>();
  let stopButton = $state<HTMLButtonElement>();

  function readVersions(pair: VersionPair, wholeFile: boolean, full = false) {
    const side = (c: FileCommit) => ({ commit: c.id, path: c.path });
    return api.fileHistoryCompare(side(pair.left), side(pair.right), wholeFile, full, VERSIONS);
  }

  function compareVersions(right: FileCommit) {
    if (!compareSelection || compareSelection.id === right.id) return;
    const pair = { left: compareSelection, right };
    // Let the new request in VERSIONS stop any older one in the same lane.
    selected = right.id;
    comparing = null;
    savedPick = null;
    versionDiffs = [];
    versionError = null;
    versionComparison = pair;
    void tick().then(() => {
      if (scope.isActive() && versionComparison === pair) (stopButton ?? closeButton)?.focus();
    });
  }

  function focusCommit(id: string | null) {
    void tick().then(() => {
      if (!id || !scope.isActive() || versionComparison || !list) return;
      (list.querySelector<HTMLButtonElement>(`[data-file-commit="${CSS.escape(id)}"]`) ??
        list.querySelector<HTMLButtonElement>(".commit.on"))?.focus();
    });
  }

  function closeVersionComparison(restoreFocus = false) {
    if (!versionComparison) return;
    versionComparison = null;
    versionDiffs = [];
    api.stopReads([VERSIONS]).catch(() => {});
    if (restoreFocus) focusCommit(selected);
  }

  $effect(() => {
    if (scope.isActive()) return;
    untrack(() => {
      compareSelection = null;
      menu = null;
      closeVersionComparison();
    });
  });

  $effect(() => {
    const pair = versionComparison;
    if (!pair || !scope.isActive()) return;
    const wholeFile = whole;
    const settings = diffSettings();
    let active = true;
    const current = () => active && scope.isActive() && versionComparison === pair && wholeFile === whole && settings === diffSettings();
    versionDiffs = [];
    versionError = null;
    const finished = () => {
      if (document.activeElement === stopButton) void tick().then(() => current() && closeButton?.focus());
    };
    void readVersions(pair, wholeFile).then(
      (diff) => {
        if (!current()) return;
        finished();
        versionDiffs = [diff];
      },
      (err) => {
        if (!current()) return;
        if (stopped(err)) closeVersionComparison(true);
        else {
          finished();
          versionError = `Couldn’t read this version: ${String(err)}`;
        }
      },
    );
    return () => { active = false; };
  });

  async function loadFullComparison(pair: VersionPair, diff: FileDiff) {
    const wholeFile = whole;
    const settings = diffSettings();
    const current = () => versionComparison === pair && versionDiffs.includes(diff) && scope.isActive() && wholeFile === whole && settings === diffSettings();
    try {
      const full = await readVersions(pair, wholeFile, true);
      if (current()) return full;
    } catch (err) {
      if (current()) throw err;
    }
    throw "stopped";
  }

  function closeComparisonWithEscape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || !scope.isActive() || !versionComparison || menu || nav.quickOpen || confirm.request) return;
    event.preventDefault();
    closeVersionComparison(true);
  }

  const outsideHistory = (c: FileCommit) => !!file?.elsewhere.some((e) => e.id === c.id);
  function inHead(c: FileCommit): boolean | null {
    if (!base) return !outsideHistory(c);
    if (ancestors(history, headCommit).has(c.id)) return true;
    return history.truncated || !lookup(c.id) ? null : false;
  }
  function changeMenu(event: MouseEvent, c: FileCommit) {
    event.preventDefault();
    const entries: MenuEntry[] = [{ kind: "header", label: `${splitPath(c.path).name} in ${shortId(c.id)}` }];
    entries.push(
      { kind: "item", label: "Select for Compare", icon: "target", run: () => {
        compareSelection = c;
        closeVersionComparison();
        focusCommit(c.id);
      } },
      { kind: "item", label: "Compare with Selected", icon: menuIcons.compare, off: !compareSelection || compareSelection.id === c.id, run: () => compareVersions(c) },
    );
    const ctx = { summary: c.summary, inHead: inHead(c), compare: () => (select(c.id), (comparing = c)) };
    entries.push(...commitFileEntries(c, c.id, ctx, "compare"), { kind: "sep" },
      { kind: "item", label: "Blame Here", icon: "user", off: c.status === "deleted", run: () => { select(c.id); blameHere(c); } },
      { kind: "item", label: "Blame Before", icon: menuIcons.undo, off: !c.parents[0] || c.status === "added", run: () => { select(c.id); blameBefore(c); } },
    );
    if (c.status !== "deleted") entries.push({ kind: "item", label: "Browse Files at This Commit", icon: menuIcons.folder, run: () => nav.openBrowse(c.id, null, c.path) });
    entries.push({ kind: "sep" }, { kind: "item", label: "Copy SHA", icon: menuIcons.commit, run: () => copy(c.id) }, copyMenu(scope, nav.repo, [c.path]));
    // File History has no per-parent change for a merge.
    if (c.parents.length < 2) entries.push(saveFilePatchItem(scope, nav.repo, c, c.id));
    const changes = commitFileEntries(c, c.id, ctx, "changes");
    if (changes.length) entries.push({ kind: "sep" }, ...changes);
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    menu = { x: event.type === "contextmenu" ? event.clientX : box.left, y: event.type === "contextmenu" ? event.clientY : box.bottom + 4, entries };
  }

  function savedMenu(event: MouseEvent, v: LocalVersion) {
    event.preventDefault();
    const entries: MenuEntry[] = [{ kind: "header", label: `${splitPath(v.path).name}, saved ${whenSaved(v.at)}` }];
    entries.push(...localVersionEntries(v, { compare: () => pickSaved(v, true), history: false }));
    menu = { x: event.clientX, y: event.clientY, entries };
  }

  /** Blame at HEAD: the file in the editor, at the line followed. */
  const statusOf = watchWorkingFiles(() => mode === "blame" && !at ? [path] : []);
  const openAction = $derived(workingFileAction(statusOf(path), false));
  const openLine = $derived(statusOf(path)?.kind === "text" ? line?.no : undefined);

  /** Where Blame is: "at main (HEAD)" or "at 1a2b3c4, before ‘Edit config’". */
  const atLabel = $derived.by(() => {
    if (!at) return `at ${headName}`;
    const c = byId.get(at.rev) ?? file?.commits.find((x) => x.parents[0] === at!.rev);
    if (c && c.id !== at.rev) return `at ${shortId(at.rev)}, just before “${c.summary}”`;
    return `at ${shortId(at.rev)}`;
  });

  /** Whether Blame's revision has this commit: otherwise it offers Blame Here. */
  function inRevision(c: FileCommit): boolean {
    if (!at) return inHead(c) === true;
    if (c.id === at.rev) return true;
    if (c.parents[0] === at.rev || !file) return false;
    if (base && at.rev !== base && lookup(at.rev) && lookup(c.id)) {
      if (ancestors(history, at.rev).has(c.id)) return true;
      if (!history.truncated) return false;
    }
    if (outsideHistory(c)) return false;
    const i = file.commits.findIndex((x) => x.id === c.id);
    const here = file.commits.findIndex((x) => x.id === at!.rev);
    if (here >= 0) return i >= here;
    const before = file.commits.findIndex((x) => x.parents[0] === at!.rev);
    return before < 0 || i > before;
  }

  // Find in file: the matches are counted from the lines (the diff's by DiffView), not from what
  // is drawn, and only the block with the current one is drawn wherever it is: drawing every
  // block with a match would undo drawing only what is seen.
  const query = new FindQuery();
  $effect(() => {
    const value = nav.find;
    untrack(() => query.update(value));
    return () => query.cancel();
  });
  $effect(() => {
    const apply = async () => {
      // Read the input directly too: Enter can precede the effect that queues its value.
      query.update(nav.find);
      const changed = query.flush();
      await tick();
      return changed;
    };
    nav.applyFind = apply;
    return () => { if (nav.applyFind === apply) nav.applyFind = null; };
  });
  const find = $derived(query.value.text);
  let diffHits = $state<FindHits>([]);
  const blameHits = $derived.by(() => {
    const out: FindHits = [];
    if (!find || !blame) return out;
    const { lines } = blame;
    const matchCase = query.value.matchCase;
    const count = (from: number, length: number) => {
      let total = 0;
      for (let i = from - 1; i < from - 1 + length; i++) {
        total += occurrences(lines[i].text || " ", find, matchCase).length;
      }
      return total;
    };
    for (const group of groups) {
      const first = group.runs[0];
      if (group.long) {
        for (const start of starts(first.count)) {
          const n = count(first.from + start, Math.min(BLOCK, first.count - start));
          if (n) out.push({ key: `${first.from}:${start}`, count: n });
        }
      } else {
        const n = count(first.from, group.lines);
        if (n) out.push({ key: `${first.from}`, count: n });
      }
    }
    return out;
  });
  const hits = $derived(versionComparison || mode === "changes" ? diffHits : blameHits);
  /** The block with the current match. */
  let focus = $state<string | null>(null);
  let findKey = "";
  let findShown: unknown = null;
  let shownAt = -1;
  /** New code starts at its first match, scrolled to once its matches are counted. */
  let scrollDue = false;

  $effect(() => {
    const key = `${find}\u0000${query.value.matchCase}\u0000${mode}\u0000${path}`;
    const shown = versionComparison ? versionDiffs : mode === "changes" ? diffs : blame;
    const count = hits.reduce((n, h) => n + h.count, 0);
    untrack(() => {
      const fresh = key !== findKey || shown !== findShown;
      findKey = key;
      findShown = shown;
      if (fresh) scrollDue = true;
      const at = fresh ? 0 : Math.min(nav.found.at, Math.max(0, count - 1));
      shownAt = at;
      nav.found = { count, at };
      show(at, false);
    });
  });

  // The arrows and Enter move to another match.
  $effect(() => {
    const at = nav.found.at;
    if (at === shownAt) return;
    shownAt = at;
    show(at, true);
  });

  // Wrap and No Wrap draw the diff anew, without the ring: the same match is ringed again and
  // brought into view, wherever the new layout put it.
  let wrapShown = prefs.get("oxbow.diff.wrap");
  $effect(() => {
    const wrap = prefs.get("oxbow.diff.wrap");
    if (wrap === wrapShown) return;
    wrapShown = wrap;
    untrack(() => {
      if (find && mode === "changes") show(shownAt, true);
    });
  });

  /** Ring the current match, and scroll to it: its block is drawn first if it is far away. */
  let showing = 0;
  function show(at: number, scroll: boolean) {
    const place = placeOf(hits, at);
    focus = place?.key ?? null;
    const call = ++showing;
    tick().then(() => {
      if (call !== showing) return;
      const match = markMatch(place);
      if (match && (scroll || scrollDue)) {
        scrollDue = false;
        cancelDiffEndAnchor(match[0].closest(".diff-scroll"));
        match[0].scrollIntoView({ block: "center", inline: "nearest" });
      }
    });
  }

  let matchLine = 0;
  function markMatch(place: ReturnType<typeof placeOf>) {
    main?.querySelectorAll(".found.current").forEach((el) => el.classList.remove("current"));
    const block = place && main?.querySelector(`[data-block="${CSS.escape(place.key)}"]`);
    const match = block ? matchesIn(block)[place.nth] : undefined;
    match?.forEach((el) => el.classList.add("current"));
    matchLine = Number(match?.[0].closest("[data-blame-line]")?.getAttribute("data-blame-line") ?? 0);
    return match;
  }

  // The commits that added or removed the text, asked of git a moment after typing stops.
  $effect(() => {
    const text = find;
    const matchCase = query.value.matchCase;
    const p = path;
    headCommit;
    if (!text) {
      finding = null;
      return;
    }
    const timer = setTimeout(() => {
      api.filePickaxe(p, text, matchCase, "HEAD", PICKAXE).then(
        (ids) => {
          if (nav.find.text === text && nav.find.matchCase === matchCase && path === p) finding = { text, ids };
        },
        () => (finding = null),
      );
    }, 300);
    return () => clearTimeout(timer);
  });

  const renamedAt = (c: FileCommit) => c.oldPath && (c.status === "renamed" || c.status === "copied");
</script>

{#snippet rows(from: number, count: number)}
  {#each { length: count } as _, i (from + i)}
    {const no = $derived(from + i)}
    {const text = $derived(blame!.lines[no - 1].text)}
    <div class="row" data-blame-line={no}>
      <button class={["no code-line-number", { picked: line?.no === no }]} onclick={() => lineHistory(no)} data-tooltip="Every change to line {no}">{no}</button>
      <span class="text">{#each paintWithSyntax(text || " ", null, blameCode?.ranges(no, text.length) ?? EMPTY_RANGES, find || null, query.value.matchCase) as piece, k (k)}{const color = $derived(syntaxClass(piece))}{#if color || piece.found}<span data-hit={piece.hit} class={tokenClass(color, piece.found)}>{piece.text}</span>{:else}{piece.text}{/if}{/each}</span>
    </div>
  {/each}
{/snippet}

{#snippet run(block: Run, long: boolean)}
  {const c = $derived(blame!.commits[block.commit])}
  {const color = $derived(colorOfCommit(c.id))}
  {const on = $derived(c.id === selected)}
  {const dim = $derived(!!line && !line.ids.includes(c.id))}
  <div class={["block", { on, dim, first: block.from === 1 }]} style:background={on ? tint(color) : undefined}>
    <button class="gutter" onclick={() => select(c.id)} data-tooltip="{c.summary}\n{c.authorName} · {shortId(c.id)}">
      <span class="age" style:background={lane(color)} style:opacity={ages(c.time)}></span>
      <span class="mini" style:background={person(c.authorEmail)}>{initials(c.authorName).slice(0, 1)}</span>
      <span class="msg">{c.summary}</span>
      <span class="when">{relativeTime(c.time)}</span>
    </button>
    <div class="rows">
      {#if long}
        {#each starts(block.count) as start (start)}
          {const from = $derived(block.from + start)}
          {const count = $derived(Math.min(BLOCK, block.count - start))}
          <Lazy lines={count} of={block} name={`${block.from}:${start}`} force={focus === `${block.from}:${start}`} onDraw={blameCode?.draw(from, count)}>{@render rows(from, count)}</Lazy>
        {/each}
      {:else}
        {@render rows(block.from, block.count)}
      {/if}
    </div>
  </div>
{/snippet}

{#snippet savedRow(v: LocalVersion)}
  {const counts = $derived(countsOf(v))}
  <button class={["commit saved", { on: savedPick !== null && keyOf(savedPick) === keyOf(v), dim: !v.kept }]} style:--lane={lane(colorOfCommit(headCommit ?? ""))} style:--sel={tint(colorOfCommit(headCommit ?? ""))} onclick={() => pickSaved(v)} oncontextmenu={(e) => savedMenu(e, v)} onkeydown={openMenuWithKey}>
    <span class="rail"><span class="dot"></span></span>
    <span class="lines">
      <span class="summary">Saved {whenSaved(v.at)}</span>
      <span class="byline">{relativeTime(v.at / 1000)} · {bytes(v.size)}{v.binary ? " · binary" : ""}</span>
    </span>
    {#if counts}
      <span class="stats"><span class="nums"><span class="add">+{counts.add}</span> <span class="del">−{counts.del}</span></span></span>
    {/if}
  </button>
{/snippet}

{#snippet commitRow(c: FileCommit, other: boolean)}
  {const color = $derived(colorOfCommit(c.id))}
  {const dim = $derived((!!line && !line.ids.includes(c.id)) || (!!finding && !finding.ids.includes(c.id)))}
  <button class={["commit", { on: selected === c.id && !savedPick, dim, other }]} data-file-commit={c.id} style:--lane={lane(color)} style:--sel={tint(color)} aria-haspopup="menu" onclick={() => select(c.id)} oncontextmenu={(e) => changeMenu(e, c)} onkeydown={openMenuWithKey}>
    <span class="rail"><span class={["dot", { hollow: other }]}></span></span>
    <span class="lines">
      <span class="summary-line">
        <span class="summary">{c.summary}</span>
        {#if compareSelection?.id === c.id}
          <LucideIcon name="git-compare-arrows" size={13} color="var(--accent-text)" label="Selected for Compare" />
        {/if}
      </span>
      <span class="byline">{c.authorName} · {relativeTime(c.time)}{#if other && lookup(c.id)?.graph.branch} · on {lookup(c.id)?.graph.branch}{/if}</span>
    </span>
    <span class="stats">
      <span class="nums"><span class="add">+{c.additions}</span> <span class="del">−{c.deletions}</span></span>
      <span class="sha">{shortId(c.id)}</span>
    </span>
  </button>
  {#if renamedAt(c)}
    <div class="renamed">
      <LucideIcon name="corner-up-right" size={12} />
      Renamed from <span class="mono">{c.oldPath}</span>
    </div>
  {/if}
{/snippet}

{#snippet versionSide(c: FileCommit, label: string, missing: boolean)}
  <div class="version-side">
    <span class="byline">{label} · <span class="mono" data-tooltip={c.id}>{shortId(c.id)}</span></span>
    <span class="mono version-path" data-tooltip={c.path}>{c.path}</span>
    {#if c.status === "deleted"}
      <span class="byline">Deleted in this commit</span>
    {:else if missing}
      <span class="byline">File absent in this commit</span>
    {/if}
  </div>
{/snippet}

<svelte:window onkeydown={closeComparisonWithEscape} />

<div class="screen">
  <section class="side" aria-label="Commits that changed the file">
    {#if error}
      <p class="error" role="alert">{error}</p>
    {:else if file}
      <div class="top">
        <span data-tooltip={base ?? undefined}>{file.commits.length}{file.more ? "+" : ""} {file.commits.length === 1 ? "change" : "changes"} {base ? `through ${shortId(base)}` : "to this file"}</span>
        <span class="follows" data-tooltip="git log --follow">
          <LucideIcon name="corner-up-right" size={12} />Follows renames
        </span>
      </div>
      {#if line}
        <div class="chip">
          <span><b>Line {line.no}</b> · changed in {line.ids.length} {line.ids.length === 1 ? "commit" : "commits"}</span>
          <button onclick={() => (line = null)} aria-label="Show all commits"><LucideIcon name="x" size={13} /></button>
        </div>
      {/if}
      {#if finding}
        <div class="chip">
          <span><b>“{finding.text}”</b> · {finding.ids.length ? `added or removed in ${finding.ids.length} ${finding.ids.length === 1 ? "commit" : "commits"}` : "no commit added or removed it"}</span>
          <button onclick={() => (nav.find = { ...nav.find, text: "" })} aria-label="Stop finding"><LucideIcon name="x" size={13} /></button>
        </div>
      {/if}
      {#if file.elsewhere.length}
        <div class="elsewhere">
          <LucideIcon name="circle-dashed" size={12} color="var(--text2)" />
          <span>{file.elsewhere.length} more {file.elsewhere.length === 1 ? "change" : "changes"} {base ? "outside this history" : "on other branches"}</span>
          <button onclick={() => (showElsewhere = !showElsewhere)}>{showElsewhere ? "Hide" : "Show"}</button>
        </div>
      {/if}
      <div class="list" bind:this={list}>
        {#if saved.length}
          <div class="savedhead" data-tooltip="Kept by Local History for a few days: every version saved since the last commit, by any editor">
            <span>Local History · {saved.length} saved</span>
            {#if saved.length > SAVED_SHOWN}<button onclick={() => (allSaved = !allSaved)}>{allSaved ? "Show Fewer" : `Show All ${saved.length}`}</button>{/if}
          </div>
          {#each allSaved ? saved : saved.slice(0, SAVED_SHOWN) as v (keyOf(v))}{@render savedRow(v)}{/each}
          {#if !allSaved && savedPick && !saved.slice(0, SAVED_SHOWN).some((v) => keyOf(v) === keyOf(savedPick!))}{@render savedRow(savedPick)}{/if}
          <div class="sep"></div>
        {/if}
        {#if showElsewhere}
          {#each file.elsewhere as c (c.id)}{@render commitRow(c, true)}{/each}
          <div class="sep"></div>
        {/if}
        {#each file.commits as c (c.id)}{@render commitRow(c, false)}{/each}
        {#if !file.commits.length}<p class="hint">{base ? `No changes to this file through ${shortId(base)}.` : `No commit on ${headName} has this file.`}</p>{/if}
      </div>
      <p class="hint">
        {mode === "blame" ? "Click a commit to highlight its lines. Click a line number to see every change to that line." : "Click a commit to see what it changed in this file."}
      </p>
    {/if}
  </section>

  <section class="main" bind:this={main} aria-label={savedPick ? "Saved version" : comparing ? "Compare with Working Copy" : versionComparison ? "Compare Versions" : mode === "blame" ? "Blame" : "Changes"}>
    {#if savedPick}
      <LocalVersionView version={savedPick} color={colorOfCommit(headCommit ?? "")} reload={version} bind:comparing={savedComparing} />
    {:else if comparing}
      <WorkingCopyPanel commit={comparing.id} summary={comparing.summary} file={comparing} color={colorOfCommit(comparing.id)} {version} onClose={() => (comparing = null)} />
    {:else if versionComparison}
      {const pair = $derived(versionComparison)}
      {const color = $derived(colorOfCommit(pair.right.id))}
      <div class="head">
        <span class="who title">Compare Versions</span>
        <button class="button" bind:this={closeButton} onclick={() => closeVersionComparison(true)}>Close Comparison</button>
      </div>
      {#if versionError}
        <p class="error" role="alert">{versionError}</p>
      {:else if versionDiffs.length}
        {const diff = $derived(versionDiffs[0])}
        <div class="version-sides">
          {@render versionSide(pair.left, "Left", !diff.old)}
          {@render versionSide(pair.right, "Right", !diff.new)}
        </div>
        <TextFilterNotice />
        <div class="scroll" {@attach fromAction(diffScroll, () => color)}>
          <DiffView
            textFilters
            alignReplacements={canAlignReplacements(lookup(pair.left.id), lookup(pair.right.id))}
            diffs={versionDiffs}
            {color}
            {whole}
            openable={false}
            history={false}
            find={find || null}
            matchCase={query.value.matchCase}
            {focus}
            bind:hits={diffHits}
            onToggleWhole={() => (whole = !whole)}
            loadFull={(diff) => loadFullComparison(pair, diff)}
          />
        </div>
      {:else}
        <div class="head">
          <span class="who byline" role="status">Reading the two versions…</span>
          <button class="button" bind:this={stopButton} onclick={() => closeVersionComparison(true)}>Stop</button>
        </div>
      {/if}
    {:else if mode === "changes"}
      {#if pick}
        {const color = $derived(colorOfCommit(pick.id))}
        <div class="head">
          <span class="avatar" style:background={person(pick.authorEmail)}>{initials(pick.authorName)}</span>
          <span class="who">
            <span class="title">{pick.summary}</span>
            <span class="byline">{pick.authorName} · {relativeTime(pick.time)} · <button class="mono link" onclick={() => copy(pick.id)} data-tooltip="Copy the SHA">{shortId(pick.id)}</button></span>
          </span>
          <button class="button" onclick={() => blameHere(pick)} disabled={pick.status === "deleted"}>Blame Here</button>
          <button class="button more" onclick={(e) => changeMenu(e, pick)} aria-label="More for this change" data-tooltip="File actions">
            <LucideIcon name="ellipsis" size={13} />
          </button>
        </div>
        {#if pick.status === "added"}<p class="note">This commit created the file.</p>{/if}
        {#if renamedAt(pick)}<p class="note">This commit renamed it from <span class="mono">{pick.oldPath}</span>.</p>{/if}
        {#if outsideHistory(pick)}<p class="note">{base ? `This change is outside the history through ${shortId(base)}.` : `This change is on another branch, not on ${headName}.`}</p>{/if}
        <TextFilterNotice />
        <div class="scroll" {@attach fromAction(diffScroll, () => color)}>
          <DiffView
            textFilters
            alignReplacements={canAlignReplacements(lookup(pick.id))}
            {diffs}
            {color}
            {whole}
            commit={pick.id}
            history={false}
            find={find || null}
            matchCase={query.value.matchCase}
            {focus}
            bind:hits={diffHits}
            onToggleWhole={() => (whole = !whole)}
            loadFull={(d) => api.commitDiff(pick!.id, d.file.path, whole, true, FULL).then((all) => all[0])}
          />
        </div>
      {:else}
        <p class="hint pad">Pick a commit on the left.</p>
      {/if}
    {:else}
      {#if pick}
        <div class="head">
          <span class="avatar" style:background={person(pick.authorEmail)}>{initials(pick.authorName)}</span>
          <span class="who">
            <span class="title">{pick.summary}</span>
            <span class="byline">{pick.authorName} · {relativeTime(pick.time)} · {shortId(pick.id)}{#if blame}{" · "}{linesHere} {linesHere === 1 ? "line" : "lines"} here{/if}</span>
          </span>
          <button class="button" onclick={() => (nav.fileMode = "changes")}>Changes</button>
          {#if !inRevision(pick)}
            <button class="button" onclick={() => blameHere(pick)} disabled={pick.status === "deleted"}>Blame Here</button>
          {:else if pick.parents[0] && pick.status !== "added"}
            <button class="button" onclick={() => blameBefore(pick)}>
              <LucideIcon name="undo-2" size={13} />Blame Before
            </button>
          {/if}
        </div>
      {/if}
      <div class="revision">
        <span class="where"><span class="dir">{splitPath(blameAt.path).dir}</span><b>{splitPath(blameAt.path).name}</b> <span class="at">{atLabel}</span></span>
        {#if at}<button class="back" onclick={() => ((at = null), (line = null))}>Back to HEAD</button>
        {:else}
          <button
            class="back"
            aria-disabled={!!openAction.reason}
            data-tooltip={openAction.reason}
            onclick={() => !openAction.reason && openWorkingFile(path, openLine ?? null)}
          >{openLine ? `Open Line ${openLine} in Editor` : openAction.label}</button>
        {/if}
        <span class="spacer"></span>
        {#if blame?.ignoreRevs}
          {const revs = $derived(blame.ignoreRevs)}
          <button
            class={["skip", { on: revs.used, warn: !!revs.problem }]}
            aria-pressed={revs.used}
            onclick={() => prefs.set("oxbow.blame.ignoreRevs", !skipRevs)}
            data-tooltip={revs.problem
              ? `git couldn’t read ${revs.file}, so no commit is skipped: ${revs.problem}`
              : revs.used
                ? `Lines of the ${revs.commits === 1 ? "commit" : `${revs.commits} commits`} listed in ${revs.file} (reformatting and the like) go to the commit before. Click to blame them too`
                : `Click to skip the ${revs.commits === 1 ? "commit" : `${revs.commits} commits`} listed in ${revs.file}, as GitHub does`}
          >
            {revs.problem ? "Skip list unreadable" : `${revs.used ? "Skipping" : "Not skipping"} ${revs.commits === 1 ? "1 commit" : `${revs.commits} commits`}`}
          </button>
        {/if}
        <button
          class={["tool", { on: blameSpaces }]}
          onclick={() => prefs.set("oxbow.blame.ignoreWhitespace", !blameSpaces)}
          aria-pressed={blameSpaces}
          aria-label="Ignore whitespace"
          data-tooltip={blameSpaces ? "A line whose only change was whitespace keeps the commit before it (git blame -w). Click to blame whitespace changes too" : "Ignore whitespace: a line whose only change was whitespace keeps the commit before it (git blame -w)"}
        >
          <LucideIcon name="space" size={15} />
        </button>
        {#if blame}<button class="mono cmd" onclick={() => copy(blame!.command)} data-tooltip="Copy the command">$ git {blame.command.replace(/^git /, "")}</button>{/if}
        <span class="legend">Older <span class="heat">{#each [0.25, 0.45, 0.65, 0.85, 1] as o (o)}<i style:opacity={o}></i>{/each}</span> Newer</span>
      </div>
      {#if blameError}
        <p class="error" role="alert">{blameError}</p>
      {:else if blame}
        <div class="code mono selectable numbered-code numbered-blame" style:--digits={String(blame.lines.length).length}>
          {#each groups as group (group.runs[0].from)}
            {#if group.long}
              {@render run(group.runs[0], true)}
            {:else}
              <Lazy lines={group.lines} of={group.runs[0]} name={`${group.runs[0].from}`} force={focus === `${group.runs[0].from}`} onDraw={blameCode?.draw(group.runs[0].from, group.lines)}>
                {#each group.runs as block (block.from)}{@render run(block, false)}{/each}
              </Lazy>
            {/if}
          {/each}
        </div>
        {#if blame.cut}<p class="hint pad">Blame stops at line {blame.lines.length.toLocaleString()}: the file is too long to read whole here. <code>{blame.command}</code> in a terminal shows the rest.</p>{/if}
      {:else}
        <p class="hint pad">Reading who changed each line…</p>
      {/if}
    {/if}
  </section>
</div>

{#if menu}
  <Menu x={menu.x} y={menu.y} label="Change menu" entries={menu.entries} onClose={() => (menu = null)} />
{/if}

<style>
  /* No frames: the list of changes on the graph's paper, a hairline to the file. */
  .screen {
    flex-grow: 1;
    display: flex;
    min-height: 0;
    gap: 0;
    border-top: 1px solid var(--sep);
  }
  .side {
    width: 340px;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-right: 1px solid var(--sep);
    background: var(--surface-graph);
    overflow: hidden;
  }
  .top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 12px 14px 6px;
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
  }
  .follows {
    display: flex;
    align-items: center;
    gap: 4px;
    font-weight: 400;
  }
  .chip,
  .elsewhere {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 4px 8px;
    padding: 0 6px 0 12px;
    height: 32px;
    border-radius: var(--radius-m);
    background: var(--field);
    font-size: var(--text-small);
  }
  .chip span,
  .elsewhere span {
    flex-grow: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .chip button {
    width: 22px;
    height: 22px;
    border-radius: var(--radius-pill);
    display: grid;
    color: var(--text2);
    place-items: center;
  }
  .elsewhere button {
    height: 24px;
    padding: 0 10px;
    border-radius: var(--radius-m);
    background: var(--field);
    font-size: var(--text-small);
  }
  .list {
    flex-grow: 1;
    overflow-y: auto;
    padding: 4px 8px 8px;
  }
  .commit {
    position: relative;
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-height: 52px;
    padding: 6px 10px 6px 4px;
    border-radius: var(--radius-m);
    text-align: left;
  }
  .commit:hover:not(.on) {
    background: var(--row-hover);
  }
  .commit.on {
    background: var(--sel);
  }
  .commit.dim {
    opacity: 0.4;
  }
  /* A saved version: a dashed line and a hollow dot, as work not yet in a commit. */
  .saved .rail::before {
    background: none;
    border-left: 2px dashed var(--lane);
  }
  .saved .dot {
    background: var(--surface-graph);
    border: 2px solid var(--lane);
    width: 6px;
    height: 6px;
  }
  .savedhead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 10px 2px 8px;
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
  }
  .savedhead button {
    font-weight: 400;
    color: var(--accent-text);
  }
  .rail {
    position: relative;
    align-self: stretch;
    width: 18px;
    flex-shrink: 0;
  }
  .rail::before {
    content: "";
    position: absolute;
    left: 8px;
    top: -6px;
    bottom: -6px;
    width: 2px;
    background: var(--lane);
    opacity: 0.6;
  }
  .other .rail::before {
    background: none;
    border-left: 2px dashed var(--lane);
  }
  /* Leave hollow markers open to the window image without drawing the rail through them. */
  .saved .rail::before,
  .other .rail::before {
    mask-image: linear-gradient(to bottom, #000 calc(50% - 5px), transparent calc(50% - 5px), transparent calc(50% + 5px), #000 calc(50% + 5px));
  }
  .saved.on .rail::before,
  .other.on .rail::before {
    mask-image: linear-gradient(to bottom, #000 calc(50% - 7px), transparent calc(50% - 7px), transparent calc(50% + 7px), #000 calc(50% + 7px));
  }
  .dot {
    position: absolute;
    left: 4px;
    top: 50%;
    margin-top: -5px;
    width: 10px;
    height: 10px;
    border-radius: var(--radius-pill);
    background: var(--lane);
    box-shadow: 0 0 0 2px var(--graph-bg);
  }
  .on .dot {
    left: 2px;
    margin-top: -7px;
    width: 10px;
    height: 10px;
    border: 2px solid var(--graph-bg);
    box-shadow: 0 0 0 2px var(--lane);
  }
  .dot.hollow {
    background: var(--surface-graph);
    border: 2px solid var(--lane);
    width: 6px;
    height: 6px;
  }
  .lines {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .summary-line {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .summary,
  .title {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .on .summary {
    font-weight: 600;
  }
  .byline {
    font-size: var(--text-caption);
    color: var(--text2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .stats {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 2px;
    font-family: var(--mono);
    font-size: var(--text-caption);
    flex-shrink: 0;
  }
  .sha {
    color: var(--text2);
  }
  .add {
    color: var(--green);
  }
  .del {
    color: var(--red);
  }
  .renamed {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px 6px 34px;
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .mono {
    font-family: var(--mono);
  }
  .sep {
    height: 1px;
    margin: 6px 10px;
    background: var(--sep);
  }
  .hint {
    margin: 0;
    padding: 10px 14px 12px;
    font-size: var(--text-caption);
    color: var(--text2);
    line-height: 1.45;
  }
  .hint.pad {
    padding: 24px;
  }
  .main {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: var(--space-3) var(--space-4);
    border-bottom: 1px solid var(--sep);
    flex-shrink: 0;
  }
  .version-sides {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    flex-shrink: 0;
  }
  .version-side {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-1);
    padding: var(--space-2) var(--space-4);
  }
  .version-side + .version-side {
    border-left: 1px solid var(--sep);
  }
  .version-path {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .avatar,
  .mini {
    color: #fff;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 600;
    flex-shrink: 0;
  }
  .avatar {
    width: 30px;
    height: 30px;
    border-radius: var(--radius-pill);
    font-size: var(--text-small);
  }
  .who {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .title {
    font-weight: 600;
  }
  .link {
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .link:hover {
    color: var(--text);
  }

  .note {
    margin: 8px 16px 0;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .scroll {
    flex-grow: 1;
    overflow-y: auto;
    min-height: 0;
  }
  .revision {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 16px 6px;
    font-size: var(--text-small);
    flex-shrink: 0;
    min-width: 0;
  }
  .where {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
    flex-shrink: 0;
    max-width: 40%;
  }
  .dir,
  .at {
    color: var(--text2);
  }
  .back {
    height: 24px;
    padding: 0 10px;
    border-radius: var(--radius-s);
    background: var(--field);
    font-size: var(--text-small);
    flex-shrink: 0;
  }
  .back[aria-disabled="true"] {
    opacity: 0.45;
    cursor: default;
  }
  .spacer {
    flex-grow: 1;
  }
  .tool {
    width: 26px;
    height: 26px;
    border-radius: var(--radius-m);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--icon);
    flex-shrink: 0;
  }
  .tool:hover {
    background: var(--field);
  }
  .tool.on {
    background: var(--side-sel);
    color: var(--text);
  }
  .skip {
    height: 24px;
    padding: 0 10px;
    border-radius: var(--radius-s);
    background: var(--field);
    color: var(--text2);
    font-size: var(--text-caption);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .skip.on {
    background: var(--side-sel);
    color: var(--text);
  }
  .skip.warn {
    color: var(--orange);
  }
  .cmd {
    font-size: var(--text-caption);
    color: var(--text2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
    flex-shrink: 1;
  }
  .cmd:hover {
    color: var(--text);
  }
  .legend {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: var(--text-caption);
    color: var(--text2);
    flex-shrink: 0;
  }
  .heat {
    display: flex;
    gap: 2px;
  }
  .heat i {
    width: 3px;
    height: 11px;
    border-radius: 1.5px;
    background: var(--lane-0);
  }
  .code {
    flex-grow: 1;
    overflow: auto;
    overflow-anchor: none;
    min-height: 0;
    margin: 0 12px 12px;
    font-family: var(--code-font);
    font-size: var(--code-size);
    line-height: var(--code-line);
    tab-size: var(--tab);
    color: var(--code-fg, var(--code));
    background: var(--surface-code);
    border-radius: var(--radius-l);
  }
  .block {
    display: flex;
    min-width: max-content;
    border-radius: var(--radius-m);
  }
  .block.dim .gutter,
  .block.dim .text {
    opacity: 0.45;
  }
  .gutter {
    position: sticky;
    left: 0;
    align-self: stretch;
    display: flex;
    align-items: flex-start;
    gap: 6px;
    width: 250px;
    flex-shrink: 0;
    padding: 0 8px 0 10px;
    font-family: var(--font);
    font-size: var(--text-caption);
    line-height: var(--code-line);
    text-align: left;
    color: var(--text2);
    background: inherit;
  }
  .block:not(.first) .gutter {
    border-top: 1px solid var(--sep);
  }
  .gutter:hover .msg {
    color: var(--text);
  }
  .age {
    position: absolute;
    left: 2px;
    top: 2px;
    bottom: 2px;
    width: 3px;
    border-radius: 1.5px;
  }
  .mini {
    width: 15px;
    height: 15px;
    border-radius: var(--radius-pill);
    font-size: var(--text-caption);
    margin-top: 2px;
  }
  .msg {
    flex-grow: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--text);
  }
  .on .msg {
    font-weight: 600;
  }
  .when {
    flex-shrink: 0;
  }
  .rows {
    flex-grow: 1;
  }
  .row {
    display: grid;
    /* As wide as the file's longest line number, in the code's font, and its padding. */
    grid-template-columns: max(44px, calc(var(--digits, 4) * 1ch + 20px)) 1fr;
  }
  .no {
    padding-right: 12px;
    border-radius: var(--radius-s);
  }
  .no.picked {
    font-weight: 700;
    background: var(--side-sel);
  }
  /* No wrapping: a wrapped line would push the blame of the lines below out of step. */
  .text {
    white-space: pre;
    padding-right: 16px;
  }
  .error {
    margin: 20px;
    color: var(--red);
  }
  /* Found text: an outlined neutral capsule, as in History search; the current one gets a strong ring. */
  .found {
    border-radius: var(--radius-xs);
    box-shadow: 0 0 0 1.5px var(--found-ring);
    background: var(--found-bg);
  }
  .found:global(.current) {
    box-shadow: 0 0 0 2px var(--text);
  }
</style>
