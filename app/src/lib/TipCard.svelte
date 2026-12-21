<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  // A one-time Git tip (tips.svelte.ts): shown until Got It, or until tips are turned off.

  import { useRepoScope } from "./repoScope";
  import { TIPS, type TipId } from "./tips.svelte";

  /** `wide`: one strip across the window, with the buttons at its right end. */
  const scope = useRepoScope();
  const { tips } = scope;

  let { id, wide = false }: { id: TipId; wide?: boolean } = $props();

  const tip = $derived(TIPS[id]);
</script>

{#snippet buttons()}
  <span class="buttons">
    <button class="off" onclick={() => tips.off()}>Turn Off Tips</button>
    <button class="ok" onclick={() => tips.gotIt(id)}>Got It</button>
  </span>
{/snippet}

{#if tips.shows(id)}
  <div class={["tip", { wide }]} role="note" aria-label="Git tip: {tip.title}">
    <span class="bulb" aria-hidden="true">
      <LucideIcon name="lightbulb" size={15} />
    </span>
    <div class="words">
      <span class="title">{tip.title}</span>
      <span class="body">
        {#each tip.body as part, i (i)}{#if typeof part === "string"}{part}{:else if "code" in part}<span class="code mono">{part.code}</span>{/if}{/each}
      </span>
      {#if !wide}{@render buttons()}{/if}
    </div>
    {#if wide}{@render buttons()}{/if}
  </div>
{/if}

<style>
  .tip {
    display: flex;
    gap: 10px;
    padding: 10px 12px 10px 10px;
    border-radius: var(--radius-l);
    background: color-mix(in srgb, var(--accent) 7%, var(--win));
    border: 0.5px solid color-mix(in srgb, var(--accent) 22%, transparent);
    text-align: left;
    color: var(--text);
    flex-shrink: 0;
    animation: show 0.18s ease-out;
  }
  @keyframes show {
    from {
      opacity: 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .tip {
      animation: none;
    }
  }
  .bulb {
    width: 24px;
    height: 24px;
    border-radius: var(--radius-s);
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent);
  }
  .words {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    flex-grow: 1;
  }
  /* Its first line level with the bulb; a long one goes on to a second line in a narrow column. */
  .title {
    font-size: var(--text-body);
    font-weight: 600;
    line-height: 18px;
    padding: 3px 0;
    margin-bottom: -3px;
  }
  .body {
    font-size: var(--text-small);
    line-height: 1.45;
    color: var(--text2);
  }
  .code {
    font-size: var(--text-caption);
    padding: 0 4px;
    border-radius: var(--radius-s);
    background: var(--field);
  }
  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
    margin-top: 5px;
  }
  .wide {
    margin: 0 12px 8px;
    align-items: center;
    gap: 12px;
  }
  .wide .buttons {
    margin-top: 0;
    align-self: center;
  }
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 24px;
    min-width: 72px;
    padding: 0 11px;
    border-radius: var(--radius-pill);
    font-size: var(--text-small);
    font-weight: 500;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .off {
    color: var(--text2);
    background: transparent;
  }
  .off:hover {
    background: var(--hover-wash);
  }
  .ok {
    background: var(--accent);
    color: #fff;
    font-weight: 600;
  }
</style>
