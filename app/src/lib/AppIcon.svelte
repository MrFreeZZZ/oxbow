<script lang="ts">
  let { size = 96, alt = "" }: { size?: number; alt?: string } = $props();
</script>

<span class="oxbow-app-icon" style:width="{size}px" style:height="{size}px">
  <img class="light" src="/app-icon-light.png" {alt} width={size} height={size} draggable="false" />
  <img class="dark" src="/app-icon.png" {alt} width={size} height={size} draggable="false" />
</span>

<style>
  .oxbow-app-icon { display: block; flex-shrink: 0; }
  img { width: 100%; height: 100%; }
  img.dark, :global(:root[data-theme="dark"]) img.light { display: none; }
  img.light, :global(:root[data-theme="dark"]) img.dark { display: block; }
</style>
