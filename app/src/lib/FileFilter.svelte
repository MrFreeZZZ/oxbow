<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  import { lane } from "./format";
  let { value = $bindable(""), onkeydown, color }: { value?: string; onkeydown?: (event: KeyboardEvent) => void; color?: number } = $props();
  let input = $state<HTMLInputElement>();

  export function focus() {
    input?.focus();
    input?.select();
  }

  function keydown(event: KeyboardEvent) {
    if (event.key === "Escape" && value) {
      event.stopPropagation();
      value = "";
      return;
    }
    onkeydown?.(event);
  }
</script>

<label class="filter search-control" style:--search-focus-shadow={color === undefined ? undefined : `inset 0 0 0 1px color-mix(in srgb, ${lane(color)} 40%, transparent)`}>
  <LucideIcon name="search" size={13} />
  <input bind:this={input} bind:value placeholder="Filter files" aria-label="Filter files" spellcheck="false" autocomplete="off" onkeydown={keydown} />
  {#if value}
    <button type="button" class="clear" onclick={() => (value = "")} aria-label="Clear the filter" title="Clear the filter">
      <LucideIcon name="x" size={14} />
    </button>
  {/if}
</label>

<style>
  .filter {
    width: 100%;
  }
  .clear {
    display: grid;
    place-items: center;
  }
</style>
