<script lang="ts" module>
  import type { LucideName } from "./LucideIcon.svelte";

  export type MenuEntry =
    /** `keys`: its shortcut, grey on the right, e.g. "⌘O". `detail`: a grey second line, e.g. a folder's path;
     *  orange with `warn`. `off`: listed greyed and does nothing, its detail saying why.
     *  `hidden`: reserves the item's index until it can be shown.
     *  `remove`: a × on hover (or Delete on the focused item) that takes the item off a list and keeps the menu open. */
    | {
        kind: "item";
        label: string;
        icon?: LucideName;
        iconTone?: "orange" | "accent";
        accentKeys?: boolean;
        checked?: boolean;
        filePath?: string;
        keepOpen?: boolean;
        isolate?: () => void;
        danger?: boolean;
        keys?: string;
        detail?: string;
        tooltip?: string;
        warn?: boolean;
        off?: boolean;
        hidden?: boolean;
        run: () => void;
        preview?: () => void;
        remove?: { label: string; run: () => void };
      }
    /** Opens a submenu to the side, e.g. Reset ▸ Soft / Mixed / Hard. */
    | ({ kind: "sub"; id?: string; label: string; icon?: LucideName } &
        ({ entries: SubEntry[]; menu?: never } | { menu: () => MenuEntry[]; entries?: never }))
    | { kind: "swatches"; label: string; choices: Swatch[]; keepOpen?: boolean }
    | { kind: "field"; label: string; value: string; change: (value: string) => void }
    | { kind: "header"; label: string; keys?: string }
    | { kind: "note"; label: string }
    | { kind: "details"; label: string; path: string; color: number; branches: string; remotes: { label: string; lines: string[] }[] }
    | { kind: "sep" };

  type Swatch = { label: string; checked: boolean; run: () => void } & ({ color: string } | { clear: true });

  /** An item of a submenu, with an optional second line and a grey hint on the right. */
  export type SubEntry = { id?: string; icon?: LucideName; separatorBefore?: boolean; label: string; detail?: string; hint?: string; danger?: boolean; off?: boolean; run: () => void };

  export const menuIcons = {
    checkout: "arrow-right-to-line",
    fix: "life-buoy",
    edit: "pencil",
    pullRequest: "git-pull-request",
    drop: "trash-2",
    copy: "copy",
    push: "arrow-up",
    merge: "git-merge",
    rebase: "git-graph",
    split: "split",
    patch: "file-down",
    cherry: "cherry",
    undo: "undo-2",
    revert: "rotate-ccw",
    reset: "history",
    stash: "archive",
    tag: "tag",
    compare: "git-compare-arrows",
    fetch: "refresh-cw",
    applyStash: "archive-restore",
    pop: "arrow-up-from-line",
    stage: "square-check",
    unstage: "square-minus",
    ignore: "eye-off",
    open: "external-link",
    reveal: "folder-open",
    terminal: "square-terminal",
    history: "history",
    lfs: "database",
    bisect: "search-code",
    good: "check",
    bad: "x",
    skip: "arrow-right-to-line",
    up: "arrow-up",
    down: "arrow-down",
    folder: "folder",
    home: "house",
    changelist: "list-checks",
    commit: "git-commit-horizontal",
    newBranch: "git-branch-plus",
    worktree: "folder-git-2",
    download: "download",
    localHistory: "file-clock",
  } as const satisfies Record<string, LucideName>;
</script>

