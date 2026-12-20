<script lang="ts">
  import Spinner from "../Spinner.svelte";
  import Icon from "../LucideIcon.svelte";
  import type { CiStatus } from "./types";
  import { statusPresentation } from "./status";
  let { status, raw, size = 15, label = false }: { status: CiStatus; raw?: string; size?: number; label?: boolean } = $props();
  const state = $derived(statusPresentation(status, raw));
</script>

<span class="mark" role="img" aria-label={state.ariaLabel} data-tooltip={state.ariaLabel} style:color={"var(--" + state.token + ")"}>
  {#if status === "running"}<Spinner {size} color="currentColor"/>{:else}<Icon name={state.icon} {size}/>{/if}
  {#if label}{state.label}{/if}
</span>
