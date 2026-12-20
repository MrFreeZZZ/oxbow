<script lang="ts">
  import { plate, tint } from "../format";
  import Icon from "../LucideIcon.svelte";
  import type { RunSummary } from "./types";
  let { run }: { run: RunSummary } = $props();
  const color = $derived([...run.refName].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 8, 0));
</script>

{#if run.refType === "tag"}
  <span class="capsule tag-cap" data-tooltip={"Tag " + run.refName}><Icon name="tag" size={10}/>{run.refName}</span>
{:else if run.refName}
  <span class="capsule" data-tooltip={run.refName} style:color={plate(color)} style:background={tint(color, "label")}>{run.refName}</span>
{/if}