<script lang="ts">
  import { tooltip } from "./tooltip";
  import HistoryIcon from "./HistoryIcon.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import Menu from "./Menu.svelte";
  import { anchoredMenuPosition, nextMenuIndex } from "./menuNavigation";
  import { useRepoScope } from "./repoScope";
  import { lane, tint } from "./format";

  // A context menu at the pointer, in the glass style of the design.

  const scope = useRepoScope();
  const menuButton = 'button:is([role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]:not(.swatch))';
  const focusable = `${menuButton}, .swatches, input`;
  const navigationItems = new WeakMap<HTMLElement, HTMLElement[]>();

  let { x = 0, y = 0, label, entries, onClose, belowAnchor = false, anchor, anchored = false, alignRight = false, preferLeft = false, onBack, box = $bindable() }: {
    x?: number; y?: number; label: string; entries: MenuEntry[]; onClose: () => void; belowAnchor?: boolean; alignRight?: boolean;
    preferLeft?: boolean;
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
    else {
      const first = box.querySelector<HTMLButtonElement>(`${menuButton}[aria-checked=true]`)
        ?? box.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')
        ?? box.querySelector<HTMLButtonElement>(menuButton);
      first?.focus();
    }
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
      const besideLeft = menuLeft + 4 - width;
      subLeft = right <= maxLeft && !(preferLeft && besideLeft >= 8) ? right : Math.max(8, besideLeft);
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
    if (anchored && (event.key === "Tab" || event.code === "Tab")) {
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
      const checkedSwatch = item?.classList.contains("swatches") &&
        (item.querySelector<HTMLButtonElement>('button[aria-checked="true"]') ?? item.querySelector("button"));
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
<div class="menu" class:keyed class:submenu={onBack} class:anchored={anchored && !onBack} role="menu" aria-label={label} bind:this={box}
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
            title={choice.label} tabindex={choice.checked ? 0 : -1} class="swatch" class:clear={"clear" in choice}
            style:--swatch={"color" in choice ? choice.color : undefined}
            onmouseenter={() => (sub = null)} onclick={() => entry.keepOpen ? choice.run() : choose(choice.run)}>
            {#if "clear" in choice}
              <LucideIcon name="tag" size={18} />
              <LucideIcon name="slash" size={18} color="var(--menu-bg)" />
              <LucideIcon name="slash" size={18} />
            {:else if choice.checked}
              <LucideIcon name="check" size={17} color="black" />
              <LucideIcon name="check" size={17} color="white" />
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
        {#if entry.icon}<span class="icon"><LucideIcon name={entry.icon} size={15} /></span>{/if}
        <span>{entry.label}</span>
        <LucideIcon name="chevron-right" size={12} color="var(--menu-text2)" />
      </button>
    {:else if !entry.hidden}
      {@const run = entry.run}
      {@const drop = entry.remove}
      <div class="row" class:removable={drop}>
        <button
          use:tooltip={entry.tooltip}
          role={entry.checked === undefined ? "menuitem" : entry.keepOpen ? "menuitemcheckbox" : "menuitemradio"}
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
          onkeydown={event => {
            if (!entry.keepOpen || (event.key !== "Enter" && event.key !== " ")) return;
            event.preventDefault();
            event.stopPropagation();
            if (!entry.off && !event.repeat) (event.altKey && entry.isolate ? entry.isolate : run)();
          }}
          onclick={event => {
            if (entry.off) return;
            if (entry.keepOpen) (event.altKey && entry.isolate ? entry.isolate : run)();
            else choose(run);
          }}
        >
          {#if entry.filePath}<HistoryIcon path={entry.filePath} />
          {:else if entry.icon}<span class="icon"><LucideIcon name={entry.icon} size={15} color={entry.iconTone ? "var(--" + entry.iconTone + ")" : undefined} /></span>{/if}
          {#if entry.detail}
            <span class="lines">
              <span>{entry.label}</span>
              <span class="detail" class:warn={entry.warn} title={entry.tooltip ? undefined : entry.detail}>{entry.detail}</span>
            </span>
          {:else}
            <span>{entry.label}</span>
          {/if}
          {#if entry.keys}<span class="keys" class:accent={entry.accentKeys}>{entry.keys}</span>{/if}
          {#if entry.checked}
            <span class="icon"><LucideIcon name="check" size={15} color={entry.iconTone ? "var(--" + entry.iconTone + ")" : undefined} /></span>
          {/if}
        </button>
        {#if drop}
          <button class="x" tabindex="-1" aria-label={drop.label} title={drop.label} onclick={() => remove(i, drop.run)}>
            <LucideIcon name="x" size={12} />
          </button>
        {/if}
      </div>
    {/if}
  {/each}
</div>
{#if sub && subEntry?.kind === "sub"}
  {#if subEntry.menu}
    {#key sub.key}
      <Menu x={subLeft} y={subTop} label={subEntry.label} entries={subEntry.menu()} {anchored} {preferLeft} {onClose} onBack={closeSub} bind:box={subBox} />
    {/key}
  {:else}
    <div class="menu submenu plain" role="menu" aria-label={subEntry.label} bind:this={subBox} style:left="{subLeft}px" style:top="{subTop}px">
      {#each subEntry.entries as entry (entry.id ?? entry.label)}
        {#if entry.separatorBefore}<div class="sep"></div>{/if}
        <button role="menuitem" class:danger={entry.danger} class:two={entry.detail} class:off={entry.off} aria-disabled={entry.off} onclick={() => !entry.off && choose(entry.run)}>
          {#if entry.icon}<span class="icon"><LucideIcon name={entry.icon} size={15} /></span>{/if}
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
    color: var(--icon);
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
  .swatch :global(svg) { grid-area: 1 / 1; }
  .swatch.clear :global(svg:nth-child(2)) { stroke-width: 4.8; }
  .swatch:not(.clear) :global(svg:first-child) { stroke-width: 5.5; }
  .swatch:not(.clear) :global(svg:last-child) { stroke-width: 2.7; }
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
  button span.icon {
    display: flex;
    flex: none;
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
  .row:hover > button:is([role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]) {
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
  .submenu {
    min-width: 0;
    max-width: min(380px, calc(100vw - 16px));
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
  .keys.accent { color: var(--accent); }
  .plain .hint {
    margin-left: 19px;
    flex-grow: 0;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--text-small);
    color: var(--menu-text2);
  }
  /* A long hint, such as a path, gives way; the label stays whole. */
  .plain button > span:not(.lines, .hint) {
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
