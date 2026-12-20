<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";

  let { label, disabled, onclick }: { label: string; disabled: boolean; onclick: () => void } = $props();
</script>

<button type="button" class="bar-button" aria-label={label} data-tooltip={label} {disabled} {onclick}>
  <LucideIcon name="chevrons-down-up" size={15} />
</button>
