<script lang="ts" module>
  export const DIFF_RENDER_BUDGET = 4_000;
  import LucideIcon from "./LucideIcon.svelte";
  import { fileRenderKey } from "./historyFiles";
  import PathName from "./PathName.svelte";
  import type { Snippet as SnippetOf } from "svelte";
  import type { DiffLine as LineOf, FileDiff as FileOf, Hunk as HunkOf } from "./types";

  /** Per-commit choices that survive remounting before all files have loaded. */
  export interface DiffDisplayMemory {
    folds: Map<string, boolean>;
    allFolded?: boolean;
    extra: number;
  }

  /** Which changed lines of a hunk are picked; the others dim once any is. */
  export interface LinePicker {
    enabled: (hunk: HunkOf) => boolean;
    picked: (hunk: HunkOf) => number[];
    toggle: (hunk: HunkOf, index: number, range: boolean) => void;
  }

  /** Comments on lines, as in a review: a + on the lines that take one, and under a line what
   *  is said of it. */
  export interface LineNotes {
    /** Whether line `index` of a hunk takes a comment. */
    can: (diff: FileOf, hunk: HunkOf, index: number) => boolean;
    /** Start a comment on the line; with `range`, on the lines from the one picked before. */
    start: (diff: FileOf, hunk: HunkOf, index: number, range: boolean) => void;
    /** Whether the line is one a comment is being written on. */
    lit: (diff: FileOf, line: LineOf) => boolean;
    /** Whether anything shows under the line. */
    has: (diff: FileOf, line: LineOf) => boolean;
    /** What shows under a line: its threads, the review's comments, the one being written. */
    under: SnippetOf<[FileOf, LineOf]>;
    /** What shows over a file's code, e.g. comments on lines it has no more. */
    top?: SnippetOf<[FileOf]>;
  }
</script>

