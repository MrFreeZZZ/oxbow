<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import FileFilterIndicator from "./FileFilterIndicator.svelte";
  import Spinner from "./Spinner.svelte";
  import CompareSearch from "./CompareSearch.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import { ReadLane } from "./reads";
  import { useRepoScope } from "./repoScope";
  import { withKeys } from "./keys";
  import { onMount, tick, untrack, type Snippet } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import type { History, HistoryRow, Label, RowLayout, Segment, WorktreeSummary } from "./types";
  import { HISTORY_DAY_HEIGHT, historyDayGroup, historyDayLayout, historyRowTime, isAutoTag, lane, plate, commitTimeTooltip, tint } from "./format";
  import Menu, { type MenuEntry } from "./Menu.svelte";
  import { prefs } from "./prefs.svelte";
  import { split, type Found } from "./search.svelte";
  import { bisectPills, bisectRange, type BisectPill } from "./bisect";
  import { GRAPH_FIRST_LANE_X, historyLabels, maxPassingColumn, segmentsAt, type HistoryLabel } from "./graph";
  import { throughRow, historyIndexAt, historyPosition, historyRowTop, historyScrollTop, type HistoryPosition } from "./backStack";
  import { fileListDefaults } from "./fileListSettings";
  import { HISTORY_FILE_ROW, HISTORY_TITLE_GAP, historyTitleVisible, type HistoryFileTitle, historyFileGeometry, historyFileAt, historyFileTop, registerHistoryFiles, type HistoryFilesViewport } from "./historyFiles";
  import { fileFocusDirection, fileFocusOrigin, focusFileRow, focusHistoryFileEdge } from "./diffFileNavigation";
  import { keyFocus } from "./tabs";

  const scope = useRepoScope();
  const rowId = $props.id();
  const fileIcon = rowId + "-file";
  const openChangesIcon = `${rowId}-open-changes`;
  const maskId = `${rowId}-dot-mask`;

  let {
    history,
    selected,
    graphSelection,
    onSelect,
    onToggle,
    onOpenChanges,
    onCommit,
    onNewChangelist,
    expandedIds,
    filterTriggers,
    files,
    favorite,
    menuFor,
    linkFor,
    copyLink,
    found = null,
    outsideMatch = null,
    paging = null,
    onMore,
    onUnshallow = null,
    onClearSearch,
    pointed = null,
    onScroll,
  }: {
    history: History;
    selected: string | null;
    graphSelection: string | null;
    onSelect: (id: string) => void;
    onToggle: (id: string, select: boolean) => void;
    onOpenChanges: (id: string) => void;
    onCommit: () => void;
    onNewChangelist: () => void;
    filterTriggers?: ReadonlyMap<string, Snippet>;
    expandedIds?: ReadonlySet<string>;
    files?: Snippet<[HistoryRow, HistoryFilesViewport, HistoryFileTitle]>;
    favorite?: Snippet<[HistoryRow]>;
    /** Entries of a commit's right-click menu; none, no menu. */
    menuFor: (row: HistoryRow, picked: HistoryRow | null) => MenuEntry[];
    linkFor: (id: string) => Promise<string | null>;
    copyLink: (url: string) => void;
    /** A search: other commits fade, or only the matches are listed. */
    found?: Found | null;
    outsideMatch?: HistoryRow | null;
    /** Older commits are on their way: "more" for the next page, or the id of a commit the
     *  history is loading down to. */
    paging?: string | null;
    /** The list scrolled near the end of a history that has more commits. */
    onMore?: () => void;
    /** Fetch Full History, at the end of a shallow clone's history. */
    onUnshallow?: (() => void) | null;
    /** Clear the search, from the empty state Only Matches gets when it finds nothing. */
    onClearSearch?: () => void;
    /** A commit a branch name or SHA in a git command points at, lit up while its popover is open. */
    pointed?: string | null;
    /** The first visible row and its offset, so Back returns to the same spot. */
    onScroll?: (position: HistoryPosition | null) => void;
  } = $props();

  // Geometry from the design: 48px two-line rows, lanes 18px apart, trunk lane centered 20px in.
  // Compact rows (General → History rows) put everything on one 30px line.
  const compact = $derived(prefs.get("oxbow.history.rowStyle") === "compact");
  const branchTip = $derived(history.head.branch ? history.head.commit : null);
  const diameter = $derived(compact ? 6 : 8);
  const ROW = $derived(compact ? 30 : 48);
  const PAD_TOP = $derived(outsideMatch ? 24 : 6);
  const PAD_LEFT = 6;
  const LANE = 18;
  const FLAT_LANE_X = 24;
  const OVERSCAN = 12;

  let viewport = $state<HTMLDivElement>();
  let graph = $state<HTMLDivElement>();
  let scrollTop = $state(0);
  let height = $state(600);
  let flash = $state<string | null>(null);
  let menu = $state<{ x: number; y: number; id: string; entries: MenuEntry[] } | null>(null);

  let comparison = $state.raw<{ row: HistoryRow; anchor: HTMLElement; pick: (base: string) => void } | null>(null);

  export function chooseBase(row: HistoryRow, pick: (base: string) => void) {
    const anchor = document.getElementById(`${rowId}-history-option-${indexOf.get(row.id)}`);
    if (anchor) comparison = { row, anchor, pick };
  }

  $effect(() => {
    if (comparison && (!scope.isActive() || !indexOf.has(comparison.row.id))) comparison = null;
  });

  function openMenu(event: MouseEvent, row: HistoryRow) {
    const at = pickedCommit ? indexOf.get(pickedCommit) : undefined;
    const entries = menuFor(row, at === undefined ? null : rows[at]);
    if (!entries.length) return;
    event.preventDefault();
    menu = { x: event.clientX, y: event.clientY, id: row.id, entries };
  }

  $effect(() => {
    const opened = menu;
    if (!opened) return;
    const copy = untrack(() => opened.entries.find((entry) => entry.kind === "sub" && entry.label === "Copy"));
    if (copy?.kind !== "sub") return;
    const link = copy.entries?.find((entry) => entry.label === "Commit Link");
    if (!link) return;
    link.off = true;
    let active = true;
    untrack(() => linkFor(opened.id)).then((url) => {
      if (!active || menu !== opened || !url) return;
      link.run = () => copyLink(url);
      link.off = false;
    }).catch(() => {});
    return () => { active = false; };
  });

  // When the layout changes, e.g. a checkout moves a branch to the left column, lines and dots
  // glide from their old columns to the new ones instead of jumping.
  const MOVE_MS = 220;
  /** Layout and row of each commit and the lead-ins before the change, while it animates. */
  let from = $state.raw<{ history: History; rows: Map<string, { graph: RowLayout; index: number }>; leadIns: Map<string, number> } | null>(null);
  let progress = $state(1);
  let frame = 0;
  let shown: History | null = null;
  let shownLeadIns = new Map<string, number>();

  $effect.pre(() => {
    const next = history;
    untrack(() => {
      const leadIns = new Map(next.leadIns.map((l) => [next.rows[l.row]?.id ?? "", l.column]));
      if (shown && shown.rows !== next.rows) animate(shown, shownLeadIns, next.rows);
      shown = next;
      shownLeadIns = leadIns;
    });
  });

  function animate(old: History, oldLeadIns: Map<string, number>, next: HistoryRow[]) {
    const rows = new Map(old.rows.map((r, index) => [r.id, { graph: r.graph, index }]));
    const moved = next.some((r) => {
      const before = rows.get(r.id)?.graph;
      return before && (before.column !== r.graph.column || before.width !== r.graph.width);
    });
    if (!moved || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    cancelAnimationFrame(frame);
    from = { history: old, rows, leadIns: oldLeadIns };
    progress = 0;
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / MOVE_MS);
      // Ease out: quick start, soft landing.
      progress = 1 - (1 - t) ** 3;
      if (t < 1) frame = requestAnimationFrame(step);
      else from = null;
    };
    frame = requestAnimationFrame(step);
  }

  const mix = (a: number, b: number) => a + (b - a) * progress;

  function columnOf(row: HistoryRow): number {
    const old = from?.rows.get(row.id)?.graph;
    return old ? mix(old.column, row.graph.column) : row.graph.column;
  }

  /** The lines of the row at `index`, on their way from the old columns; new ones fade in. */
  function segmentsOf(row: HistoryRow, index: number): (Segment & { opacity: number })[] {
    const segments = segmentsAt(history, index);
    const old = from?.rows.get(row.id);
    if (!old || !from) return segments.map((seg) => ({ ...seg, opacity: 1 }));
    // A copy: the segments may be the old history's own, which a template must not change.
    const pool = [...segmentsAt(from.history, old.index)];
    return segments.map((seg) => {
      const i = pool.findIndex((o) => o.color === seg.color && o.dashed === seg.dashed && o.thick === seg.thick);
      if (i < 0) return { ...seg, opacity: progress };
      const [o] = pool.splice(i, 1);
      return { ...seg, from: mix(o.from, seg.from), to: mix(o.to, seg.to), opacity: 1 };
    });
  }

  const leadIns = $derived(
    history.leadIns.map((l) => {
      const old = from?.leadIns.get(history.rows[l.row]?.id ?? "");
      return { row: l.row, column: old === undefined ? l.column : mix(old, l.column), opacity: old === undefined && from ? progress : 1 };
    }),
  );

  const only = $derived(!!found?.only);
  const matchingRows = $derived(found?.only ? history.rows.filter((r) => found.hits.has(r.id)) : history.rows);
  const rows = $derived(outsideMatch ? [outsideMatch, ...matchingRows] : matchingRows);
  // A bisect fades what is outside its range, and marks the commits it answered.
  const pills = $derived(bisectPills(history.bisect));
  const inRange = $derived(bisectRange(history.bisect));
  const PILL: Record<BisectPill, string> = { good: "good", bad: "bad", skipped: "skipped", testing: "HEAD · testing", found: "first bad commit", possible: "maybe first bad" };
  const faded = (row: HistoryRow) => (!!found && !only && !found.hits.has(row.id)) || (!!inRange && !row.worktree && !inRange.has(row.id));
  const indexOf = $derived.by(() => {
    const index = new Map<string, number>();
    for (let i = 0; i < rows.length; i++) index.set(rows[i].id, i);
    return index;
  });
  const pickedCommit = $derived(comparison?.row.id ?? (graphSelection && indexOf.has(graphSelection) ? graphSelection : selected));
  /** The selected commit's parents, each with what it is called: "parent", or for a merge
   *  "parent 1" (the line it continues) and "parent 2" (the branch it brought in). */
  const kin = $derived.by(() => {
    const at = pickedCommit ? indexOf.get(pickedCommit) : undefined;
    const row = at === undefined ? null : rows[at];
    const marks = new Map<string, string>();
    if (!row || row.worktree) return { marks, color: 0 };
    row.parents.forEach((id, i) => marks.set(id, row.parents.length > 1 ? `parent ${i + 1}` : "parent"));
    return { marks, color: row.graph.color };
  });
  const heights = new SvelteMap<string, number>();
  const fileBlocks = new SvelteMap<string, HTMLDivElement>();
  const fileViews = new Map<string, HistoryFilesViewport>();
  let selectedFileBand = $state<{ id: string; top: number; height: number } | null>(null);
  const openRows = $derived.by(() => {
    if (!files || !expandedIds) return [];
    return [...expandedIds].flatMap((id) => {
      const index = indexOf.get(id);
      return index === undefined ? [] : [{ row: rows[index], index }];
    }).sort((a, b) => a.index - b.index);
  });
  export function hasOpenFiles() { return openRows.length > 0; }
  let today = $state(historyDayGroup(Date.now() / 1000).key);
  onMount(() => {
    let timer: ReturnType<typeof setTimeout>;
    function scheduleDayChange() {
      clearTimeout(timer);
      const now = new Date();
      today = historyDayGroup(now.getTime() / 1000).key;
      const midnight = new Date(now).setHours(24, 0, 0, 0);
      timer = setTimeout(scheduleDayChange, midnight - now.getTime());
    }
    scheduleDayChange();
    window.addEventListener("focus", scheduleDayChange);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", scheduleDayChange);
    };
  });
  const dayLayout = $derived(historyDayLayout(rows, !!outsideMatch, found?.mode === "author", today));
  function dayInset(index: number) {
    const header = dayLayout.headers[throughRow(dayLayout.headers, index) - 1];
    return header && index < header.end ? HISTORY_DAY_HEIGHT : 0;
  }
  const gaps = $derived(openRows.map(({ row, index }) => ({ index, height: heights.get(row.id) ?? 0 })));
  const rowTop = (index: number) => historyRowTop(index, ROW, PAD_TOP, gaps, dayLayout.headers);
  const blockHeight = (id: string) => heights.get(id) ?? 0;
  const isExpanded = (id: string) => !!files && !!expandedIds?.has(id);

  function trackFileBlock(node: HTMLDivElement, id: string) {
    fileBlocks.set(id, node);
    return { destroy: () => { fileBlocks.delete(id); } };
  }

  $effect(() => {
    const id = selected;
    compact;
    const block = id === null ? undefined : fileBlocks.get(id);
    if (id === null || !block) {
      selectedFileBand = null;
      return;
    }
    // Virtual rows can change in batches. Measure the final selection once per frame.
    let frame: number | undefined;
    const schedule = () => {
      frame ??= requestAnimationFrame(() => {
        frame = undefined;
        const file = block.querySelector('[data-history-file-key] [aria-current="true"], [data-history-file-key][aria-current="true"]')?.closest("[data-history-file-key]");
        if (!file) {
          selectedFileBand = null;
          return;
        }
        const rect = file.getBoundingClientRect();
        const top = rect.top - block.getBoundingClientRect().top;
        const h = rect.height || HISTORY_FILE_ROW;
        if (selectedFileBand?.id !== id || selectedFileBand.top !== top || selectedFileBand.height !== h) selectedFileBand = { id, top, height: h };
      });
    };
    const changes = new MutationObserver(schedule);
    changes.observe(block, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-current", "style"] });
    const resize = new ResizeObserver(schedule);
    resize.observe(block);
    schedule();
    return () => {
      changes.disconnect();
      resize.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  });

  function fileView(id: string): HistoryFilesViewport {
    const saved = fileViews.get(id);
    if (saved) return saved;
    const view: HistoryFilesViewport = {
      get node() { return viewport; },
      get top() { return scrollTop; },
      get scrollPadding() { return HISTORY_FILE_ROW + HISTORY_TITLE_GAP + dayInset(indexOf.get(id) ?? -1); },
      get height() { return height; },
      get layout() { return [rows.length, gaps, dayLayout.headers.length, ROW, width]; },
      scrollTo(top) {
        if (!viewport) return;
        viewport.scrollTop = top;
        syncScroll();
      },
      lists: new Map(),
      onBoundary(by) {
        const index = indexOf.get(id);
        if (index !== undefined) focusCommit(index + (by === 1 ? 1 : 0));
      },
    };
    fileViews.set(id, view);
    return view;
  }
  $effect(() => {
    const ids = expandedIds;
    for (const id of fileViews.keys()) {
      if (ids?.has(id)) continue;
      fileViews.delete(id);
      heights.delete(id);
    }
  });

  let lastPosition: HistoryPosition | null = null;
  let restore: HistoryPosition | null = null;
  let layoutRevision = 0;
  function setPosition(position: HistoryPosition): boolean {
    const key = position.inside?.key;
    const view = fileViews.get(position.id);
    const keyTop = key && view ? historyFileTop(view, key) : undefined;
    const top = historyScrollTop(position, indexOf.get(position.id), ROW, PAD_TOP, gaps, keyTop, dayLayout.headers);
    if (top === null || !viewport) return false;
    viewport.scrollTop = top;
    return !position.inside || !isExpanded(position.id) ||
      blockHeight(position.id) > position.inside.offset && (!key || keyTop !== undefined);
  }

  // A refresh, density change, or filter keeps the visible row in place.
  $effect.pre(() => {
    dayLayout;
    gaps;
    ROW;
    const revision = ++layoutRevision;
    untrack(() => {
      if (!scope.isActive() || !viewport) return;
      const position = restore ?? (viewport.scrollTop >= ROW ? lastPosition : null);
      void tick().then(() => {
        if (revision !== layoutRevision || !scope.isActive() || !viewport) return;
        if (position && setPosition(position) && restore === position) restore = null;
        syncScroll();
      });
    });
  });
  function cancelRestore() {
    restore = null;
    layoutRevision++;
  }

  const graphTop = $derived(Math.max(0, scrollTop - OVERSCAN * ROW));
  const graphHeight = $derived(Math.max(0, Math.min(height + 2 * OVERSCAN * ROW, rowTop(rows.length) + PAD_TOP - graphTop)));
  const first = $derived(Math.max(0, historyIndexAt(scrollTop, ROW, PAD_TOP, gaps, dayLayout.headers) - OVERSCAN));
  const last = $derived(Math.min(rows.length, historyIndexAt(scrollTop + height, ROW, PAD_TOP, gaps, dayLayout.headers) + 1 + OVERSCAN));
  // Keep the whole day containing the first virtual row, even when its first commit is offscreen.
  const visibleDays = $derived.by(() => {
    const { headers } = dayLayout;
    const days = [];
    for (let i = Math.max(0, throughRow(headers, first) - 1); i < headers.length && headers[i].index < last; i++) {
      const next = headers[i + 1];
      const { index, key, label, height, end: limit } = headers[i];
      if (limit <= first) continue;
      const start = rowTop(index) - height;
      const end = rowTop(limit) - (next?.index === limit ? next.height : 0);
      days.push({ key, label, start, end });
    }
    return days;
  });
  const hasDay = $derived(visibleDays.some(day => day.start <= scrollTop && scrollTop < day.end));
  const localTags = $derived(new Set(history.localTags));
  const fileCounts = new SvelteMap<string, number>();
  // Recency changes on every scroll, but only new and evicted counts affect the rows.
  const countOrder = new Set<string>();
  const countLane = new ReadLane(() => scope.api.stopReads(["history-file-counts"]));
  const visible = $derived(rows.slice(first, last).map((row, k) => ({ row, index: first + k })));

  const x = (column: number) => GRAPH_FIRST_LANE_X + LANE * column;

  $effect(() => {
    if (compact || !scope.isActive() || !height) return;
    const windowRows = visible;
    // Skip transient windows during fast scrolling. Unknown counts can be retried after a fetch.
    const timer = setTimeout(() => {
      for (const { row } of windowRows) {
        if (countOrder.delete(row.id)) countOrder.add(row.id);
      }
      const ids = windowRows.filter(({ row }) => !row.worktree && !fileCounts.has(row.id)).map(({ row }) => row.id);
      if (!ids.length) return;
      void countLane.run(() => scope.api.commitFileCounts(ids), counts => {
        counts.forEach((count, i) => {
          if (count == null) return;
          fileCounts.set(ids[i], count);
          countOrder.add(ids[i]);
        });
        while (countOrder.size > 2048) {
          const oldest = countOrder.values().next().value!;
          countOrder.delete(oldest);
          fileCounts.delete(oldest);
        }
      }, () => {});
    }, 60);
    return () => {
      clearTimeout(timer);
      countLane.cancel();
    };
  });

  // The end of the list: older commits load as it comes into view, or a shallow clone says why
  // the history stops. Only Matches lists matches alone: the search bar loads theirs.
  const loadingOlder = $derived(!only && (history.truncated || !!paging));
  const shallowEnd = $derived(!only && !loadingOlder && history.shallow && !!onUnshallow);
  // The shallow clone's card leaves room under it for the Top button.
  const FOOT = $derived(loadingOlder ? ROW : shallowEnd ? 130 : 0);
  $effect(() => {
    if (scope.isActive() && loadingOlder && !paging && last >= rows.length - OVERSCAN) untrack(() => onMore?.());
  });

  /** The production branch's name, local or on a remote. */
  const isProduction = (name: string) => !!history.trunk && (name === history.trunk || name.endsWith(`/${history.trunk}`));
  const y = (index: number) => rowTop(index) + ROW / 2;
  const outgoingY = (index: number) => y(index) + (isExpanded(rows[index].id) ? blockHeight(rows[index].id) : 0);

  /** A line to a parent Current Branch Only hides: half a row down, curving out if it changes column. */
  function cutPath(index: number, from: number, to: number): string {
    const y0 = outgoingY(index);
    const y1 = y0 + ROW * 0.36;
    if (from === to) return `M${x(from)} ${y0}V${y1}`;
    return `M${x(from)} ${y0}C${x(from)} ${y0 + ROW * 0.3} ${x(to)} ${y0 + ROW * 0.12} ${x(to)} ${y1}`;
  }

  /** Straight line, or an S-curve over one row when the column changes. */
  function segmentPath(index: number, from: number, to: number): string {
    const y0 = outgoingY(index);
    const y1 = y(index + 1);
    if (from === to) return `M${x(from)} ${y0}V${y1}`;
    const mid = (y0 + y1) / 2;
    return `M${x(from)} ${y0}C${x(from)} ${mid} ${x(to)} ${mid} ${x(to)} ${y1}`;
  }

  // Segments of the row above the first visible one, so curves entering the view are drawn too.
  const drawn = $derived(
    rows.slice(Math.max(0, first - 1), last).map((row, k) => ({ row, index: Math.max(0, first - 1) + k })),
  );

  function isMilestone(row: HistoryRow): boolean {
    return (
      !!row.worktree ||
      isExpanded(row.id) ||
      row.labels.length > 0 ||
      row.parents.length > 1 ||
      row.graph.forkColors.length > 0 ||
      row.unpushed ||
      row.id === pickedCommit ||
      row.id === focusedCommit ||
      kin.marks.has(row.id) ||
      pills.has(row.id) ||
      (comparison?.row.id ?? pointed) === row.id ||
      !!row.graph.cuts?.length
    );
  }

  function dotSpec(row: HistoryRow, index: number) {
    const g = row.graph;
    const isMerge = row.parents.length > 1 && !row.labels.some((label) => label.kind === "stash");
    const isFork = g.forkColors.length > 0;
    const ring = isMerge || isFork;
    const hollow = !!row.worktree || row.unpushed && !isMerge;
    const milestone = isMilestone(row);
    const r = milestone ? diameter / 2 : (compact ? 2.4 : 2.75);
    const ringR = ring ? r + 3 : r;
    const maskR = milestone ? (ring ? ringR + 2 : r + 2) : 0;
    return {
      cx: x(columnOf(row)),
      cy: y(index),
      r,
      ringR,
      maskR,
      color: lane(g.color),
      ring,
      hole: isMerge && isFork,
      hollow,
    };
  }

  /** "5 files · 3 staged · 1 unstaged · 1 untracked" for the row of uncommitted changes. */
  function worktreeLine(w: WorktreeSummary): string {
    if (w.unknown) return "Couldn’t read them · git status failed";
    const parts = [`${w.files} ${w.files === 1 ? "file" : "files"}`];
    if (w.conflicted) parts.push(`${w.conflicted} conflicted`);
    if (w.staged) parts.push(`${w.staged} staged`);
    if (w.unstaged > w.untracked) parts.push(`${w.unstaged - w.untracked} unstaged`);
    if (w.untracked) parts.push(`${w.untracked} untracked`);
    return parts.join(" · ");
  }

  function textStart(row: HistoryRow): number {
    if (row.worktree) return fileGeometry(indexOf.get(row.id) ?? 0, row).inset + fileListDefaults.gap;
    if (only) return 30;
    const old = from?.rows.get(row.id)?.graph;
    const lanes = old ? mix(old.width, row.graph.width) : row.graph.width;
    return GRAPH_FIRST_LANE_X - PAD_LEFT + LANE * lanes + 13;
  }

  function fileGeometry(index: number, row: HistoryRow) {
    const lane = only ? FLAT_LANE_X : x(columnOf(row));
    const outer = only ? lane : x(maxPassingColumn(history, index, row.graph.column));
    return historyFileGeometry(GRAPH_FIRST_LANE_X, lane, outer, PAD_LEFT);
  }

  export function filterButton(listId: string) {
    return graph?.querySelector<HTMLButtonElement>(`[aria-controls="${CSS.escape(listId)}"] .show-file-filter`);
  }

  /** Where a match is when the summary doesn't show it: the files, or the description. */
  function foundNote(row: HistoryRow): string | null {
    if (!found || !found.hits.has(row.id)) return null;
    const files = found.hits.get(row.id) ?? [];
    if (files.length) {
      const names = files.slice(0, 2).map((f) => f.slice(f.lastIndexOf("/") + 1));
      return names.join(", ") + (files.length > 2 ? ` +${files.length - 2}` : "");
    }
    if (found.mode === "message" && !row.summary.toLowerCase().includes(found.text.toLowerCase())) return "in description";
    return null;
  }

  /** Scroll so the commit is visible, centering it when it is far away. */
  export function reveal(id: string, highlight = true) {
    const index = indexOf.get(id);
    if (index === undefined || !viewport) return;
    cancelRestore();
    const top = rowTop(index);
    if (top < viewport.scrollTop + dayInset(index) || top + ROW > viewport.scrollTop + viewport.clientHeight) {
      viewport.scrollTop = top - viewport.clientHeight / 2 + ROW / 2;
    }
    syncScroll();
    if (highlight && id !== selected) {
      flash = id;
      setTimeout(() => (flash = flash === id ? null : flash), 900);
    }
  }

  /** Restore the same visible row after Back or Forward, or reveal the selection if it disappeared. */
  export function restorePosition(position: HistoryPosition | null, commit: string | null) {
    cancelRestore();
    if (!viewport) return;
    if (position && indexOf.has(position.id)) {
      if (!setPosition(position)) restore = position;
    } else if (commit) reveal(commit);
    else viewport.scrollTop = 0;
    syncScroll();
  }

  export function position(): HistoryPosition | null {
    if (restore) return restore;
    if (!viewport) return null;
    const top = viewport.scrollTop;
    const index = historyIndexAt(top, ROW, PAD_TOP, gaps, dayLayout.headers);
    const view = fileViews.get(rows[index]?.id);
    return historyPosition(rows, top, ROW, PAD_TOP, gaps, view ? historyFileAt(view, top) : undefined, dayLayout.headers);
  }

  function syncScroll() {
    if (!viewport) return;
    scrollTop = viewport.scrollTop;
    lastPosition = position();
    onScroll?.(lastPosition);
  }

  // A remounted graph starts with its own position, even if no scroll event fires.
  $effect(() => {
    if (viewport) untrack(syncScroll);
  });

  /** Hands the keyboard to the list, as Tab from the details panel or opening History do. */
  export function focus() {
    graph?.focus({ preventScroll: true });
  }

  let keyboardCommit = $state<string | null>(null);
  const focusedCommit = $derived(keyboardCommit && indexOf.has(keyboardCommit) ? keyboardCommit : pickedCommit);
  const focusedIndex = $derived(focusedCommit === null ? undefined : indexOf.get(focusedCommit));
  $effect(() => {
    pickedCommit;
    keyboardCommit = null;
  });

  function focusCommit(index: number) {
    const row = rows[index];
    if (!row || !graph) return;
    keyboardCommit = row.id;
    if (document.activeElement !== graph || !graph.classList.contains("key-focus")) keyFocus(graph, true);
    reveal(row.id, false);
  }

  function focusFiles(id: string, by: 1 | -1) {
    const block = fileBlocks.get(id);
    const from = document.activeElement;
    return !!block && from instanceof HTMLElement && focusHistoryFileEdge(block, fileView(id), from, by);
  }

  function movePage(page: 1 | -1) {
    if (!viewport) return;
    const top = viewport.getBoundingClientRect().top;
    const active = document.activeElement;
    const commit = focusedCommit ? indexOf.get(focusedCommit) : undefined;
    const origin = active === graph ? rowTop(commit ?? 0)
      : (active?.getBoundingClientRect().top ?? top) - top + viewport.scrollTop;
    const target = Math.max(0, Math.min(rowTop(rows.length) - 1, origin + page * height));
    const index = historyIndexAt(target, ROW, PAD_TOP, gaps, dayLayout.headers);
    const id = rows[index]?.id;
    const block = fileBlocks.get(id);
    const view = fileViews.get(id);
    if (block && view && target >= rowTop(index) + ROW && active instanceof HTMLElement) {
      const file = historyFileAt(view, target, true);
      if (file) return focusFileRow(block, file.key, active, file.location);
      if (focusFiles(id, page)) return;
    }
    focusCommit(index);
  }

  function navigationKey(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
    switch (event.key) {
      case "Home": focusCommit(0); break;
      case "End": {
        const last = rows.length - 1;
        if (last >= 0 && !focusFiles(rows[last].id, -1)) focusCommit(last);
        break;
      }
      case "PageUp": movePage(-1); break;
      case "PageDown": movePage(1); break;
      default: return false;
    }
    event.preventDefault();
    return true;
  }

  function onFileKey(event: KeyboardEvent, id: string) {
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && event.target instanceof HTMLInputElement && !event.target.value) {
      const index = indexOf.get(id);
      if (index !== undefined && !rows[index].worktree) {
        event.preventDefault();
        focusCommit(index);
      }
      return;
    }
    if (!fileFocusOrigin(event)) return;
    cancelRestore();
    if (navigationKey(event)) return;
    if (event.key !== "ArrowLeft" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const index = indexOf.get(id);
    if (index === undefined) return;
    event.preventDefault();
    focusCommit(index);
  }

  /** Back to the newest commit: scroll to the top and select it. */
  export function toTop() {
    cancelRestore();
    if (viewport) viewport.scrollTo({ top: 0, behavior: "smooth" });
    if (rows[0]) onSelect(rows[0].id);
  }

  const rowActions = ".new-list, .commit-link, .open-changes, .favorite-star:not(:disabled)";
  function onKey(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    const target = event.target;
    const tab = (event.key === "Tab" || event.code === "Tab") && !event.altKey && !event.ctrlKey && !event.metaKey;
    if (target instanceof HTMLButtonElement) {
      if (!tab) return;
      const row = target.closest(".row");
      const actions = Array.from(row?.querySelectorAll<HTMLButtonElement>(rowActions) ?? []);
      const at = actions.indexOf(target);
      if (at < 0) return;
      const next = at + (event.shiftKey ? -1 : 1);
      if (next < actions.length) {
        event.preventDefault();
        if (next < 0) graph?.focus({ preventScroll: true });
        else keyFocus(actions[next], true);
      }
      return;
    }
    cancelRestore();
    if (tab && !event.shiftKey && focusedIndex !== undefined) {
      const action = document.getElementById(`${rowId}-history-option-${focusedIndex}`)?.querySelector<HTMLButtonElement>(rowActions);
      if (action) {
        keyFocus(action, true);
        if (document.activeElement === action) event.preventDefault();
      }
      return;
    }
    if (navigationKey(event)) return;
    if (event.key === "ArrowUp" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      graph?.focus({ preventScroll: true });
      toTop();
      return;
    }
    const by = fileFocusDirection(event);
    const index = focusedCommit ? indexOf.get(focusedCommit) : undefined;
    if (by) {
      event.preventDefault();
      if (index === undefined) return focusCommit(by === 1 ? 0 : rows.length - 1);
      if (by === 1 && focusFiles(rows[index].id, 1)) return;
      const previous = by === -1 && rows[index - 1];
      if (previous && focusFiles(previous.id, -1)) return;
      focusCommit(index + by);
      return;
    }
    if (index === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
    const id = rows[index].id;
    if (event.key === "ContextMenu" || event.shiftKey && event.key === "F10") {
      const box = document.getElementById(`${rowId}-history-option-${index}`)?.getBoundingClientRect();
      if (box) openMenu(new MouseEvent("contextmenu", { clientX: box.left + 12, clientY: box.bottom }), rows[index]);
      event.preventDefault();
      return;
    }
    if (event.shiftKey) return;
    if (!["Enter", " ", "ArrowRight", "ArrowLeft"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "ArrowRight" && isExpanded(id)) focusFiles(id, 1);
    else if (!event.repeat && (event.key === "ArrowRight" || event.key === "ArrowLeft" && isExpanded(id))) {
      if (files) onToggle(id, false);
    } else if (!event.repeat && (event.key === "Enter" || event.key === " ")) {
      if (files) onToggle(id, event.key === "Enter");
      else if (event.key === "Enter") onSelect(id);
    }
  }

  // Capsules that don't fit beside the author and time fold into a "+N" chip, instead of being
  // cut down to a letter or two. Widths come from the text in the app's own font, so no row is
  // laid out twice.
  let width = $state(0);
  let pen: CanvasRenderingContext2D | null = null;
  let font = $state("");
  const widths = new Map<string, number>();
  const WIDTH_LIMIT = 2_000;
  onMount(() => {
    const root = document.documentElement;
    const readFont = () => {
      const current = getComputedStyle(root).getPropertyValue("--font");
      if (current === font) return;
      widths.clear();
      font = current;
    };
    const rootChanges = new MutationObserver(readFont);
    rootChanges.observe(root, { attributes: true, attributeFilter: ["style", "class", "data-theme"] });
    readFont();
    return () => rootChanges.disconnect();
  });
  function textWidth(text: string, weight: number, size = 11): number {
    const family = font || "sans-serif";
    const key = `${weight} ${size} ${text}`;
    let w = widths.get(key);
    if (w === undefined) {
      pen ??= document.createElement("canvas").getContext("2d");
      if (!pen) return text.length * size * 0.6;
      pen.font = `${weight} ${size}px ${family}`;
      w = pen.measureText(text).width;
      if (widths.size >= WIDTH_LIMIT) widths.delete(widths.keys().next().value!);
      widths.set(key, w);
    }
    return w;
  }
  const META_SIZE = 12; // Match --text-small when measuring labels, author, count and time.
  const PILL_GAP = 5;
  const TAG_ICON_WIDTH = 22; // 10px icon, 5px padding and a 1px border on each side.
  let hoveredRow = $state<string | null>(null);
  let focusedAction = $state<string | null>(null);
  /** A capsule's width: its text, padding, border, and any icon. */
  const pillWidth = (text: string, weight: number, extra = 0, max = 190) => Math.min(max, Math.ceil(textWidth(text, weight)) + 14 + extra);
  /** Narrower than this, a cut capsule says too little to be worth showing. */
  const CUT_MIN = 64;
  const BRANCH_INSET = 29; // 12px icon, 3px gap and 14px padding with borders.
  const PAIR_RESERVE = 174; // Let a long author name give way to a short pair of branch names.
  const branchWidth = (name: string) => Math.ceil(textWidth(name, 400, META_SIZE)) + BRANCH_INSET;

  /** Which capsule shows first: the checked-out branch, then the production branch, then the
   *  rest as git lists them. */
  const rank = (l: Label) => (l.kind === "head" ? 0 : l.head ? 1 : l.color === 0 && isProduction(l.name) ? 2 : 3);

  /** The labels a row shows as capsules, in order, and those folded into "+N". HEAD and the
   *  bisect marks always show; the rest give way from the end. */
  function fitLabels(row: HistoryRow, pill: BisectPill | undefined, note: string | null): {
    shown: HistoryLabel[];
    folded: string[];
    branchCount?: boolean;
    foldedPair?: HistoryLabel;
    last: HistoryLabel | null;
    authorLimit?: number;
    icons?: Set<Label>;
  } {
    const own = historyLabels(row.labels, history.remotes).slice().sort((a, b) => rank(a) - rank(b));
    const foldable = own.filter((l) => l.kind !== "head");
    if (!width || !foldable.length) return { shown: own, folded: [], last: own.at(-1) ?? null };
    // Only the branch counter includes an icon. Mixed overflow keeps the plain +N.
    const isBranch = (l: Label) => l.kind === "local" || l.kind === "remote";
    const moreWidth = (n: number, branches: boolean) => !n ? 0
      : Math.ceil(textWidth("+" + n, branches ? 500 : 400, META_SIZE)) + (branches ? 22 : 14) + PILL_GAP;
    const first = foldable[0];
    const pair = first.pairedRemote;
    let nonBranches = foldable.filter((l) => !isBranch(l)).length;
    const labelCount = row.labels.filter((l) => l.kind !== "head").length;
    const content = width - 12 - textStart(row) - 12;
    let room = content;
    let authorLimit: number | undefined;
    const timeText = row.worktree ? "" : historyRowTime(row.time);
    if (compact) {
      const compactMetaMax = Math.floor(pair ? Math.min(content * 0.72, 370) : content * 0.56);
      const timeReserve = row.worktree ? 0 : Math.ceil(textWidth(timeText, 400, META_SIZE)) + 12;
      const authorOrWt = row.worktree ? worktreeLine(row.worktree) : row.authorName;
      room = Math.max(0, compactMetaMax - timeReserve - Math.min(72, Math.ceil(textWidth(authorOrWt, 400, row.worktree ? 11 : META_SIZE))) - 10);
    } else if (row.worktree) {
      room -= Math.ceil(textWidth(worktreeLine(row.worktree), 400));
    } else {
      // The filter button only takes space from the title.
      const count = fileCounts.get(row.id);
      const timeWidth = Math.ceil(textWidth(timeText, 400, META_SIZE));
      const countWidth = count === undefined ? 0 : Math.ceil(textWidth("0".repeat(String(count).length), 700, META_SIZE)) + 17;
      room -= Math.max(timeWidth, countWidth) + 10;
    }
    if (pill && pill !== "testing") room -= pillWidth(PILL[pill], 600) + PILL_GAP;
    const mark = kin.marks.get(row.id);
    if (mark) room -= pillWidth(`↑ ${mark}`, 600) + PILL_GAP;
    for (const l of own) if (l.kind === "head") room -= pillWidth(pill === "testing" ? PILL.testing : "HEAD", 600) + PILL_GAP;
    if (!compact && !row.worktree) {
      // Keep the author readable while leaving room for a useful label and any overflow count.
      const rest = labelCount - (pair ? 2 : 1);
      const reserve = pair ? Math.min(PAIR_RESERVE, branchWidth(first.name) + PILL_GAP + branchWidth(pair)) : CUT_MIN;
      authorLimit = Math.max(72, room - reserve - PILL_GAP - moreWidth(rest, nonBranches === 0));
      room -= Math.min(Math.ceil(textWidth(row.authorName, 400, META_SIZE)), authorLimit);
    }
    const shown = new Set(own.filter((l) => l.kind === "head"));
    // Reserve the search match, its 10px icon and both gaps before showing a tag name.
    // A long match can still shrink to leave room for the tag icon.
    const noteWidth = note ? Math.ceil(textWidth(note, 400)) + 10 + 3 + PILL_GAP : 0;
    let icons: Set<Label> | undefined;
    let foldedPair: HistoryLabel | undefined;
    let used = 0;
    let rest = labelCount;
    const limited = compact || row.worktree;
    const action = compact && (hoveredRow === row.id || focusedAction === row.id);
    const actionSpace = action ? Math.ceil(26 * (pair ? 0.72 : 0.56)) : 0;
    for (const l of foldable) {
      const cap = !limited ? Infinity : l.kind === "tag" ? (isAutoTag(l.name) ? 108 : 124) : 190;
      const nameWidth = Math.ceil(textWidth(l.name, 400, META_SIZE));
      const branch = isBranch(l);
      const inset = branch ? BRANCH_INSET : l.kind === "tag" && !limited ? TAG_ICON_WIDTH + 3 : 27;
      const localWidth = Math.min(cap, nameWidth + inset);
      const pairedWidth = l.pairedRemote ? PILL_GAP + branchWidth(l.pairedRemote) : 0;
      const w = PILL_GAP + localWidth + pairedWidth;
      rest -= l.pairedRemote ? 2 : 1;
      if (!branch) nonBranches--;
      const chip = moreWidth(rest, nonBranches === 0);
      const available = room - used - chip - PILL_GAP - actionSpace;
      const remoteWidth = l.pairedRemote ? pairedWidth - PILL_GAP : l.kind === "remote" ? nameWidth + inset : 0;
      // A remote name is either complete or listed in the counter's tooltip.
      if (remoteWidth && (remoteWidth > cap || localWidth + pairedWidth + noteWidth > available)) {
        const remaining = room - used - noteWidth - actionSpace - moreWidth(rest + 1, nonBranches === 0);
        if (l.pairedRemote && (l === first || remaining >= CUT_MIN + PILL_GAP)) {
          shown.add(l);
          foldedPair = l;
        }
        break;
      }
      if (l.kind === "tag" && !isExpanded(row.id)) {
        const full = nameWidth + TAG_ICON_WIDTH + 3;
        if (full + noteWidth > available || (compact && full > cap)) {
          if (available < TAG_ICON_WIDTH) break;
          (icons ??= new Set()).add(l);
          shown.add(l);
          // Keep the remaining labels in +N when this was the last visible capsule.
          if (used + w + chip > room) break;
          used += TAG_ICON_WIDTH + PILL_GAP;
          continue;
        }
      }
      if (used + w + chip <= room) {
        shown.add(l);
        used += w;
        continue;
      }
      if (room - used - chip - PILL_GAP >= CUT_MIN) shown.add(l);
      break;
    }
    const list = own.filter((l) => shown.has(l));
    const hidden = foldable.filter((l) => !shown.has(l));
    const folded = hidden.flatMap((l) => l.pairedRemote ? [l.name, l.pairedRemote] : [l.name]);
    if (foldedPair?.pairedRemote) folded.unshift(foldedPair.pairedRemote);
    const branchCount = hidden.every(isBranch);
    if (folded.length === labelCount) authorLimit = undefined;
    return { shown: list, folded, branchCount, foldedPair, last: list.at(-1) ?? null, authorLimit, icons };
  }
</script>

{#snippet newList(pinned = false)}
  <button type="button" class="button icon-only small new-list" tabindex={pinned ? 0 : -1}
    aria-label="New Changelist…" data-tooltip="New Changelist: a named group of unstaged changes, committed on its own"
    onclick={(event) => {
      event.stopPropagation();
      onNewChangelist();
    }}>
    <LucideIcon name="list-plus" size={13} />
  </button>
{/snippet}

<div class="wrap" style:--title-gap={`${HISTORY_TITLE_GAP}px`} style:--day-height={`${HISTORY_DAY_HEIGHT}px`}>
  <!-- The native scrollbar clips the sticky rows. Continue their backgrounds under its transparent track. -->
  <div class="day-gutter" style:left="{width}px" aria-hidden="true">
    {#each visibleDays as { key, start, end } (key)}
      {const top = $derived(Math.min(Math.max(start, scrollTop), end - HISTORY_DAY_HEIGHT))}
      <div style:top="{top - scrollTop}px"></div>
    {/each}
  </div>
  <div
    class={hasDay ? "viewport thin-scroll has-day" : "viewport thin-scroll"}
    inert={!!comparison}
    role="region" aria-label="History graph and files"
    bind:this={viewport}
    bind:clientHeight={height}
    bind:clientWidth={width}
    onscroll={syncScroll}
    onwheel={cancelRestore}
    onpointerdown={cancelRestore}
  >
    <div class="canvas" style:height="{rowTop(rows.length) + PAD_TOP + FOOT}px">
      {#if outsideMatch}
        <div class="outside-match" id={`${rowId}-outside-match`}>{outsideMatch.worktree ? "Working copy" : "Selected outside search"}</div>
        <div class="outside-match-end" style:top="{rowTop(0) + ROW + blockHeight(rows[0].id)}px"></div>
      {/if}
      {#each visibleDays as { key, start, end, label } (key)}
        <div class="day-run" style:top="{start}px" style:height="{end - start}px">
          <div class={["day-divider", { pinned: scrollTop > start }]}>
            <span class="day-label">
              {label}
              <LucideIcon name="calendar" size={14} />
            </span>
          </div>
        </div>
      {/each}
      {#each openRows as { row, index } (row.id)}
        {const capTop = $derived(rowTop(index) + 1)}
        {const capHeight = $derived(Math.max(ROW - 2, ROW / 2 + blockHeight(row.id) - 1))}
        <div
          class={["expanded-capsule", { active: row.id === pickedCommit, faded: faded(row) }]}
          style:top="{capTop}px"
          style:height="{capHeight}px"
          style:--cap-lane={lane(row.graph.color)}
        ></div>
      {/each}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="graph" role="tree" tabindex="0" aria-label="Commits" bind:this={graph}
        onkeydown={onKey}
        aria-activedescendant={focusedIndex !== undefined && focusedIndex >= first && focusedIndex < last ? `${rowId}-history-option-${focusedIndex}` : undefined}>
        <LucideIcon name="file" symbolId={fileIcon} />
        <LucideIcon name="file-diff" symbolId={openChangesIcon} />
        {#each visible as { row, index } (row.id)}
          {const count = $derived(compact || row.worktree?.unknown ? undefined : row.worktree?.files ?? fileCounts.get(row.id))}
          {const description = $derived(count === undefined ? undefined : count === 1 ? "1 changed file" : `${count} changed files`)}
          {const picked = $derived(row.id === pickedCommit)}
          {const expanded = $derived(isExpanded(row.id))}
          {const pill = $derived(pills.get(row.id))}
          {const note = $derived(row.worktree ? null : foundNote(row))}
          {const fit = $derived(fitLabels(row, pill, note))}
          <div
            class={["row", {
              compact,
              "two-lines": !compact,
              worktree: !!row.worktree,
              "expanded-head": expanded,
              faded: faded(row),
              flash: flash === row.id,
              pointed: (comparison?.row.id ?? pointed) === row.id,
              "keyboard-current": row.id === focusedCommit,
              "menu-open": menu?.id === row.id,
              picked,
            }]}
            role="treeitem"
            data-tooltip={compact && !row.worktree ? commitTimeTooltip(row.time) : undefined}
            id={`${rowId}-history-option-${index}`}
            aria-selected={picked}
            aria-describedby={row.id === outsideMatch?.id ? `${rowId}-outside-match` : undefined}
            tabindex="-1"
            aria-expanded={files ? expanded : undefined}
            aria-controls={expanded ? `${rowId}-files-${row.id}` : undefined}
            style:top="{rowTop(index)}px"
            style:padding-left="{textStart(row)}px"
            style:--flash={tint(row.graph.color, "head")}
            style:--ring={lane(row.graph.color)}
            onmouseenter={() => hoveredRow = row.id}
            onmouseleave={() => hoveredRow = null}
            onfocusin={() => focusedAction = row.id}
            onfocusout={() => focusedAction = null}
            onclick={() => {
              keyboardCommit = row.id;
              graph?.focus({ preventScroll: true });
              if (files) onToggle(row.id, true);
              else onSelect(row.id);
            }}
            oncontextmenu={(e) => openMenu(e, row)}
            onkeydown={() => {}}
          >
            <span class="top-line">
              {#if row.parents.length > 1 && !row.worktree && !row.labels.some((l) => l.kind === "stash")}
                <span class="merge-icon" aria-hidden="true" data-tooltip="Merge commit">
                  <LucideIcon name="git-merge" size={12} />
                </span>
              {/if}
              <span class={["summary", { "branch-tip": row.id === branchTip, selected: picked }]}>
                {#if found?.mode === "message"}
                  {#each split(row.summary, found.text) as piece, k (k)}{#if piece.hit}<mark>{piece.text}</mark>{:else}{piece.text}{/if}{/each}
                {:else}
                  {row.summary}
                {/if}
              </span>
              {#if row.worktree}{@render newList()}{:else}{@render favorite?.(row)}{/if}
            </span>
            <span class={["meta", { "auto-fit": !compact && !row.worktree }]}>
              {#if pill && pill !== "testing"}
                <span class="pill bisect {pill}">{pill === "found" && history.bisect?.termBad !== "bad" ? `first ${history.bisect?.termBad} commit` : PILL[pill]}</span>
              {/if}
              {#each fit.shown as label (label.kind + label.name)}
                {#if label.kind === "tag"}
                  {const iconOnly = $derived(fit.icons?.has(label))}
                  <span class={["pill tag", { "icon-only": iconOnly, "auto-tag": isAutoTag(label.name), local: localTags.has(label.name) }]}
                    aria-label={iconOnly ? label.name : undefined} style:flex-shrink={!iconOnly && label === fit.last ? 1 : 0} data-tooltip={localTags.has(label.name) ? `${label.name} — Not on ${history.defaultRemote} yet` : label.name}>
                    <LucideIcon name="tag" size={10} />
                    {#if !iconOnly}<span class="pill-text">{label.name}</span>{/if}
                  </span>
                {:else if label.kind === "stash"}
                  <span class="pill stash" style:flex-shrink={label === fit.last ? 1 : 0} style:color={plate(label.color)} style:--pill-lane={lane(label.color)}>
                    <LucideIcon name="archive" size={10} />
                    <span class="pill-text">{label.name}</span>
                  </span>
                {:else if label.kind === "head" && pill === "testing"}
                  <span class="pill head testing" data-tooltip="The commit under test"><span class="pill-text">{PILL.testing}</span></span>
                {:else if label.kind === "head"}
                  <span class="pill head" style:color={plate(label.color)} style:--pill-lane={lane(label.color)}><span class="pill-text">HEAD</span></span>
                {:else}
                  {const remote = $derived(label.kind === "remote" ? label.name : label.pairedRemote)}
                  {const foldRemote = $derived(label === fit.foldedPair)}
                  <span class={["branch-group", { paired: !!label.pairedRemote }]} style:flex-shrink={remote && !foldRemote ? 0 : label === fit.last ? 1 : 0}
                    style:color={plate(label.color)} style:--pill-lane={lane(label.color)}>
                    {#if label.kind === "local"}
                      <span class={["pill local", { head: label.head }]} data-tooltip={`Local: ${label.name}`}>
                        <LucideIcon name="git-branch" size={12} />
                        <span class="pill-text">{label.name}</span>
                      </span>
                    {/if}
                    {#if remote && !foldRemote}
                      <span class="pill remote" data-tooltip={`Remote: ${remote}`}>
                        <LucideIcon name="cloud" size={12} />
                        <span class="pill-text">{remote}</span>
                      </span>
                    {/if}
                  </span>
                {/if}
              {/each}
              {#if fit.folded.length}
                <span class={["pill more", { "branch-count": fit.branchCount }]} data-tooltip={fit.folded.join("\n")} aria-label={fit.folded.join(", ")}>
                  {#if fit.branchCount}<LucideIcon name="git-branch" size={12} />{/if}+{fit.folded.length}
                </span>
              {/if}
              {#if row.worktree}
                {#if row.worktree.unknown}
                  <span class="byline warn">{worktreeLine(row.worktree)}</span>
                {:else}
                  <span class="wt-chips" data-tooltip={worktreeLine(row.worktree)} aria-label={worktreeLine(row.worktree)}>
                    {#if row.worktree.conflicted}<span class="wt-chip conflicted">{row.worktree.conflicted} conflicted</span>{/if}
                    {#if row.worktree.staged}<span class="wt-chip staged">{row.worktree.staged} staged</span>{/if}
                    {#if row.worktree.unstaged > row.worktree.untracked}<span class="wt-chip unstaged">{row.worktree.unstaged - row.worktree.untracked} unstaged</span>{/if}
                    {#if row.worktree.untracked}<span class="wt-chip untracked">{row.worktree.untracked} untracked</span>{/if}
                  </span>
                {/if}
              {:else}
                <span class={["byline", { reserved: fit.authorLimit !== undefined, "repeat-author": dayLayout.sameAuthorAsPrev[index] }]}>
                  {#if kin.marks.has(row.id)}<span class="kin" style:--kin={lane(kin.color)} style:color={plate(kin.color)} data-tooltip="The selected commit was made on this one">↑ {kin.marks.get(row.id)}</span>{/if}
                  <span class="author" style:max-width={fit.authorLimit === undefined ? undefined : `${fit.authorLimit}px`}>
                    {#if found?.mode === "author"}
                      {#each split(row.authorName, found.text) as piece, k (k)}{#if piece.hit}<mark>{piece.text}</mark>{:else}{piece.text}{/if}{/each}
                    {:else}
                      {row.authorName}
                    {/if}
                  </span>
                </span>
                {#if note}
                  <span class="found-note">
                    <LucideIcon name="search" size={10} />
                    {note}
                  </span>
                {/if}
              {/if}
            </span>
            {#if !row.worktree}
              {#if compact}
                <span class="time-col compact-time">{historyRowTime(row.time)}</span>
              {:else}
                <span class="time-col meta-time" data-tooltip={commitTimeTooltip(row.time)}>{historyRowTime(row.time)}</span>
              {/if}
            {/if}
            {#if expanded}{@render filterTriggers?.get(row.id)?.()}{/if}
            {#if row.worktree?.staged && !row.worktree.conflicted}
              <button type="button" class="button small commit-link" tabindex="-1" data-tooltip="Open commit form"
                onclick={(event) => { event.stopPropagation(); onCommit(); }}>Commit…</button>
            {/if}
            <button type="button" class="open-changes bar-button" data-counted={count !== undefined ? "" : undefined} tabindex="-1"
              aria-label="Open Changes" aria-describedby={description ? `${rowId}-count-${index}` : undefined}
              data-tooltip={description ? `Open Changes · ${description}` : "Open Changes"}
              onclick={(event) => {
                event.stopPropagation();
                onOpenChanges(row.id);
              }}>
              {#if count !== undefined}
                <span hidden id={`${rowId}-count-${index}`}>{description}</span>
                <span class="file-count" data-count={count}><span>{count}</span></span>
                <span class="plain-file"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href={"#" + fileIcon} /></svg></span>
              {/if}
              <svg class="diff-symbol" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <use href={`#${openChangesIcon}`} />
              </svg>
            </button>
          </div>
        {/each}

      </div>

      {#if files}
        {#each openRows as { row, index } (row.id)}
          {const top = $derived(rowTop(index) + ROW)}
          {const gap = $derived(ROW / 2)}
          {const inset = $derived(dayInset(index))}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions (handles keys bubbling from file row buttons) -->
          <div
            id={`${rowId}-files-${row.id}`}
            class={["inline-files history-inline-files", { active: row.id === pickedCommit }]}
            data-displayed={row.id === selected ? "" : undefined}
            {@attach fromAction(trackFileBlock, () => row.id)}
            {@attach fromAction(registerHistoryFiles, () => fileView(row.id))}
            role="region"
            aria-label={`Files in ${row.summary}`}
            onkeydown={(event) => onFileKey(event, row.id)}
            style:top={`${top}px`}
            style:--day-inset="{inset}px"
            style:--file-list-inset={`${fileGeometry(index, row).inset}px`}
            style:--file-list-gap={`${gap + fileListDefaults.bottomGap}px`}
            style:--file-list-lane={lane(row.graph.color)}
            bind:offsetHeight={null, (size) => { if (typeof size === "number" && heights.get(row.id) !== size) heights.set(row.id, size); }}
          >
            {#snippet title(count: number)}
              {#if historyTitleVisible(top, top + blockHeight(row.id) - gap, scrollTop + inset)}
                <div class="file-list-keep-title">
                  <div class="pin-surface background-sticky">
                    <div class="pin-cap">
                      <div class="pin-bar file-filter-active">
                        <button
                          type="button"
                          class="file-list-title"
                          aria-label={`Scroll to start of files in ${row.summary}`}
                          onclick={() => {
                            cancelRestore();
                            focus();
                            fileView(row.id).scrollTo(rowTop(index) - inset);
                          }}
                        >
                          <span class="sticky-dot" style:background={lane(row.graph.color)}></span>
                          <span class={["sticky-text", { "branch-tip": row.id === branchTip }]}>{row.summary}</span>
                        </button>
                        {#if row.worktree}{@render newList(true)}{/if}
                        {#if count}<FileFilterIndicator {count} />{/if}
                      </div>
                    </div>
                  </div>
                </div>
              {/if}
            {/snippet}
            {@render files(row, fileView(row.id), title)}
          </div>
        {/each}
      {/if}

      {#each visible as { row, index } (row.id)}
        {#if isExpanded(row.id)}
          {const activeTop = $derived(selected === row.id && selectedFileBand?.id === row.id ? ROW / 2 + selectedFileBand.top : null)}
          {const activeEnd = $derived(activeTop === null ? null : activeTop + (selectedFileBand?.height ?? HISTORY_FILE_ROW))}
          {const geometry = $derived(fileGeometry(index, row))}
          <span class={["file-graph-ticks", { faded: !!found && !only }]} hidden={!fileListDefaults.rail} aria-hidden="true"
            style:left={`${geometry.guideLeft + geometry.guideWidth / 2}px`}
            style:top={`${y(index)}px`} style:width={`${geometry.guideWidth * diameter / 8}px`} style:height={`${blockHeight(row.id)}px`}
            style:--selected-file-start={activeTop === null ? null : `${activeTop}px`}
            style:--selected-file-end={activeEnd === null ? null : `${activeEnd}px`}
            style:--tick-color={lane(row.graph.color)}></span>
        {/if}
      {/each}

      {#if only}
        {#each visible as { row, index } (row.id)}
          <span class={["flat-dot", { upper: isExpanded(row.id) }]} style:left="{FLAT_LANE_X}px" style:top="{y(index)}px" style:width="{diameter}px" style:height="{diameter}px" style:background={lane(row.graph.color)}></span>
          {#if isExpanded(row.id)}
            <span class="flat-dot lower" style:left="{FLAT_LANE_X}px" style:top="{outgoingY(index)}px" style:width="{diameter}px" style:height="{diameter}px" style:background={lane(row.graph.color)}></span>
          {/if}
        {/each}
      {:else}
      <svg class={["lines", { faded: !!found }]} width="100%" height={graphHeight} style:top={graphTop + "px"} aria-hidden="true">
        <g transform={"translate(0 " + -graphTop + ")"}>
        <defs>
          <mask id={maskId} maskUnits="userSpaceOnUse" y={graphTop} height={graphHeight}>
            <rect y={graphTop} width="100%" height={graphHeight} fill="white" />
            {#each visible as { row, index } (row.id)}
              {const d = $derived(dotSpec(row, index))}
              {#if d.maskR > 0}
                <circle cx={d.cx} cy={d.cy} r={d.maskR} fill="black" />
              {/if}
              {#if isExpanded(row.id)}
                <circle cx={d.cx} cy={outgoingY(index)} r={d.maskR || d.r + 2} fill="black" />
              {/if}
            {/each}
          </mask>
          {#each visible as { row, index } (row.id)}
            {#if isExpanded(row.id)}
              {const d = $derived(dotSpec(row, index))}
              {const lowerY = $derived(outgoingY(index))}
              <clipPath id={`${rowId}-up-${index}`}>
                <rect x={d.cx - 20} y={d.cy - 20} width="40" height="20" />
              </clipPath>
              <clipPath id={`${rowId}-lo-${index}`}>
                <rect x={d.cx - 20} y={lowerY} width="40" height="20" />
              </clipPath>
            {/if}
          {/each}
        </defs>

        <g mask={`url(#${maskId})`}>
          <!-- A line that starts below newer work on other branches: a gray lead-in fills its column above it. -->
          {#each leadIns as lead, k (k)}
            {#if lead.row > first - OVERSCAN}
              <path d="M{x(lead.column)} 0V{y(lead.row) - 10}" stroke="var(--lead-in)" stroke-width="2" stroke-dasharray="2 5" stroke-linecap="round" fill="none" opacity={lead.opacity} />
            {/if}
          {/each}
          {#each drawn as { row, index } (row.id)}
            {#each segmentsOf(row, index) as seg, k (k)}
              {#if isExpanded(row.id) && seg.from !== columnOf(row)}
                <path d={`M${x(seg.from)} ${y(index)}v${blockHeight(row.id)}`} stroke={lane(seg.color)}
                  stroke-width={seg.thick ? 2.5 : 1.75}
                  stroke-dasharray={seg.dashed ? "2 5" : undefined} opacity={seg.opacity} fill="none" />
              {/if}
              <path
                d={segmentPath(index, seg.from, seg.to)}
                stroke={lane(seg.color)}
                stroke-width={seg.thick ? 2.5 : 1.75}
                opacity={seg.opacity}
                stroke-dasharray={seg.dashed ? "2 5" : undefined}
                stroke-linecap="round"
                fill="none"
              />
            {/each}
            <!-- Where the line goes is hidden: it stops, and three dots say it goes on. -->
            {#each row.graph.cuts ?? [] as cut, k (k)}
              <path d={cutPath(index, cut.from, cut.to)} stroke={lane(cut.color)} stroke-width="1.75" stroke-dasharray={cut.dashed ? "2 5" : undefined} stroke-linecap="round" fill="none" />
              {#each [0, 1, 2] as d (d)}
                <circle cx={x(cut.to)} cy={outgoingY(index) + ROW * 0.36 + 4.5 + d * 4} r="1.3" fill={lane(cut.color)} opacity={1 - d * 0.25} />
              {/each}
            {/each}
          {/each}
        </g>

        <!-- Commit nodes in SVG (split upper/lower halves when expanded; zero opaque patches on Photo BG). -->
        {#each visible as { row, index } (row.id)}
          {const d = $derived(dotSpec(row, index))}
          {const nodeOpacity = $derived(faded(row) ? 0.35 : 1)}
          {#if isExpanded(row.id)}
            {const lowerY = $derived(outgoingY(index))}
            <g clip-path={`url(#${rowId}-up-${index})`} opacity={nodeOpacity}>
              {#if d.ring}
                <circle cx={d.cx} cy={d.cy} r={d.ringR} fill="none" stroke={d.color} stroke-width="1.5" />
              {/if}
              {#if d.hollow}
                <circle cx={d.cx} cy={d.cy} r={d.r - 0.5} fill="none" stroke={d.color} stroke-width="1.6" />
              {:else if d.hole}
                <circle cx={d.cx} cy={d.cy} r={d.r * 0.66} fill="none" stroke={d.color} stroke-width={d.r * 0.68} />
              {:else}
                <circle cx={d.cx} cy={d.cy} r={d.r} fill={d.color} />
              {/if}
            </g>
            <g clip-path={`url(#${rowId}-lo-${index})`} opacity={nodeOpacity}>
              {#if d.ring}
                <circle cx={d.cx} cy={lowerY} r={d.ringR} fill="none" stroke={d.color} stroke-width="1.5" />
              {/if}
              {#if d.hollow}
                <circle cx={d.cx} cy={lowerY} r={d.r - 0.5} fill="none" stroke={d.color} stroke-width="1.6" />
              {:else if d.hole}
                <circle cx={d.cx} cy={lowerY} r={d.r * 0.66} fill="none" stroke={d.color} stroke-width={d.r * 0.68} />
              {:else}
                <circle cx={d.cx} cy={lowerY} r={d.r} fill={d.color} />
              {/if}
            </g>
          {:else}
            <g opacity={nodeOpacity}>
              {#if d.ring}
                <circle cx={d.cx} cy={d.cy} r={d.ringR} fill="none" stroke={d.color} stroke-width="1.5" />
              {/if}
              {#if d.hollow}
                <circle cx={d.cx} cy={d.cy} r={d.r - 0.5} fill="none" stroke={d.color} stroke-width="1.6" />
              {:else if d.hole}
                <circle cx={d.cx} cy={d.cy} r={d.r * 0.66} fill="none" stroke={d.color} stroke-width={d.r * 0.68} />
              {:else}
                <circle cx={d.cx} cy={d.cy} r={d.r} fill={d.color} />
              {/if}
            </g>
          {/if}
        {/each}
        </g>
      </svg>
      {/if}

      {#if loadingOlder}
        <div class="foot" style:top="{rowTop(rows.length)}px" style:height="{ROW}px" style:padding-left="{x(0) + 4}px" role="status">
          <Spinner />
          {#if paging && paging !== "more"}
            Loading history down to <code>{paging.slice(0, 7)}</code>…
          {:else}
            Loading older commits…
          {/if}
        </div>
      {:else if shallowEnd}
        <div class="end" style:top="{rowTop(rows.length) + 8}px">
          <LucideIcon name="info" size={15} color="var(--text2)" />
          <span class="end-text">
            History ends here
            <span class="sub">This is a shallow clone: it has only the latest {history.loaded.toLocaleString()} {history.loaded === 1 ? "commit" : "commits"}.</span>
          </span>
          <button class="button small" onclick={() => onUnshallow?.()}>Fetch Full History…</button>
        </div>
      {/if}
    </div>
    {#if only && !matchingRows.length}
      <div class={["none", { "after-selection": !!outsideMatch }]}>
        <LucideIcon name="search" size={26} />
        <strong>No matching commits</strong>
        <span>Nothing in the history matches the search. In Graph keeps the commits in place and fades them instead.</span>
        {#if onClearSearch}<button class="button small" onclick={onClearSearch}>Clear Search</button>{/if}
      </div>
    {/if}
  </div>

  {#if comparison && viewport}
    <CompareSearch {history} {viewport} anchor={comparison.anchor} otherId={comparison.row.id} summary={comparison.row.summary}
      onPick={(base) => { const pick = comparison!.pick; comparison = null; pick(base); }}
      onClose={() => { comparison = null; void tick().then(focus); }} />
  {/if}
  {#if menu}
    <Menu x={menu.x} y={menu.y} label="Commit menu" entries={menu.entries} onClose={() => (menu = null)} />
  {/if}

  {#if scrollTop > ROW * 3}
    <button class="top" onclick={toTop} aria-label="Go to the newest commit" data-tooltip={withKeys("Go to the Newest Commit", "Home")}>
      <LucideIcon name="arrow-up" size={16} />
    </button>
  {/if}
</div>

<style>
  .expanded-capsule {
    position: absolute;
    left: 6px;
    right: 6px;
    pointer-events: none;
    z-index: 1;
  }
  .expanded-capsule.faded {
    opacity: 0.4;
  }
  .inline-files {
    position: absolute;
    inset-inline: 6px;
    z-index: 4; /* Cover graph lanes with the full-width pinned title. */
    --pin-fill: var(--history-cap-fill);
    --pin-border: var(--history-cap-border);
  }
  .inline-files.active {
    --pin-fill: var(--history-cap-active-fill);
    --pin-border: var(--history-cap-active-border);
  }
  .inline-files:has(:global([role="menu"])) {
    z-index: 7;
  }
  .inline-files:has(.file-list-title) :global(.tools:not(:has([role="menu"]))) {
    visibility: hidden;
  }
  .file-list-keep-title {
    position: absolute;
    inset: calc(var(--fl-filter-padding-top) - var(--title-gap)) 0 calc(var(--file-list-gap) + var(--fl-gap));
    z-index: 4;
    pointer-events: none;
  }
  .pin-surface {
    position: sticky;
    top: var(--day-inset);
    background: var(--graph-bg);
  }
  .pin-cap {
    --edge: color-mix(in srgb, var(--file-list-lane) var(--pin-border), transparent);
    padding-top: var(--title-gap);
    background: color-mix(in srgb, var(--file-list-lane) var(--pin-fill), transparent);
    box-shadow: inset 1px 0 var(--edge), inset -1px 0 var(--edge);
  }
  .pin-bar {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--fl-gap);
    height: var(--history-file-row-height);
    padding: 0 var(--fl-right-inset);
    border-radius: 6px;
  }
  .file-list-title {
    display: flex;
    align-items: center;
    gap: var(--fl-gap);
    min-width: 0;
    height: 100%;
    font-size: var(--text-small);
    font-weight: 500;
    text-align: left;
    cursor: pointer;
    pointer-events: auto;
  }
  /* The title returns to the list from anywhere except the separate action. */
  .file-list-title::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: 6px;
  }
  .pin-bar > :global(span) { margin-left: auto; }
  .new-list {
    position: relative;
    flex: none;
    width: var(--history-file-row-height);
    height: var(--history-file-row-height);
    pointer-events: auto;
  }
  .row.worktree .top-line { height: var(--history-file-row-height); }
  .sticky-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .sticky-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
  }
  .upper { clip-path: inset(0 0 50%); }
  .lower { clip-path: inset(50% 0 0); }
  @media (prefers-reduced-motion: no-preference) {
    .lower { animation: split-marker 120ms ease-out; }
  }
  @keyframes split-marker {
    from { opacity: 0; transform: translateY(-4px); }
  }
  .wrap {
    --day-bg: color-mix(in srgb, var(--graph-bg) 92%, black);
    position: relative;
    flex-grow: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .top {
    position: absolute;
    right: 16px;
    bottom: 16px;
    z-index: 6; /* Above the sticky day divider. */
  }
  .foot {
    position: absolute;
    left: 0;
    right: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .foot code {
    font-family: var(--mono);
    color: var(--text);
  }
  .end {
    position: absolute;
    left: 12px;
    right: 12px;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: var(--space-3);
    border-radius: var(--radius-l);
    background: var(--glass);
    border: 0.5px solid var(--glass-border);
    font-size: var(--text-body);
  }
  .end-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex-grow: 1;
    font-weight: 500;
  }
  /* Only Matches, nothing found: the empty state in the graph's place. */
  .outside-match {
    position: absolute;
    inset: 4px var(--space-2) auto;
    color: var(--text2);
    font-size: var(--text-caption);
    font-weight: 600;
  }
  .outside-match-end {
    position: absolute;
    inset-inline: var(--space-2);
    border-top: 1px solid var(--sep);
    pointer-events: none;
  }
  .none.after-selection { padding-top: var(--space-3); }
  .none {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 56px 24px 24px;
    text-align: center;
    color: var(--text2);
  }
  .none strong {
    color: var(--text);
    font-size: var(--text-heading);
  }
  .none > span {
    max-width: 420px;
    line-height: 1.45;
    font-size: var(--text-small);
  }
  .none > :global(svg) {
    margin-bottom: 2px;
  }
  .none .button {
    margin-top: 8px;
  }
  .end-text .sub {
    font-weight: 400;
    font-size: var(--text-small);
    color: var(--text2);
    white-space: normal;
  }

  .viewport {
    position: relative;
    flex-grow: 1;
    overflow-y: auto;
    overflow-x: hidden;
    scrollbar-gutter: stable;
    overflow-anchor: none;
    scroll-padding-top: calc(var(--history-file-row-height) + var(--title-gap));
    outline: none;
  }
  .viewport.has-day {
    scroll-padding-top: calc(var(--history-file-row-height) + var(--title-gap) + var(--day-height));
  }
  .canvas {
    position: relative;
  }
  .graph { position: absolute; inset: 0; outline: none; pointer-events: none; z-index: 2; }
  :global(:root[data-theme="dark"]) .wrap {
    --day-bg: color-mix(in srgb, var(--graph-bg) 62%, black);
  }
  .day-gutter {
    position: absolute;
    inset: 0 0 0 auto;
    overflow: hidden;
    pointer-events: none;
  }
  .day-gutter > div {
    position: absolute;
    inset-inline: 0;
    height: var(--day-height);
    background: var(--day-bg);
  }
  .day-run {
    position: absolute;
    inset-inline: 0;
    pointer-events: none;
  }
  /* Lanes cross the strip, but pass behind the date and calendar. */
  .day-run::before {
    content: "";
    position: absolute;
    inset-inline: 0;
    height: var(--day-height);
    background: var(--day-bg);
  }
  .day-divider {
    position: sticky;
    top: 0;
    z-index: 5;
    height: var(--day-height);
    display: flex;
    align-items: center;
    justify-content: flex-end;
    padding-inline: 6px 12px;
  }
  .day-divider.pinned {
    pointer-events: auto;
    background: var(--day-bg);
  }
  .day-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 100%;
    padding-inline: 6px;
    background: var(--day-bg);
    text-transform: uppercase;
    letter-spacing: 0.025em;
    font-size: var(--text-small);
    font-weight: 600;
    color: color-mix(in srgb, var(--text) 90%, transparent);
    white-space: nowrap;
  }
  .row {
    position: absolute;
    pointer-events: auto;
    left: 6px;
    right: 6px;
    height: 48px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 2px;
    padding-right: 12px;
    border-radius: var(--fl-capsule-radius);
    transition: background-color 0.2s;
  }
  /* One line: the message, then labels, author and time at the right. */
  .row.compact {
    height: 30px;
    flex-direction: row;
    align-items: center;
    gap: 8px;
  }
  .top-line {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .row.compact .top-line {
    flex: 1 1 0;
    min-width: 72px;
  }
  /* Kept at the right while there is room; when there isn't, it gives way from its right end. */
  .row.compact .meta {
    flex: 0 1 auto;
    max-width: 56%;
    min-width: 0;
    margin-left: auto;
  }
  .row.compact .meta:has(.paired) { max-width: min(72%, 370px); }
  .row.compact .meta:has(.paired) .byline {
    flex-shrink: 1.6;
    min-width: 30px;
    max-width: 72px;
  }
  .row.compact.worktree .meta {
    max-width: 64%;
  }
  .merge-icon {
    display: inline-flex;
    align-items: center;
    color: var(--text2);
    opacity: 0.78;
    flex-shrink: 0;
  }
  /* A soft wash under the pointer, so it's clear which commit a click picks. */
  .row:hover:not(.picked):not(.expanded-head) {
    background: var(--row-hover);
    transition-duration: 0.1s;
  }
  .row.worktree:not(.picked):not(.expanded-head) {
    background: color-mix(in srgb, var(--text) 2.5%, transparent);
    /* A border would shift Commit and Open Changes when the row becomes selected. */
    outline: 1px dashed color-mix(in srgb, var(--lane-0) 28%, transparent);
    outline-offset: -1px;
  }
  .row.worktree:hover:not(.picked):not(.expanded-head) {
    background: color-mix(in srgb, var(--lane-0) 6%, transparent);
    outline-color: color-mix(in srgb, var(--lane-0) 40%, transparent);
  }
  /* Only the message and labels give way to actions. Keep the last column fixed. */
  .row.two-lines {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto auto;
    grid-template-rows: 16px 16px;
    align-content: center;
    align-items: center;
    gap: 2px 0;
  }
  .two-lines .top-line { grid-area: 1 / 1; margin-right: 5px; }
  .two-lines .meta { grid-area: 2 / 1 / 3 / 4; margin-right: 5px; }
  .two-lines.worktree {
    grid-template-rows: 24px 17px;
    row-gap: 0;
  }
  .two-lines.worktree .meta { grid-column: 1 / -1; margin-right: 0; }
  .two-lines.worktree .commit-link { grid-area: 1 / 2; margin-right: 10px; }
  .meta-time { grid-area: 2 / 4; justify-self: end; }
  .two-lines :global(.show-file-filter),
  .two-lines .open-changes {
    position: static;
    grid-row: 1;
    grid-column: 3;
    height: 20px;
    justify-self: end;
    width: 22px;
    margin-right: 0;
  }
  .two-lines :global(.show-file-filter) { margin: 0 5px 0 4px; }
  .two-lines .open-changes { grid-column: 4; margin-right: -5px; }
  .two-lines .open-changes[data-counted] {
    opacity: 1;
    pointer-events: auto;
    cursor: pointer;
    display: inline-grid;
    grid-template-columns: auto 12px;
    column-gap: 5px;
    padding: 0 5px;
    margin-left: -5px;
    width: auto;
    color: color-mix(in srgb, var(--text2) 78%, transparent);
  }
  [data-counted] .plain-file, [data-counted] .diff-symbol {
    grid-area: 1 / 2;
    display: flex;
    place-self: center;
  }
  [data-counted] .diff-symbol { opacity: 0; }
  .two-lines:is(:hover, :focus-within) .plain-file { opacity: 0; }
  .two-lines:is(:hover, :focus-within) .diff-symbol { opacity: 1; }
  .two-lines:is(:hover, :focus-within) .open-changes[data-counted],
  .two-lines:is(:hover, :focus-within) .file-count {
    color: var(--accent-text);
    font-weight: 700;
  }
  .file-count { display: inline-grid; justify-items: end; }
  .file-count span, .file-count::before { grid-area: 1 / 1; }
  .file-count::before {
    content: attr(data-count);
    visibility: hidden;
    font-weight: 700;
  }
  .two-lines:focus-within .open-changes {
    opacity: 1;
    pointer-events: auto;
  }
  .row.compact:is(:hover, :focus-within) .compact-time,
  .row.compact:has(:global(.show-file-filter)) .compact-time {
    opacity: 0;
  }
  /* Use the hidden time's space for the two branch names beside the filter. */
  .row.compact:has(:global(.show-file-filter)) .meta:has(.paired) ~ .compact-time {
    display: none;
  }
  .row:not(.two-lines):is(:hover, :focus-within) {
    padding-right: 38px;
  }
  .row:not(.two-lines):has(:global(.show-file-filter)) { padding-right: 64px; }
  .row:not(.two-lines) :global(.show-file-filter) {
    position: absolute;
    top: 50%;
    right: 34px;
    transform: translateY(-50%);
  }
  .row:not(.two-lines) .open-changes {
    right: 8px;
    top: 50%;
    transform: translateY(-50%);
    transition: opacity 110ms ease;
  }
  .row.worktree.compact:has(.commit-link) { padding-right: 106px; gap: 4px; }
  .row.worktree.compact:has(.commit-link):has(:global(.show-file-filter)) { padding-right: 132px; }
  .row.worktree.compact:has(.commit-link) :global(.show-file-filter) { right: 106px; }
  .row.worktree.compact:has(.commit-link) .top-line { gap: 1px; }
  .row.worktree.compact:has(.commit-link) .meta { max-width: 55%; }
  .row.worktree.compact:has(.commit-link) .wt-chips { flex-wrap: wrap; max-height: 17px; }
  .row .button.small.commit-link {
    height: 24px;
    padding: 0 6px;
  }
  .row.compact .commit-link {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    right: 37px;
  }
  .row .bar-button.open-changes:not([data-counted]),
  .row .bar-button.open-changes:hover:not(:disabled) {
    color: var(--accent-text);
  }
  @media (prefers-reduced-motion: no-preference) {
    .file-count { transition: color 90ms ease-out; }
    .plain-file, [data-counted] .diff-symbol {
      transition: opacity 90ms ease-out;
    }
    .row:hover .open-changes .diff-symbol,
    .row .open-changes:focus .diff-symbol,
    .two-lines:focus-within .open-changes .diff-symbol {
      animation: reveal-changes 160ms ease-out;
    }
  }
  @keyframes reveal-changes {
    0% { transform: scale(0.82); }
    62% { transform: scale(1.12); }
    100% { transform: scale(1); }
  }
  .row.picked {
    background: var(--flash);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ring) var(--tint-head-border), transparent);
    outline: none;
  }
  .row.expanded-head {
    background: transparent;
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;
  }
  .row.expanded-head.picked {
    background: color-mix(in srgb, var(--ring) var(--history-cap-head-wash), transparent);
    box-shadow: none;
  }
  .graph:is(:focus-visible, :global(.key-focus)) .row.keyboard-current {
    box-shadow: inset 0 0 0 1px var(--ring);
  }
  :global(:root[data-window="inactive"]) .row.picked.worktree:not(.expanded-head) {
    background: var(--sel-idle);
  }
  .row.flash {
    background: var(--flash);
  }
  .row.menu-open,
  .row.pointed {
    box-shadow: inset 0 0 0 1.5px var(--ring);
  }
  .row.pointed {
    background: var(--flash);
  }
  .row:not(:hover,:focus-within) :global(.favorite-star:not(.saved)) { opacity: 0; }
  .summary {
    font-size: var(--text-body);
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .branch-tip { font-weight: 700; }
  .meta {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    font-size: var(--text-caption);
    overflow: hidden;
  }
  /* Capsules show whole; the last one may give way with an ellipsis. Author and time keep their room. */
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    height: 16px;
    line-height: 1;
    padding: 0 6px;
    border-radius: var(--radius-pill);
    border: 1px solid transparent;
    font-size: 10.5px;
    font-weight: 500;
    flex-shrink: 0;
    min-width: 30px;
    max-width: 190px;
    white-space: nowrap;
    overflow: hidden;
  }
  .pill:is(.local, .remote, .tag, .more) {
    font-size: var(--text-small);
    font-weight: 400;
  }
  .pill:is(.local, .remote, .tag) .pill-text { line-height: 14px; }
  .pill-text {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .pill > :global(svg) {
    flex-shrink: 0;
  }
  .pill.local,
  .pill.stash {
    background: color-mix(in srgb, var(--pill-lane) 11%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pill-lane) 28%, transparent);
  }
  :global(:root[data-theme="dark"]) .pill.local,
  :global(:root[data-theme="dark"]) .pill.stash {
    background: color-mix(in srgb, var(--pill-lane) 15%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pill-lane) 34%, transparent);
  }
  .pill.local.head {
    background: color-mix(in srgb, var(--pill-lane) 18%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pill-lane) 46%, transparent);
  }
  :global(:root[data-theme="dark"]) .pill.local.head {
    background: color-mix(in srgb, var(--pill-lane) 22%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pill-lane) 52%, transparent);
  }
  .pill.remote {
    background: transparent;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pill-lane) 36%, transparent);
  }
  .branch-group {
    display: inline-flex;
    gap: 5px;
    min-width: 30px;
  }
  .branch-group .pill { flex-shrink: 1; }
  .branch-group .remote { flex-shrink: 0; }
  /* The capsules with no room: "+2", their names in the tooltip. */
  .pill.more {
    flex-shrink: 0;
    min-width: 0;
    background: var(--field);
    box-shadow: inset 0 0 0 1px var(--sep);
    color: var(--text2);
  }
  .pill.more.branch-count {
    position: relative;
    gap: 2px;
    padding: 0 4px;
    border: 0;
    border-radius: 3px;
    color: color-mix(in srgb, var(--text2) 86%, transparent);
    background: color-mix(in srgb, var(--text2) 11%, transparent);
    box-shadow: none;
    font-weight: 500;
  }
  .branch-count :global(svg) { stroke-width: 2.2; }
  .branch-count :global(circle) { fill: currentColor; }
  .branch-count::before {
    content: "";
    position: absolute;
    top: 2.5px;
    left: 5px;
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: currentColor;
  }
  /* HEAD and the bisect marks are short and say what the row is: they keep their whole word. */
  .pill.head:not(.local),
  .pill.bisect {
    flex-shrink: 0;
  }
  .pill.head:not(.local) {
    font-weight: 600;
    background: color-mix(in srgb, var(--pill-lane) 18%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pill-lane) 46%, transparent);
  }
  /* "↑ parent": a parent of the selected commit, as a compact micro-chip. */
  .kin {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
    height: 16px;
    padding: 0 5px;
    border-radius: var(--radius-xs);
    font-size: 10px;
    font-weight: 600;
    background: color-mix(in srgb, var(--kin) 12%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--kin) 28%, transparent);
  }
  .wt-chips {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    overflow: hidden;
  }
  .wt-chip {
    display: inline-flex;
    align-items: center;
    height: 17px;
    padding: 0 6px;
    border-radius: var(--radius-pill);
    font-size: var(--text-caption);
    font-weight: 500;
    white-space: nowrap;
  }
  .wt-chip.conflicted {
    background: var(--red-soft);
    color: var(--red);
  }
  .wt-chip.staged {
    background: var(--green-soft);
    color: var(--green);
  }
  .wt-chip.unstaged {
    background: var(--orange-soft);
    color: var(--orange);
  }
  .wt-chip.untracked {
    background: var(--field);
    color: var(--text2);
  }
  /* Bisect answers, in the colors of the banner's Good and Bad. */
  .pill.bisect {
    font-weight: 600;
  }
  .pill.good {
    background: var(--green-soft);
    color: var(--green);
  }
  .pill.bad,
  .pill.found {
    background: var(--red-soft);
    color: var(--red);
  }
  .pill.found {
    font-weight: 700;
  }
  .pill.skipped {
    background: var(--field);
    color: var(--text2);
  }
  .pill.possible {
    background: var(--orange-soft);
    color: var(--orange);
  }
  .pill.testing {
    border-color: var(--text);
    color: var(--text);
  }
  .pill.tag {
    padding: 0 5px;
    border-radius: 5px;
    max-width: 124px;
    background: color-mix(in srgb, var(--tag-border) 14%, transparent);
    border-color: color-mix(in srgb, var(--tag-border) 42%, transparent);
    color: var(--tag-fg);
  }
  .pill.tag.auto-tag {
    max-width: 108px;
    background: color-mix(in srgb, var(--tag-border) 8%, transparent);
    border-color: color-mix(in srgb, var(--tag-border) 26%, transparent);
    color: color-mix(in srgb, var(--tag-fg) 80%, var(--text2));
  }
  .pill.tag.icon-only { min-width: 0; }
  /* Not on the remote yet, like an unpushed commit's dashed line. */
  .pill.tag.local {
    border-style: dashed;
  }
  :global(:root[data-contrast="more"]) .pill.tag {
    border-color: var(--tag-border);
    color: var(--tag-fg);
  }
  .byline {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: color-mix(in srgb, var(--text2) 86%, transparent);
    font-size: var(--text-caption);
    white-space: nowrap;
    min-width: 0;
    overflow: hidden;
    flex-shrink: 1;
  }
  .byline.repeat-author {
    color: color-mix(in srgb, var(--text2) 66%, transparent);
  }
  .author {
    font-size: var(--text-small);
    font-weight: 400;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .file-count, .time-col {
    flex-shrink: 0;
    font-size: var(--text-small);
    font-weight: 400;
    font-variant-numeric: tabular-nums;
    color: color-mix(in srgb, var(--text2) 78%, transparent);
  }
  .auto-fit .byline {
    order: -2;
    margin-right: auto;
  }
  .auto-fit .kin {
    order: 1;
  }
  .byline.reserved {
    flex-shrink: 0;
  }
  .auto-fit .found-note {
    order: -1;
    margin-right: auto;
  }
  .auto-fit .byline:has(+ .found-note) {
    margin-right: 0;
  }
  .meta.auto-fit .pill {
    max-width: none;
  }
  .compact-time {
    transition: opacity 110ms ease;
    margin-left: 4px;
  }
  :global(:root[data-contrast="more"]) .byline,
  :global(:root[data-contrast="more"]) .file-count,
  :global(:root[data-contrast="more"]) .time-col {
    color: var(--text2);
  }
  :global(:root[data-contrast="more"]) .day-label {
    color: var(--text);
  }
  .byline.warn {
    color: var(--orange);
  }
  /* A search fades the commits that don't match, and the lines between them. */
  .row.faded {
    opacity: 0.4;
  }
  .lines.faded {
    opacity: 0.35;
  }
  mark {
    color: inherit;
    font-weight: 600;
    background: var(--found-bg);
    box-shadow: 0 0 0 1px var(--found-ring);
    border-radius: var(--radius-xs);
    padding: 0 1px;
  }
  .found-note {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex-shrink: 1;
    min-width: 0;
  }
  .flat-dot {
    position: absolute;
    transform: translate(-50%, -50%);
    border-radius: var(--radius-pill);
    pointer-events: none;
    z-index: 3;
  }
  .file-graph-ticks {
    --tick-opacity: 30%;
    --tick-muted: color-mix(in srgb, var(--tick-color) var(--tick-opacity), transparent);
    position: absolute;
    transform: translateX(-50%);
    pointer-events: none;
    z-index: 3;
    background: linear-gradient(
      var(--tick-muted) var(--selected-file-start, 100%),
      var(--tick-color) var(--selected-file-start, 100%) var(--selected-file-end, 100%),
      var(--tick-muted) var(--selected-file-end, 100%)
    );
    mask: var(--fl-ticks) left bottom / 100% calc(100% - var(--fl-tick-step)) no-repeat;
  }
  .file-graph-ticks.faded { --tick-opacity: calc(30% * 0.35); }
  .flat-dot.lower { animation: none; }
  .lines {
    position: absolute;
    left: 0;
    top: 0;
    pointer-events: none;
    overflow: hidden;
    z-index: 3;
  }
</style>
