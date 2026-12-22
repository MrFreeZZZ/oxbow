<script>
  import Icon from "@lib/LucideIcon.svelte";
  import { repository } from "./fixtures.js";
  let { title, state, settings = false, branch = repository.branch, children } = $props();
</script>

<div class="window">
  <aside>
    <strong>{settings ? "Settings" : repository.name}</strong>
    <span><Icon name={settings ? "settings" : "git-branch"} size={14} />{settings ? title : branch}</span>
  </aside>
  <main class={{ settings }}>
    <h1>{title}</h1>
    {#if state === "ready"}
      {@render children()}
    {:else}
      <p role="status">{state === "empty" ? "No items" : state === "loading" ? "Loading…" : "Couldn’t load the preview."}</p>
    {/if}
  </main>
</div>

<style>
  .window { display: flex; height: 100%; }
  aside {
    width: clamp(150px, 20%, 240px); padding: var(--space-4) var(--space-3);
    background: var(--side); border-right: 1px solid var(--side-border);
  }
  span { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) 0; }
  main { flex: 1; min-width: 0; overflow: auto; padding: var(--space-4); }
  main.settings { padding-left: calc(var(--space-6) + var(--space-3)); }
  h1 { margin: 0 0 var(--space-4); font-size: var(--text-title); font-weight: 600; }
  p { color: var(--text2); text-align: center; }
</style>
