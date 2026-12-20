<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  import CompareSearch from "./CompareSearch.svelte";

  import type { History } from "./types";
  import { compareLabel, compareRef, isCompareSha } from "./compareRefs";
  import { lane } from "./format";

  const subjectId = $props.id();
  let {
    label,
    value,
    subject,
    other,
    otherId,
    history,
    colorOf,
    onPick,
  }: {
    label: "Base" | "Compare";
    value: string;
    subject?: string;
    other: string;
    otherId?: string;
    history: History;
    colorOf: (name: string) => number;
    onPick: (name: string) => void;
  } = $props();

  let open = $state(false);
  let trigger = $state<HTMLButtonElement>();
  const isTag = $derived(value.startsWith(compareRef("tag", "")));
  // The comparison may still be loading when the picker opens.
  const opposite = $derived.by(() => {
    if (otherId) return otherId;
    if (other === "HEAD") return history.head.commit ?? other;
    return history.refs.find(r => (r.kind === "local" || r.kind === "remote" || r.kind === "tag")
      && compareRef(r.kind, r.name) === other)?.target ?? other;
  });

  function dismiss() {
    open = false;
    trigger?.focus({ preventScroll: true });
  }
</script>

<div class="picker" class:commit={!!subject}>
  <button bind:this={trigger} class="toolbar-control toolbar-picker field" aria-label={label + " " + compareLabel(value)}
    aria-describedby={subject ? subjectId : undefined} data-tooltip={subject ? value + " · " + subject : value}
    onclick={() => open = !open} aria-haspopup="dialog" aria-expanded={open}>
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
  {#if open && trigger}
    <CompareSearch {history} anchor={trigger} otherId={opposite} field={{ label, value, other }}
      onPick={next => { dismiss(); if (next !== value) onPick(next); }} onClose={dismiss} />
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
  .field[aria-expanded=true] { background: var(--side-sel); }
  @container comparison (max-width: 760px) {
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
