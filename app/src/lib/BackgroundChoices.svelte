<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  import { open } from "@tauri-apps/plugin-dialog";
  import { ABSTRACT_PRESETS, renderAbstractSvgUrl, resolveBackgroundSource } from "./abstractBackgrounds";
  import { background, retryBackground } from "./background.svelte";
  import { effectiveCodeTheme, prefs } from "./prefs.svelte";

  let choosing = $state(false);
  let problem = $state("");
  const source = $derived(resolveBackgroundSource(prefs.get("oxbow.background.source")));
  const file = $derived(prefs.get("oxbow.background.image"));
  const filename = $derived(file.split(/[\\/]/).pop() || "Choose Image…");
  const cards = $derived(
    ABSTRACT_PRESETS.map((preset) => ({
      ...preset,
      image: renderAbstractSvgUrl(preset.id, {
        theme: effectiveCodeTheme(),
        tagHex: null,
        repoPath: "",
        tagEcho: false,
      }).url,
    })),
  );

  async function chooseImage() {
    if (choosing) return;
    choosing = true;
    problem = "";
    try {
      const path = await open({ title: "Choose Background Image", multiple: false, directory: false, filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "webp"] }] });
      if (typeof path === "string") await prefs.saveBackgroundImage(path);
    } catch (err) {
      problem = `Couldn’t choose an image. ${String(err)}`;
    } finally {
      choosing = false;
    }
  }

  function move(event: KeyboardEvent) {
    const offset = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!offset && event.key !== "Home" && event.key !== "End") return;
    const radios = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const at = radios.indexOf(event.target as HTMLButtonElement);
    if (at < 0) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? radios.length - 1 : (at + offset + radios.length) % radios.length;
    radios[next].focus();
    radios[next].click();
  }
</script>

<div class="cards" role="radiogroup" aria-label="Background" tabindex="-1" onkeydown={move}>
  <button class="card" role="radio" aria-checked={source === "none"} tabindex={source === "none" || source === "custom" ? 0 : -1} onclick={() => prefs.set("oxbow.background.source", "none")}>
    <span class={["swatch", { on: source === "none" }]}><LucideIcon name="image-off" size={24} /></span>
    <span class={["name", { strong: source === "none" }]}>None</span>
  </button>
  {#each cards as choice (choice.id)}
    {const on = $derived(source === choice.id)}
    <button class="card" role="radio" aria-checked={on} tabindex={on ? 0 : -1} data-tooltip={choice.blurb} onclick={() => prefs.set("oxbow.background.source", choice.id)}>
      <span class={["swatch", { on }]}><img src={choice.image} alt="" /></span>
      <span class={["name", { strong: on }]}>{choice.name}</span>
    </button>
  {/each}
  <button class="card" aria-pressed={source === "custom"} aria-label={source === "custom" ? `Choose background image, current file: ${file || "None"}` : "Choose background image"} data-tooltip={file || "Choose Image…"} disabled={choosing} onclick={chooseImage}>
    <span class={["swatch", { on: source === "custom" }]}><LucideIcon name="image-plus" size={24} /></span>
    <span class={["name", { strong: source === "custom" }]}>{choosing ? "Choosing…" : source === "custom" ? filename : "Choose Image…"}</span>
  </button>
</div>
{#if problem}<p class="problem" role="alert">{problem}</p>{/if}
{#if background.problem}
  <div class="load-problem" role="alert"><span>{background.problem} The usual window background is being used.</span><button class="button small" onclick={retryBackground}>Retry</button></div>
{/if}

<style>
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(132px, 1fr)); gap: 10px 12px; }
  .card { display: flex; flex-direction: column; gap: 6px; min-width: 0; text-align: left; }
  .swatch { display: flex; align-items: center; justify-content: center; width: 100%; height: 76px; border-radius: var(--radius-l); border: 0.5px solid var(--panel-border); overflow: hidden; background: var(--field); color: var(--text2); }
  .swatch.on { box-shadow: 0 0 0 2px var(--accent); }
  .swatch img { width: 100%; height: 100%; object-fit: cover; }
  .name { padding: 0 2px; font-size: var(--text-small); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .strong { font-weight: 600; }
  .problem { font-size: var(--text-small); color: var(--text2); }
  .load-problem { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-3); padding: var(--space-3); border-radius: var(--radius-m); background: var(--orange-soft); font-size: var(--text-small); }
  .load-problem span { flex: 1 1 200px; }
</style>