<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { SvelteMap } from "svelte/reactivity";
  import TextFilterMenu from "./TextFilterMenu.svelte";
  import FilteredFile, { type FilterView } from "./FilteredFile.svelte";
  import { canFilter, ignoreSpaces, markWhitespace, showMarks } from "./textFilters";
  import CheckboxMark from "./CheckboxMark.svelte";
  import { useRepoScope } from "./repoScope";
  import type { Snippet } from "svelte";
  import type { DiffLine, FileDiff, Hunk, Side, Source } from "./types";
  import { lane, plate, splitPath } from "./format";
  import { useTextSelection } from "./textSelection.svelte";
  import { prefs } from "./prefs.svelte";
  import { openMenuWithKey } from "./changesMenu";
  import { diffInkRow, trackDiffBands, wholeDiffTone, type DiffTone } from "./diffInk.svelte";
  import { syntaxClass, tokenClass } from "./syntaxPaint";
  import { stopped } from "./api";
  import { countOccurrences, paintWithSyntax, wordRuns, type Piece as SyntaxPiece } from "./syntax";
  import { diffHighlight } from "./diffHighlight.svelte";
  import { codeLimits, includeCodeLine, type CodeLimits, type CodeRanges, type CodeSide } from "./diffSyntax";
  import Lazy, { BLOCK, observeNear, type FindHits } from "./Lazy.svelte";
  import { flushSync, onDestroy, untrack } from "svelte";
  import { reactiveSlot } from "./syntaxSlot.svelte";
  import { foldReason, startsFolded } from "./diffFold";
  import { diffLineEndingLabel } from "./diffLineEndings";
  import { changeBadge } from "./changesList";
  import HistoryIcon from "./HistoryIcon.svelte";
  import { addKnown, blockText, changedRow, changeStarts, contextLines, mergeKnown, pieces, readContextGaps, rowsOf, scrollerOf, sideKind, splitFindLine, splitForFile, wholeDiffLines, type Known, type Piece, type Row } from "./diffRows";
  import { mac, withKeys } from "./keys";
  import { combo } from "./shortcuts";
  import ImageDiff from "./ImageDiff.svelte";
  import { workingFileAction } from "./openFile";
  import { openWorkingFile as openWorkingFileInRepo, watchWorkingFiles as watchWorkingFilesInRepo } from "./openFile.svelte";
  import UnusualCard from "./UnusualCard.svelte";
  import LfsCard from "./LfsCard.svelte";
  import SubmoduleCard from "./SubmoduleCard.svelte";
  import { BIG_FILE } from "./lfs.svelte";
  import { bytes, imageType, isSvg } from "./unusual";
  import { hscroll, widestLine } from "./hscroll";
  import { cancelDiffEndAnchor, placeDiffOverlay, previewHunk } from "./diffScroll";

  const tabFilters = useTextSelection();
  const scope = useRepoScope();
  const { api, confirm, nav } = scope;
  const syntax = diffHighlight(scope);
  const wordHighlight = $derived(prefs.get("oxbow.diff.wordHighlight"));
  const openWorkingFile = openWorkingFileInRepo.bind(null, scope);
  const watchWorkingFiles = watchWorkingFilesInRepo.bind(null, scope);

  let copySelection = $state<{ code: Element; x: number; y: number } | null>(null);
  let copyFrame = 0;
  let selectingWithMouse = false;

  type CopySide = "left" | "right";
  let mouseCopyBlock = $state<string>();
  let mouseCopyStart: { code: Element; side?: CopySide } | null = null;

  const syntaxBlocks = new WeakMap<Row[] | Hunk, WeakMap<FileDiff, Map<number, { end: number; draw: (node: HTMLElement) => () => void }>>>();
  function syntaxForBlock(diff: FileDiff, hunk: Hunk, start: number, end: number, rows?: Row[]) {
    const source = rows ?? hunk;
    let files = syntaxBlocks.get(source);
    if (!files) syntaxBlocks.set(source, (files = new WeakMap()));
    let blocks = files.get(diff);
    if (!blocks) files.set(diff, (blocks = new Map()));
    const cached = blocks.get(start);
    if (cached?.end === end) return cached.draw;
    const draw = (node: HTMLElement) => {
      if (!rows) return syntax.needBlock(diff, false, codeLimits(hunk.lines, false, start, end), node);
      const limits: CodeLimits = {};
      for (let at = start; at < end; at++) {
        const { left, right } = rows[at];
        if (left !== null) includeCodeLine(limits, "left", hunk.lines[left].oldLine);
        if (right !== null) includeCodeLine(limits, "right", hunk.lines[right].newLine);
      }
      return syntax.needBlock(diff, true, limits, node);
    };
    blocks.set(start, { end, draw });
    return draw;
  }

  function codeSelection() {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    const anchor = selection.anchorNode;
    const element = anchor instanceof Element ? anchor : anchor?.parentElement;
    const code = element?.closest(".code.selectable");
    if (!code || !selection.focusNode || !code.contains(selection.focusNode)) return null;
    const root = codeRoots.get(code);
    if (!root) return null;
    const fileSplit = splitForFile(split, fullWidthOneSided, root[0].file.status);
    const side = fileSplit
      ? (mouseCopyStart?.code === code ? mouseCopyStart.side : element?.closest<HTMLElement>(".half")?.dataset.side as CopySide | undefined)
      : undefined;
    if (fileSplit && !side) return null;
    return { code, root, side, range: selection.getRangeAt(0) };
  }

  function lineSelection(line: Element, range: Range) {
    if (!range.intersectsNode(line)) return;
    const part = document.createRange();
    part.selectNodeContents(line);
    if (line.contains(range.startContainer)) part.setStart(range.startContainer, range.startOffset);
    if (line.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset);
    if (!part.collapsed) return part;
  }

  const selectionLines = (side?: CopySide) => side ? `[data-side="${side}"] .selection-text` : ".selection-text";

  function selectedCode() {
    const selected = codeSelection();
    if (!selected) return null;
    const { code, side, range } = selected;
    const lines: string[] = [];
    let parts: ReturnType<typeof copyParts> | undefined;
    for (const block of code.querySelectorAll<HTMLElement>(".lazy[data-block]")) {
      if (!range.intersectsNode(block)) continue;
      if (!block.firstElementChild) {
        parts ??= copyParts(...selected.root);
        const key = block.dataset.block!;
        const separator = key.lastIndexOf(":");
        const start = Number(key.slice(separator + 1));
        const part = parts.get(key.slice(0, separator));
        if (part) lines.push(...blockText(part.hunk, part.count, start, BLOCK, side, alignReplacements));
        continue;
      }
      for (const line of block.querySelectorAll(selectionLines(side))) {
        const part = lineSelection(line, range);
        if (part) lines.push(line.hasAttribute("data-empty") ? "" : part.toString());
      }
    }
    if (lines.length) return { code, text: lines.join("\n") };
    // Suppress WebKit's opposite-column copy, but let it copy non-code selections.
    if (side) for (const line of code.querySelectorAll(".selection-text")) {
      if (range.intersectsNode(line)) return { code, text: "" };
    }
    return null;
  }

  function selectionBounds({ code, side, range }: NonNullable<ReturnType<typeof codeSelection>>) {
    const file = code.closest<HTMLElement>(".file")!;
    const viewport = contextViewport(file);
    const visibleTop = Math.max(viewport.top, 0);
    const visibleBottom = Math.min(viewport.bottom, innerHeight);
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const block of code.querySelectorAll<HTMLElement>(".lazy[data-block]")) {
      if (!block.firstElementChild || !range.intersectsNode(block)) continue;
      const bounds = block.getBoundingClientRect();
      if (bounds.bottom <= visibleTop || bounds.top >= visibleBottom) continue;
      for (const line of block.querySelectorAll(selectionLines(side))) {
        if (line.hasAttribute("data-empty")) continue;
        const part = lineSelection(line, range);
        if (!part) continue;
        // Match the horizontal clipping of the No Wrap column.
        const column = wrap ? undefined : line.parentElement?.parentElement?.getBoundingClientRect();
        for (const rect of part.getClientRects()) {
          const lo = Math.max(rect.left, column?.left ?? 0, 0);
          const hi = Math.min(rect.right, column?.right ?? innerWidth, innerWidth);
          if (hi <= lo || rect.height <= 0 || rect.bottom <= visibleTop || rect.top >= visibleBottom) continue;
          left = Math.min(left, lo);
          right = Math.max(right, hi);
          top = Math.min(top, Math.max(rect.top, visibleTop));
          bottom = Math.max(bottom, Math.min(rect.bottom, visibleBottom));
        }
      }
    }
    if (left !== Infinity) return { left, right, top, bottom };
  }

  function copyParts(diff: FileDiff, cut: { lines: number[] } | null) {
    const parts = new Map<string, { hunk: Hunk; count: number }>();
    const key = !whole && openKey(diff);
    const opened = key ? contexts.get(key)?.opened.value : undefined;
    forEachDrawnHunk(diff, cut, opened, (hunk, part, count) => {
      parts.set(partKey(diff, part), { hunk, count });
    });
    return parts;
  }

  const codeRoots = new Map<Element, Parameters<typeof copyParts>>();

  function clearMouseAnchor() {
    mouseCopyStart = null;
    mouseCopyBlock = undefined;
    selectingWithMouse = false;
  }

  function releaseMouseAnchorOutsideSelection() {
    // A caret in our code is still the anchor of the next Shift-click.
    if (mouseCopyStart && !mouseCopyStart.code.contains(document.getSelection()?.anchorNode ?? null)) clearMouseAnchor();
  }

  function clearCopySelection(element?: Element) {
    if (!element || copySelection?.code === element) copySelection = null;
    if (!element || mouseCopyStart?.code === element) clearMouseAnchor();
    const selection = document.getSelection();
    const anchor = selection?.anchorNode;
    const code = (anchor instanceof Element ? anchor : anchor?.parentElement)?.closest(".code.selectable");
    if (code && (element ? code === element : codeRoots.has(code))) selection?.removeAllRanges();
  }

  $effect(() => {
    if (scope.isActive()) return;
    untrack(() => {
      if (copyFrame) cancelAnimationFrame(copyFrame);
      copyFrame = 0;
      clearCopySelection();
    });
  });

  function copyRoot(read: () => Parameters<typeof copyParts>) {
    return (element: HTMLElement) => {
      $effect.pre(() => {
        const part = read();
        const previous = codeRoots.get(element);
        if (previous && previous[0] !== part[0]) untrack(() => clearCopySelection(element));
        codeRoots.set(element, part);
      });
      return () => {
        untrack(() => clearCopySelection(element));
        codeRoots.delete(element);
      };
    };
  }

  function beginMouseSelection(event: MouseEvent) {
    if (!scope.isActive()) return;
    if (event.button !== 0 || (event.target instanceof Element && event.target.closest(".copy-selection"))) return;
    const target = event.target instanceof Element ? event.target : null;
    const code = target?.closest(".code.selectable");
    if (!code) {
      if (mouseCopyStart) clearMouseAnchor();
      return;
    }
    if (!codeRoots.has(code)) return;
    if (!event.shiftKey || mouseCopyStart?.code !== code) {
      const anchor = event.shiftKey ? document.getSelection()?.anchorNode : null;
      const start = anchor instanceof Element ? anchor : anchor?.parentElement;
      const origin = start && code.contains(start) ? start : target;
      const side = origin?.closest<HTMLElement>(".half")?.dataset.side;
      mouseCopyBlock = origin?.closest<HTMLElement>(".lazy")?.dataset.block;
      mouseCopyStart = { code, side: side === "left" || side === "right" ? side : undefined };
    }
    selectingWithMouse = true;
    copySelection = null;
  }

  function endMouseSelection(event: MouseEvent) {
    if (!scope.isActive()) return;
    if (event.button !== 0 || !selectingWithMouse) return;
    selectingWithMouse = false;
    updateCopySelection();
  }

  function updateCopySelection() {
    if (!scope.isActive() || !codeRoots.size || selectingWithMouse) return;
    releaseMouseAnchorOutsideSelection();
    if (!codeSelection()) {
      hideCopyButton();
      return;
    }
    if (copyFrame) return;
    copyFrame = requestAnimationFrame(() => {
      copyFrame = 0;
      if (!scope.isActive() || selectingWithMouse) return;
      const selected = codeSelection();
      const bounds = selected && selectionBounds(selected);
      copySelection = null;
      if (!selected || !bounds) return;
      const { left, right, top, bottom } = bounds;
      const gap = 4;
      const height = 26;
      const above = top - height - gap;
      const y = above >= gap ? above : bottom + gap;
      if (y + height + gap <= innerHeight) copySelection = { code: selected.code, x: (left + right) / 2, y };
    });
  }

  function hideCopyButton() {
    if (scope.isActive() && copySelection) copySelection = null;
  }

  function copyCode() {
    const selected = copySelection && selectedCode();
    if (!selected?.text || selected.code !== copySelection?.code) return;
    navigator.clipboard.writeText(selected.text).then(
      () => confirm.say("Copied selection.", "done"),
      () => confirm.say("Couldn’t copy to the clipboard.", "error"),
    );
  }

  function copyWithKeyboard(event: ClipboardEvent) {
    if (!scope.isActive()) return;
    if (event.defaultPrevented || !event.clipboardData) return;
    const selected = selectedCode();
    if (!selected) return;
    event.clipboardData.setData("text/plain", selected.text);
    event.preventDefault();
  }

  let {
    diffs,
    color,
    whole,
    onToggleWhole,
    lineBudget = DIFF_RENDER_BUDGET,
    hunkBar,
    fileActions,
    openable = true,
    editorLine = (_diff: FileDiff, line: DiffLine) => line.newLine,
    find = null,
    matchCase = true,
    commit = null,
    onFileHistory,
    historyFromBase = false,
    history = true,
    stashContext,
    picker = null,
    foldable = false,
    compactFileHeaders = false,
    loadFull,
    command,
    textFilters = false,
    ignoring = false,
    working = false,
    side = null,
    autoLoad = true,
    pending = 0,
    onMore,
    focus = null,
    hits = $bindable([]),
    comparison,
    lineMarker,
    alignReplacements = false,
    fullWidthOneSided = false,
    tools = true,
    preview = false,
    solid = false,
    shut,
    fileFolds,
    foldPaths,
    displayMemory,
    notes = null,
    onFileMenu,
    menuPath = null,
  }: {
    diffs: FileDiff[];
    color: number;
    whole: boolean;
    onToggleWhole: () => void;
    lineBudget?: number;
    /** The working copy hunk bar, with actions drawn once the file comes into view. */
    hunkBar?: Snippet<[FileDiff, Hunk, boolean]>;
    /** Actions for the whole file on its header bar, for the working copy. */
    fileActions?: Snippet<[FileDiff]>;
    /** Offer to open the working copy in an external app. */
    openable?: boolean;
    /** Resolve a displayed new line into the working file when the diff is projected. */
    editorLine?: (diff: FileDiff, line: DiffLine) => number | null;
    /** Code being searched for in History: marked wherever it appears. */
    find?: string | null;
    /** Whether `find` must match letter case. */
    matchCase?: boolean;
    /** The commit shown, so File History starts on it. */
    commit?: string | null;
    /** Comparisons can open a different path and commit for each file. */
    historyFromBase?: boolean;
    onFileHistory?: (file: FileDiff["file"]) => void;
    /** Offer File History; not on File History itself. */
    history?: boolean;
    stashContext?: "tracked" | "untracked" | "comparison";
    /** Checkboxes on the changed lines of a hunk, to stage or discard single lines. */
    picker?: LinePicker | null;
    /** Each file folds to its header; Smart, Expanded or Collapsed in Settings › Diff says which start folded. */
    foldable?: boolean;
    compactFileHeaders?: boolean;
    /** The file's diff past the line limit in Settings, for Show Diff Anyway. */
    loadFull?: (diff: FileDiff) => Promise<FileDiff>;
    /** The `git diff` that shows a file's change, for the binary card. */
    command?: (diff: FileDiff) => string | null;
    /** Uncommitted changes: a big file offers Git LFS, an LFS file Stop Tracking. */
    working?: boolean;
    textFilters?: boolean;
    /** Whether the backend omitted whitespace changes from these hunks. */
    ignoring?: boolean;
    /** Which side of the uncommitted changes these are, for what a submodule's card says. */
    side?: Side | null;
    /** A direct jump can intentionally leave a gap between pages. */
    autoLoad?: boolean;
    /** Files after `diffs` whose diffs are not loaded yet. */
    pending?: number;
    /** Load the diffs of more of the pending files. */
    onMore?: () => void;
    /** The block with the current match of `find`, drawn wherever it is so it can be scrolled to. */
    focus?: string | null;
    /** The blocks of lines drawn with matches of `find`, in order, and how many each has. */
    hits?: FindHits;
    /** Match similar replacements in historical Side by Side diffs only. */
    alignReplacements?: boolean;
    /** Embedded two-column comparison with its own heading and focused row range. */
    comparison?: { first: number; last: number } | null;
    lineMarker?: (line: number) => { color: string; title: string; origin: string } | undefined;
    /** Use one full-width column for new and deleted files even in Side by Side. */
    fullWidthOneSided?: boolean;
    /** Wrap, Side by Side, Whole File and Ignore Whitespace on each file's bar; off where
     *  DiffTools shows them once over the diff. */
    tools?: boolean;
    /** A settings sample uses a wrapped, unified diff regardless of the user's layout. */
    preview?: boolean;
    /** Dialogs draw their own opaque code background above the window photo. */
    solid?: boolean;
    /** Files that start folded whatever the setting says, such as the ones a review ticked Viewed. */
    shut?: (diff: FileDiff) => boolean;
    /** Manual choices kept by the working-copy section, including files outside the current page. */
    fileFolds?: Map<string, boolean>;
    foldPaths?: readonly string[];
    displayMemory?: DiffDisplayMemory;
    /** Comments on lines, for reviewing a pull request. */
    notes?: LineNotes | null;
    /** Opens a file's context menu on right-click of its header bar or click on its ⋯ button. */
    onFileMenu?: (event: MouseEvent, diff: FileDiff) => void;
    /** File path whose header bar ⋯ button currently has its menu open. */
    menuPath?: string | null;
  } = $props();

  trackDiffBands();

  /** Diffs loaded in full with Show Diff Anyway, by the very diff they stand in for: a diff
   *  loaded again (the file changed, the other side) is a new one and shows as it is. */
  let full = $state.raw(new Map<FileDiff, FileDiff>());
  /** Files whose line endings are shown, by path. */
  let showEol = $state<Record<string, boolean>>({});
  /** SVG files shown as code instead of as a picture, by path. */
  let showCode = $state<Record<string, boolean>>({});
  const filtered = new SvelteMap<FileDiff, FilterView>();
  // Do not fetch both blobs for a whole commit on tab open. Once a file comes into
  // view, keep the result while scrolling back and forth through this comparison.
  function watchFilter(node: HTMLElement, slot: { value?: boolean } | null) {
    if (!slot) return;
    return observeNear(node, scrollerOf(node), near => {
      if (near) slot.value = true;
    });
  }
  const enabledFilters = $derived(textFilters && [...scope.textSelection].some(id => id !== showMarks));

  const viewKey = $derived(JSON.stringify([nav.repo, commit, side]));
  const paths = $derived(diffs.map((diff) => diff.file.path));
  let previousView: string | undefined;
  let previousPaths: string[] = [];
  let previousFoldable: boolean | undefined;
  const originals = $derived(diffs.map((d) => full.get(d) ?? d));
  const items = $derived(textFilters ? originals.map(d => filtered.get(d)?.result ?? d) : originals);
  const invisible = $derived(textFilters && scope.textSelection.has(showMarks));

  /** `map[key]`, only when `key` is its own: a file may be called `constructor` or `__proto__`. */
  const own = <T,>(map: Record<string, T>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);

  function showAnyway(diff: FileDiff) {
    const key = viewKey;
    loadFull?.(diff).then(
      // Only while that diff is still shown: a late answer doesn't bring back an old one.
      (d) => mounted && viewKey === key && diffs.includes(diff) && (full = new Map(full).set(diff, d)),
      // Stopped by a newer one, or as another commit was picked.
      (err) => stopped(err) || confirm.fail(err),
    );
  }

  /** What stands in for the code: a picture, or a card about a change a line diff can't show. */
  function special(diff: FileDiff): "lfs" | "big" | "image" | "binary" | "limited" | "tooLarge" | "mode" | "eol" | null {
    const f = diff.file;
    // What git diffs for an LFS file is its pointer, not the picture or the video.
    if (f.lfs) return "lfs";
    if (working && (f.newSize ?? 0) >= BIG_FILE && f.status !== "deleted") return "big";
    if (f.binary && imageType(f.path) && (diff.old || diff.new)) return "image";
    if (isSvg(f.path) && !own(showCode, f.path) && (diff.old || diff.new)) return "image";
    if (f.binary) return "binary";
    if (diff.limited) return "limited";
    if (diff.tooLarge) return "tooLarge";
    if (f.mode && diff.hunks.length === 0) return "mode";
    if (f.eol && !own(showEol, f.path)) return "eol";
    return null;
  }

  /** A rename within one folder can share a single directory label. */
  function renamedName(diff: FileDiff): string | null {
    const old = diff.file.oldPath;
    if (!old) return null;
    const o = splitPath(old);
    return o.dir === splitPath(diff.file.path).dir ? o.name : null;
  }

  /** Overrides made by the user. Defaults apply before the first render. */
  let folded = $state<Record<string, boolean>>({});
  // A bulk choice applies to files that have yet to arrive from the next page, too.
  let allFolded = $state<boolean>();
  function manualFold(path: string) {
    if (displayMemory) return displayMemory.folds.get(path) ?? allFolded ?? displayMemory.allFolded;
    return fileFolds ? fileFolds.get(path) : own(folded, path) ?? allFolded;
  }
  const isFolded = (diff: FileDiff) => foldable && (
    manualFold(diff.file.path) ??
    (!!shut?.(diff) || (diffs.length + pending > 1 && startsFolded(diff)))
  );
  const anyExpanded = $derived(foldable && diffs.some((diff) => !isFolded(diff)));

  /** Whether any loaded file in this diff view is currently expanded. */
  export function hasExpanded(): boolean {
    return anyExpanded;
  }

  /** Fold or unfold one file, as when a review ticks it Viewed. */
  export function fold(path: string, shut: boolean) {
    if (displayMemory) displayMemory.folds.set(path, shut);
    else if (fileFolds) fileFolds.set(path, shut);
    else folded = { ...folded, [path]: shut };
  }

  /** Fold or unfold every file, from the file list's buttons or ⌥-click on a chevron. */
  export function setAll(fold: boolean) {
    if (displayMemory) {
      displayMemory.folds.clear();
      displayMemory.allFolded = fold;
    } else if (fileFolds) {
      const paths = foldPaths ?? diffs.map((d) => d.file.path);
      for (const path of paths) fileFolds.set(path, fold);
    } else {
      folded = {};
    }
    allFolded = fold;
    if (fold) extra = 0;
  }

  function toggle(diff: FileDiff, event: MouseEvent) {
    const shut = !isFolded(diff);
    if (event.altKey) setAll(shut);
    else fold(diff.file.path, shut);
  }

  /** While a line's + is held down, dragging over the other lines of its hunk makes the comment
   *  theirs. Lines say which they are in `data-line` ("<hunk>:<index>"): one listener for the
   *  drag, none on each line. */
  let stopCommentDrag: (() => void) | undefined;
  onDestroy(() => {
    if (copyFrame) cancelAnimationFrame(copyFrame);
    stopCommentDrag?.();
  });

  function plusDown(e: PointerEvent, diff: FileDiff, hunk: Hunk, i: number) {
    if (e.button !== 0 || !notes) return;
    stopCommentDrag?.();
    // No text selection while the lines are dragged over.
    e.preventDefault();
    notes.start(diff, hunk, i, e.shiftKey);
    const from = (e.currentTarget as HTMLElement).closest<HTMLElement>("[data-line]");
    const code = from?.closest(".code");
    const part = from?.dataset.line?.split(":")[0];
    if (!code || part === undefined) return;
    let last = i;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      // Let go outside the window: no pointerup came, and the drag is over.
      if (!(ev.buttons & 1)) return stop();
      const line = (ev.target as Element | null)?.closest?.<HTMLElement>("[data-line]");
      if (!line || line.closest(".code") !== code) return;
      const [p, at] = line.dataset.line!.split(":");
      const n = Number(at);
      if (p !== part || n === last || !notes?.can(diff, hunk, n)) return;
      last = n;
      notes.start(diff, hunk, n, true);
    };
    const end = (ev: PointerEvent) => { if (ev.pointerId === e.pointerId) stop(); };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      stopCommentDrag = undefined;
    };
    stopCommentDrag = stop;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }

  /** Open the working copy. Text opens at its first change or at `line`. */
  function openFile(diff: FileDiff, line: number | null = null) {
    const first = diff.hunks[0]?.lines.find((l) => l.kind !== "context" && editorLine(diff, l) !== null) ?? diff.hunks[0]?.lines[0];
    openWorkingFile(diff.file.path, line ?? (first ? editorLine(diff, first) : null));
  }

  /** Cost of this section before pagination. A large section needs at most the entire budget. */
  export function renderDemand(): number {
    let total = 0;
    for (const diff of items) {
      const folded = isFolded(diff);
      total += fileRenderCost(diff, folded, folded ? null : special(diff));
      if (total >= DIFF_RENDER_BUDGET) return DIFF_RENDER_BUDGET;
    }
    return total;
  }

  /** Lines shown past `lineBudget`: each Show More adds a portion, never everything at once. */
  let extra = $state(0);
  $effect(() => { if (displayMemory) displayMemory.extra = extra; });
  const PORTION = 20_000;
  /** What a folded file's header, or a card in place of the code, costs of the budget, in lines. */
  const FOLDED_LINES = 8;
  /** A short hunk still needs a block, a rail marker and often a toolbar and context controls. */
  const MIN_HUNK_COST = 24;
  const hunkCost = (lines: number) => Math.max(lines, MIN_HUNK_COST);
  /** The most extra budget a text file can use before it is cut. */
  const CUT_SLACK = 500;
  /** What a picture costs of the budget, in lines: about the room it takes. */
  const PICTURE_LINES = 24;
  const hunkCosts = new WeakMap<readonly Hunk[], number>();

  function fileRenderCost(diff: FileDiff, folded: boolean, kind: ReturnType<typeof special>): number {
    if (folded || diff.submodule) return FOLDED_LINES;
    if (kind) return kind === "image" ? PICTURE_LINES : FOLDED_LINES;
    let cost = hunkCosts.get(diff.hunks);
    if (cost === undefined) {
      cost = Math.max(FOLDED_LINES, diff.hunks.reduce((n, h) => n + hunkCost(h.lines.length), 0));
      hunkCosts.set(diff.hunks, cost);
    }
    return cost;
  }

  function hunkPortion(hunks: readonly Hunk[], budget: number): number[] {
    const lines: number[] = [];
    for (const hunk of hunks) {
      if (budget < MIN_HUNK_COST) break;
      const take = Math.min(budget, hunk.lines.length);
      lines.push(take);
      budget -= hunkCost(take);
    }
    return lines;
  }
  /** Files to render, cut off once the render budget is spent so huge commits stay responsive. A
   *  file much longer than what is left of the budget is cut too: `cut` is how many lines of
   *  each of its hunks to draw, and `more` how many are left out. */
  const shown = $derived.by(() => {
    type Cut = { diff: FileDiff; lines: number[]; more: number; next: number };
    let budget = lineBudget + extra;
    const slack = Math.min(CUT_SLACK, Math.floor(lineBudget / 8));
    const files: FileDiff[] = [];
    let cut: Cut | null = null;
    let foldedCount = 0;
    for (const diff of items) {
      if (budget <= 0) break;
      files.push(diff);
      // A folded file draws only its header.
      if (isFolded(diff)) {
        foldedCount++;
        budget -= FOLDED_LINES;
        continue;
      }
      // A card or a picture takes room too: without a cost, a run of them would never spend
      // the budget, and pages would load on and on.
      const kind = special(diff);
      const cost = fileRenderCost(diff, false, kind);
      if (kind || diff.submodule) {
        budget -= cost;
        continue;
      }
      if (cost > budget + slack && diff.hunks.some(h => h.lines.length)) {
        const lines = hunkPortion(diff.hunks, budget);
        if (!lines.length) {
          files.pop();
          budget = 0;
          break;
        }
        const count = lines.reduce((n, value) => n + value, 0);
        const total = diff.hunks.reduce((n, h) => n + h.lines.length, 0);
        const next = cost <= budget + PORTION + slack ? total
          : hunkPortion(diff.hunks, budget + PORTION).reduce((n, value) => n + value, 0);
        cut = { diff, lines, more: total - count, next: next - count };
        budget = 0;
        break;
      }
      budget -= cost;
    }
    return { files, hidden: items.length - files.length, cut, left: budget, foldedCount };
  });
  const shownCut = $derived(shown.cut);

  const statusOf = watchWorkingFiles(() => openable ? shown.files.filter((d) => !d.file.submodule).map((d) => d.file.path) : []);

  // A few folded headers can precede the first code. Stop after a run of them because pages
  // still load full hunks, even when only their headers will be drawn.
  const MAX_AUTO_FOLDED_FILES = 8;
  $effect(() => {
    if (!autoLoad || pending === 0 || shown.hidden || shown.cut || shown.left <= 0) return;
    const collapseMode = foldable && (allFolded ?? (prefs.get("oxbow.diff.files") === "collapsed"));
    if (!collapseMode && shown.foldedCount < MAX_AUTO_FOLDED_FILES) untrack(() => onMore?.());
  });

  /** More files: the ones loaded but not shown, then more of the ones still to load. */
  function moreFiles() {
    const { hidden, left } = shown;
    if (hidden || left <= 0) extra += PORTION;
    if (!hidden) onMore?.();
  }

  /** Lines one click opens over or under a hunk. */
  const STEP = 20;
  type FoldedPiece = Extract<Piece, { kind: "folded" }>;

  /** Filtered context can differ between the two versions. */
  const newContextSource = (diff: FileDiff) => ignoring && diff.old?.kind === "blob" && diff.new?.kind === "blob" ? diff.new : null;
  const openKeys = new WeakMap<FileDiff, { view: string; ignoring: boolean; key: string }>();
  let worktreeVersion = 0;
  function openKey(diff: FileDiff) {
    if (!diff.old) return null;
    const view = viewKey;
    const filtered = ignoring;
    const cached = openKeys.get(diff);
    if (cached?.view === view && cached.ignoring === filtered) return cached.key;
    // Worktree sources have no content ID. A freshly read diff needs freshly read context.
    const version = diff.old.kind === "worktree" ? ++worktreeVersion : null;
    const key = JSON.stringify([view, diff.file.path, diff.old, newContextSource(diff), filtered, version]);
    openKeys.set(diff, { view, ignoring: filtered, key });
    return key;
  }

  type OpenedContext = { runs: Known; end: number };
  function contextSlots(key: string, path: string) {
    return { key, path, opened: reactiveSlot<OpenedContext>(), total: reactiveSlot<number | null>() };
  }

  type FileContext = ReturnType<typeof contextSlots>;
  const contexts = new Map<string, FileContext>();
  function contextOf(key: string, path: string) {
    let entry = contexts.get(key);
    if (!entry) contexts.set(key, (entry = contextSlots(key, path)));
    return entry;
  }

  function contextFor(diff: FileDiff): FileContext | null {
    const key = !whole && openKey(diff);
    return key ? contextOf(key, diff.file.path) : null;
  }

  function contextTotal({ opened, total }: FileContext): number | null {
    // Keep the opened rows and their remaining tail gap in place during a new measurement.
    return opened.value?.end ?? total.value ?? null;
  }

  function currentContextKeys(diffs: FileDiff[]) {
    const paths = new Set(Array.from(contexts.values(), ({ path }) => path));
    return new Set(diffs.filter(({ file }) => paths.has(file.path)).map(openKey));
  }

  function retainContexts() {
    const diffs = items;
    const active = scope.isActive();
    viewKey;
    ignoring;
    untrack(() => {
      if (!contexts.size) return;
      const keys = currentContextKeys(diffs);
      for (const [key, entry] of contexts) {
        const keep = keys.has(key);
        if (!keep) {
          entry.opened.value = undefined;
          entry.total.value = undefined;
          contexts.delete(key);
        } else if (!active) entry.total.value = undefined;
      }
    });
  }

  /** What a file draws in order: its hunks, and around them the unchanged lines, folded or
   *  opened. A file cut short by the budget leaves out the lines after its last hunk drawn. */
  function piecesOf(diff: FileDiff, count: number, cut: boolean, context: FileContext | null, total?: number): Piece[] {
    if (whole) return Array.from({ length: count }, (_, h) => ({ kind: "hunk", h }));
    if (!context) return pieces(diff.hunks, [], cut ? null : total ?? null, count);
    return pieces(diff.hunks, context.opened.value?.runs ?? [], cut ? null : contextTotal(context), count);
  }

  /** Visit only code shown in the diff, without building gap controls for Find or Copy. */
  function forEachDrawnHunk(
    diff: FileDiff,
    cut: { lines: number[] } | null,
    opened: OpenedContext | undefined,
    visit: (hunk: Hunk, part: number | string, count: number) => void,
  ) {
    const count = drawnHunks(diff, cut);
    const { hunks } = diff;
    if (!opened) {
      for (let h = 0; h < count; h++) visit(hunks[h], h, cut?.lines[h] ?? hunks[h].lines.length);
      return;
    }
    for (const piece of pieces(hunks, opened.runs, cut ? null : opened.end, count, false)) {
      if (piece.kind === "hunk") visit(hunks[piece.h], piece.h, cut?.lines[piece.h] ?? hunks[piece.h].lines.length);
      else if (piece.kind === "shown") visit(piece.hunk, partOf(piece), piece.hunk.lines.length);
    }
  }

  const contextReads = new Set<{ diff: FileDiff; key: string; from: number; to: number }>();
  const canReveal = (diff: FileDiff, key: string) =>
    mounted && !whole && scope.isActive() && openKey(diff) === key &&
    shown.files.includes(diff) && !isFolded(diff) && !special(diff);

  $effect(() => {
    // Drop reads also when leaving and returning to the same diff before its answer arrives.
    shown.files;
    whole;
    scope.isActive();
    nav.repo;
    ignoring;
    for (const read of contextReads) if (!canReveal(read.diff, read.key)) contextReads.delete(read);
  });

  function contextViewport(file: HTMLElement) {
    const root = scrollerOf(file);
    const bounds = root?.getBoundingClientRect();
    const top = Math.max(bounds?.top ?? 0, file.querySelector("header")?.getBoundingClientRect().bottom ?? 0);
    return { top, bottom: bounds?.bottom ?? innerHeight, scroller: root ?? document.scrollingElement };
  }

  function restoreContextScroll(scroller: Element, offset: number) {
    if (!offset) return;
    cancelDiffEndAnchor(scroller);
    scroller.scrollTop += offset;
  }

  function expandedContextPosition(code: Element, piece: HTMLElement, top: number, scroller: Element, hide: boolean) {
    const rowsOfBlock = (block: Element) => block.querySelectorAll<HTMLElement>(":scope > .line, :scope > .row");
    const gap = piece.dataset.contextGap;
    const from = Number(piece.dataset.contextFrom);
    let line = from;
    let y = piece.getBoundingClientRect().top;
    if (hide) y = Math.max(top, y);
    else if (!piece.hasAttribute("data-context-fold")) {
      for (let i = 0; i < piece.children.length; i++) {
        const block = piece.children[i];
        if (block.getBoundingClientRect().bottom <= top) continue;
        const rows = rowsOfBlock(block);
        let row = 0;
        while (row < rows.length && rows[row].getBoundingClientRect().bottom <= top) row++;
        // A comment can cross the viewport edge after the last code row in this block.
        // Keep that row as a fallback and look for visible code in the next block.
        const index = rows.length ? Math.min(row, rows.length - 1) : 0;
        line = from + i * BLOCK + index;
        y = (rows[index] ?? block).getBoundingClientRect().top;
        if (!rows.length || row < rows.length) break;
      }
    }

    return () => {
      for (const target of code.querySelectorAll<HTMLElement>(`:scope > [data-context-gap="${gap}"]`)) {
        const folded = target.hasAttribute("data-context-fold");
        if (hide && !folded) continue;
        const offset = line - Number(target.dataset.contextFrom);
        if (!hide && (offset < 0 || line > Number(target.dataset.contextTo))) continue;
        if (folded) {
          restoreContextScroll(scroller, target.getBoundingClientRect().top - y);
          return;
        }
        const block = target.children[Math.floor(offset / BLOCK)];
        if (!block) return;
        const at = offset % BLOCK;
        const row = rowsOfBlock(block)[at];
        const estimate = block.getBoundingClientRect().top + at * (parseFloat(getComputedStyle(block).lineHeight) || 18);
        restoreContextScroll(scroller, (row?.getBoundingClientRect().top ?? estimate) - y);
        if (row) return;

        // A virtual row may need to be drawn after the estimated scroll brings it near.
        const scrollTop = scroller.scrollTop;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (!block.isConnected || Math.abs(scroller.scrollTop - scrollTop) > 1) return;
          const drawn = rowsOfBlock(block)[at];
          if (drawn) restoreContextScroll(scroller, drawn.getBoundingClientRect().top - y);
        }));
        return;
      }
    };
  }

  function contextPosition(file: HTMLElement, hide = false) {
    const { top, bottom, scroller } = contextViewport(file);
    const code = file.querySelector(":scope > .code");
    if (!code || !scroller) return;
    for (const child of code.children) {
      if (!(child instanceof HTMLElement) || child.classList.contains("hbar")) continue;
      const bounds = child.getBoundingClientRect();
      if (bounds.bottom <= top || bounds.top >= bottom) continue;
      // Disable the bottom hold before a change in content can move it.
      cancelDiffEndAnchor(scroller, true);
      if (child.dataset.contextGap) return expandedContextPosition(code, child, top, scroller, hide);
      return () => {
        if (child.isConnected) restoreContextScroll(scroller, child.getBoundingClientRect().top - bounds.top);
      };
    }
  }

  function focusContext(file: HTMLElement, gap?: number, step?: string) {
    const { top, bottom } = contextViewport(file);
    const selector = gap === undefined ? "[data-context-fold]" : `[data-context-fold][data-context-gap="${gap}"]`;
    for (const fold of file.querySelectorAll<HTMLElement>(selector)) {
      const bounds = fold.getBoundingClientRect();
      if (bounds.bottom <= top || bounds.top >= bottom) continue;
      const button = fold.querySelector<HTMLElement>(`[data-context-step="${step ?? "all"}"]`) ?? fold.querySelector<HTMLElement>("button");
      button?.focus({ preventScroll: true });
      if (button) return;
    }
    const heading = file.querySelector<HTMLElement>(".hide-unchanged") ?? file.querySelector<HTMLElement>(".file-toggle, .file-name");
    heading?.focus({ preventScroll: true });
  }

  /** Read a gap, or all gaps between the hunks currently on screen. */
  async function reveal(event: MouseEvent, diff: FileDiff, piece?: FoldedPiece, from = piece?.from ?? 1, to = piece?.to ?? 0xffff_ffff) {
    const button = event.currentTarget as HTMLButtonElement;
    const file = button.closest<HTMLElement>(".file");
    const key = openKey(diff);
    if (!key || !diff.old || !file || !canReveal(diff, key)) return;
    const cut = shownCut?.diff === diff ? shownCut : null;
    const visible = drawnHunks(diff, cut);
    const newFrom = from + (piece?.shift ?? 0);
    let newTo = to + (piece?.shift ?? 0);
    if (!piece && cut) {
      const gaps = piecesOf(diff, visible, true, contextOf(key, diff.file.path)).filter((part) => part.kind === "folded");
      const last = gaps.at(-1);
      if (!last) return;
      to = last.to;
      newTo = last.to + last.shift;
    }
    for (const read of contextReads) if (read.diff === diff && read.from <= from && read.to >= to) return;
    const read = { diff, key, from, to };
    contextReads.add(read);
    const newSource = newContextSource(diff);
    try {
      const [before, after] = await Promise.all([
        api.sourceLines(diff.old, from, to - from + 1),
        newSource && api.sourceLines(newSource, newFrom, newTo - newFrom + 1),
      ]);
      if (!contextReads.has(read) || !canReveal(diff, key)) return;
      const { opened, total } = contextOf(key, diff.file.path);
      const old = opened.value?.runs ?? [];
      const next = piece
        ? addKnown(old, from, contextLines(from, piece.shift, before.lines, after?.lines))
        : mergeKnown(old, readContextGaps(diff.hunks, visible, before, after, !!cut));
      const keep = contextPosition(file);
      const focused = document.activeElement === button;
      // Measure and restore each update before another completed read can move the same anchor.
      flushSync(() => {
        opened.value = next.length ? { runs: next, end: before.total } : undefined;
        total.value = before.total;
      });
      keep?.();
      if (focused && !piece && document.activeElement === document.body) {
        file.querySelector<HTMLElement>(".hide-unchanged")?.focus({ preventScroll: true });
      } else if (focused && piece) {
        const { top, bottom } = contextViewport(file);
        const bounds = button.getBoundingClientRect();
        if (document.activeElement === document.body ||
            (document.activeElement === button && (bounds.bottom <= top || bounds.top >= bottom))) {
          focusContext(file, piece.gap, button.dataset.contextStep);
        }
      }
    } catch (err) {
      if (contextReads.has(read) && canReveal(diff, key) && !stopped(err)) confirm.fail(err);
    } finally {
      contextReads.delete(read);
    }
  }

  function hideUnchanged(event: MouseEvent, { key, opened }: FileContext) {
    const button = event.currentTarget as HTMLButtonElement;
    const file = button.closest<HTMLElement>(".file")!;
    const focused = file.contains(document.activeElement);
    const keep = contextPosition(file, true);
    for (const read of contextReads) if (read.key === key) contextReads.delete(read);
    flushSync(() => { opened.value = undefined; });
    keep?.();
    if (focused && document.activeElement === document.body) {
      const showAll = file.querySelector<HTMLElement>(".show-all");
      if (showAll) showAll.focus({ preventScroll: true });
      else focusContext(file);
    }
  }

  // How long each file drawn is, so the lines after its last hunk can be opened too.
  const measuring = new Set<string>();
  let mounted = true;
  onDestroy(() => { mounted = false; });
  function prepareContexts() {
    if (whole || !scope.isActive()) return;
    const batch = new Map<string, { source: Source; keys: string[] }>();
    for (const diff of shown.files) {
      if (isFolded(diff) || special(diff) || diff.submodule || !diff.hunks.length || !diff.old) continue;
      const key = openKey(diff)!;
      const { total } = contextOf(key, diff.file.path);
      if (untrack(() => total.value) !== undefined || measuring.has(key)) continue;
      measuring.add(key);
      const sourceKey = JSON.stringify(diff.old);
      const group = batch.get(sourceKey);
      if (group) group.keys.push(key);
      else batch.set(sourceKey, { source: diff.old, keys: [key] });
    }
    if (!batch.size) return;
    const groups = [...batch.values()];
    const finished = () => { for (const group of groups) for (const key of group.keys) measuring.delete(key); };
    api.sourceTotals(groups.map((group) => group.source)).then(
      (counts) => {
        finished();
        if (!mounted || !scope.isActive()) return;
        const current = currentContextKeys(items);
        groups.forEach((group, i) => {
          for (const key of group.keys) {
            const total = contexts.get(key)?.total;
            if (total && current.has(key) && total.value === undefined) total.value = counts[i] ?? null;
          }
        });
      },
      // Without its length the lines after the last hunk just stay folded away.
      finished,
    );
  }

  /** Starts of the blocks a run of `count` lines is drawn in. */
  function blocks(count: number): number[] {
    const out: number[] = [];
    for (let at = 0; at < count; at += BLOCK) out.push(at);
    return out;
  }

  /** Old and new lines next to each other, from Settings › Diff or this view's button. */
  const split = $derived(comparison !== undefined || (!preview && prefs.get("oxbow.diff.layout") === "split"));
  /** As VS Code's Toggle Inline View, the button changes the setting, so every diff follows. */
  const toggleLayout = () => prefs.set("oxbow.diff.layout", split ? "unified" : "split");
  /** Long lines wrap, or run on and scroll sideways: VS Code's Toggle Word Wrap, for every diff. */
  const wrap = $derived(comparison !== undefined || preview || prefs.get("oxbow.diff.wrap"));
  const toggleWrap = () => prefs.set("oxbow.diff.wrap", !wrap);
  const boldFileNames = $derived(prefs.get("oxbow.diff.boldFileNames"));
  /** The sideways scrolling of a file's lines, under No Wrap only. */
  function sideways(node: HTMLElement, layout: () => string) {
    if (wrap) return;
    const scroll = hscroll(node);
    $effect.pre(() => {
      layout();
      scroll.update();
    });
    return scroll.destroy;
  }
  const indicators = $derived(prefs.get("oxbow.diff.renderIndicators"));
  const textLayout = $derived(JSON.stringify([indicators, prefs.get("oxbow.text.font"), prefs.get("oxbow.text.fontSize"), prefs.get("oxbow.text.tabWidth")]));
  const toggleWhitespace = () => tabFilters.toggle(ignoreSpaces);
  /** Columns of a file's longest line, so every line of it scrolls the same way under No Wrap.
   *  Walking every line is worth measuring once per file: the diff's lines don't change. */
  const widths = new WeakMap<object, { tab: number; cols: number }>();
  function* lineTexts(runs: ReadonlyArray<{ lines: ReadonlyArray<{ text: string; oldText?: string }> }>) {
    for (const { lines } of runs) for (const line of lines) {
      yield line.text;
      if (line.oldText !== undefined) yield line.oldText;
    }
  }

  function widest(runs: Parameters<typeof lineTexts>[0]): number {
    const tab = prefs.get("oxbow.text.tabWidth");
    const had = widths.get(runs);
    if (had?.tab === tab) return had.cols;
    const cols = widestLine(lineTexts(runs), tab);
    widths.set(runs, { tab, cols });
    return cols;
  }

  /** The widest of the hunks' lines and the unchanged lines opened around them. */
  function columns(diff: FileDiff, context: FileContext | null): number {
    const known = context?.opened.value?.runs;
    const cols = widest(diff.hunks);
    return known ? Math.max(cols, widest(known)) : cols;
  }

  /** Where changes start among a hunk's lines `start` to `end`, for Next Change. */
  const lineMarks = (hunk: Hunk, start: number, end: number) => changeStarts((i) => hunk.lines[i].kind !== "context", start, end);
  /** Where changes start among Side by Side rows `start` to `end`. */
  const rowMarks = (rows: Row[], start: number, end: number) => changeStarts((i) => changedRow(rows[i]), start, end);

  /** Name of the block of a hunk's lines from `start`, for Find in file to step to it. */
  const partKey = (diff: FileDiff, part: number | string) => `${diff.file.path}:${part}`;
  const blockKey = (diff: FileDiff, part: number | string, start: number) => `${partKey(diff, part)}:${start}`;
  /** The part of a file's code a piece draws, in its blocks' names: a hunk by its index, lines
   *  opened by where they start. */
  const partOf = (piece: Piece) => (piece.kind === "hunk" ? piece.h : `x${piece.from}`);

  // Count matches from the model even when their blocks are not drawn. Cache the count per
  // file so expanding context in one file does not scan the others again.
  const needle = $derived(!find || matchCase ? find : find.toLowerCase());
  const searching = $derived(Boolean(needle));
  const fileHits = new WeakMap<FileDiff, () => FindHits>();
  function hitReaderFor(diff: FileDiff) {
    let get = fileHits.get(diff);
    if (!get) {
      const context = $derived(contextFor(diff));
      const counts = $derived(countFileHits(diff, needle, context));
      get = () => counts;
      fileHits.set(diff, get);
    }
    return get;
  }

  function countFileHits(diff: FileDiff, search: string | null, context: FileContext | null): FindHits {
    const out: FindHits = [];
    if (!search) return out;
    const cut = shownCut?.diff === diff ? shownCut : null;
    const fileSplit = splitForFile(split, fullWidthOneSided, diff.file.status);
    forEachDrawnHunk(diff, cut, context?.opened.value, (hunk, part, count) => {
      if (fileSplit) {
        const rows = rowsOf(hunk, count, alignReplacements);
        const hitsOf = (at: number | null, side: "left" | "right") => {
          if (at === null) return 0;
          const { text, counted } = splitFindLine(hunk.lines[at], side);
          return counted ? countOccurrences(text, search, matchCase) : 0;
        };
        for (const start of blocks(rows.length)) {
          let n = 0;
          for (let r = start; r < Math.min(rows.length, start + BLOCK); r++) {
            const row = rows[r];
            n += hitsOf(row.left, "left") + hitsOf(row.right, "right");
          }
          if (n) out.push({ key: blockKey(diff, part, start), count: n });
        }
        return;
      }
      for (const start of blocks(count)) {
        let n = 0;
        for (let i = start; i < Math.min(count, start + BLOCK); i++) n += countOccurrences(hunk.lines[i].text, search, matchCase);
        if (n) out.push({ key: blockKey(diff, part, start), count: n });
      }
    });
    return out;
  }

  const hitReaders = $derived(searching
    ? shown.files.filter((diff) => !isFolded(diff) && !diff.submodule && !special(diff) && diff.hunks.length).map(hitReaderFor)
    : []);
  const found = $derived(hitReaders.flatMap((read) => read()));
  $effect(() => {
    hits = found;
  });
  /** How many of a file's hunks are drawn: all but those a cut leaves out. */
  const drawnHunks = (diff: FileDiff, cut: { lines: number[] } | null) => (cut ? cut.lines.filter((n) => n > 0).length : diff.hunks.length);

  /** Digits of the longest line number, so the number columns fit it. */
  const maxNumbers = new WeakMap<Hunk[], number>();
  function digits(diff: FileDiff, context: FileContext | null): number {
    // Lines opened after the last hunk are numbered up to the file's end, on either side.
    const opened = context?.opened.value;
    const total = opened ? opened.end + Math.max(0, diff.file.additions - diff.file.deletions) : 0;
    let last = maxNumbers.get(diff.hunks);
    if (last === undefined) {
      last = diff.hunks.reduce((n, h) => Math.max(n, h.oldStart + h.oldLines, h.newStart + h.newLines), 0);
      maxNumbers.set(diff.hunks, last);
    }
    return Math.max(3, String(Math.max(total, last)).length);
  }

  $effect.pre(() => {
    const key = viewKey;
    const next = paths;
    const current = new Set(diffs);
    const same = previousView === key;
    const sameMode = previousFoldable === foldable;
    const extendsPage = same && sameMode && previousPaths.every((path, i) => path === next[i]);
    previousView = key;
    previousPaths = next;
    previousFoldable = foldable;
    untrack(() => {
      if (!extendsPage) {
        folded = {};
        allFolded = displayMemory?.allFolded;
        if (!same || !sameMode || !working || !next.length) extra = displayMemory?.extra ?? 0;
      }
      if (!same) {
        full = new Map();
        showEol = {};
        showCode = {};
      } else {
        if (full.size && [...full.keys()].some((diff) => !current.has(diff))) {
          full = new Map([...full].filter(([diff]) => current.has(diff)));
        }
        if (!extendsPage) {
          const present = new Set(next);
          for (const path of Object.keys(showEol)) if (!present.has(path)) delete showEol[path];
          for (const path of Object.keys(showCode)) if (!present.has(path)) delete showCode[path];
        }
      }
    });
  });

  $effect.pre(retainContexts);
  $effect.pre(prepareContexts);
