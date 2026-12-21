<script lang="ts">
  import { onDestroy } from "svelte";
  import { branchPhotoOpacity, effectiveBackgroundOpacity, sidebarGlassFill, sidebarNarrowGlassFill } from "./background";
  import { backgroundIntensity, sidebarTransparency } from "./backgroundIntensity.svelte";
  import { background, followBackground } from "./background.svelte";
  import { branchBackdrop } from "./branchPalettes";
  import { lineNumberVariables, themeVariables } from "./themes";
  import { effectiveCodeTheme, effectiveLook, prefs, windowPhoto } from "./prefs.svelte";

  followBackground();
  const intensity = $derived(backgroundIntensity.value ?? prefs.get("oxbow.background.intensity"));
  const transparency = $derived(sidebarTransparency.value ?? prefs.get("oxbow.background.sidebarTransparency"));
  const dark = $derived(effectiveLook() === "dark");
  const opacity = $derived(effectiveBackgroundOpacity(background.kind, intensity, dark));
  const photoOpacity = $derived(branchPhotoOpacity(background.kind, intensity, dark));
  const visible = $derived(!!background.url && opacity > 0);
  const root = document.documentElement;

  let layerUrl = $state("");
  let prevLayerUrl = $state("");
  let fading = $state(false);
  let fadeTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    const next = background.url;
    if (!next) {
      if (fadeTimer) { clearTimeout(fadeTimer); fadeTimer = null; }
      layerUrl = "";
      prevLayerUrl = "";
      fading = false;
      return;
    }
    const reduced = typeof globalThis.matchMedia === "function" && globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!layerUrl || reduced) {
      if (fadeTimer) { clearTimeout(fadeTimer); fadeTimer = null; }
      layerUrl = next;
      prevLayerUrl = "";
      fading = false;
      return;
    }
    if (next !== layerUrl) {
      prevLayerUrl = layerUrl;
      layerUrl = next;
      fading = true;
      if (fadeTimer) clearTimeout(fadeTimer);
      fadeTimer = setTimeout(() => {
        prevLayerUrl = "";
        fading = false;
        fadeTimer = null;
      }, 280);
    }
  });

  $effect(() => {
    if (background.url) root.style.setProperty("--window-background-image", `url(${JSON.stringify(background.url)})`);
    else root.style.removeProperty("--window-background-image");
  });
  $effect(() => root.style.setProperty("--window-background-position", background.position));
  $effect(() => root.style.setProperty("--window-background-opacity", String(opacity)));
  $effect(() => {
    if (background.kind === "abstract") root.style.setProperty("--window-background-filter", "none");
    else root.style.removeProperty("--window-background-filter");
  });
  $effect(() => {
    root.style.setProperty("--sidebar-glass-fill", `${sidebarGlassFill(transparency, dark)}%`);
    root.style.setProperty("--sidebar-glass-narrow-fill", `${sidebarNarrowGlassFill(transparency)}%`);
    root.style.setProperty("--sidebar-glass-backdrop", transparency > 0 ? "blur(24px) saturate(175%)" : "none");
  });
  $effect(() => {
    if (visible) root.dataset.background = "on";
    else delete root.dataset.background;
  });
  let numbers: Record<string, string> = {};
  $effect(() => {
    if (!visible) return;
    const theme = effectiveCodeTheme();
    const { windowColor, brightness } = branchBackdrop[theme.look];
    const next = lineNumberVariables(theme, themeVariables(theme), { windowColor, opacity, brightness: background.kind === "abstract" ? 1 : brightness });
    for (const name in next) {
      if (next[name] !== numbers[name]) root.style.setProperty(name, next[name]);
    }
    numbers = next;
  });
  $effect(() => { windowPhoto.opacity = visible ? photoOpacity : 0; });

  onDestroy(() => {
    if (fadeTimer) { clearTimeout(fadeTimer); fadeTimer = null; }
    for (const property of ["image", "position", "opacity", "filter"]) root.style.removeProperty(`--window-background-${property}`);
    for (const property of ["fill", "narrow-fill", "backdrop"]) root.style.removeProperty(`--sidebar-glass-${property}`);
    for (const name in numbers) root.style.removeProperty(name);
    delete root.dataset.background;
    windowPhoto.opacity = 0;
  });
</script>

{#if layerUrl}
  <div id="window-background" aria-hidden="true" style:opacity>
    {#if prevLayerUrl && fading}
      <img class="bg-layer prev" src={prevLayerUrl} alt="" style:object-position={background.position} />
    {/if}
    <img class={["bg-layer current", { animate: fading }]} src={layerUrl} alt="" style:object-position={background.position} />
  </div>
{/if}

<style>
  #window-background { position: fixed; inset: 0; z-index: 0; pointer-events: none; overflow: hidden; }
  .bg-layer { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; filter: var(--window-background-filter); }
  .bg-layer.animate { animation: oxbow-bg-fade 260ms ease both; }
  @keyframes oxbow-bg-fade {
    from { opacity: 0; }
    to { opacity: 1; }
  }
</style>
