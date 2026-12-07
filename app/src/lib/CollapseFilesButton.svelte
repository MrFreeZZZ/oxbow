<script lang="ts">
  let { label, disabled, onclick }: { label: string; disabled: boolean; onclick: () => void } = $props();
</script>

<button type="button" class="bar-button" aria-label={label} title={label} {disabled} {onclick}>
  <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 2.5 8 5.5l3-3M5 13.5l3-3 3 3" /></svg>
</button>
