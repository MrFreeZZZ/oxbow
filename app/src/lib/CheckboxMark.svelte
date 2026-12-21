<script lang="ts">
  import type { Snippet } from "svelte";
  import LucideIcon from "./LucideIcon.svelte";

  let { on, some = false, children }: {
    on: boolean; some?: boolean; children?: Snippet;
  } = $props();
</script>

<span class={["checkbox-mark", { filled: on || some }]}>
  {@render children?.()}
  {#if on || some}<LucideIcon name={some ? "minus" : "check"} size={12} />{/if}
</span>

<style>
  .checkbox-mark {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 14px;
    height: 14px;
    border-radius: var(--radius-xs);
    border: 1.2px solid var(--text2);
  }
  .filled {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }
  .checkbox-mark :global(svg) {
    stroke-width: 2.6;
    pointer-events: none;
  }
  /* A native input keeps its label, keyboard handling and hit area. */
  .checkbox-mark :global(input) {
    position: absolute;
    width: 14px;
    height: 14px;
    margin: 0;
    opacity: 0;
  }
  .checkbox-mark:has(:global(input:focus-visible)) { box-shadow: var(--focus-ring); }
  .checkbox-mark:has(:global(input:disabled)) { opacity: 0.4; }
</style>
