<script lang="ts">
  import { backgroundIntensity } from "./backgroundIntensity.svelte";
  import { backgroundOpacity } from "./background";
  import { background, followBackground } from "./background.svelte";
  import { effectiveLook, prefs, windowPhoto } from "./prefs.svelte";

  followBackground();
  const opacity = $derived(backgroundOpacity(backgroundIntensity.value ?? prefs.get("oxbow.background.intensity"), effectiveLook() === "dark"));
  const visible = $derived(!!background.url && opacity > 0);
  $effect(() => {
    const root = document.documentElement;
    root.style.setProperty("--window-background-image", `url(${JSON.stringify(background.url)})`);
    root.style.setProperty("--window-background-position", background.position);
    root.style.setProperty("--window-background-opacity", String(opacity));
    return () => {
      root.style.removeProperty("--window-background-image");
      root.style.removeProperty("--window-background-position");
      root.style.removeProperty("--window-background-opacity");
    };
  });
  $effect(() => {
    const root = document.documentElement;
    if (visible) root.dataset.background = "on";
    else delete root.dataset.background;
    windowPhoto.opacity = visible ? opacity : 0;
    return () => { delete root.dataset.background; windowPhoto.opacity = 0; };
  });
</script>

{#if background.url}
  <div id="window-background" aria-hidden="true" style:opacity>
    <img src={background.url} alt="" style:object-position={background.position} />
  </div>
{/if}

<style>
  #window-background { position: fixed; inset: 0; z-index: 0; pointer-events: none; overflow: hidden; }
  img { width: 100%; height: 100%; object-fit: cover; }
  img { filter: var(--window-background-filter); }
</style>
