<script lang="ts">
  import { tick } from "svelte";
  import Icon from "./LucideIcon.svelte";
  import { markColor, markLabel, type ChangeMark } from "./conflictNavigation";

  let { marks, active, roles, jump, open = $bindable(false) }: {
    marks: ChangeMark[];
    active: number;
    roles: [string, string];
    jump: (mark: ChangeMark) => void;
    open?: boolean;
  } = $props();

  let root: HTMLDivElement;
  let trigger: HTMLButtonElement;
  let popup = $state<HTMLDivElement>();
  const entries = $derived(marks.filter((m) => m.k !== null));

  function focus(index: number) {
    const buttons = popup?.querySelectorAll("button");
    if (!buttons?.length) return;
    const button = buttons[(index + buttons.length) % buttons.length];
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: "nearest" });
  }

  async function toggle() {
    open = !open;
    await tick();
    if (popup) {
      const box = popup.getBoundingClientRect();
      popup.style.marginLeft = Math.max(0, 8 - box.left) + "px";
      popup.style.maxHeight = Math.max(40, window.innerHeight - box.top - 10) + "px";
      focus(Math.max(0, active));
    }
  }

  function close() {
    open = false;
    trigger.focus({ preventScroll: true });
  }

  function key(event: KeyboardEvent) {
    if (!open || !popup) return;
    const index = Array.from(popup.querySelectorAll("button")).indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") close();
    else if (event.key === "ArrowDown") focus(index + 1);
    else if (event.key === "ArrowUp") focus(index - 1);
    else if (event.key === "Home") focus(0);
    else if (event.key === "End") focus(-1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
</script>

<svelte:window onpointerdown={(e) => { if (open && !root.contains(e.target as Node)) open = false; }}
  onfocusin={(e) => { if (open && !root.contains(e.target as Node)) open = false; }} />

<div class="position" bind:this={root}>
  <button class="toolbar-control" bind:this={trigger} aria-expanded={open} aria-haspopup="menu" data-tooltip="Jump to Conflict" onclick={toggle}>
    <span aria-live="polite" style:min-width={2 * String(entries.length).length + 3.5 + "ch"}>
      <span class="which">Conflict&nbsp;</span>{active >= 0 && active < entries.length ? active + 1 : "–"} of {entries.length}
    </span>
    <Icon name="chevron-down" size={13} />
  </button>
  {#if open}
    <div class="jump" role="menu" aria-label="Conflicts" tabindex="-1" bind:this={popup} onkeydown={key}>
      <div class="heading"><strong>Conflicts</strong><small>{roles[0]} line</small></div>
      {#each entries as mark, i}
        <button role="menuitem" tabindex={i === Math.max(0, active) ? 0 : -1} aria-current={i === active}
          onclick={() => { close(); jump(mark); }}>
          <b>{i + 1}</b><span>{mark.line ? "Line " + mark.line : "–"}</span>
          <i style:background={markColor(mark)}></i>{markLabel(mark, roles)}
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  .position { position: relative; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .toolbar-control { gap: 4px; padding-inline: 6px; }
  .toolbar-control[aria-expanded="true"] { background: var(--field); }
  .jump {
    position: absolute;
    top: calc(100% + 5px);
    left: 50%;
    transform: translateX(-40%);
    min-width: 238px;
    width: max-content;
    background: var(--menu-bg);
    -webkit-backdrop-filter: var(--menu-backdrop);
    backdrop-filter: var(--menu-backdrop);
    color: var(--menu-fg);
    box-shadow: var(--shadow-pop);
    border: 1px solid var(--menu-border);
    border-radius: var(--radius-xl);
    padding: 6px;
    max-height: 65vh;
    overflow: auto;
    z-index: 1;
  }
  .heading { display: flex; justify-content: space-between; margin: 7px 10px 10px; }
  .jump button {
    display: grid;
    grid-template-columns: minmax(30px, 1fr) minmax(66px, 2fr) 14px minmax(85px, max-content);
    width: 100%;
    align-items: center;
    text-align: left;
    padding: 7px 10px;
    border-radius: var(--radius-m);
  }
  .jump button[aria-current="true"] { background: var(--field); }
  .jump button:hover, .jump button:focus { background: var(--side-sel); }
  .jump span, small { color: var(--menu-text2); }
  i { width: 7px; height: 7px; border-radius: 50%; }
  @container (max-width: 675px) { .which { display: none; } }
</style>
