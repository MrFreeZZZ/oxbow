<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  // A Base or Compare picker: branches, remote branches and tags, or any SHA typed in.

  import type { History } from "./types";
  import { compareLabel, compareRef, isCompareSha } from "./compareRefs";
  import { lane } from "./format";
  import { popoverEscape } from "./popoverEscape";

  const subjectId = $props.id();
  let {
    label,
    value,
    subject,
    other,
    history,
    colorOf,
    onPick,
  }: {
    label: string;
    value: string;
    subject?: string;
    /** The other side's ref: shown, but it can't be picked here too. */
    other: string;
    history: History;
    colorOf: (name: string) => number;
    onPick: (name: string) => void;
  } = $props();

  let open = $state(false);
  let filter = $state("");
  let field = $state<HTMLInputElement>();
  let trigger = $state<HTMLButtonElement>();

  const isTag = $derived(value.startsWith(compareRef("tag", "")));
  const groups = $derived.by(() => {
    const f = filter.trim().toLowerCase();
    const keep = (name: string) => !f || name.toLowerCase().includes(f);
    const local = history.refs.filter((r) => r.kind === "local").map((r) => r.name);
    const head = history.head.branch;
    const ordered = head && local.includes(head) ? [head, ...local.filter((n) => n !== head)] : local;
    return [
      { title: "Branches", kind: "local" as const, names: ordered.filter(keep) },
      { title: "Remote", kind: "remote" as const, names: history.refs.filter((r) => r.kind === "remote" && !r.name.endsWith("/HEAD")).map((r) => r.name).filter(keep) },
      { title: "Tags", kind: "tag" as const, names: history.refs.filter((r) => r.kind === "tag").map((r) => r.name).filter(keep) },
    ].filter((g) => g.names.length);
  });
  /** What the field holds looks like a commit id, so Return compares that commit. */
  const typedSha = $derived(isCompareSha(filter.trim()) ? filter.trim() : null);

  function toggle() {
    open = !open;
    filter = "";
    if (open) requestAnimationFrame(() => field?.focus());
  }

  function pick(name: string) {
    open = false;
    if (name !== value && name !== other) onPick(name);
  }

  function dismiss() {
    open = false;
    trigger?.focus({ preventScroll: true });
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === "Enter") {
      event.preventDefault();
      const first = groups.flatMap((g) => g.names.map((name) => compareRef(g.kind, name))).find((ref) => ref !== other);
      if (typedSha) pick(typedSha);
      else if (first) pick(first);
    }
  }

  const note = (ref: string) => (ref === other ? "compared" : history.head.branch && ref === compareRef("local", history.head.branch) ? "HEAD" : ref === history.trunkRef ? "default branch" : "");
</script>