</script>

{#snippet name(diff: FileDiff)}
  {const file = $derived(diff.file)}
  {const old = $derived(renamedName(diff))}
  {#if old && !compactFileHeaders}
    {const path = $derived(splitPath(file.path))}
    <span class={["path", { bold: boldFileNames }]}><span class="dir">{path.dir}</span>{old} <span class="dir">→</span> {path.name}</span>
  {:else}
    {const fullPath = $derived(file.oldPath ? `${file.oldPath} → ${file.path}` : file.path)}
    <span class={["path", { bold: boldFileNames, deleted: file.status === "deleted" }]} data-tooltip={compactFileHeaders ? fullPath : undefined}>
      <PathName path={file.path} grow={false} nameFirst={compactFileHeaders} oldName={old} />
    </span>
    {#if !old && file.oldPath}<span class="from">from {file.oldPath}</span>{/if}
  {/if}
{/snippet}

<!-- A line's code: syntax colors, changed words, and matches of Find. -->
{#snippet inkText(value: string, mark: boolean)}
  {#if mark && /[ \t]/.test(value)}
    {#each value.split(/( +|\t)/) as part, i (i)}{#if part[0] === " " || part === "\t"}<span class="space-mark" data-mark={part === "\t" ? "→" : "·".repeat(part.length)}>{part}</span>{:else}{part}{/if}{/each}
  {:else}{value}{/if}
{/snippet}

{#snippet codePieces(parts: SyntaxPiece[], counted: boolean, mark: boolean)}
  {#each parts as piece, w (w)}{const color = $derived(syntaxClass(piece))}{#if color || piece.found}<span data-hit={counted ? piece.hit : undefined} class={tokenClass(color, piece.found, counted)}>{@render inkText(piece.text, mark)}</span>{:else}{@render inkText(piece.text, mark)}{/if}{/each}
{/snippet}

{#snippet code(rangesFor: CodeRanges, diff: FileDiff, line: DiffLine, tone: DiffTone, side: CodeSide, counted: boolean, text = line.text, partsForLine = line.words)}
  {const shownText = $derived(text || " ")}
  {const mark = $derived(invisible && markWhitespace(text))}
  {const whole = $derived(tone === "added-whole" || tone === "removed-whole")}
  {const words = $derived(wordHighlight && !whole ? partsForLine : null)}
  {const ranges = $derived(rangesFor(line, side, text))}
  {const search = $derived(text ? find : null)}
  <span class="text"><span class="ink"><span class="selection-text diff-ink" data-empty={text ? undefined : ""}>{#if ranges.length || words || search}{const parts = $derived(paintWithSyntax(shownText, words ?? null, ranges, search, matchCase))}{#if words}{#each wordRuns(parts) as run, w (w)}{#if run.word}<span class="diff-fragment">{@render codePieces(run.parts, counted, mark)}</span>{:else}{@render codePieces(run.parts, counted, mark)}{/if}{/each}{:else}{@render codePieces(parts, counted, mark)}{/if}{:else if text}{@render inkText(shownText, mark)}{:else}{shownText}{/if}</span>{#if invisible && !line.noEol}<span class="ending-mark" data-mark={line.cr ? "␍↵" : "↵"}></span>{/if}{#if line.cr && own(showEol, diff.file.path)}<span class={["cr", { word: !whole && line.kind !== "context" }]} data-tooltip="Carriage return: this line ends with CRLF">CR</span>{/if}{#if line.secret}<span class="secret" data-tooltip="Looks like a secret: Oxbow stops the commit until it is unstaged, or you commit anyway. Add oxbow:allow to the line if it is not one."><LucideIcon name="lock" size={11} />{line.secret}</span>{/if}</span></span>{/snippet}

{#snippet pickBox(hunk: Hunk, line: DiffLine, i: number, on: boolean)}
  <button
    class={["pick", { on }]}
    role="checkbox"
    aria-checked={on}
    aria-label="{on ? 'Unselect' : 'Select'} line {line.newLine ?? line.oldLine}"
    data-tooltip="Pick this line; Shift-click picks a range"
    onclick={(e) => picker!.toggle(hunk, i, e.shiftKey)}
  ><CheckboxMark {on} /></button>
{/snippet}

{#snippet plus(diff: FileDiff, hunk: Hunk, line: DiffLine, i: number)}
  {#if notes?.can(diff, hunk, i)}
    <button
      class="plus"
      aria-label="Comment on line {line.kind === 'removed' ? line.oldLine : line.newLine}"
      data-tooltip="Comment on this line; drag over more lines, or Shift-click, for several"
      onpointerdown={(e) => plusDown(e, diff, hunk, i)}
      onclick={(e) => e.detail === 0 && notes!.start(diff, hunk, i, e.shiftKey)}
    ><LucideIcon name="plus" size={12} /></button>
  {/if}
{/snippet}

{#snippet under(diff: FileDiff, line: DiffLine)}
  {#if notes?.has(diff, line)}<div class="notes">{@render notes.under(diff, line)}</div>{/if}
{/snippet}

<!-- The number of a line of the file as it is now: a click opens the file in the editor there. -->
{#snippet newNo(diff: FileDiff, line: DiffLine, openLabel: string | null)}
  {const no = $derived(line.newLine)}
  {const destination = $derived(editorLine(diff, line))}
  {#if no !== null && destination !== null && openLabel}
    <button class="no code-line-number opens" tabindex="-1" onclick={() => openFile(diff, destination)} data-tooltip={`${openLabel} at line ${destination}`}>{no}</button>
  {:else}
    {const mark = $derived(no !== null ? lineMarker?.(no) : undefined)}
    <span class={["no code-line-number", { marked: !!mark }]} data-origin={mark?.origin} style:--origin={mark?.color} data-tooltip={mark?.title}>{no ?? ""}</span>
  {/if}
{/snippet}

<!-- One side of a Side by Side row: the old line on the left, the new one on the right. -->
{#snippet half(rangesFor: CodeRanges, diff: FileDiff, hunk: Hunk, h: number | string, rows: Row[], r: number, side: CodeSide, picking: boolean, picked: ReadonlySet<number>, whole: ReadonlySet<DiffLine> | undefined, openLabel: string | null)}
  {const at = $derived(side === "left" ? rows[r].left : rows[r].right)}
  {const line = $derived(at === null ? null : hunk.lines[at])}
  {const kind = $derived(line?.kind ?? "empty")}
  {const tone = $derived(line ? wholeDiffTone(line.kind, whole?.has(line) ?? false) : "context")}
  {const on = $derived(at !== null && picked.has(at))}
  {const faded = $derived(picked.size > 0 && !!line && line.kind !== "context" && !on)}
  {const lit = $derived(!!line && !!notes?.lit(diff, line))}
  <div
    class={["half diff-grid", line ? `${line.kind} ${diffInkRow(tone)}` : 'empty diff-empty-side', {
      picking,
      faded,
      lit,
      "run-top": kind !== "context" && sideKind(hunk.lines, rows[r - 1], side) !== kind,
      "run-bottom": kind !== "context" && sideKind(hunk.lines, rows[r + 1], side) !== kind,
    }]}
    data-side={side}
    data-line={notes && at !== null ? `${h}:${at}` : undefined}
  >
    {#if line && at !== null && (side === "right" || line.kind === "removed")}{@render plus(diff, hunk, line, at)}{/if}
    {#if picking}
      {#if line && at !== null && line.kind !== "context"}{@render pickBox(hunk, line, at, on)}{:else}<span></span>{/if}
    {/if}
    {#if side === "right" && line}{@render newNo(diff, line, openLabel)}{:else}<span class="no code-line-number">{line ? ((side === "left" ? line.oldLine : line.newLine) ?? "") : ""}</span>{/if}
    {#if line}
      {const { text, counted } = $derived(splitFindLine(line, side))}
      {const words = $derived(!wordHighlight ? null : side === "left" ? rows[r].leftWords : rows[r].rightWords)}
      {@render code(rangesFor, diff, line, tone, side, counted, text, words)}
    {/if}
  </div>
{/snippet}

<!-- Diff reads replace the line objects. Keep each block's height while its line count is stable. -->
{#snippet hunkLines(diff: FileDiff, fileSplit: boolean, hunk: Hunk, h: number | string, count: number, picking: boolean, picked: number[], openLabel: string | null)}
  {const rangesFor = $derived(syntax.rangesFor(diff))}
  {const pickedLines = $derived(new Set(picked))}
  {const whole = $derived(wordHighlight ? wholeDiffLines(hunk.lines) : undefined)}
  {#if fileSplit}
    {const rows = $derived(rowsOf(hunk, count, alignReplacements))}
    {#each blocks(rows.length) as start (start)}
      {const end = $derived(Math.min(rows.length, start + BLOCK))}
      {const onDraw = $derived(syntaxForBlock(diff, hunk, start, end, rows))}
      {const key = $derived(blockKey(diff, h, start))}
      <Lazy
        lines={end - start}
        name={key}
        force={focus === key || mouseCopyBlock === key || (!!comparison && comparison.first >= start && comparison.first < end)}
        marks={rowMarks(rows, start, end)}
        {onDraw}
      >
        {#each { length: end - start } as _, j (j)}
          <div class={["row", { compared: comparison && start + j >= comparison.first && start + j <= comparison.last }]}>
            {@render half(rangesFor, diff, hunk, h, rows, start + j, "left", picking, pickedLines, whole, openLabel)}
            {@render half(rangesFor, diff, hunk, h, rows, start + j, "right", picking, pickedLines, whole, openLabel)}
          </div>
          {#if notes}
            {const row = $derived(rows[start + j])}
            {#if row.left !== null && hunk.lines[row.left].kind === "removed"}{@render under(diff, hunk.lines[row.left])}{/if}
            {#if row.right !== null}{@render under(diff, hunk.lines[row.right])}{/if}
          {/if}
        {/each}
      </Lazy>
    {/each}
  {:else}
    {#each blocks(count) as start (start)}
      {const end = $derived(Math.min(count, start + BLOCK))}
      {const onDraw = $derived(syntaxForBlock(diff, hunk, start, end))}
      {const key = $derived(blockKey(diff, h, start))}
      <Lazy lines={end - start} name={key} force={focus === key || mouseCopyBlock === key} marks={lineMarks(hunk, start, end)} {onDraw}>
        {#each { length: end - start } as _, j (j)}
          {const i = $derived(start + j)}
          {const line = $derived(hunk.lines[i])}
          {const runTop = $derived(line.kind !== "context" && hunk.lines[i - 1]?.kind !== line.kind)}
          {const on = $derived(pickedLines.has(i))}
          {const faded = $derived(pickedLines.size > 0 && line.kind !== "context" && !on)}
          {const lit = $derived(!!notes?.lit(diff, line))}
          {const tone = $derived(wholeDiffTone(line.kind, whole?.has(line) ?? false))}
          <div
            class={["line diff-grid", line.kind, diffInkRow(tone), {
              picking,
              faded,
              lit,
              "run-top": runTop,
              "run-bottom": line.kind !== "context" && hunk.lines[i + 1]?.kind !== line.kind,
              "run-gap": i > 0 && runTop,
            }]}
            data-line={notes ? `${h}:${i}` : undefined}
          >
            {@render plus(diff, hunk, line, i)}
            {#if picking}
              {#if line.kind !== "context"}{@render pickBox(hunk, line, i, on)}{:else}<span></span>{/if}
            {/if}
            <span class="no code-line-number">{line.oldLine ?? ""}</span>
            {@render newNo(diff, line, openLabel)}
            {@render code(rangesFor, diff, line, tone, line.kind === "removed" ? "left" : "right", true, line.text)}
          </div>
          {@render under(diff, line)}
        {/each}
      </Lazy>
    {/each}
  {/if}
{/snippet}

{#snippet foldStep(diff: FileDiff, piece: FoldedPiece, step: "up" | "down" | "all", ready: boolean)}
  {const more = $derived(step !== "all")}
  {const caption = $derived(more ? `${STEP} More Lines` : "Show All")}
  <span class={["open", { "step-space": more }]}>
    <span aria-hidden="true">{caption}</span>
    {#if ready}
      {const title = $derived(step === "all" ? "Show every unchanged line here"
        : `Show ${STEP} more lines ${step === "up" ? "over the code below" : "under the code above"}`)}
      <button class="fold-action" data-context-step={step} onclick={(e) => reveal(e, diff, piece,
        step === "up" ? piece.to - STEP + 1 : piece.from,
        step === "down" ? piece.from + STEP - 1 : piece.to)} aria-label={more ? title : caption} data-tooltip={title}>
        {#if more}<LucideIcon name={step === "up" ? "arrow-up" : "arrow-down"} size={11} />{/if}
      </button>
    {/if}
  </span>
{/snippet}

<!-- Unchanged lines still folded: a few more open next to the code above or below, or all of them. -->
{#snippet foldBar(diff: FileDiff, piece: FoldedPiece, ready: boolean, expand?: () => void)}
  {const count = $derived(piece.to - piece.from + 1)}
  {const label = $derived(`${count.toLocaleString()} unchanged ${count === 1 ? "line" : "lines"}`)}
  {const single = $derived(!diff.old || count <= STEP)}
  <div class={["fold", { "fold-single": single }]} data-context-fold data-context-gap={piece.gap} data-context-from={piece.from} data-context-to={piece.to}>
    {#if single}
      {const caption = $derived(diff.old ? `Show ${count.toLocaleString()} ${count === 1 ? "Line" : "Lines"}` : label)}
      <span class="fold-caption" aria-hidden="true">{caption}</span>
      {#if ready}
        <button class="fold-action" aria-label={caption} data-tooltip={diff.old ? undefined : "Show whole file"}
          onclick={(event) => diff.old ? reveal(event, diff, piece) : (expand ?? onToggleWhole)()}></button>
      {/if}
    {:else}
      <span class="grow"><span aria-hidden="true">⋯ </span>{label}</span>
      <div class="fold-actions">
        {#if piece.above}{@render foldStep(diff, piece, "down", ready)}{/if}
        {#if piece.below}{@render foldStep(diff, piece, "up", ready)}{/if}
        {@render foldStep(diff, piece, "all", ready)}
      </div>
    {/if}
  </div>
{/snippet}

<svelte:document
  onmousedowncapture={beginMouseSelection}
  onmouseupcapture={endMouseSelection}
  onselectionchange={updateCopySelection}
  oncopy={copyWithKeyboard}
  onscrollcapture={hideCopyButton}
/>
<svelte:window
  onresize={hideCopyButton}
  onblur={() => {
    selectingWithMouse = false;
    if (copyFrame) {
      cancelAnimationFrame(copyFrame);
      copyFrame = 0;
    }
    stopCommentDrag?.();
    releaseMouseAnchorOutsideSelection();
    hideCopyButton();
  }}
/>

{#if copySelection}
  <!-- Keep the branch's DOM range in the scroller when the button moves outside it. -->
  <span style:display="contents">
    <button
      class="button small copy-selection"
      {@attach fromAction(placeDiffOverlay)}
      style:--selection-center="{copySelection.x}px"
      style:top="{copySelection.y}px"
      onmousedown={(event) => event.preventDefault()}
      onclick={copyCode}
    >
      <LucideIcon name="copy" size={16} />
      Copy to clipboard
    </button>
  </span>
{/if}

{#snippet fileHeading(diff: FileDiff, isShut: boolean, why: string | null)}
  {const badge = $derived(changeBadge[stashContext === "untracked" ? "untracked" : diff.file.status])}
  {const ending = $derived(diffLineEndingLabel(diff))}
  {#if foldable}
    <svg class={["icon chevron", { shut: isShut }]} viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" stroke="none" d="M4.5 5.75h7L8 10.25Z" /></svg>
  {/if}
  <span class="diff-list-badge {badge.tone}" role="img" aria-label={badge.title} data-tooltip={badge.title}>{badge.text}</span>
  <HistoryIcon path={diff.file.path} />
  {@render name(diff)}
  {#if diff.file.submodule}
    <span class="size">Submodule</span>
  {:else if diff.file.lfs}
    {const f = $derived(diff.file)}
    <span class="mono size" data-tooltip="Kept in Git LFS">LFS · {f.oldSize !== undefined && f.newSize !== undefined && f.oldSize !== f.newSize ? `${bytes(f.oldSize)} → ${bytes(f.newSize)}` : bytes(f.newSize ?? f.oldSize ?? 0)}</span>
  {:else if diff.file.binary}
    {const f = $derived(diff.file)}
    <span class="mono size">{f.oldSize !== undefined && f.newSize !== undefined ? `${bytes(f.oldSize)} → ${bytes(f.newSize)}` : bytes(f.newSize ?? f.oldSize ?? 0)}</span>
  {:else if diff.file.mode && diff.file.additions + diff.file.deletions === 0}
    <span class="mono size">mode {diff.file.mode.old} → {diff.file.mode.new}</span>
  {:else}
    {const countTitle = $derived(ignoring ? "Lines changed besides whitespace. The list of files counts every line." : undefined)}
    <span class="mono counts" data-tooltip={countTitle}>
      <span class="add">+{diff.file.additions}</span>
      <span class="del">−{diff.file.deletions}</span>
    </span>
  {/if}
  {#if ending}
    <span class="mono size" data-tooltip="Line endings in the compared versions: {ending}">{ending}</span>
  {/if}
  {#if why && why !== badge.title}<span class="why">· {why}</span>{/if}
{/snippet}

{#each shown.files as diff, index (fileRenderKey(diff.file.path, index))}
  {const source = $derived(originals[index])}
  {const filter = $derived(textFilters ? filtered.get(source) : undefined)}
  {const isShut = $derived(isFolded(source))}
  {const ready = $derived(enabledFilters && !isShut && canFilter(source) && !isSvg(source.file.path) ? reactiveSlot(false) : null)}
  {const why = $derived(isShut ? foldReason(diff) : null)}
  {const kind = $derived(isShut ? null : special(diff))}
  {const status = $derived(openable ? statusOf(diff.file.path) : undefined)}
  {const open = $derived(workingFileAction(status, !working))}
  {const transformed = $derived(filter?.result && !filter.paused)}
  {const openLabel = $derived(!transformed && diff.file.status !== "deleted" && status?.kind === "text" ? open.label : null)}
  <!-- Svelte observes the slots when the pieces read them from a separate expression. -->
  {const fileContext = $derived(!whole && !isShut && !kind && !diff.submodule && diff.hunks.length ? contextFor(diff) : null)}
  {const cut = $derived(shownCut?.diff === diff ? shownCut : null)}
  {const filePieces = $derived(isShut || kind || diff.submodule || !diff.hunks.length ? [] : piecesOf(diff, drawnHunks(diff, cut), !!cut, fileContext, filter?.total))}
  <section class={["file", { shut: isShut, compact: compactFileHeaders, "next-file": index + 1 < shown.files.length }]} {@attach node => watchFilter(node, ready)} data-path={diff.file.path} data-diff-expanded={isShut ? undefined : ""}>
    <!-- Only pinned headers cover code. A fixed background on each scrolling bar jitters in WebKit. -->
    {#if comparison === undefined}
    <header class={{ "background-sticky": !isShut, conflicted: diff.file.status === "conflicted" }}>
      <!-- Outlined in the branch color, as the Summary tab is. -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="bar"
        style:--lane={lane(color)}
        style:--name={plate(color)}
        oncontextmenu={onFileMenu ? (e) => onFileMenu(e, diff) : undefined}
      >
        {#if foldable}
          <button
            class="file-toggle"
            onkeydown={onFileMenu ? openMenuWithKey : undefined}
            onclick={(e) => toggle(diff, e)}
            aria-expanded={!isShut}
            data-tooltip={`${isShut ? "Show" : "Hide"} the diff. ${mac ? "⌥-click" : "Alt+click"}: every file`}
          >
            {@render fileHeading(diff, isShut, why)}
          </button>
        {:else}
          <div class="file-name" tabindex="-1">{@render fileHeading(diff, isShut, why)}</div>
        {/if}
        <div class="file-actions">
        {#if ready && (ready.value || find)}
          {#key JSON.stringify([viewKey, source.old, source.new])}
            <FilteredFile {source} {whole} update={(file, view) => {
              if (view) filtered.set(file, view);
              else filtered.delete(file);
            }} />
          {/key}
        {/if}
        {#if tools && textFilters}<TextFilterMenu />{/if}
        {#if filter && !isShut}
          <button class="chip" data-tooltip={filter.paused ? "Resume filters for this file" : "Show the original diff for this file only"}
            onclick={filter.pause}>{filter.paused ? "Resume Filters" : "Original"}</button>
          {#if filter.result && !whole && (filter.expanded || filePieces.some(piece => piece.kind === "folded"))}
            <button class="chip" onclick={filter.expand}>{filter.expanded ? "Hide Unchanged" : "Show All"}</button>
          {/if}
        {/if}
        {#if fileActions}{@render fileActions(diff)}{/if}
        {#if fileContext}
          {#if filePieces.some((piece) => piece.kind === "folded")}
            <button class="toggle context-action show-all" aria-label="Show All" data-tooltip="Show All" onclick={(e) => reveal(e, diff)}>
              <LucideIcon name="unfold-vertical" size={16} />
            </button>
          {/if}
          {#if fileContext.opened.value}
            <button class="toggle context-action hide-unchanged" aria-label="Hide Unchanged" data-tooltip="Hide Unchanged" onclick={(e) => hideUnchanged(e, fileContext)}>
              <LucideIcon name="fold-vertical" size={16} />
            </button>
          {/if}
        {/if}
        {#if openable && history && (!(stashContext || historyFromBase) || diff.file.status !== "added") && diff.file.status !== "untracked" && !diff.file.submodule}
          <button class="toggle" onclick={() => onFileHistory ? onFileHistory(diff.file)
            : nav.openFile(stashContext ? diff.file.oldPath ?? diff.file.path : diff.file.path, commit)}
            aria-label="File history" data-tooltip="File History and Blame">
            <LucideIcon name="history" size={16} />
          </button>
        {/if}
        {#if openable && !transformed && !diff.file.submodule && (!stashContext || !open.reason)}
          <button
            class="toggle"
            aria-disabled={!!open.reason}
            aria-label={open.reason ? `${open.label}. ${open.reason}` : open.label}
            data-tooltip={open.reason ?? open.label}
            onclick={() => !open.reason && openFile(diff)}
          >
            <LucideIcon name="external-link" size={16} />
          </button>
        {/if}
        {#if tools}
        {#if !working && !textFilters}
          <button
            class={["toggle", { on: ignoring }]}
            onclick={toggleWhitespace}
            aria-pressed={ignoring}
            aria-label="Ignore whitespace changes"
            data-tooltip={ignoring ? "Whitespace changes are left out, so the counts can be lower than in the list of files. Click to show them" : "Leave out changes of whitespace only"}
          >
            <!-- The space mark: lit while whitespace changes are left out, as the other toggles are. -->
            <LucideIcon name="space" size={16} />
          </button>
        {/if}
        <button
          class={["toggle", { on: !wrap }]}
          onclick={toggleWrap}
          aria-pressed={!wrap}
          aria-label="No wrap"
          data-tooltip={withKeys(wrap ? "Don't wrap long lines: they run on and scroll sideways" : "Wrap long lines at the edge", combo("wrap"))}
        >
          <LucideIcon name={wrap ? "wrap-text" : "text"} size={16} />
        </button>
        <button
          class={["toggle", { on: split }]}
          onclick={toggleLayout}
          aria-pressed={split}
          aria-label={split ? "Show unified" : "Show side by side"}
          data-tooltip={split ? "Show old and new lines one under the other" : "Show old and new lines side by side"}
        >
          <LucideIcon name={split ? "columns-2" : "rows-2"} size={16} />
        </button>
        <button
          class={["toggle", { on: whole }]}
          onclick={onToggleWhole}
          aria-pressed={whole}
          aria-label={whole ? "Show changes only" : "Show whole file"}
          data-tooltip={whole ? "Show changes only" : "Show whole file"}
        >
          <LucideIcon name={whole ? "fold-vertical" : "unfold-vertical"} size={16} />
        </button>
        {/if}
        {#if onFileMenu}
          {const menuOpen = $derived(menuPath === diff.file.path)}
          <button
            class={["toggle", { on: menuOpen }]}
            onclick={(e) => onFileMenu(e, diff)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={`More actions for ${splitPath(diff.file.path).name}`}
            data-tooltip="More actions"
          >
            <LucideIcon name="ellipsis" size={16} />
          </button>
        {/if}
        </div>
      </div>
    </header>
    {/if}

    {#if !isShut}
      {#if filter?.detail}
        <div class="banner filters" role="status">
          <LucideIcon name="info" size={14} color="var(--orange)" />
          <span class="grow">{filter.detail}</span>
        </div>
      {/if}
      {#if isSvg(diff.file.path) && (diff.old || diff.new)}
        <div class="banner">
          <LucideIcon name="image" size={13} color="var(--text2)" />
          <span class="grow">{own(showCode, diff.file.path) ? "SVG code. The picture it draws is one click away." : "SVG picture, drawn from the file. Its code is one click away."}</span>
          <button
            class="chip"
            aria-pressed={!!own(showCode, diff.file.path)}
            onclick={() => (showCode = { ...showCode, [diff.file.path]: !own(showCode, diff.file.path) })}>{own(showCode, diff.file.path) ? "Show Picture" : "Show Code"}</button
          >
        </div>
      {/if}
      {#if diff.file.eol}
        <div class="banner">
          <LucideIcon name="corner-down-left" size={13} color="var(--text2)" />
          <span class="grow">Only line endings changed: {diff.file.eol.from} → {diff.file.eol.to} in {diff.file.eol.lines} {diff.file.eol.lines === 1 ? "line" : "lines"}.</span>
          <button
            class={["chip", { on: own(showEol, diff.file.path) }]}
            aria-pressed={!!own(showEol, diff.file.path)}
            onclick={() => (showEol = { ...showEol, [diff.file.path]: !own(showEol, diff.file.path) })}>{own(showEol, diff.file.path) ? "Hide Line Endings" : "Show Line Endings"}</button
          >
        </div>
      {:else if diff.file.oldPath && diff.file.similarity !== undefined && diff.hunks.length > 0}
        <div class="banner">
          <LucideIcon name="arrow-right-to-line" size={13} color="var(--text2)" />
          <span class="grow"
            >{diff.file.status === "copied" ? "Copied" : "Renamed"} from {diff.file.oldPath} · {diff.file.similarity}% similar, so git shows it as a
            {diff.file.status === "copied" ? "copy" : "rename"} with a small diff.</span
          >
        </div>
      {/if}
      {#if diff.file.mode && diff.hunks.length > 0}
        <div class="banner">
          <LucideIcon name="square-terminal" size={13} color="var(--text2)" />
          <span class="grow">Mode {diff.file.mode.old} → {diff.file.mode.new} too{diff.file.mode.new === "100755" ? ": the file is executable now" : ""}.</span>
        </div>
      {/if}
    {/if}
    {#if isShut}
      <!-- Folded: the header alone. -->
    {:else if diff.submodule}
      <SubmoduleCard move={diff.submodule} {side} />
    {:else if kind === "lfs" || kind === "big"}
      <LfsCard {diff} {kind} {working} />
    {:else if kind === "image"}
      <ImageDiff {diff} />
    {:else if kind}
      <UnusualCard {diff} {kind} {openable} {open} historical={!working} command={command?.(diff) ?? null} onShowAnyway={loadFull ? () => showAnyway(diff) : undefined} />
    {:else if diff.hunks.length === 0}
      <p class="note">
        {#if filter?.result && !filter.paused}
          No differences after filtering.
        {:else if diff.file.status === "renamed"}
          Renamed without changes.
        {:else if ignoring}
          No changes apart from whitespace.
        {:else}
          No changes in content.
        {/if}
      </p>
    {:else}
      {const digs = $derived(digits(diff, fileContext))}
      {const cols = $derived(wrap ? null : columns(diff, fileContext))}
      {const fileSplit = $derived(splitForFile(split, fullWidthOneSided, diff.file.status))}
      {#if notes?.top}{@render notes.top(diff)}{/if}
      {#key wrap}
      {const near = $derived(reactiveSlot<boolean>())}
      {const focused = $derived(reactiveSlot(false))}
      {const onNear = $derived((value: boolean) => { near.value = value; })}
      <div class={["code mono selectable numbered-code", { "diff-indicators": indicators, solid, nowrap: !wrap }]}
        {@attach node => syntax.watch(node, () => ({ diff, split: fileSplit, onNear }))}
        {@attach copyRoot(() => [diff, cut])}
        style:--digits={digs} style:--cols={cols}
        {@attach node => sideways(node, () => `${textLayout}:${fileSplit}:${cols}:${digs}`)}
        onfocusin={() => { focused.value = true; }}
        onfocusout={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) focused.value = false;
        }}
      >
        {#each filePieces as piece (piece.kind === "hunk" ? `h${piece.h}` : `${piece.kind}${piece.from}`)}
          {#if piece.kind === "folded"}
            {@render foldBar(diff, piece, !!(near.value || focused.value), filter?.expand)}
          {:else if piece.kind === "shown"}
            <!-- Never picked, but in line with the hunks' lines where those can be. -->
            <div data-context-gap={piece.gap} data-context-from={piece.from} data-context-to={piece.from + piece.hunk.lines.length - 1}>
              {@render hunkLines(diff, fileSplit, piece.hunk, partOf(piece), piece.hunk.lines.length, !!picker && diff.hunks.some((h) => picker.enabled(h)), [], openLabel)}
            </div>
          {:else}
            {const hunk = $derived(diff.hunks[piece.h])}
            {const picking = $derived(!!picker?.enabled(hunk))}
            {const picked = $derived(picking ? picker!.picked(hunk) : [])}
            <div data-diff-change={`${diff.file.path} · Old lines ${hunk.oldStart}–${hunk.oldStart + Math.max(0, hunk.oldLines - 1)} · New lines ${hunk.newStart}–${hunk.newStart + Math.max(0, hunk.newLines - 1)}`} {@attach node => previewHunk(node, hunk)}>
            {#if hunkBar}{@render hunkBar(diff, hunk, !!(near.value || focused.value))}{/if}
            {@render hunkLines(diff, fileSplit, hunk, piece.h, cut ? cut.lines[piece.h] : hunk.lines.length, picking, picked, openLabel)}
            </div>
          {/if}
        {/each}
        {#if !wrap}<div class="hbar" aria-hidden="true"><div></div></div>{/if}
      </div>
      {/key}
      {#if cut}
        <button class="more lines" onclick={() => (extra += PORTION)}
          >Show {cut.next.toLocaleString()} more {cut.next === 1 ? "line" : "lines"}{#if cut.more > cut.next}<span class="of"> of {cut.more.toLocaleString()}</span>{/if}</button
        >
      {/if}
    {/if}
  </section>
{/each}

{#if shown.hidden + pending > 0}
  <button class="more" onclick={moreFiles}>Show {(shown.hidden + pending).toLocaleString()} more {shown.hidden + pending === 1 ? "file" : "files"}</button>
{/if}

<style>
  .no.marked { position: relative; }
  .no.marked::before {
    content: "";
    position: absolute;
    top: 3px;
    bottom: 3px;
    left: 6px;
    width: 4px;
    border-radius: 2px;
    background: var(--origin);
  }

  .run-top {
    border-top-left-radius: 9px;
    border-top-right-radius: 9px;
  }
  .run-bottom {
    border-bottom-left-radius: 9px;
    border-bottom-right-radius: 9px;
  }
  .run-gap {
    margin-top: 3px;
  }
  .copy-selection {
    --copy-half-width: 72px;
    position: fixed;
    z-index: 3;
    left: clamp(4px, calc(var(--selection-center) - var(--copy-half-width)), calc(100% - 2 * var(--copy-half-width) - 4px));
    width: calc(2 * var(--copy-half-width));
    padding-inline: var(--space-2);
    border-radius: var(--radius-m);
    background: var(--sheet);
    white-space: nowrap;
  }
  .file {
    padding: 0 var(--diff-file-inset) var(--space-4);
  }
  .file.shut {
    padding-bottom: 0;
  }
  .file.compact {
    display: flow-root;
  }
  .file.compact:first-of-type {
    margin-top: var(--diff-first-file-top, var(--space-2));
  }
  .file.compact.next-file {
    padding-bottom: 0;
  }
  .file.compact:not(.shut):not(.next-file) {
    padding-bottom: var(--diff-last-file-bottom, var(--space-4));
  }
  .file.compact.next-file:not(.shut) {
    margin-bottom: 14px;
  }
  .file-toggle {
    align-self: stretch;
    margin-left: calc(-1 * var(--file-toggle-overlap));
    padding-left: var(--space-1);
    border-radius: 9px 0 0 9px;
  }
  .file-toggle:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 2px var(--accent);
  }
  :global(:root[data-contrast="more"]) .file-toggle:focus-visible {
    box-shadow: inset 0 0 0 3px var(--accent);
  }
  .file-name,
  .file-toggle,
  .file-actions {
    display: flex;
    align-items: center;
    min-width: 0;
  }
  .file-name,
  .file-toggle {
    flex: 1;
    gap: var(--space-1);
    overflow: hidden;
  }
  .file-actions {
    flex-shrink: 0;
    gap: 2px;
  }
  .file-actions:empty {
    display: none;
  }
  .chevron {
    width: var(--file-chevron-width);
    height: 14px;
    flex-shrink: 0;
    color: var(--name);
    transition: transform 0.15s ease, opacity 120ms ease;
  }
  .chevron.shut {
    transform: rotate(-90deg);
  }
  .file.shut > header .bar .chevron {
    opacity: 0.72;
  }
  .file.shut > header .bar:has(> .file-toggle:is(:hover, :focus-visible)) .chevron {
    opacity: 1;
  }
  .why {
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--text2);
    font-size: var(--text-caption);
    white-space: nowrap;
  }
  /* Each file starts with a bar in the branch color, so files don't run together. */
  header {
    position: sticky;
    top: 0;
    z-index: 1;
    padding: var(--space-2) 0;
    background: var(--surface-sticky);
  }
  header.conflicted,
  header:has(.context-action) {
    container-type: inline-size;
  }
  .file.shut > header {
    position: relative;
  }
  .file.compact > header {
    padding: 0 0 4px;
  }
  .file.compact > header + .banner {
    margin-top: 0;
  }
  .file.compact .code {
    display: flow-root;
  }
  .file.compact .code > :first-child {
    --hunk-top: 0px;
  }
  .file.compact .code > .fold:first-child {
    margin-top: 0;
  }
  .file.compact .code > .fold:last-child {
    margin-bottom: 0;
  }
  .bar {
    --file-bar-inset: 11px;
    --file-toggle-overlap: 6px;
    --file-chevron-width: 14px;
    --file-bar-wash: transparent;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 30px;
    padding: 0 var(--space-1) 0 var(--file-bar-inset);
    background-color: color-mix(in srgb, var(--lane) var(--diff-bar-fill), transparent);
    background-image: linear-gradient(var(--file-bar-wash), var(--file-bar-wash));
    border: 0;
    border-radius: 9px;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--lane) var(--diff-bar-border), transparent);
    transition: background-color 120ms ease, box-shadow 120ms ease;
    font-size: var(--text-small);
  }
  .file.shut > header .bar {
    background-color: color-mix(in srgb, var(--lane) var(--diff-bar-shut-fill), transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--lane) var(--diff-bar-shut-border), transparent);
  }
  .file:global([data-stuck]) > header .bar {
    background-color: color-mix(in srgb, var(--lane) var(--diff-bar-stuck-fill), transparent);
    box-shadow:
      inset 0 0 0 1px color-mix(in srgb, var(--lane) var(--diff-bar-stuck-border), transparent),
      var(--diff-sticky-shadow);
  }
  .bar:has(> .file-toggle:hover) {
    --file-bar-wash: color-mix(in srgb, var(--lane) var(--diff-bar-hover-wash), transparent);
  }
  .bar:has(> .file-toggle:active) {
    --file-bar-wash: color-mix(in srgb, var(--lane) var(--diff-bar-press-wash), transparent);
  }
  .bar .diff-list-badge {
    background: transparent;
  }
  .path {
    min-width: 0;
    display: flex;
    font-weight: 400;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .file.shut > header .bar .path {
    color: color-mix(in srgb, var(--text) var(--diff-bar-shut-text), transparent);
  }
  .file.shut > header .bar:has(> .file-toggle:is(:hover, :focus-visible)) .path {
    color: var(--text);
  }
  .path.bold {
    font-weight: 600;
  }
  .path.deleted :global(.path-name > .file) {
    text-decoration: line-through;
    text-decoration-color: color-mix(in srgb, currentColor 65%, transparent);
    text-decoration-thickness: 1px;
  }
  .dir {
    color: var(--text2);
    font-weight: 400;
  }
  .from {
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--text2);
    font-size: var(--text-caption);
    white-space: nowrap;
  }
  .size,
  .counts {
    flex-shrink: 0;
    font-size: var(--text-caption);
    white-space: nowrap;
  }
  .add {
    color: var(--green);
  }
  .del {
    color: var(--red);
  }
  .toggle {
    width: 24px;
    height: 24px;
    border-radius: var(--radius-s);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--icon);
  }
  .toggle[aria-disabled="true"] {
    opacity: 0.45;
    cursor: default;
  }
  .toggle.on {
    background: color-mix(in srgb, var(--text) 2%, var(--win));
    color: var(--text);
    box-shadow:
      0 1px 2.5px rgb(0 0 0 / 11%),
      inset 0 0 0 1px color-mix(in srgb, var(--text) 19%, transparent),
      inset 0 1px 0 rgb(255 255 255 / 85%);
  }
  :global(:root[data-theme="dark"]) .toggle.on {
    background: color-mix(in srgb, var(--text) 19%, var(--win));
    color: var(--text);
    box-shadow:
      0 1px 2.5px rgb(0 0 0 / 36%),
      inset 0 0 0 1px color-mix(in srgb, var(--text) 16%, transparent),
      inset 0 1px 0 rgb(255 255 255 / 10%);
  }
  :global(:root[data-contrast="more"]) .toggle.on {
    background: color-mix(in srgb, var(--text) 15%, var(--win));
    box-shadow: inset 0 0 0 1.5px var(--text);
  }
  @container (max-width: 350px) {
    .bar:has(.context-action) .path {
      min-width: 4ch;
    }
    .file-actions:has(.context-action) {
      gap: 0;
    }
  }
  .space-mark { position: relative; }
  .space-mark::before, .ending-mark::after {
    content: attr(data-mark);
    color: color-mix(in srgb, var(--text2) 76%, var(--win));
    font-weight: normal;
    user-select: none;
    pointer-events: none;
  }
  .space-mark::before { position: absolute; }
  .note {
    margin: 4px 8px;
    color: var(--text2);
  }
  .size {
    color: var(--text2);
  }
  .banner {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 30px;
    margin: 2px 0 8px;
    padding: var(--space-1) var(--space-1) var(--space-1) var(--space-3);
    border-radius: var(--radius-m);
    background: var(--field);
    font-size: var(--text-small);
  }
  .filters { flex-wrap: wrap; overflow-wrap: anywhere; }
  .filters .grow { flex-basis: 185px; }
  .banner .grow {
    flex-grow: 1;
    min-width: 0;
  }
  .chip {
    height: 22px;
    padding: 0 10px;
    border-radius: var(--radius-pill);
    background: var(--win);
    font-size: var(--text-small);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .chip.on {
    font-weight: 600;
  }
  /* A carriage return, shown on request where only line endings changed. */
  .secret {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    margin-left: 8px;
    padding: 0 7px 0 5px;
    border-radius: var(--radius-s);
    font-family: var(--font);
    font-size: var(--text-caption);
    font-weight: 500;
    color: var(--orange);
    background: var(--orange-soft);
    vertical-align: 1px;
    user-select: none;
    -webkit-user-select: none;
  }
  .cr {
    margin-left: 4px;
    padding: 0 4px;
    border-radius: var(--radius-s);
    font-size: 0.85em;
    color: var(--text2);
    background: var(--field);
    user-select: none;
    -webkit-user-select: none;
  }
  .code {
    font-family: var(--code-font);
    font-size: var(--code-size);
    line-height: var(--code-line);
    tab-size: var(--tab);
    color: var(--code-fg, var(--code));
    background: var(--text-diff-surface);
    border-radius: var(--radius-l);
    /* Keep rows inside the scroller backing store when unrelated transform animations run. */
    isolation: isolate;
  }
  .code.solid {
    background: var(--code-bg, var(--win));
  }
  /* The number columns fit the longest line number at the code's size. */
  .line, .half {
    --diff-gutter-gap: 10px;
    --no: calc(var(--digits, 3) * 1ch + 18px);
    --gutter: calc(var(--no) + var(--indicator-width, 0px));
  }
  .line {
    display: grid;
    grid-template-columns: var(--no) var(--gutter) minmax(0, 1fr);
  }
  .line.picking {
    grid-template-columns: 24px var(--no) var(--gutter) minmax(0, 1fr);
  }
  .line.faded > :not(.pick, .no, .text),
  .half.faded > :not(.pick, .no, .text) {
    opacity: 0.45;
  }
  /* Side by Side: the old side and the new side as two equal columns, a row as tall as the
     taller of its lines, so the sides stay level as they wrap. */
  .row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    column-gap: 4px;
  }
  .half {
    display: grid;
    grid-template-columns: var(--gutter) minmax(0, 1fr);
    align-content: start;
  }
  .half.picking {
    grid-template-columns: 24px var(--gutter) minmax(0, 1fr);
  }
  .half.added,
  .line.added {
    background: var(--whole-diff-layer, none) var(--diff-add, var(--add));
  }
  .half.removed,
  .line.removed {
    background: var(--whole-diff-layer, none) var(--diff-del, var(--del));
  }
  /* Comments: a + on the line under the pointer, the lines one is written on lit in Steel. */
  .line[data-line],
  .half[data-line] {
    position: relative;
  }
  .plus {
    color: #fff;
    position: absolute;
    left: 2px;
    top: 50%;
    z-index: 1;
    width: 16px;
    height: 16px;
    margin-top: -8px;
    padding: 0;
    border-radius: 50%;
    background: var(--accent);
    display: flex;
    align-items: center;
    justify-content: center;
    opacity: 0;
  }
  .line:hover > .plus,
  .half:hover > .plus,
  .plus:focus-visible {
    opacity: 1;
  }
  .line.lit,
  .half.lit {
    background: var(--accent-quiet);
    box-shadow: inset 2px 0 0 var(--accent);
  }
  .notes {
    margin: 6px 0 8px calc(var(--digits, 3) * 2ch + 36px);
    border: 1px solid var(--sep);
    border-radius: var(--radius-l);
    background: var(--win);
    font-family: var(--font);
    font-size: var(--text-body);
    line-height: normal;
    white-space: normal;
    color: var(--text);
    overflow: hidden;
  }
  .pick {
    align-self: center;
    justify-self: center;
    width: 14px;
    height: 14px;
    border-radius: var(--radius-xs);
    display: flex;
  }
  .no {
    /* A clickable number would otherwise center itself across all wrapped lines. */
    align-self: start;
    padding-right: var(--diff-gutter-gap);
  }
  .half .no, .line .no + .no {
    padding-right: calc(var(--diff-gutter-gap) + var(--indicator-width, 0px));
  }
  /* Wrapped, a long line breaks between words, and inside a word only one longer than the line. */
  .text {
    color: var(--line-ink, var(--code-fg, var(--code)));
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    padding-right: 10px;
  }
  /* No Wrap: each line runs on, clipped at its column; every line of the file is as wide as the
     longest, so they all slide together (hscroll.ts). */
  .nowrap .text {
    display: block;
    white-space: pre;
    overflow: hidden;
    padding-right: 0;
  }
  .nowrap .ink {
    display: inline-block;
    min-width: calc(var(--cols, 0) * 1ch + 10px);
  }
  .hbar {
    position: sticky;
    bottom: 0;
    height: 12px;
    overflow-x: auto;
    overflow-y: hidden;
  }
  .hbar > div {
    height: 1px;
  }
  .added {
    --diff-band: var(--diff-add-word, var(--add-word));
  }
  .removed {
    --diff-band: var(--diff-del-word, var(--del-word));
  }
  .cr.word {
    background: var(--diff-band);
    border-radius: var(--radius-s);
    padding: 1px 0;
  }
  /* The outline marks a match without a third tint on fully changed lines. */
  .found,
  .twin {
    border-radius: var(--radius-xs);
    box-shadow: 0 0 0 1.5px var(--found-ring);
    background: var(--diff-found-bg, var(--found-bg));
  }
  /* The match Find in file is on. */
  .found:global(.current) {
    box-shadow: 0 0 0 2px var(--text);
  }
  .fold {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
    width: 100%;
    margin: 4px 0;
    padding: 3px 3px 3px 12px;
    min-height: 24px;
    border-radius: var(--radius-m);
    background: var(--fold-bg, var(--field));
    color: var(--code-dim, var(--text2));
    font-family: var(--font);
    font-size: var(--text-caption);
    text-align: left;
  }
  .fold .grow {
    flex: 1 1 auto;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .fold-single {
    position: relative;
    white-space: nowrap;
  }
  .fold-caption {
    display: inline-flex;
    gap: 4px;
  }
  .fold-caption::before {
    content: "⋯";
  }
  .fold-single:has(.fold-action:hover) {
    color: var(--text);
  }
  .fold-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 4px;
    max-width: 100%;
    margin-left: auto;
  }
  /* Opens unchanged lines: a quiet capsule on the fold, lit on hover. */
  .open {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 3px;
    height: 18px;
    padding: 0 8px;
    border-radius: var(--radius-s);
    color: var(--code-dim, var(--text2));
    white-space: nowrap;
    flex-shrink: 0;
  }
  .open:has(.fold-action:hover) {
    background: var(--win);
    color: var(--text);
  }
  .fold-action {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    padding: 0 8px;
    border-radius: inherit;
  }
  .step-space::before {
    content: "";
    width: 11px;
  }
  .more.lines {
    margin: 10px 8px 0;
  }
  .of {
    color: var(--text2);
  }
  .more {
    margin: 0 20px 20px;
    height: 28px;
    padding: 0 12px;
    border-radius: var(--radius-m);
    background: var(--field);
  }
</style>
