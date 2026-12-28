<script lang="ts">
  import { tick } from "svelte";
  import LucideIcon from "../LucideIcon.svelte";
  import { SIDEBAR_INITIAL_LIMIT as initial } from "../sidebarLists";

  let { label, limit, total, more, next, firstAdded, change }: {
    label: string;
    limit: number;
    total: number | null;
    more: number;
    next: number;
    firstAdded?: string;
    change: (limit: number, focus?: string) => void | Promise<void>;
  } = $props();

  async function resize(event: MouseEvent, value: number) {
    const buttons = (event.currentTarget as HTMLElement).parentElement;
    const keyboard = event.detail === 0;
    await change(value, keyboard && value !== initial ? firstAdded : undefined);
    await tick();
    if (value === initial && buttons?.isConnected) {
      buttons.scrollIntoView({ block: "nearest" });
      if (keyboard) buttons.querySelector("button")?.focus({ preventScroll: true });
    }
  }
</script>

{#if more || limit > initial && (total === null || total > initial)}
  <div class="more-actions" role="group" aria-label="{label} list size">
    {#if more}
      <button onclick={e => resize(e, next)}>
        <LucideIcon name="chevron-down" size={14}/>{total === null ? "Show more" : `Show ${more} more`}
      </button>
    {/if}
    {#if limit > initial}
      <button onclick={e => resize(e, initial)}><LucideIcon name="chevron-up" size={14}/>Show less</button>
    {/if}
    {#if more}
      <button onclick={e => resize(e, Infinity)}>{total === null ? "Show all" : `Show all ${total}`}</button>
    {/if}
  </div>
{/if}

<style>
  .more-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    margin: 2px 6px 3px;
    overflow-anchor: none;
  }
  button {
    display: flex;
    align-items: center;
    gap: 4px;
    height: 26px;
    padding: 0 5px;
    border-radius: var(--radius-m);
    font-size: var(--text-small);
    color: var(--text2);
  }
  button:hover { color: var(--text); background: var(--side-sel); }
</style>
