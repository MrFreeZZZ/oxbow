<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  import { lane } from "./format";
  import type { FileFilterState } from "./fileFilter";

  let { value = $bindable(""), filter, onFilter, onkeydown, color }: {
    value?: string;
    filter?: FileFilterState;
    onFilter?: (state: FileFilterState) => void;
    onkeydown?: (event: KeyboardEvent) => void;
    color?: number;
  } = $props();
  const text = $derived(filter?.text ?? value);
  function change(text: string) {
    if (filter) onFilter?.({ ...filter, text });
    else value = text;
  }
  let input = $state<HTMLInputElement>();

  export function focus() {
    input?.focus();
    input?.select();
  }

  function keydown(event: KeyboardEvent) {
    if (event.key === "Escape" && text) {
      event.stopPropagation();
      event.preventDefault();
      change("");
      return;
    }
    onkeydown?.(event);
  }
</script>

<label class="filter search-control" style:--search-focus-shadow={color === undefined ? undefined : `inset 0 0 0 1px color-mix(in srgb, ${lane(color)} 40%, transparent)`}>
  <LucideIcon name="search" size={13} />
  <input bind:this={input} bind:value={() => text, change} placeholder="Filter files" aria-label="Filter files" spellcheck="false" autocomplete="off" onkeydown={keydown} />
  {#if text}
    <button type="button" class="clear" onclick={() => { change(""); input?.focus(); }} aria-label="Clear the filter" title="Clear the filter">
      <LucideIcon name="x" size={14} />
    </button>
  {/if}
</label>

<style>
  .filter {
    width: 100%;
  }
</style>
