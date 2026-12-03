<script lang="ts">
  import type { Snippet } from "svelte";
  import { prefs, type PrefKey } from "./prefs.svelte";

  let { label, setting, note, actions, oncontextmenu, children }: {
    label: string;
    setting: Extract<PrefKey, `oxbow.sidebar.${string}Collapsed`>;
    note?: string;
    actions?: Snippet;
    oncontextmenu?: (event: MouseEvent) => void;
    children: Snippet;
  } = $props();

  const id = $props.id();
  const expanded = $derived(!prefs.get(setting));
</script>

<div class="section">
  <div class="heading" role="group" aria-labelledby={`${id}-heading`} {oncontextmenu}>
    <button
      class="toggle"
      id={`${id}-heading`}
      aria-expanded={expanded}
      aria-controls={id}
      onclick={() => void prefs.set(setting, expanded)}
    >
      <svg class="icon" viewBox="0 0 16 16" aria-hidden="true">
        <path d={expanded ? "M4 6l4 4 4-4" : "M6 4l4 4-4 4"} />
      </svg>
      {label}
      {#if note}<span class="note">{note}</span>{/if}
    </button>
    {@render actions?.()}
  </div>
  <div {id} hidden={!expanded}>
    {#if expanded}{@render children()}{/if}
  </div>
</div>

<style>
  .heading {
    display: flex;
    align-items: center;
    gap: 2px;
    margin: 12px 12px 2px 8px;
    color: var(--text2);
  }
  .section:first-child .heading {
    margin-top: 0;
  }
  .toggle {
    display: flex;
    align-items: center;
    gap: 5px;
    flex: 1;
    min-width: 0;
    min-height: 24px;
    padding: 0 8px;
    border-radius: var(--radius-s);
    font-size: var(--text-small);
    font-weight: 600;
  }
  .toggle:hover {
    background: var(--side-sel);
    color: var(--text);
  }
  .icon {
    width: 12px;
    height: 12px;
  }
  .note {
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--orange);
    font-weight: 500;
  }
</style>
