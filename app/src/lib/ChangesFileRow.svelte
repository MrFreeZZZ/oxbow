<script lang="ts">
  import FileLineCounts from "./FileLineCounts.svelte";
  import type { FileChange } from "./types";
  import type { ListKey } from "./changelists";
  import { BIG_FILE, bytes } from "./unusual";
  import { changeBadge as badge, keysTo } from "./changesList";
  import ChangesCheckbox from "./ChangesCheckbox.svelte";
  import HistoryIcon from "./HistoryIcon.svelte";
  import { historyFileKey } from "./historyFiles";
  import { menuIcons } from "./Menu.svelte";
  import PathName from "./PathName.svelte";
  import { listView } from "./listView.svelte";

  import type { ChangesFileEvents } from "./changesList";

  let { file, group, on, open, moving, dragging, counted,
    partialTitle, share, modClick, strong = false, stageBlocked, events }: {
    file: FileChange; group: ListKey | "conflicted";
    on: boolean; open: boolean; moving: boolean; dragging: boolean;
    counted: FileChange | null; partialTitle: string | null;
    share: { runs: number; total: number; title: string } | null; modClick: string;
    strong?: boolean; stageBlocked: boolean;
    events: ChangesFileEvents;
  } = $props();
  const b = $derived(badge[file.status]);
  const unstaged = $derived(group !== "staged" && group !== "conflicted");
  const stageLabel = $derived(group === "staged" ? "Unstage File" : "Stage File");
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="file diff-list-row diff-list-file"
  class:open
  class:bin={unstaged}
  class:can-stage={!!events.stageAction}
  class:moving={moving}
  class:ticked={on && !open}
  data-group={group}
  data-path={file.path}
  oncontextmenu={events.menu}
>
  {#if group !== "conflicted"}
    <ChangesCheckbox {on} label="{on ? 'Unselect' : 'Select'} {file.path}"
      title="Select for {group === 'staged' ? 'Unstage' : 'Stage'} and the file menu · Shift-click selects a range"
      onclick={(e) => { keysTo(e, ".name"); events.tick(e); }} />
  {/if}
  <button
    class="name diff-list-row-control"
    data-file-focus={historyFileKey(group, file.path)}
    onclick={events.open}
    onpointerdown={events.drag}
    onkeydown={events.keyDown}
    onkeyup={events.keyUp}
    aria-current={open ? "true" : undefined}
    title={dragging ? undefined : `${file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}${group === "conflicted" ? "" : ` · ${modClick} to select, Shift-click to select a range, drag to ${group === "staged" ? "unstage" : "stage"}`}`}
  >
    <HistoryIcon path={file.path} />
    <span class="diff-list-badge {b.tone}" title={b.title}>{b.text}</span>
    <PathName path={file.path} nameFirst {strong} folders={!listView.tree} />
    {#if share}
      <span class="note partial" title={share.title}>
        <svg class="icon" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5" /><path class="fill" d="M8 2.5a5.5 5.5 0 0 0 0 11z" /></svg>{share.runs} of {share.total}
      </span>
    {/if}
    {#if partialTitle}
      <span class="note partial" title={partialTitle}>
        <svg class="icon" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5" /><path class="fill" d="M8 2.5a5.5 5.5 0 0 0 0 11z" /></svg>Partial
      </span>
    {/if}
    {#if file.submodule}
      <span class="note" title="Another repository in a folder here">Submodule{file.submodule.changed && !file.submodule.moved ? " · changed inside" : ""}</span>
    {:else if !counted}
      <span class="counts mono" title="Counting the changed lines…">…</span>
    {:else if counted.lfs}
      <span class="note" title="Kept in Git LFS: git stores a small pointer">LFS{counted.newSize !== undefined ? ` · ${bytes(counted.newSize)}` : ""}</span>
    {:else if (counted.newSize ?? 0) >= BIG_FILE}
      <span class="note warn" title="Too big for a git repository: GitHub refuses files over 100 MB">{bytes(counted.newSize!)}</span>
    {:else if !counted.binary && !counted.uncounted && file.status !== "conflicted"}
      <FileLineCounts add={counted.additions} del={counted.deletions} />
    {/if}
  </button>
  {#if unstaged || events.stageAction}
    <div class="row-actions">
      {#if events.stageAction}
        <button class="stage-action" disabled={stageBlocked} onclick={events.stageAction} aria-label="{stageLabel}: {file.path}" title={stageLabel}>
          <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d={group === "staged" ? menuIcons.unstage : menuIcons.stage} /></svg>
        </button>
      {/if}
      {#if unstaged}
        <button class="discard" onclick={events.discard} aria-label="{file.status === 'untracked' ? 'Delete' : 'Discard changes in'} {file.path}" title={file.status === "untracked" ? "Delete this new file" : "Discard changes"}>
          <svg class="icon" viewBox="0 0 16 16"><path d="M2.5 4.5h11M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4 4.5l.7 9a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-9" /></svg>
        </button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .file.moving {
    opacity: 0.4;
  }
  .file {
    position: relative;
  }
  .file.bin {
    --row-actions-width: 50px;
  }
  .file.ticked {
    background: var(--side-sel);
  }
  .name {
    flex-grow: 1;
    min-width: 0;
    height: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .note {
    font-size: var(--text-caption);
    color: var(--text2);
    flex-shrink: 0;
  }
  .note.warn {
    color: var(--orange);
  }
  .partial {
    display: flex;
    align-items: center;
    gap: 3px;
  }
  .partial .icon {
    width: 11px;
    height: 11px;
  }
  .partial .fill {
    fill: currentColor;
    stroke: none;
  }
  .counts {
    font-size: var(--text-caption);
    flex-shrink: 0;
    white-space: nowrap;
  }
  .row-actions {
    position: absolute;
    inset-inline-end: 2px;
    top: 50%;
    transform: translateY(-50%);
    display: flex;
    gap: 2px;
    pointer-events: none;
  }
  .row-actions button {
    width: 24px;
    height: 24px;
    border-radius: var(--radius-s);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text2);
    opacity: 0;
  }
  .row-actions .icon {
    width: 14px;
    height: 14px;
  }
  .file:hover .discard,
  .discard:focus-visible {
    opacity: 1;
    background: var(--changes-action-bg, var(--win));
    pointer-events: auto;
  }
  .can-stage:is(:hover, :has(:focus-visible)) .row-actions button {
    opacity: 1;
    background: var(--changes-action-bg, var(--win));
    pointer-events: auto;
  }
  .can-stage:is(:hover, :has(:focus-visible)) .stage-action:disabled {
    opacity: 0.45;
  }
  .can-stage:is(:hover, :has(:focus-visible)) .name {
    padding-inline-end: var(--row-actions-width, 24px);
  }
  .can-stage:is(:hover, :has(:focus-visible)) :is(.counts, .diff-list-badge, :global(.file-line-counts)) {
    display: none;
  }
  .stage-action:hover:not(:disabled) {
    color: var(--green);
  }
  .file[data-group="staged"] .stage-action:hover:not(:disabled) {
    color: var(--orange);
  }
  .file.bin:hover :is(.counts, :global(.file-line-counts)) {
    visibility: hidden;
  }
  .discard:hover {
    color: var(--red);
  }
  .name { cursor: var(--changes-row-cursor, default); }
</style>
