<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  // Beside a grey button: why it can't run now, so the reason isn't only in a tooltip.

  let { text, warn = false, grow = false }: { text: string; warn?: boolean; grow?: boolean } = $props();
</script>

<span class="why" class:warn class:grow data-tooltip={text}>
  <LucideIcon name={warn ? "triangle-alert" : "info"} size={14} />
  <span class="text">{text}</span>
</span>

<style>
  .why {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    font-size: var(--text-small);
    line-height: 1.35;
    color: var(--text2);
  }
  .why.warn {
    color: var(--orange);
  }
  .grow {
    flex-grow: 1;
  }
  .text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
