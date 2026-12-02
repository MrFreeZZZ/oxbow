<script lang="ts">
  import type { Snippet } from "svelte";
  import { nextFoldAll } from "./diffFoldState";

  let {
    label,
    labelClass = "",
    expanded,
    disabled = false,
    title,
    describedBy,
    onToggle,
    meta,
  }: {
    label: string;
    labelClass?: string;
    expanded: boolean;
    disabled?: boolean;
    title?: string;
    describedBy?: string;
    onToggle: (fold: boolean) => void;
    meta?: Snippet;
  } = $props();
</script>

<button
  type="button"
  class="diff-section-heading"
  aria-expanded={expanded}
  aria-describedby={describedBy}
  {disabled}
  title={title ?? (expanded ? "Collapse all files" : "Expand all files")}
  onclick={() => onToggle(nextFoldAll(expanded))}
>
  <svg class="icon chevron" class:shut={!expanded} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M4.5 6 8 9.5 11.5 6" />
  </svg>
  <span class="label {labelClass}">{label}</span>
  {#if meta}<span class="meta">{@render meta()}</span>{/if}
</button>

<style>
  .diff-section-heading {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    max-width: 100%;
    margin-left: -4px;
    padding: 3px 6px 3px 4px;
    border-radius: var(--radius-s);
    color: var(--text);
    font-size: var(--text-small);
    font-weight: 400;
    line-height: 1.3;
    text-align: left;
  }
  .diff-section-heading:hover:not(:disabled) {
    background: var(--row-hover);
  }
  .diff-section-heading:active:not(:disabled) {
    background: var(--press-wash);
  }
  .diff-section-heading:disabled {
    cursor: default;
  }
  .diff-section-heading:disabled .chevron {
    opacity: 0.45;
  }
  .chevron {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
    color: var(--text2);
    transition: transform 0.15s ease;
  }
  .chevron.shut {
    transform: rotate(-90deg);
  }
  @media (prefers-reduced-motion: reduce) {
    .chevron {
      transition: none;
    }
  }
  .label {
    font-weight: 400;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .meta {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    flex-shrink: 0;
    white-space: nowrap;
    color: var(--text2);
    font-weight: 400;
    letter-spacing: normal;
    text-transform: none;
  }
</style>
