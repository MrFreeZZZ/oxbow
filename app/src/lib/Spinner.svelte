<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";

  let { size = 13, color = "var(--text2)", label }: {
    size?: number; color?: string; label?: string;
  } = $props();
</script>

<span class="spinner">
  <LucideIcon name="loader-circle" {size} {color} {label} />
</span>

<style>
  .spinner {
    display: inline-flex;
    flex: none;
    vertical-align: -2px;
    animation: spin 0.85s linear infinite;
  }
  @keyframes spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
  @media (prefers-reduced-motion: reduce) {
    .spinner { animation: none; }
  }
</style>
