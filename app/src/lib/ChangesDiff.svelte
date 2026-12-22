<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import LucideIcon from "./LucideIcon.svelte";
  import { useRepoScope } from "./repoScope";
  import { diffScroll } from "./diffScroll";
  // The diff column of the Changes panel: what is shown over it (a file's side, or every file
  // of a side), the diffs with the actions of each hunk and file, or the way on when a side has
  // nothing left.

  import { diffOfList, isListHunk, lineInWorktree, originalHunk } from "./changelists";
  import { hunkRequest, linesRequest, stashMessageFor, type LinesKind } from "./changes";
  import { stashLinesRequest } from "./stashLines";
  import { sameShown, type Shown } from "./changesView";
  import { lane, plate, tint } from "./format";
  import { type Request } from "./confirm.svelte";
  import DiffTools from "./DiffTools.svelte";
  import DiffSectionHeading from "./DiffSectionHeading.svelte";
  import DiffView, { type LinePicker } from "./DiffView.svelte";
  import FoldAll from "./FoldAll.svelte";
  import { shortcut } from "./keys";
  import { menuIcons, type MenuEntry } from "./Menu.svelte";
  import { updateFolderRequest } from "./submodules";
  import TipCard from "./TipCard.svelte";
  import type { Action, FileChange, FileDiff, FilePart, Hunk, Side } from "./types";

  const scope = useRepoScope();
  const { api, confirm } = scope;
  const summaryHelpId = $props.id();

  let {
    color,
    fullWidthOneSided = false,
    shown,
    diffs,
    diffsOf,
    pending,
    blocked,
    feedback,
    error,
    diffError,
    onRetry,
    lastOpen,
    lastDiffs,
    filtering,
    whole = $bindable(),
    sel = $bindable(),
    scroller = $bindable(),
    openUnstaged,
    openStaged,
    sideFiles,
    counted,
    staged,
    tracked,
    untracked,
    conflicted,
    stagedByPath,
    picker,
    onShow,
    onMore,
    onResolve,
    act,
    stage,
    unstage,
    discard,
    stageAndNext,
    hunkChip = null,
    onHunkChip,
    listTitle = null,
    embedded = false,
    lineBudget,
    onStageMenu,
    onFileMenu,
    menuPath = null,
    listParts,
    fileFolds,
    inCommit = false,
  }: {
    color: number;
    fullWidthOneSided?: boolean;
    /** What the column shows: a file on one side, or every file of a side. */
    shown: Shown | null;
    /** The diffs shown, and what they were read for. */
    diffs: FileDiff[];
    diffsOf: Shown | null;
    /** Files still to come, past the pages read. */
    pending: number;
    blocked: boolean;
    feedback: { action: Extract<Action, { kind: "stage" | "stageHunk" | "stageChangelist" | "unstage" | "unstageHunk" }>; label: string } | null;
    error: string | null;
    diffError: string | null;
    onRetry?: () => void;
    /** A file of the commit Amend replaces, its diff in that commit shown instead. */
    lastOpen: string | null;
    lastDiffs: FileDiff[];
    filtering: boolean;
    whole: boolean;
    /** Lines picked in one hunk, with the one clicked last for Shift-click. */
    sel: { hunk: Hunk; lines: number[]; anchor: number } | null;
    scroller?: HTMLDivElement;
    /** The open file's unstaged and staged parts. */
    openUnstaged: FileChange | null;
    openStaged: FileChange | null;
    /** Files of every file of a side shown, for the heading over them. */
    sideFiles: FileChange[];
    /** The lines of the files are counted: until then their totals show "…", not 0. */
    counted: boolean;
    staged: FileChange[];
    tracked: FileChange[];
    untracked: FileChange[];
    conflicted: FileChange[];
    stagedByPath: Map<string, FileChange>;
    picker: LinePicker;
    onShow: (next: Shown) => void;
    /** The next page of the diffs of every file of a side. */
    onMore: () => void;
    /** Opens the Conflicts screen. */
    onResolve?: () => void;
    act: (request: Request) => Promise<boolean>;
    stage: (files: FileChange[]) => unknown;
    unstage: (files: FileChange[]) => unknown;
    discard: (files: FileChange[]) => unknown;
    stageAndNext: (file: FileChange) => unknown;
    /** With changelists, the chip on an unstaged hunk's bar: the list its changes are in. */
    hunkChip?: ((d: FileDiff, hunk: Hunk) => { label: string; listed: boolean }) | null;
    /** The chip's menu, which moves the hunk's changes to another list. */
    onHunkChip?: (event: MouseEvent, d: FileDiff, hunk: Hunk) => void;
    /** The changelist whose files are all shown. */
    listTitle?: string | null;
    /** With the list hidden, this section shares the outer diff scroller and toolbar. */
    embedded?: boolean;
    lineBudget?: number;
    /** Opens the Stage menu outside the paint-contained diff scroller. */
    onStageMenu: (x: number, y: number, entries: MenuEntry[]) => void;
    /** Opens a file's context menu from its diff header bar. */
    onFileMenu?: (event: MouseEvent, diff: FileDiff, side: Side) => void;
    /** File path whose header bar ⋯ button currently has its menu open in this diff. */
    menuPath?: string | null;
    listParts?: ReadonlyMap<string, FilePart>;
    fileFolds?: Map<string, boolean>;
    /** Shows the muted "In commit" pill next to the section heading when this group is the commit target. */
    inCommit?: boolean;
  } = $props();

  let diffView = $state<DiffView>();

  const openFile = $derived(shown?.kind === "file" ? shown : null);
  const sideTotals = $derived(sideFiles.reduce((sum, f) => ({ add: sum.add + f.additions, del: sum.del + f.deletions }), { add: 0, del: 0 }));
  const foldPaths = $derived(embedded || sameShown(shown, diffsOf) ? sideFiles.map((file) => file.path) : undefined);

  export function setAll(fold: boolean) {
    if (diffView) diffView.setAll(fold);
    else if (fileFolds && foldPaths) {
      for (const path of foldPaths) fileFolds.set(path, fold);
    }
  }

  export function hasExpanded(): boolean {
    return diffView?.hasExpanded() ?? false;
  }

  export function renderDemand(): number | undefined {
    return diffView?.renderDemand();
  }

  function scopedDiff(diff: FileDiff) {
    const part = listParts?.get(diff.file.path);
    return part ? diffOfList(diff, part) : diff;
  }
  const scopedDiffs = $derived.by(() => {
    if (!embedded) return diffs;
    const visible = new Set(sideFiles.map((file) => file.path));
    return diffs.filter((diff) => visible.has(diff.file.path)).map(scopedDiff);
  });
  // When only secret highlights change, reattach picked lines to the same hunk
  // in this section. Never transfer a pick to a file whose bytes changed.
  let picked: { hunk: Hunk; path: string; target: Shown } | null = null;
  $effect(() => {
    if (!sel?.hunk.check) { picked = null; return; }
    if (!diffsOf) return;
    const hunk = sel.hunk;
    const owner = scopedDiffs.find(diff => diff.hunks.includes(hunk));
    if (owner) {
      picked = { hunk, path: owner.file.path, target: diffsOf };
      return;
    }
    if (picked?.hunk !== hunk || !sameShown(picked.target, diffsOf)) return;
    const file = scopedDiffs.find(diff => diff.file.path === picked?.path);
    const next = file?.hunks.find(candidate => candidate.header === hunk.header && candidate.check === hunk.check);
    if (next) sel = { ...sel, hunk: next };
    else if (file || !pending) sel = null;
  });
  const changedLines = (hunk: Hunk) => hunk.lines.flatMap((line, index) => line.kind === "context" ? [] : [index]);

  function hunkFeedback(path: string, hunk: Hunk, side: Side) {
    if (!feedback) return null;
    const { action, label } = feedback;
    if (action.kind !== (side === "staged" ? "unstageHunk" : "stageHunk") || action.path !== path) return null;
    const source = originalHunk(hunk, []).hunk;
    return action.header === source.header && action.check === (source.check ?? "") ? label : null;
  }

  function fileFeedback(path: string, side: Side) {
    if (!feedback) return null;
    const { action, label } = feedback;
    return "paths" in action && (side === "staged") === (action.kind === "unstage") &&
      action.paths.length === 1 && action.paths[0] === path ? label : null;
  }

  function hunkAction(kind: LinesKind, path: string, hunk: Hunk) {
    if (isListHunk(hunk)) {
      const source = originalHunk(hunk, changedLines(hunk));
      act(linesRequest(kind, path, source.hunk, source.lines));
    } else act(hunkRequest(kind, path, hunk));
  }

  function linesAction(kind: LinesKind, path: string, hunk: Hunk) {
    if (sel?.hunk !== hunk) return;
    const source = originalHunk(hunk, [...sel.lines].sort((a, b) => a - b));
    act(linesRequest(kind, path, source.hunk, source.lines));
  }

  /** Stash the hunk, or its picked lines when some are. */
  function stashLines(path: string, hunk: Hunk) {
    const lines = sel?.hunk === hunk && sel.lines.length ? [...sel.lines].sort((a, b) => a - b) : null;
    const source = originalHunk(hunk, lines ?? changedLines(hunk));
    act(stashLinesRequest(path, source.hunk, lines || isListHunk(hunk) ? source.lines : null, stashMessageFor(path)));
  }

  /** Stage's menu on the bar of the open file: Stage & Next File first, as the way through a
   *  review, then Stage itself, and Discard the Rest for a file staged in part. */
  function stageMenu(event: MouseEvent, file: FileChange, label: string) {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const entries: MenuEntry[] = [
      { kind: "item", label: "Stage & Next File", icon: menuIcons.skip, keys: shortcut("stageAndNext"), run: () => stageAndNext(file) },
      { kind: "item", label, icon: menuIcons.stage, keys: shortcut("stageFile"), run: () => stage([file]) },
    ];
    if (stagedByPath.has(file.path)) {
      entries.push({ kind: "sep" });
      entries.push({ kind: "item", label: "Discard the Rest…", icon: menuIcons.drop, danger: true, run: () => discard([file]) });
    }
    onStageMenu(box.right - 240, box.bottom + 4, entries);
  }
