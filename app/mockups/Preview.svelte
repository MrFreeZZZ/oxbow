<script>
  import { prefs, effectiveLook } from "@lib/prefs.svelte";
  import { defaultCodeTheme } from "@lib/themes";
  import Scene from "@scene/App.svelte";

  const params = new URLSearchParams(location.search);
  const states = ["Ready", "Empty", "Loading", "Error"];
  let mode = $state(states.find(label => label.toLowerCase() === params.get("state")) ?? "Ready");

  function move(event, index) {
    const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = (index + step + states.length) % states.length;
    mode = states[next];
    event.currentTarget.parentElement.children[next].focus();
  }

  function switchTheme() {
    void prefs.set("oxbow.theme.manual", defaultCodeTheme(effectiveLook() === "dark" ? "light" : "dark"));
  }
</script>

<div class="preview">
  {#if !params.has("clean")}
    <header>
      <strong>Oxbow Preview</strong>
      <div class="segmented" role="radiogroup" aria-label="Preview state">
        {#each states as label, i}
          <button role="radio" aria-checked={mode === label} tabindex={mode === label ? 0 : -1}
            onkeydown={event => move(event, i)} onclick={() => mode = label}>{label}</button>
        {/each}
      </div>
      <button class="button small" onclick={switchTheme}>{effectiveLook() === "dark" ? "Light" : "Dark"}</button>
      <button class="button small" onclick={() => location.reload()}>Restart</button>
    </header>
  {/if}
  <div class="scene">
    <Scene state={mode.toLowerCase()} />
  </div>
</div>

<style>
  .preview { height: 100%; display: flex; flex-direction: column; background: var(--win); }
  header {
    display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3);
    background: var(--side); border-bottom: 1px solid var(--sep); flex-wrap: wrap;
  }
  strong { margin-right: auto; font-size: var(--text-small); }
  .segmented button { height: 24px; padding: 0 var(--space-3); font-size: var(--text-small); }
  .scene { position: relative; flex: 1; min-height: 0; overflow: auto; }
</style>
