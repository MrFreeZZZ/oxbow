<script lang="ts" module>
  export type MenuEntry =
    /** `keys`: its shortcut, grey on the right, e.g. "⌘O". `detail`: a grey second line, e.g. a folder's path;
     *  orange with `warn`. `off`: listed greyed and does nothing, its detail saying why.
     *  `hidden`: reserves the item's index until it can be shown.
     *  `remove`: a × on hover (or Delete on the focused item) that takes the item off a list and keeps the menu open. */
    | {
        kind: "item";
        label: string;
        icon?: string;
        checked?: boolean;
        danger?: boolean;
        keys?: string;
        detail?: string;
        warn?: boolean;
        off?: boolean;
        hidden?: boolean;
        run: () => void;
        preview?: () => void;
        remove?: { label: string; run: () => void };
      }
    /** Opens a submenu to the side, e.g. Reset ▸ Soft / Mixed / Hard. */
    | ({ kind: "sub"; id?: string; label: string; icon?: string } &
        ({ entries: SubEntry[]; menu?: never } | { menu: () => MenuEntry[]; entries?: never }))
    | { kind: "swatches"; label: string; choices: Swatch[]; keepOpen?: boolean }
    | { kind: "field"; label: string; value: string; change: (value: string) => void }
    | { kind: "header"; label: string; keys?: string }
    | { kind: "note"; label: string }
    | { kind: "details"; label: string; path: string; color: number; branches: string; remotes: { label: string; lines: string[] }[] }
    | { kind: "sep" };

  type Swatch = { label: string; checked: boolean; run: () => void } & ({ color: string } | { icon: string });

  /** An item of a submenu, with an optional second line and a grey hint on the right. */
  export type SubEntry = { id?: string; label: string; detail?: string; hint?: string; danger?: boolean; off?: boolean; run: () => void };

  /** Icon paths of menu items, from the Branches design. */
  export const menuIcons = {
    checkout: "M2.5 8h8M7.5 4.5 11 8l-3.5 3.5M13.5 3v10",
    fix: "M8 1.8a6.2 6.2 0 1 0 0 12.4a6.2 6.2 0 1 0 0-12.4M8 5.4a2.6 2.6 0 1 0 0 5.2a2.6 2.6 0 1 0 0-5.2M3.6 3.6l2.6 2.6M12.4 3.6 9.8 6.2M3.6 12.4l2.6-2.6M12.4 12.4 9.8 9.8",
    branch: "M3 3.5a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M3 12.5a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M10 5.5a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M4.5 5v6M11.5 7c0 3-7 2-7 4",
    edit: "M10.5 2.5l3 3L6 13H3v-3z",
    pull: "M3 3.5a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M3 12.5a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M10 12.5a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M4.5 5v6M11.5 11V6.5a2 2 0 0 0-2-2H7M8.5 3 7 4.5 8.5 6",
    drop: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9",
    copy: "M5.5 5.5h7v8h-7zM3.5 10.5v-8h7",
    push: "M8 12V3M4.5 6.5 8 3l3.5 3.5M3 14h10",
    merge: "M4.5 2v12M4.5 4.5c0 3.5 7 2.5 7 6v3.5M2.5 12 4.5 14l2-2",
    rebase: "M4.5 14V7M4.5 7c0-3 7-1 7-5M11.5 2v12M9.5 4 11.5 2l2 2",
    split: "M8 1.5v4M8 5.5 4 9.5v5M8 5.5l4 4v5",
    patch: "M4 1.5h5.5l3 3v10h-8.5zM9.5 1.5v3h3M8.3 6.2v5.2M6.2 9.4l2.1 2.1 2.1-2.1",
    cherry: "M3 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0M9 11a2 2 0 1 0 4 0a2 2 0 1 0-4 0M5 10c.5-4 3-6.5 6-8M11 9c-.5-2.5-.5-5 0-7",
    undo: "M3 6.5h7a3.5 3.5 0 0 1 0 7H6M5.5 4 3 6.5 5.5 9",
    revert: "M12.5 8a4.5 4.5 0 1 1-1.3-3.2M11.5 2v3h-3",
    reset: "M3.5 8a4.5 4.5 0 1 0 1.3-3.2M4.5 2v3h3",
    stash: "M2.5 3.5h11v3h-11zM3.5 6.5v6h9v-6M6.5 9h3",
    tag: "M2.5 2.5h5l6 6-5 5-6-6zM5.5 4.7a.8.8 0 1 0 0 1.6a.8.8 0 1 0 0-1.6",
    compare: "M2.5 5.5h9M9 3l2.5 2.5L9 8M13.5 10.5h-9M7 8l-2.5 2.5L7 13",
    fetch: "M8 3v9M4.5 8.5 8 12l3.5-3.5M3 14h10",
    pop: "M2.5 8.5v4.5h11V8.5M8 10.5V2.5M5.5 5 8 2.5 10.5 5",
    stage: "M2.5 2.5h11v11h-11zM5.5 8l2 2 3-3.5",
    unstage: "M2.5 2.5h11v11h-11zM5.5 8h5",
    ignore: "M3 3l10 10M5.2 5.2C3.8 6 2.8 7 2 8c1.5 2.5 3.7 4 6 4 1 0 2-.3 2.8-.8M7 4.1c.3 0 .7-.1 1-.1 2.3 0 4.5 1.5 6 4-.4.7-.9 1.3-1.4 1.8",
    open: "M9 2.5h4.5V7M13.5 2.5 8 8M11.5 9.5v4h-9v-9h4",
    reveal: "M2 4h4.5l1.5 1.5H14V13H2z",
    terminal: "M2.5 3.5h11v9h-11zM5 7l2 1.5L5 10M8.5 10.5h2.5",
    history: "M8 2.5a5.5 5.5 0 1 1-5.5 5.5M8 5v3l2 1.5M2.5 3v2.5H5",
    lfs: "M3 4a5 1.8 0 1 0 10 0a5 1.8 0 1 0-10 0M3 4v8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4M3 8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8",
    bisect: "M7 2.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0-9M10.3 10.3 14 14M7 4.5v4.5M5 7h4",
    good: "M3 8.5 6.5 12 13 4.5",
    bad: "M4 4l8 8M12 4l-8 8",
    skip: "M2.5 8h8M7.5 4.5 11 8l-3.5 3.5M13.5 3v10",
    up: "M8 13V3M4.5 6.5 8 3l3.5 3.5",
    down: "M8 3v10M4.5 9.5 8 13l3.5-3.5",
    folder: "M2.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z",
    home: "M2.5 7.5 8 3l5.5 4.5M4 6.5v6.5h8V6.5",
    changelist: "M3 3.5h10v9.5l-5-2.6L3 13z",
    commit: "M2 8h3.5M10.5 8H14M5.5 8a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0",
  };
