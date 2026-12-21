<script lang="ts">
  import type { Snippet } from "svelte";
  import Spinner from "./Spinner.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import { useRepoScope } from "./repoScope";
  import { withKeys } from "./keys";
  import { combo } from "./shortcuts";

  const scope = useRepoScope();
  let {
    label, placeholder, title, value = $bindable(), active, busy = false, count, at,
    step, clear, onInput, onBlur, onOpen, onLeave, children,
  }: {
    label: string;
    placeholder: string;
    title: string;
    value: string;
    active: boolean;
    busy?: boolean;
    count: number;
    at: number;
    step: (by: 1 | -1) => void;
    clear: () => void;
    onInput: () => void;
    onBlur?: () => void;
    onOpen?: () => void;
    onLeave?: () => void;
    children: Snippet<[(focus?: boolean) => void]>;
  } = $props();

  let input = $state<HTMLInputElement>();
  let menu = $state(false);
  let field = $state<HTMLDivElement>();
  let popup = $state<HTMLDivElement>();
  let menuCenter = $state<number>();
  let menuRoom = $state<number>();

  $effect(() => {
    if (!menu || !field || !popup) return;
    const anchor = field;
    const panel = popup;
    function position() {
      const box = anchor.getBoundingClientRect();
      const half = panel.getBoundingClientRect().width / 2;
      const center = Math.max(8 + half, Math.min(box.left + box.width / 2, window.innerWidth - 8 - half));
      menuCenter = center - box.left;
      menuRoom = Math.max(0, window.innerHeight - box.bottom - 6 - 8);
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(anchor);
    observer.observe(panel);
    const header = anchor.closest("header");
    if (header) observer.observe(header);
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
    };
  });

  export function focus() {
    input?.focus();
    input?.select();
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === "Enter") {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (menu) menu = false;
      else if (value) clear();
      else if (onLeave) onLeave();
      else input?.blur();
    } else if (event.key === "ArrowDown" && (event.metaKey || event.ctrlKey || event.altKey)) {
      event.preventDefault();
      step(1);
    } else if (event.key === "ArrowUp" && (event.metaKey || event.ctrlKey || event.altKey)) {
      event.preventDefault();
      step(-1);
    }
  }

  function openMenu() {
    input?.focus();
    menu = !menu;
    if (menu) onOpen?.();
  }

  function close(focus = true) {
    menu = false;
    if (focus) input?.focus();
  }
</script>

<svelte:window
  onkeydown={(event) => {
    if (!scope.isActive()) return;
    if (menu && event.key === "Escape") {
      event.preventDefault();
      menu = false;
      input?.focus();
    }
  }}
/>

<div class={["field", { "has-query": value.length > 0, "search-menu-open": menu }]} bind:this={field}>
  <div class={["control search-control", { "search-menu-open": menu }]}>
    <LucideIcon name="search" size={13} />
    <!-- Keep the field focused: macOS WebKit does not focus a button on a mouse click. -->
    <button class="token" onmousedown={(event) => { if (event.button === 0) event.preventDefault(); }} onclick={openMenu} aria-haspopup="menu" aria-expanded={menu} aria-label="Search in {label}">
      {label}
      <LucideIcon name="chevron-down" size={11} color="var(--text2)" />
    </button>
    <input
      bind:this={input}
      bind:value={value}
      onkeydown={onKey}
      oninput={onInput}
      onblur={onBlur}
      {placeholder}
      spellcheck="false"
      autocomplete="off"
      aria-label={placeholder}
      data-tooltip={withKeys(title, combo("find"))}
    />
    {#if active}
      <span class="place" aria-live="polite">
        {#if busy}
          <Spinner label="Searching" />
        {:else if count}
          {at >= 0 ? `${at + 1} of ${count}` : `${count}`}
        {:else}
          None
        {/if}
      </span>
      <button class="arrow" onclick={() => step(-1)} disabled={!count} aria-label="Previous match" data-tooltip={withKeys("Previous Match", "Shift+Enter")}>
        <LucideIcon name="chevron-up" size={16} />
      </button>
      <button class="arrow" onclick={() => step(1)} disabled={!count} aria-label="Next match" data-tooltip={withKeys("Next Match", "Enter")}>
        <LucideIcon name="chevron-down" size={16} />
      </button>
      <button class="clear" onclick={() => clear()} aria-label="Clear search"><LucideIcon name="x" size={14} /></button>
    {/if}
  </div>

  {#if menu}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="catcher" onclick={() => (menu = false)}></div>
    <div class="pop" bind:this={popup} style:left={menuCenter === undefined ? "50%" : `${menuCenter}px`} style:max-height={menuRoom === undefined ? undefined : `${menuRoom}px`} role="menu" aria-label="Search in">
      {@render children(close)}
    </div>
  {/if}
</div>

<style>
  .field {
    --search-focus-shadow: inset 0 0 0 0.5px var(--glass-border), var(--glass-shadow);
    position: relative;
    width: 300px;
    flex-shrink: 1;
    min-width: 200px;
  }
  /* Keep the input and its controls above the menu dismissal layer. */
  .control {
    position: relative;
    z-index: 20;
    width: 100%;
  }
  .token {
    display: none;
    align-items: center;
    gap: 2px;
    height: 22px;
    padding: 0 5px 0 8px;
    border-radius: var(--radius-pill);
    background: var(--side-sel);
    color: var(--text);
    font-size: var(--text-small);
    font-weight: 600;
    flex-shrink: 0;
  }
  .field:focus-within .token,
  .field.has-query .token,
  .field.search-menu-open .token {
    display: flex;
  }
  .place {
    font-size: var(--text-caption);
    color: var(--text2);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
    padding: 0 2px;
  }
  .arrow {
    width: 22px;
    height: 22px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-pill);
    flex-shrink: 0;
  }
  .arrow:disabled {
    opacity: 0.35;
  }
  .arrow:not(:disabled):hover {
    background: var(--side-sel);
  }
  .catcher {
    position: fixed;
    inset: 0;
    z-index: 19;
  }
  .pop {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    top: calc(100% + 6px);
    z-index: 20;
    width: min(380px, calc(100vw - 16px));
    overflow-y: auto;
    padding: 6px;
    border-radius: var(--radius-xl);
    background: var(--sheet);
    -webkit-backdrop-filter: blur(30px) saturate(1.8);
    backdrop-filter: blur(30px) saturate(1.8);
    border: 0.5px solid var(--glass-border);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
    color: var(--text);
  }
</style>
