<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";

  // Collapse All and Expand All for the diffs under a list of changed files.

  let { onFold, disabled = false }: { onFold: (fold: boolean) => void; disabled?: boolean } = $props();
</script>

<span class="fold-all" role="group" aria-label="Fold diffs">
  <button {disabled} onclick={() => onFold(true)} aria-label="Collapse all files" data-tooltip="Collapse All Files">
    <LucideIcon name="chevrons-down-up" size={14} />
  </button>
  <button {disabled} onclick={() => onFold(false)} aria-label="Expand all files" data-tooltip="Expand All Files">
    <LucideIcon name="chevrons-up-down" size={14} />
  </button>
</span>

<style>
  .fold-all {
    display: flex;
    gap: 2px;
    margin-left: 4px;
  }
  button {
    width: 22px;
    height: 22px;
    border-radius: var(--radius-pill);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--icon);
  }
  button:hover:not(:disabled) {
    background: var(--field);
  }
  button:disabled {
    opacity: 0.45;
    cursor: default;
  }
</style>