</script>

<script lang="ts">
  import Menu from "./Menu.svelte";
  import { anchoredMenuPosition, nextMenuIndex } from "./menuNavigation";
  import { useRepoScope } from "./repoScope";
  import { lane, tint } from "./format";

  // A context menu at the pointer, in the glass style of the design.

  const scope = useRepoScope();
  const menuButton = 'button:is([role="menuitem"], [role="menuitemradio"]:not(.swatch))';
  const focusable = `${menuButton}, .swatches, input`;
  const navigationItems = new WeakMap<HTMLElement, HTMLElement[]>();

  let { x = 0, y = 0, label, entries, onClose, belowAnchor = false, anchor, anchored = false, alignRight = false, onBack, box = $bindable() }: {
    x?: number; y?: number; label: string; entries: MenuEntry[]; onClose: () => void; belowAnchor?: boolean; alignRight?: boolean;
    anchor?: HTMLElement; anchored?: boolean; onBack?: () => void; box?: HTMLDivElement;
  } = $props();

  let left = $state(0);
  let top = $state(0);
  /** The open submenu: its entry, and the item it hangs off. */
  let sub = $state<{ key: number | string; item: HTMLElement } | null>(null);
  const subEntry = $derived(sub && entries.find((entry, i) => entry.kind === "sub" && (entry.id ?? i) === sub?.key));
  let subBox = $state<HTMLDivElement>();
  let subLeft = $state(0);
  /** Moved through with the keyboard: the focused item shows its ×, not only the hovered one. */
  let keyed = $state(false);
  let committedField: string | undefined;
  let subTop = $state(0);

  // Open at the pointer or beside a live anchor, kept inside the window.
  $effect(() => {
    if (!box || onBack) return;
    const element = box;
    let menuWidth: number;
    const position = () => {
      const { width, height } = element.getBoundingClientRect();
      menuWidth = width;
      let menuLeft: number;
      let menuTop: number;
      if (anchor) {
        const contentHeight = element.scrollHeight + element.offsetHeight - element.clientHeight;
        const placement = anchoredMenuPosition(anchor.getBoundingClientRect(), { width, height: contentHeight },
          { width: window.innerWidth, height: window.innerHeight });
        element.style.maxHeight = `${placement.maxHeight}px`;
        menuLeft = placement.left;
        menuTop = placement.top;
      } else {
        const targetX = alignRight ? x - width : x;
        menuLeft = Math.max(8, Math.min(targetX, window.innerWidth - width - 8));
        menuTop = Math.max(8, Math.min(y, window.innerHeight - height - 8));
      }
      element.style.left = `${menuLeft}px`;
      element.style.top = `${menuTop}px`;
      left = menuLeft;
      top = menuTop;
    };
    position();
    // Applying max-height changes the observed height without changing placement.
    const observer = new ResizeObserver(([entry]) => {
      if (!anchor || entry.borderBoxSize?.[0]?.inlineSize !== menuWidth) position();
    });
    observer.observe(element, { box: "border-box" });
    window.addEventListener("resize", position);
    const input = box.querySelector("input");
    if (input) input.select();
    else (box.querySelector<HTMLButtonElement>(`${menuButton}[aria-checked=true]`) ?? box.querySelector<HTMLButtonElement>(menuButton))?.focus();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
    };
  });

  $effect(() => {
    if (!box) return;
    const menu = box;
    const plainSubmenu = subEntry?.kind === "sub" && subEntry.entries ? subBox : undefined;
    const observer = new MutationObserver(() => {
      navigationItems.delete(menu);
      if (plainSubmenu) navigationItems.delete(plainSubmenu);
    });
    observer.observe(menu, { childList: true, subtree: true });
    if (plainSubmenu) observer.observe(plainSubmenu, { childList: true, subtree: true });
    return () => observer.disconnect();
  });

  // Beside the menu, on the right unless there is no room there.
  $effect(() => {
    if (!sub || !subBox || !box) return;
    const menu = box;
    const item = sub.item;
    const popup = subBox;
    const menuLeft = onBack ? x : left;
    const menuTop = onBack ? y : top;
    const position = () => {
      const menuRect = menu.getBoundingClientRect();
      const { width, height } = popup.getBoundingClientRect();
      const right = menuLeft + menuRect.width - 4;
      const maxLeft = window.innerWidth - width - 8;
      subLeft = right <= maxLeft ? right : Math.max(8, menuLeft + 4 - width);
      const itemTop = menuTop + item.getBoundingClientRect().top - menuRect.top;
      subTop = Math.max(8, Math.min(itemTop - 5, window.innerHeight - height - 8));
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(menu);
    observer.observe(popup);
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
    };
  });

  function openSub(index: number, item: HTMLElement, focus = false) {
    const entry = entries[index];
    if (entry?.kind !== "sub") return;
    if (sub?.item !== item) sub = { key: entry.id ?? index, item };
    if (focus) requestAnimationFrame(() => {
      if (sub?.item === item) subBox?.querySelector<HTMLButtonElement>(menuButton)?.focus();
    });
  }

  function closeSub() {
    sub?.item.focus();
    sub = null;
  }

  function choose(run: () => void) {
    onClose();
    run();
  }

  function commitField(input: HTMLInputElement, entry: Extract<MenuEntry, { kind: "field" }>) {
    if (entry.value === input.value || committedField === input.value) return;
    committedField = input.value;
    entry.change(input.value);
  }

  /** Take an item off its list; focus moves to the item that takes its place. */
  function remove(index: number, run: () => void) {
    const items = [...(box?.querySelectorAll<HTMLButtonElement>(menuButton) ?? [])];
    const at = items.findIndex((b) => b.dataset.index === String(index));
    run();
    requestAnimationFrame(() => {
      const now = [...(box?.querySelectorAll<HTMLButtonElement>(menuButton) ?? [])];
      now[Math.min(at, now.length - 1)]?.focus();
    });
  }

  function onKey(event: KeyboardEvent) {
    if (!scope.isActive() || event.defaultPrevented) return;
    if (event.key === "Escape") {
      if (!onBack) {
        event.preventDefault();
        onClose();
      }
      return;
    }
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const targetMenu = subEntry?.kind === "sub" && subEntry.entries && subBox?.contains(focused) ? subBox : box;
    if (!targetMenu?.contains(focused)) return;
    if (anchored && event.key === "Tab") {
      onClose();
      return;
    }
    if (anchored && event.key === "Enter" && focused instanceof HTMLButtonElement) {
      event.preventDefault();
      focused.click();
      return;
    }
    if (focused instanceof HTMLInputElement && box?.contains(focused)) {
      if (event.key === "Enter") {
        const field = entries.find(entry => entry.kind === "field");
        if (field) commitField(focused, field);
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    }
    const removable = focused?.dataset.index ? entries[Number(focused.dataset.index)] : undefined;
    const swatches = focused?.closest<HTMLElement>(".swatches");
    if ((event.key === "Delete" || event.key === "Backspace") && removable?.kind === "item" && removable.remove) {
      event.preventDefault();
      keyed = true;
      remove(Number(focused!.dataset.index), removable.remove.run);
    } else if (swatches && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const choices = [...swatches.querySelectorAll("button")];
      const step = event.key === "ArrowRight" ? 1 : -1;
      choices[(choices.indexOf(focused as HTMLButtonElement) + choices.length + step) % choices.length]?.focus();
    } else if (event.key === "ArrowRight" && document.activeElement instanceof HTMLElement && document.activeElement.dataset.sub) {
      event.preventDefault();
      openSub(Number(document.activeElement.dataset.sub), document.activeElement, true);
    } else if (event.key === "ArrowLeft" && (targetMenu === subBox || onBack)) {
      event.preventDefault();
      if (targetMenu === subBox) closeSub();
      else onBack?.();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp" || (anchored && (event.key === "Home" || event.key === "End"))) {
      event.preventDefault();
      keyed = true;
      let items = navigationItems.get(targetMenu);
      if (!items) {
        items = Array.from(targetMenu.querySelectorAll<HTMLElement>(focusable));
        navigationItems.set(targetMenu, items);
      }
      const at = focused ? items.indexOf(swatches ?? focused) : -1;
      const item = items[nextMenuIndex(event.key, at, items.length)];
      const checkedSwatch = item?.classList.contains("swatches") && item.querySelector<HTMLButtonElement>('button[aria-checked="true"]');
      (checkedSwatch || item)?.focus();
    }
  }
</script>

<svelte:window onkeydown={onKey} onblur={onBack ? undefined : onClose} />

{#if !onBack}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    class="catcher"
    onclick={onClose}
    oncontextmenu={(e) => {
      e.preventDefault();
      onClose();
    }}
  ></div>
{/if}
<div class="menu" class:keyed class:submenu={onBack} class:anchored role="menu" aria-label={label} bind:this={box}
  style:left={onBack ? `${x}px` : undefined} style:top={onBack ? `${y}px` : undefined}
  style:max-height={belowAnchor ? `calc(100vh - ${y + 8}px)` : undefined} onscroll={() => (sub = null)}>
  {#each entries as entry, i (entry.kind === "sub" ? entry.id ?? i : i)}
    {#if entry.kind === "header"}
      <div class="header"><span>{entry.label}</span>{#if entry.keys}<span class="keys">{entry.keys}</span>{/if}</div>
    {:else if entry.kind === "sep"}
      <div class="sep"></div>
    {:else if entry.kind === "note"}
      <div class="note">{entry.label}</div>
    {:else if entry.kind === "field"}
      <input class="menu-field" type="text" aria-label={entry.label} placeholder={entry.label}
        value={entry.value} maxlength={64} onchange={event => commitField(event.currentTarget, entry)} />
    {:else if entry.kind === "swatches"}
      <div class="swatches" role="group" aria-label={entry.label}>
        {#each entry.choices as choice}
          <button type="button" role="menuitemradio" aria-checked={choice.checked} aria-label={choice.label}
            title={choice.label} tabindex={choice.checked ? 0 : -1} class="swatch" class:clear={"icon" in choice}
            style:--swatch={"color" in choice ? choice.color : undefined}
            onmouseenter={() => (sub = null)} onclick={() => entry.keepOpen ? choice.run() : choose(choice.run)}>
            {#if "icon" in choice}
              <svg class="icon" viewBox="0 0 16 16" aria-hidden="true">
                <path class="clear-tag" d={choice.icon} />
                <path class="slash-gap" d="M2 2l12 12" />
                <path d="M2 2l12 12" />
              </svg>
            {:else if choice.checked}
              <svg class="icon swatch-check" viewBox="0 0 16 16" aria-hidden="true">
                <path d={menuIcons.good} /><path d={menuIcons.good} />
              </svg>
            {/if}
          </button>
        {/each}
      </div>
    {:else if entry.kind === "details"}
      <div class="details" style:background={tint(entry.color)} style:box-shadow={`inset 0 0 0 1px color-mix(in srgb, ${lane(entry.color)} 40%, transparent)`}>
        <div class="details-identity"><strong>{entry.label}</strong><span>{entry.path}</span></div>
        <div class="details-group"><span class="details-label">Branches</span><span class="details-value">{entry.branches}</span></div>
        {#each entry.remotes as remote}
          <div class="details-group remote"><span class="details-label">{remote.label}</span>{#each remote.lines as line}<span class="details-value">{line}</span>{/each}</div>
        {/each}
      </div>
    {:else if entry.kind === "sub"}
      <button
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={sub?.key === (entry.id ?? i)}
        class:open={sub?.key === (entry.id ?? i)}
        data-sub={i}
        onmouseenter={(e) => openSub(i, e.currentTarget)}
        onclick={(e) => openSub(i, e.currentTarget, true)}
      >
        {#if entry.icon}<svg class="icon" viewBox="0 0 16 16"><path d={entry.icon} /></svg>{/if}
        <span>{entry.label}</span>
        <svg class="icon chevron" viewBox="0 0 16 16"><path d="M6 3.5 10.5 8 6 12.5" /></svg>
      </button>
    {:else if !entry.hidden}
      {@const run = entry.run}
      {@const drop = entry.remove}
      <div class="row" class:removable={drop}>
        <button
          role={entry.checked === undefined ? "menuitem" : "menuitemradio"}
          aria-checked={entry.checked}
          tabindex={anchored ? -1 : undefined}
          data-index={i}
          class:danger={entry.danger}
          class:two={entry.detail}
          class:off={entry.off}
          aria-disabled={entry.off}
          onmouseenter={() => {
            sub = null;
            if (!entry.off) entry.preview?.();
          }}
          onfocus={() => !entry.off && entry.preview?.()}
          onclick={() => !entry.off && choose(run)}
        >
          {#if entry.icon}<svg class="icon" viewBox="0 0 16 16"><path d={entry.icon} /></svg>{/if}
          {#if entry.detail}
            <span class="lines">
              <span>{entry.label}</span>
              <span class="detail" class:warn={entry.warn} title={entry.detail}>{entry.detail}</span>
            </span>
          {:else}
            <span>{entry.label}</span>
          {/if}
          {#if entry.keys}<span class="keys">{entry.keys}</span>{/if}
          {#if entry.checked}
            <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d={menuIcons.good} /></svg>
          {/if}
        </button>
        {#if drop}
          <button class="x" tabindex="-1" aria-label={drop.label} title={drop.label} onclick={() => remove(i, drop.run)}>
            <svg viewBox="0 0 16 16"><path d="M5 5l6 6M11 5l-6 6" /></svg>
          </button>
        {/if}
      </div>
    {/if}
  {/each}
</div>
{#if sub && subEntry?.kind === "sub"}
  {#if subEntry.menu}
    {#key sub.key}
      <Menu x={subLeft} y={subTop} label={subEntry.label} entries={subEntry.menu()} {onClose} onBack={closeSub} bind:box={subBox} />
    {/key}
  {:else}
    <div class="menu submenu plain" role="menu" aria-label={subEntry.label} bind:this={subBox} style:left="{subLeft}px" style:top="{subTop}px">
      {#each subEntry.entries as entry (entry.id ?? entry.label)}
        <button role="menuitem" class:danger={entry.danger} class:two={entry.detail} class:off={entry.off} aria-disabled={entry.off} onclick={() => !entry.off && choose(entry.run)}>
          {#if entry.detail}
            <span class="lines">
              <span>{entry.label}</span>
              <span class="detail">{entry.detail}</span>
            </span>
          {:else}
            <span>{entry.label}</span>
          {/if}
          {#if entry.hint}<span class="hint">{entry.hint}</span>{/if}
        </button>
      {/each}
    </div>
  {/if}
{/if}

<style>
  .menu-field {
    width: calc(100% - 12px);
    margin: 5px 6px;
    padding: 5px 8px;
    border: 1px solid var(--field-border);
    border-radius: var(--radius-m);
    background: var(--field-bg);
    color: var(--field-ink);
    font: inherit;
  }
  .catcher {
    position: fixed;
    inset: 0;
    z-index: 30;
  }
  .menu {
    --menu-text2: var(--theme-menu-text2, var(--text2));
    position: fixed;
    z-index: 31;
    width: max-content;
    min-width: 230px;
    max-width: 380px;
    max-height: calc(100vh - 16px);
    overflow-y: auto;
    padding: 5px;
    border-radius: var(--radius-xl);
    background: var(--menu-bg);
    -webkit-backdrop-filter: var(--menu-backdrop);
    backdrop-filter: var(--menu-backdrop);
    border: 0.5px solid var(--menu-border);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
  }
  .menu > * {
    flex-shrink: 0;
  }
  .menu.anchored {
    min-width: min(230px, calc(100vw - 16px));
    max-width: min(380px, calc(100vw - 16px));
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    height: 24px;
    padding: 0 10px;
    font-size: var(--text-caption);
    font-weight: 600;
    line-height: 24px;
    color: var(--menu-text2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .header > span:first-child {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .header .keys {
    flex-shrink: 0;
    font-weight: 400;
  }
  .sep {
    height: 1px;
    margin: 5px 10px;
    background: var(--sep);
  }
  .swatches {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-1) var(--space-2);
  }
  .swatch {
    position: relative;
    display: grid;
    place-items: center;
    width: 21px;
    height: 21px;
    padding: 0;
    border-radius: var(--radius-pill);
    background: var(--swatch);
    box-shadow: inset 0 0 0 1px var(--sep);
  }
  .swatch:hover, .swatch:focus-visible {
    background: var(--swatch);
    outline: 1px solid var(--icon);
    outline-offset: 1px;
  }
  .swatch:focus-visible { outline-color: var(--accent); outline-width: 2px; }
  .swatch.clear {
    width: 24px;
    height: 24px;
    margin-right: var(--space-2);
    border-radius: var(--radius-m);
    box-shadow: none;
  }
  .swatch.clear::after {
    content: "";
    position: absolute;
    inset: 2px calc(-1 * var(--space-2)) 2px auto;
    width: 1px;
    background: var(--sep);
    pointer-events: none;
  }
  .swatch.clear:hover, .swatch.clear[aria-checked="true"] { background: var(--hover-wash); }
  .swatch.clear[aria-checked="true"] { box-shadow: inset 0 0 0 1px var(--icon); }
  .clear .icon { width: 18px; height: 18px; }
  .clear-tag { transform: translateX(16px) scaleX(-1); }
  .slash-gap { stroke: var(--menu-bg); stroke-width: 4px; }
  .swatch-check path:first-child { stroke: black; stroke-width: 4px; }
  .swatch-check path:last-child { stroke: white; stroke-width: 2px; }
  .note {
    padding: 1px 10px 4px 34px;
    font-size: var(--text-caption);
    line-height: 1.35;
    color: var(--menu-text2);
  }
  .details {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    margin: var(--space-1);
    padding: var(--space-3);
    border-radius: var(--radius-m);
    color: var(--menu-text2);
    font-size: var(--text-caption);
    line-height: 1.35;
    text-align: left;
    overflow-wrap: anywhere;
  }
  .details-identity, .details-group {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .details strong {
    color: var(--text);
    font-size: var(--text-body);
    font-weight: 600;
  }
  .details-label {
    font-weight: 600;
  }
  .details-value {
    color: var(--text);
  }
  .details-group.remote {
    padding-top: var(--space-3);
    border-top: 1px solid var(--sep);
  }
  button {
    display: flex;
    align-items: center;
    gap: 9px;
    height: 26px;
    padding: 0 10px;
    border-radius: var(--radius-m);
    color: var(--menu-fg);
    text-align: left;
    outline: none;
  }
  button .icon {
    width: 15px;
    height: 15px;
    color: var(--icon);
  }
  button span {
    flex-grow: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  button:hover,
  button:focus-visible,
  button.open,
  .row:hover > button:is([role="menuitem"], [role="menuitemradio"]) {
    background: var(--menu-selection);
    color: var(--theme-menu-selection-fg, var(--menu-fg));
  }
  button.two {
    height: 38px;
  }
  .lines {
    display: flex;
    flex-direction: column;
    line-height: 1.25;
  }
  .lines .detail {
    font-size: var(--text-caption);
    color: var(--menu-text2);
  }
  .lines .detail.warn {
    color: var(--orange);
  }
  button.off > .icon,
  button.off .lines > span:first-child,
  button.off > span:not(.lines) {
    opacity: 0.45;
  }
  button .chevron {
    width: 12px;
    height: 12px;
    flex-shrink: 0;
    color: var(--menu-text2);
  }
  .submenu {
    min-width: 0;
    max-width: min(380px, calc(100vw - 16px));
  }
  .plain button {
    gap: 28px;
  }
  .plain button.two {
    height: auto;
    min-height: 38px;
    padding-block: var(--space-1);
  }
  .plain .detail {
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .keys {
    flex-grow: 0;
    margin-left: 18px;
    font-size: var(--text-small);
    color: var(--menu-text2);
  }
  .plain .hint {
    flex-grow: 0;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--text-small);
    color: var(--menu-text2);
  }
  /* A long hint, such as a path, gives way; the label stays whole. */
  .plain button > span:first-child:not(.lines) {
    flex-shrink: 0;
  }
  .row {
    position: relative;
    display: flex;
    flex-direction: column;
  }
  /* Room for the × so a long path never runs under it. */
  .row.removable > button[role="menuitem"] {
    padding-right: 34px;
  }
  .x {
    position: absolute;
    top: 50%;
    right: 8px;
    width: 20px;
    height: 20px;
    padding: 0;
    justify-content: center;
    border-radius: var(--radius-pill);
    transform: translateY(-50%);
    color: var(--menu-text2);
    opacity: 0;
    transition: opacity 0.12s;
  }
  .x svg {
    width: 12px;
    height: 12px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
  }
  .row:hover .x,
  .menu.keyed .row:focus-within .x {
    opacity: 1;
  }
  .x:hover {
    background: color-mix(in srgb, var(--text) 10%, transparent);
    color: var(--text);
  }
  button.danger,
  button.danger .icon {
    color: var(--red);
  }
</style>