</script>

{#snippet hunkBar(d: FileDiff, hunk: Hunk, side: Side, ready: boolean)}
  {#if !whole && d.file.status !== "untracked" && d.file.status !== "conflicted"}
    {const progress = $derived(ready ? hunkFeedback(d.file.path, hunk, side) : null)}
    <div class={["hunk", { "hunk-pending": !!progress }]}>
      {#if ready}{@render hunkActions(d, hunk, side, progress)}{/if}
    </div>
  {/if}
{/snippet}

{#snippet hunkActions(d: FileDiff, hunk: Hunk, side: Side, progress: string | null)}
    {const n = $derived(sel?.hunk === hunk ? sel.lines.length : 0)}
    {const lineWord = $derived(n === 1 ? "Line" : "Lines")}
      <span class="header">{hunk.header}</span>
      <span class="announcement" role="status">{progress ?? ""}</span>
      {#if n}
        <button class="state picked" disabled={blocked} onclick={() => (sel = null)} data-tooltip="Clear the picked lines">{n} of {hunk.lines.filter((l) => l.kind !== "context").length} lines</button>
        {#if side === "unstaged" && hunkChip}
          <button class="state chip" disabled={blocked} onclick={(e) => onHunkChip?.(e, d, hunk)} aria-haspopup="menu" data-tooltip="Move the changes of the picked lines to another changelist">
            Move<LucideIcon name="chevron-down" size={10} />
          </button>
        {/if}
        {#if side === "unstaged"}
          <button class="button mini text" disabled={blocked} onclick={() => linesAction("discardHunk", d.file.path, hunk)}>Discard {n} {lineWord}</button>
          <button class="button mini text" disabled={blocked} onclick={() => stashLines(d.file.path, hunk)} data-tooltip="Put the picked lines aside in a new stash">Stash {n} {lineWord}</button>
          <button class={["button mini quiet", { "pending-label": !!progress }]} disabled={blocked} onclick={() => linesAction("stageHunk", d.file.path, hunk)}>{progress ?? `Stage ${n} ${lineWord}`}</button>
        {:else}
          <button class={["button mini text", { "pending-label": !!progress }]} disabled={blocked} onclick={() => linesAction("unstageHunk", d.file.path, hunk)}>{progress ?? `Unstage ${n} ${lineWord}`}</button>
        {/if}
      {:else}
        {#if side === "unstaged" && hunkChip}
          {const chip = $derived(hunkChip(d, hunk))}
          <button class={["state chip", { listed: chip.listed }]} disabled={blocked} onclick={(e) => onHunkChip?.(e, d, hunk)} aria-haspopup="menu" data-tooltip="Move this change to another changelist">
            {chip.label}<LucideIcon name="chevron-down" size={10} />
          </button>
        {:else}
          <span class={["state", { staged: side === "staged" }]}>{side === "staged" ? "Staged" : "Unstaged"}</span>
        {/if}
        {#if side === "unstaged"}
          <button class="button mini text" disabled={blocked} onclick={() => hunkAction("discardHunk", d.file.path, hunk)}>Discard</button>
          <button class="button mini text" disabled={blocked} onclick={() => stashLines(d.file.path, hunk)} data-tooltip="Put this hunk aside in a new stash">Stash</button>
          <button class={["button mini quiet", { "pending-label": !!progress }]} disabled={blocked} onclick={() => hunkAction("stageHunk", d.file.path, hunk)}>{progress ?? "Stage Hunk"}</button>
        {:else}
          <button class={["button mini text", { "pending-label": !!progress }]} disabled={blocked} onclick={() => hunkAction("unstageHunk", d.file.path, hunk)}>{progress ?? "Unstage Hunk"}</button>
        {/if}
      {/if}
{/snippet}
{#snippet unstagedHunk(d: FileDiff, hunk: Hunk, ready: boolean)}{@render hunkBar(d, hunk, "unstaged", ready)}{/snippet}
{#snippet stagedHunk(d: FileDiff, hunk: Hunk, ready: boolean)}{@render hunkBar(d, hunk, "staged", ready)}{/snippet}

<!-- The whole file's actions on its header bar. -->
{#snippet unstagedFile(d: FileDiff)}
  {const progress = $derived(fileFeedback(d.file.path, "unstaged"))}
  {#if d.submodule}
    <!-- A submodule's own files are committed in it; here only the commit it is at can be staged. -->
    {#if d.file.submodule?.moved}
      {const move = $derived(d.submodule)}
      {#if move.old}<button class="button mini text" disabled={blocked} onclick={() => act(updateFolderRequest(move))} data-tooltip="Check out the commit recorded here again">Update to {move.old.slice(0, 7)}</button>{/if}
      <button class="button mini quiet" disabled={blocked} onclick={() => stage([d.file])} data-tooltip="Record the commit it is at in the next commit">{progress ?? "Stage"}</button>
    {:else}
      <button class="button mini text" onclick={() => api.openWindow(d.file.path).catch((err) => confirm.fail(err))} data-tooltip="Its changes are committed in it">Open in New Window</button>
    {/if}
  {:else if d.file.status === "conflicted"}
    {#if onResolve}<button class="button mini resolve-conflicts" onclick={onResolve}>Resolve Conflicts…</button>{/if}
  {:else}
    {const rest = $derived(stagedByPath.has(d.file.path))}
    {const label = $derived(rest ? "Stage the Rest" : "Stage")}
    {const keys = $derived(shortcut("stageFile"))}
    <!-- A file staged in part has Discard the Rest in the Stage menu: Discard beside Stage the Rest would read as the whole file. -->
    {#if !rest || diffsOf?.kind !== "file"}
      <button class="button mini text" disabled={blocked} onclick={() => discard([d.file])} data-tooltip={d.file.status === "untracked" ? "Delete this new file" : rest ? "Throw away the edits not staged; the staged part stays" : "Throw away the edits in this file"}>Discard</button>
    {/if}
    {#if diffsOf?.kind === "file"}
      <span class="split">
        <button class="button mini quiet" disabled={blocked} onclick={() => stage([d.file])} data-tooltip="{rest ? 'Add the rest of the file to the next commit' : 'Add the whole file to the next commit'}{keys ? ` (${keys})` : ''}">{progress ?? label}</button>
        <button class="button mini quiet more" disabled={blocked} onclick={(e) => stageMenu(e, d.file, label)} aria-label="More ways to stage" aria-haspopup="menu" data-tooltip="More ways to stage">
          <LucideIcon name="chevron-down" size={11} />
        </button>
      </span>
    {:else}
      <button class="button mini quiet" disabled={blocked} onclick={() => stage([d.file])} data-tooltip={rest ? "Add the rest of the file to the next commit" : "Add the whole file to the next commit"}>{progress ?? label}</button>
    {/if}
  {/if}
{/snippet}
{#snippet stagedFile(d: FileDiff)}
  <button class="button mini text" disabled={blocked} onclick={() => unstage([d.file])} data-tooltip="Take the whole file out of the next commit">{fileFeedback(d.file.path, "staged") ?? "Unstage"}</button>
{/snippet}

{#if !embedded && lastOpen}
  <div class="dhead diff-toolbar">
    <div class="grow">
      <div class="dtitle"><b>From last commit</b></div>
      <div class="caption">Amend keeps these changes in the commit</div>
    </div>
    <DiffTools {whole} onToggleWhole={() => (whole = !whole)} working />
  </div>
{:else if !embedded && shown && shown.kind !== "file"}
  {const label = $derived(shown.kind === "files" ? "Selected files" : listTitle ? listTitle : shown.side === "staged" ? "Staged" : shown.untracked ? "Untracked files" : "Unstaged changes")}
  {const help = $derived(shown.side === "staged" ? "Only staged changes go into the commit" : listTitle ? "A changelist: its changes stay out of the commit until staged, or committed on their own with Commit…" : shown.untracked ? "New files git does not track yet stay out of the commit until staged" : "They stay out of the commit until staged")}
  {const groupExpanded = $derived(diffView?.hasExpanded() ?? false)}
  <div class="dhead group-head diff-toolbar">
    <div class="group-title">
      <DiffSectionHeading
        {label}
        expanded={groupExpanded}
        disabled={diffs.length === 0}
        describedBy={summaryHelpId}
        title={`${groupExpanded ? "Collapse" : "Expand"} all files\n${help}`}
        onToggle={setAll}
      >
        {#snippet meta()}
          <span class="n">{sideFiles.length.toLocaleString()}</span>
          {#if sideFiles.length && !counted}<span class="mono" data-tooltip="Counting the changed lines…">…</span>{:else if sideFiles.length}<span class="mono add">+{sideTotals.add}</span><span class="mono del">−{sideTotals.del}</span>{/if}
        {/snippet}
      </DiffSectionHeading>
      {#if inCommit}
        <span
          class="in-commit-pill"
          style:color={plate(color)}
          style:background={tint(color, "head")}
          style:box-shadow={`inset 0 0 0 1px color-mix(in srgb, ${lane(color)} var(--tint-head-border), transparent)`}
          data-tooltip="These changes will go into the commit"
        >In commit</span>
      {/if}
      <span id={summaryHelpId} hidden>{help}</span>
    </div>
    <div class="diff-actions">
      <FoldAll onFold={setAll} disabled={diffs.length === 0} />
      <DiffTools {whole} onToggleWhole={() => (whole = !whole)} working />
    </div>
  </div>
{/if}
{#snippet contents()}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if diffError}
    <div class="error diff-error">
      <span role="alert">{diffError}</span>
      {#if onRetry}<button class="button small" onclick={onRetry}>Retry</button>{/if}
    </div>
  {/if}
  {#if openFile && openUnstaged && openStaged && !lastOpen}<div class="tip"><TipCard id="partlyStaged" /></div>{/if}
  {#if lastOpen}
    <DiffView {fullWidthOneSided} diffs={lastDiffs} {color} {whole} onToggleWhole={() => (whole = !whole)} tools={false} compactFileHeaders />
  {:else if !shown}
    {#if !embedded}<p class="nothing">No uncommitted changes.</p>{/if}
  {:else if shown.kind === "all" && !sideFiles.length && !filtering}
    <!-- Nothing left on this side: a short line with the way on, not a big empty screen. -->
    <div class="done-strip">
      <LucideIcon name="circle-check" size={15} />
      {#if shown.list}
        <span class="grow">No changes in {listTitle ?? "this changelist"} yet</span>
        {#if tracked.length || conflicted.length}<button class="button mini quiet" onclick={() => onShow({ kind: "all", side: "unstaged" })}>Review Unstaged</button>{/if}
      {:else if shown.untracked}
        <span class="grow">{staged.length ? "All new files staged" : "No untracked files"}</span>
        {#if tracked.length || conflicted.length}<button class="button mini quiet" onclick={() => onShow({ kind: "all", side: "unstaged" })}>Review Unstaged</button>{/if}
        {#if staged.length}<button class="button mini quiet" onclick={() => onShow({ kind: "all", side: "staged" })}>Review Staged</button>{/if}
      {:else if shown.side === "unstaged"}
        <span class="grow">{staged.length ? "All changes staged" : "No edits to tracked files"}</span>
        {#if untracked.length}<button class="button mini" onclick={() => onShow({ kind: "file", path: untracked[0].path, side: "unstaged" })}>Next Unstaged File</button>{/if}
        {#if staged.length}<button class="button mini quiet" onclick={() => onShow({ kind: "all", side: "staged" })}>Review Staged</button>{/if}
      {:else}
        <span class="grow">Nothing staged yet</span>
        {#if tracked.length || conflicted.length}<button class="button mini quiet" onclick={() => onShow({ kind: "all", side: "unstaged" })}>Review Unstaged</button>{/if}
      {/if}
    </div>
  {:else if diffsOf}
    <!-- A rule refresh clears the target while DiffView is still detaching. -->
    {const side = $derived(diffsOf?.side)}
    {const foldable = $derived(!!diffsOf && diffsOf.kind !== "file")}
    <DiffView
      {fullWidthOneSided}
      bind:this={diffView}
      {foldable}
      {fileFolds}
      {foldPaths}
      {lineBudget}
      compactFileHeaders
      diffs={scopedDiffs}
      editorLine={listParts?.size ? lineInWorktree : undefined}
      {color}
      {whole}
      onToggleWhole={() => (whole = !whole)}
      hunkBar={side === "staged" ? stagedHunk : unstagedHunk}
      fileActions={side === "staged" ? stagedFile : unstagedFile}
      {picker}
      pending={foldable ? pending : 0}
      {onMore}
      loadFull={side ? async (d) => scopedDiff(await api.workingDiff(d.file.path, side, whole, true)) : undefined}
      command={(d) => (side === "staged" ? `git diff --cached -- ${d.file.path}` : `git diff -- ${d.file.path}`)}
      working
      {side}
      tools={false}
      onFileMenu={onFileMenu && side ? (e, d) => onFileMenu(e, d, side) : undefined}
      {menuPath}
    />
  {/if}
{/snippet}

{#if embedded}
  {@render contents()}
{:else}
  <div class="scroll diff-paint-contained" tabindex="-1" bind:this={scroller} {@attach fromAction(diffScroll, () => color)}>{@render contents()}</div>
{/if}

<style>
  .button.resolve-conflicts {
    padding-inline: var(--space-2);
    border: 1px solid color-mix(in srgb, var(--orange) 34%, transparent);
    background: color-mix(in srgb, var(--orange-soft) 85%, var(--win));
    color: color-mix(in srgb, var(--orange) 80%, var(--text));
    font-weight: 600;
  }
  @container (max-width: 400px) {
    .button.resolve-conflicts {
      padding-inline: var(--space-1);
    }
  }
  /* Stage with its menu on the bar of the open file: two halves of one control. */
  .split {
    display: inline-flex;
    gap: 1px;
    flex-shrink: 0;
  }
  .split .button:first-child {
    border-radius: var(--radius-m) 0 0 var(--radius-m);
    padding-right: 8px;
  }
  .split .more {
    width: 22px;
    padding: 0;
    border-radius: 0 var(--radius-m) var(--radius-m) 0;
  }
  /* Over the diff: which side of the file it is, or which side's files, and how it is drawn. */
  .dhead {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: calc(44px + 2 * var(--space-2));
    flex-shrink: 0;
  }
  .group-head {
    min-height: 0;
    flex-wrap: wrap;
    row-gap: var(--space-1);
  }
  .group-title {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1 1 max-content;
    min-width: 0;
  }
  .in-commit-pill {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border-radius: var(--radius-pill);
    font-size: var(--text-caption);
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .diff-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
    margin-left: auto;
  }
  .caption {
    font-size: var(--text-small);
    color: var(--text2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dtitle {
    display: flex;
    align-items: baseline;
    gap: 8px;
    white-space: nowrap;
  }
  .dtitle b {
    font-size: var(--text-body);
    font-weight: 600;
  }
  .group-title .mono {
    font-size: var(--text-small);
  }
  .tip {
    margin: 0 var(--space-3) var(--space-2);
    display: flex;
    flex-direction: column;
  }
  .scroll {
    flex-grow: 1;
    min-height: 0;
    overflow-y: auto;
  }
  .error {
    margin: 12px 20px 0;
    font-size: var(--text-small);
    color: var(--red);
  }
  .diff-error {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
  .nothing {
    margin: var(--space-5);
    color: var(--text2);
    font-size: var(--text-small);
  }
  /* A side with nothing left: one line with the way on. */
  .done-strip {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: var(--diff-header-height);
    margin: var(--changes-content-top, 0px) var(--space-3) 0;
    padding: var(--space-1) var(--space-2) var(--space-1) var(--space-3);
    border-radius: var(--radius-m);
    background: var(--field);
    font-size: var(--text-small);
    color: var(--text2);
  }
  .done-strip .button {
    flex-shrink: 0;
    white-space: nowrap;
  }
  /* Hunk bar, as in the design: the @@ line, its state and the actions over it. */
  .hunk {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 34px;
    margin: var(--hunk-top, var(--space-2)) 0 var(--space-1);
    padding: 0 var(--space-2) 0 var(--space-3);
    border-radius: var(--radius-m);
    background: var(--hunk-bg);
    color: var(--hunk-text);
    font-family: var(--mono);
    font-size: var(--text-small);
    line-height: normal;
  }
  .hunk .header {
    flex-grow: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hunk-pending ~ :global(*) {
    opacity: 0.5;
  }
  .pending-label:disabled {
    color: var(--text2);
    opacity: 1;
  }
  .announcement {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .state {
    font-family: var(--font);
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
  }
  .state.staged {
    color: var(--green);
  }
  /* With changelists, the hunk's list, as a chip that moves it to another. */
  .state.chip {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    height: 20px;
    padding: 0 6px 0 8px;
    border-radius: var(--radius-pill);
    background: var(--field);
  }
  .state.chip.listed {
    color: var(--accent-ink);
    background: var(--accent-quiet);
  }
  .state.chip:hover {
    color: var(--text);
  }
  .state.picked {
    color: var(--text);
    padding: 0 4px;
  }
  .grow {
    flex-grow: 1;
    min-width: 0;
  }
  .n {
    font-weight: 400;
  }
  .add {
    color: var(--green);
  }
  .del {
    color: var(--red);
  }
</style>
