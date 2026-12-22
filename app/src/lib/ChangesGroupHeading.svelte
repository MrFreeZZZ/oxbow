<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  import type { Changelist, FileChange } from "./types";
  import type { ListKey } from "./changelists";
  import type { ChangesGroupEvents } from "./changesList";
  import { keysTo } from "./changesList";
  import { plate, splitPath } from "./format";
  import { historyFileKey } from "./historyFiles";
  import ChangesCheckbox from "./ChangesCheckbox.svelte";

  let { group, files, total, color, filtering, expanded, selected, ticked, picked,
    changelist = null, active = false, foldDisabled = false, blocked = false, feedback = null, events }: {
    group: ListKey; files: FileChange[]; total: number; color: number; filtering: boolean;
    expanded: boolean; selected: boolean; ticked: Set<string>; picked: FileChange[];
    changelist?: Changelist | null; active?: boolean; foldDisabled?: boolean; blocked?: boolean; feedback?: string | null; events: ChangesGroupEvents;
  } = $props();
  const n = $derived(files.filter((f) => ticked.has(f.path)).length);
  const all = $derived(n > 0 && n === files.length);
  const name = $derived(changelist?.name ?? (group === "staged" ? "Staged" : group === "untracked" ? "Untracked" : "Unstaged"));
  const verb = $derived(group === "staged" ? "Unstage" : "Stage");
  const foldLabel = $derived(changelist ? `${expanded ? "Hide" : "Show"} the files of ${name}` :
    group === "untracked" && !expanded ? "Show the new files git does not track yet" : `${expanded ? "Hide" : "Show"} the ${group} files`);
  const showTitle = $derived(changelist ? (!selected ? `Show every change of ${name}` : expanded ? "Hide its files" : "Show its files") :
    !selected ? (group === "staged" ? "Show the next commit: every staged change" : group === "untracked" ? "Show every new file git does not track yet" : "Show every unstaged change") :
    `${expanded ? "Hide" : "Show"} the ${group} files`);
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class={["ghead diff-list-row diff-list-group checkable", { on: selected }]}
  data-group={group} oncontextmenu={events.menu}>
  <ChangesCheckbox on={all} some={n > 0 && !all} placement="heading"
    label={changelist ? `Select every file of ${changelist.name}` : `Select every ${group} file`}
    title={all ? "Clear selection" : `Select files for ${verb}`} disabled={!files.length}
    onclick={(e) => { keysTo(e, ".gname"); events.selectAll(); }} />
  <button class="chev" aria-expanded={expanded} aria-label={foldLabel}
    data-tooltip={foldDisabled ? "Shown while the filter is on" : foldLabel} disabled={foldDisabled} onclick={events.toggle}>
    <svg class={["chevron", { open: expanded }]} viewBox="0 0 16 16"><path fill="currentColor" stroke="none" d="M5.75 4.5v7L10.25 8Z" /></svg>
  </button>
  <button class="gname diff-list-row-control" data-file-focus={historyFileKey("group", group)} onkeydown={events.keyDown} onkeyup={events.keyUp} onclick={events.open}
    aria-current={selected ? "true" : undefined} aria-expanded={expanded} data-tooltip={showTitle}>
    <span class={["gtitle", { cltitle: !!changelist }]} style:color={plate(color)}>{name}</span>
    {#if changelist}<span class="clmark" style:color={plate(color)}><LucideIcon name="list-checks" size={13} /></span>{/if}
    <span class="n">{filtering ? `${files.length} of ${total}` : total}</span>
    {#if changelist && active}<span class="active" data-tooltip="New changes go here: files that start changing join this list">Active</span>{/if}
  </button>
  {#if picked.length}
    {#if group !== "staged"}
      {const fresh = $derived(picked.every((f) => f.status === "untracked"))}
      {const what = $derived(picked.length === 1 ? splitPath(picked[0].path).name : `${picked.length} files`)}
      <button class="discard held" disabled={blocked} onclick={() => events.discard?.()} aria-label={fresh ? `Delete ${what}` : `Discard changes in ${what}`} data-tooltip={fresh ? `Delete ${what}…` : `Discard changes in ${what}…`}>
        <LucideIcon name="trash-2" size={14} />
      </button>
    {/if}
    <button class="button mini primary" disabled={blocked} onclick={events.picked} aria-label={`${verb} Selected (${picked.length})`}>
      {#if feedback}{feedback}{:else}{verb} <span class="word">Selected</span> ({picked.length}){/if}
    </button>
  {:else if changelist ? total > 0 : files.length > 0}
    <button class="button mini" disabled={blocked} onclick={events.all} data-tooltip={changelist ? `Commit the changes of ${name}, and only those` : undefined}>
      {feedback ?? (changelist ? "Commit…" : filtering ? `${verb} Shown` : `${verb} All`)}
    </button>
  {/if}
  {#if changelist}
    <button class="button icon-only mini" onclick={events.menu} aria-label="{name} menu" data-tooltip="Stage, stash, rename or delete {name}">
      <LucideIcon name="ellipsis" size={13} />
    </button>
  {/if}
</div>

<style>
  .ghead {
    gap: 2px;
    padding: 0 var(--space-1) 0 2px;
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }
  .gname {
    flex-grow: 1;
    min-width: 0;
    height: 100%;
    display: flex;
    align-items: center;
    gap: var(--fl-gap);
    margin-inline-start: -0.5px;
    padding: 0;
    padding-inline-end: 4px;
    font: inherit;
    letter-spacing: inherit;
    text-transform: inherit;
    color: inherit;
    text-align: left;
  }
  .gname:disabled {
    opacity: 1;
    cursor: default;
  }
  .chev {
    width: 18px;
    height: 22px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text2);
    flex-shrink: 0;
  }
  .chev:disabled {
    opacity: 1;
    cursor: default;
  }
  .gtitle {
    font-weight: 700;
  }
  .cltitle {
    min-width: 2em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--text-small);
    letter-spacing: normal;
    text-transform: none;
  }
  .clmark {
    display: flex;
    flex-shrink: 0;
  }
  .active {
    display: inline-flex;
    align-items: center;
    height: 16px;
    padding: 0 6px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: normal;
    text-transform: none;
    color: var(--accent-ink);
    background: var(--accent-quiet);
    flex-shrink: 0;
  }
  .ghead .n,
  .ghead .button {
    letter-spacing: normal;
    text-transform: none;
  }
  .ghead .button {
    flex-shrink: 0;
    white-space: nowrap;
  }
  .ghead {
    container-type: inline-size;
  }
  .n {
    font-weight: 400;
  }
  .ghead {
    position: relative;
  }
  .chevron {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
    transform: translateX(-1px) rotate(0deg);
    transition: transform 0.15s;
  }
  .chevron.open {
    transform: translateX(0) rotate(90deg);
  }
  .discard {
    position: absolute;
    right: 2px;
    top: 2px;
    width: var(--history-file-row-height);
    height: var(--history-file-row-height);
    border-radius: var(--radius-s);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text2);
    opacity: 0;
  }
  .discard:focus-visible {
    opacity: 1;
    background: var(--changes-action-bg, var(--win));
  }
  .discard:hover {
    color: var(--red);
  }
  .discard.held {
    position: static;
    flex-shrink: 0;
    margin: 0 2px 0 4px;
    opacity: 1;
  }
  .discard.held:hover,
  .discard.held:focus-visible {
    background: var(--changes-action-bg, var(--win));
  }
  @container (max-width: 260px) {
    .ghead .word {
      display: none;
    }
  }
  @container (max-width: 300px) {
    /* No list mark, and Active as a dot: the list's name keeps the room. */
    .clmark {
      display: none;
    }
    .active {
      width: 7px;
      height: 7px;
      padding: 0;
      font-size: 0;
      background: var(--accent);
    }
  }

</style>
