<script lang="ts">
  import { refNamePart } from "./refNames";
  import { getContext } from "svelte";
  let { name }: { name: string } = $props();
  const leads = getContext<() => Map<string, number>>("comparison-branch-leads");
  const lead = $derived(leads?.().get(name) ?? 0);
</script>

{#snippet part(start: number, end: number, first: boolean)}
  {const { prefix, text } = $derived(refNamePart(name, start, end))}
  <span class:lead={first} class:rest={!first} class:prefix={!text}><bdi dir="ltr">{#if prefix}<span class="prefix">{prefix}</span>{/if}{text}</bdi></span>
{/snippet}

<span class="branch" class:shared={lead > 0}>{#if lead}{@render part(0, lead, true)}{/if}{@render part(lead, name.length, false)}</span>

<style>
  .branch { display: flex; overflow: hidden; white-space: nowrap; min-width: 0; text-align: left; }
  .lead, .rest { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .lead { flex: 0 1000 auto; margin-right: 1px; }
  .prefix { color: var(--text2); }
  /* If even the unique part does not fit, keep the ending. */
  .shared .rest { flex: none; max-width: calc(100% - 1px); direction: rtl; }
</style>