<div class="picker" class:commit={!!subject}>
  <button bind:this={trigger} class="toolbar-control toolbar-picker field" aria-label={label + " " + compareLabel(value)}
    aria-describedby={subject ? subjectId : undefined} title={subject ? value + " · " + subject : value}
    onclick={toggle} aria-haspopup="listbox" aria-expanded={open}>
    {#if isTag}
      <LucideIcon name="tag" size={16} color="var(--tag-border)" />
    {:else}
      <LucideIcon name={isCompareSha(value) ? "git-commit-horizontal" : "git-branch"} size={16} color={lane(colorOf(compareLabel(value)))} />
    {/if}
    <span class="text">
      <span class="label">{label}</span>
      <span class="value" class:mono={isCompareSha(value)}>{compareLabel(value)}</span>
      {#if subject}<span id={subjectId} class="subject">{subject}</span>{/if}
    </span>
    <LucideIcon name="chevron-down" size={13} color="var(--text2)" />
  </button>
  {#if open}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="catcher" onclick={() => (open = false)}></div>
    <div class="pop" class:right={label === "Compare"} use:popoverEscape={dismiss}>
      <div class="search search-control">
        <LucideIcon name="search" size={13} />
        <input bind:this={field} bind:value={filter} onkeydown={onKey} placeholder="Branch, tag or commit SHA" spellcheck="false" autocomplete="off" aria-label="Branch, tag or commit SHA" />
      {#if filter}<button type="button" class="clear" onclick={() => { filter = ""; }} aria-label="Clear the filter" title="Clear the filter"><LucideIcon name="x" size={13} /></button>{/if}
      </div>
      <div class="list" role="listbox" aria-label={label}>
        {#if typedSha}
          <button class="row" class:on={typedSha === value} role="option" aria-selected={typedSha === value} disabled={typedSha === other} onclick={() => pick(typedSha!)}>
            <span class="dot commit"></span>
            <span class="name mono">{typedSha}</span>
            <span class="note">commit</span>
          </button>
        {/if}
        {#each groups as g (g.title)}
          <div class="heading">{g.title}</div>
          {#each g.names as name (name)}
            {@const ref = compareRef(g.kind, name)}
            <button class="row" class:on={ref === value} role="option" aria-selected={ref === value} disabled={ref === other} onclick={() => pick(ref)}>
              {#if g.kind === "tag"}
                <span class="dot diamond"></span>
              {:else}
                <span class="dot" style:background={lane(colorOf(name))}></span>
              {/if}
              <span class="name">{name}</span>
              <span class="note">{note(ref)}</span>
              <span class="check">{#if ref === value}<LucideIcon name="check" size={12} />{/if}</span>
            </button>
          {/each}
        {/each}
        {#if !groups.length && !typedSha}
          <div class="empty">No branch or tag matches. Type a commit SHA to compare a commit.</div>
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .picker {
    position: relative;
    display: flex;
    flex: 0 1 210px;
    min-width: 120px;
  }
  .picker.commit {
    flex-grow: 1;
  }
  .subject {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-weight: 400;
    color: var(--text2);
  }
  .commit .value { flex-shrink: 0; }
  .field {
    gap: 8px;
    width: 100%;
    min-width: 0;
    padding: 0 10px 0 12px;
    text-align: left;
  }
  .text {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    align-items: baseline;
    gap: 7px;
    line-height: 1.2;
  }
  .label {
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .value {
    color: var(--text);
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .catcher {
    position: fixed;
    inset: 0;
    z-index: 19;
  }
  .pop {
    position: absolute;
    left: 0;
    top: calc(100% + 6px);
    z-index: 20;
    width: min(300px, 90vw);
    padding: 6px;
    border-radius: var(--radius-xl);
    background: var(--sheet);
    -webkit-backdrop-filter: blur(30px) saturate(1.8);
    backdrop-filter: blur(30px) saturate(1.8);
    border: 0.5px solid var(--glass-border);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
  }
  .search {
    margin: 0 2px 4px;
  }
  .list {
    max-height: 360px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
  }
  .heading {
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
    padding: 6px 10px 3px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 26px;
    flex-shrink: 0;
    padding: 0 10px;
    border-radius: var(--radius-m);
    text-align: left;
  }
  .row:hover:not(:disabled),
  .row.on {
    background: var(--side-sel);
  }
  .row:disabled {
    opacity: 0.45;
  }
  .row.on .name {
    font-weight: 600;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: var(--radius-pill);
    flex-shrink: 0;
  }
  .dot.diamond {
    border-radius: 1px;
    transform: rotate(45deg);
    background: var(--tag-bg);
    box-shadow: inset 0 0 0 1px var(--tag-border);
  }
  .dot.commit {
    background: transparent;
    box-shadow: inset 0 0 0 1.5px var(--text2);
  }
  .name {
    flex-grow: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .mono {
    font-family: var(--mono);
    font-size: var(--text-small);
  }
  .note {
    font-size: var(--text-caption);
    color: var(--text2);
    white-space: nowrap;
  }
  .check {
    display: grid;
    place-items: center;
    width: 12px;
  }
  .empty {
    padding: 10px;
    font-size: var(--text-small);
    color: var(--text2);
  }
  @container comparison (max-width: 760px) {
    .pop { width: min(270px, 75cqw); }
    .pop.right { left: auto; right: 0; }
    .field { padding: 0 6px; gap: 4px; }
    .text { gap: 4px; }
  }
  @container comparison (min-width: 691px) and (max-width: 789px) {
    .commit .label { display: none; }
  }
  @container comparison (max-width: 510px) {
    .label { display: none; }
  }
</style>
