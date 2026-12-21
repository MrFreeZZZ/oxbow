<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  import FileLineCounts from "./FileLineCounts.svelte";
  import type { FileChange } from "./types";
  import type { ListKey } from "./changelists";
  import { BIG_FILE, bytes } from "./unusual";
  import { keysTo } from "./changesList";
  import ChangesCheckbox from "./ChangesCheckbox.svelte";
  import FileListRow from "./FileListRow.svelte";
  import { historyFileKey } from "./historyFiles";
  import { fileListDefaults } from "./fileListSettings";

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
  const unstaged = $derived(group !== "staged" && group !== "conflicted");
  const stageLabel = $derived(group === "staged" ? "Unstage File" : "Stage File");
</script>

<FileListRow fileKey={historyFileKey(group, file.path)} selected={open} target={file} change={file} counts={false} {strong}
  row={{
    class: ["file", { checkable: group !== "conflicted", bin: unstaged, "can-stage": !!events.stageAction, moving, ticked: on && !open }],
    "data-group": group, "data-path": file.path, oncontextmenu: events.menu,
  }}
  onclick={events.open} onpointerdown={events.drag} onkeydown={events.keyDown} onkeyup={events.keyUp}
  data-tooltip={dragging ? undefined : `${file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}${group === "conflicted" ? "" : ` · ${modClick} to select, Shift-click to select a range, drag to ${group === "staged" ? "unstage" : "stage"}`}`}
>
  {#snippet checkbox()}
    {#if group !== "conflicted"}
      <ChangesCheckbox {on} label="{on ? 'Unselect' : 'Select'} {file.path}"
        title={group === "staged" ? "Select for Unstage. The checkbox alone leaves the file staged." : "Select files, then use Stage Selected to stage them. Shift-click selects a range."}
        onclick={(e) => { keysTo(e, ".name"); events.tick(e); }} />
    {/if}
  {/snippet}
  {#snippet metadata()}
    {#if share}
      <span class="note partial" data-tooltip={share.title}>
        <svg class="icon" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5" /><path class="fill" d="M8 2.5a5.5 5.5 0 0 0 0 11z" /></svg>{share.runs} of {share.total}
      </span>
    {/if}
    {#if partialTitle}
      <span class="note partial" data-tooltip={partialTitle}>
        <svg class="icon" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5" /><path class="fill" d="M8 2.5a5.5 5.5 0 0 0 0 11z" /></svg>Partial
      </span>
    {/if}
    {#if file.submodule}
      <span class="note" data-tooltip="Another repository in a folder here">Submodule{file.submodule.changed && !file.submodule.moved ? " · changed inside" : ""}</span>
    {:else if !counted}
      <span class="counts mono" data-tooltip="Counting the changed lines…">…</span>
    {:else if counted.lfs}
      <span class="note" data-tooltip="Kept in Git LFS: git stores a small pointer">LFS{counted.newSize !== undefined ? ` · ${bytes(counted.newSize)}` : ""}</span>
    {:else if (counted.newSize ?? 0) >= BIG_FILE}
      <span class="note warn" data-tooltip="Too big for a git repository: GitHub refuses files over 100 MB">{bytes(counted.newSize!)}</span>
    {:else if !counted.binary && !counted.uncounted && file.status !== "conflicted"}
      <FileLineCounts add={counted.additions} del={counted.deletions} trimZero={fileListDefaults.trimZero} />
    {/if}
  {/snippet}
  {#snippet actions()}
    {#if unstaged || events.stageAction}
      <div class="row-actions">
        {#if events.stageAction}
          <button class="stage-action" disabled={stageBlocked} onclick={events.stageAction} aria-label="{stageLabel}: {file.path}" data-tooltip={stageLabel}>
            <LucideIcon name={group === "staged" ? "square-minus" : "square-check"} size={14} />
          </button>
        {/if}
        {#if unstaged}
          <button class="discard" onclick={events.discard} aria-label="{file.status === 'untracked' ? 'Delete' : 'Discard changes in'} {file.path}" data-tooltip={file.status === "untracked" ? "Delete this new file" : "Discard changes"}>
            <LucideIcon name="trash-2" size={14} />
          </button>
        {/if}
      </div>
    {/if}
  {/snippet}
</FileListRow>

<style>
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
    width: var(--history-file-row-height);
    height: var(--history-file-row-height);
    border-radius: var(--radius-s);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text2);
    opacity: 0;
  }
  :global(.file:hover) .discard,
  .discard:focus-visible {
    opacity: 1;
    background: var(--changes-action-bg, var(--win));
    pointer-events: auto;
  }
  :global(.can-stage:is(:hover, :has(:focus-visible))) .row-actions button {
    opacity: 1;
    background: var(--changes-action-bg, var(--win));
    pointer-events: auto;
  }
  :global(.can-stage:is(:hover, :has(:focus-visible))) .stage-action:disabled {
    opacity: 0.45;
  }
  .stage-action:hover:not(:disabled) {
    color: var(--green);
  }
  :global(.file[data-group="staged"]) .stage-action:hover:not(:disabled) {
    color: var(--orange);
  }
  .discard:hover {
    color: var(--red);
  }
</style>
