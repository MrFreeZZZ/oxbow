<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  // One row of the Settings window: its label and sub line, the gear with its menu, and its
  // control (segments, popup, switch, a value with Edit, a button or a command's keys).

  import { highlightTerms } from "./settingsSearch";
  import { mac } from "./keys";
  import Menu from "./Menu.svelte";
  import { model } from "./settingsModel.svelte";
  import SettingGear from "./SettingGear.svelte";
  import ShortcutKeys from "./ShortcutKeys.svelte";
  import { popupArrowStep, stepPopup, text, withCurrent, type Row } from "./settingsRows";

  const canDetectOpenSelect = CSS.supports("selector(select:open)");

  let {
    row,
    terms = [],
    changed = false,
    menuOn,
    onMenu,
    navigationRevision = 0,
    editing = $bindable(),
  }: {
    row: Row;
    terms?: string[];
    changed?: boolean;
    /** Its gear menu is open. */
    menuOn: boolean;
    onMenu: (x: number, y: number, anchor?: HTMLButtonElement) => void;
    navigationRevision?: number;
    /** The text value being edited, in any row. */
    editing: { id: string; value: string } | null;
  } = $props();

  const off = $derived(row.off?.() || (model.loading && row.setting?.kind === "git" && row.setting.scope === "local"));
  const control = $derived(row.control);
  const badge = $derived(row.badge?.());
  let popup = $state.raw<{ anchor: HTMLButtonElement; revision: number } | null>(null);
  const popupOpen = $derived(!!popup && !off && popup.revision === navigationRevision);

  $effect(() => {
    if (popup && (!popupOpen || control?.type !== "menu")) popup = null;
  });

  function closePopup() {
    const anchor = popupOpen ? popup?.anchor : undefined;
    popup = null;
    if (document.hasFocus()) anchor?.focus({ preventScroll: true });
  }

  function saveEdit() {
    if (!editing || row.control?.type !== "edit") return;
    row.control.save(editing.value);
    editing = null;
  }
</script>

{#snippet highlighted(value: string, excerpt = false)}
  {#each highlightTerms(value, terms, excerpt) as part, i (i)}{#if i % 2}<mark>{part}</mark>{:else}{part}{/if}{/each}
{/snippet}

<div
  class={["row", { "has-file": !!row.file }]}
  role="group"
  aria-label={text(row.label)}
  oncontextmenu={(event) => {
    event.preventDefault();
    onMenu(event.clientX, event.clientY);
  }}
>
  {#if row.setting || row.more}
    <SettingGear
      label={text(row.label)}
      {changed}
      on={menuOn}
      open={(button) => {
        const box = button.getBoundingClientRect();
        onMenu(box.left, box.bottom + 4, button);
      }}
    />
  {/if}
  {#if row.file}
    {const file = $derived(row.file())}
    <span class={["file", { missing: file.missing }]} aria-hidden="true">
      <LucideIcon name={file.missing ? "plus" : "file-text"} size={14} />
    </span>
  {/if}
  {#if row.image?.()}<img class="avatar" src={row.image()} alt="" />{/if}
  {#if row.swatch}<span class="swatch" style:background={row.swatch} aria-hidden="true"></span>{/if}
  {#if row.swatches && control?.type === "button"}
    <span class="swatches tags">
      {#each row.swatches as item, i (i)}
        <span class="swatch" style:background={item.color} data-tooltip={item.label}></span>
      {/each}
    </span>
  {:else}
    <span class={["text", { unavailable: off }]}>
      <span class={["name", { mono: row.mono }]}>{@render highlighted(text(row.label))}</span>
      {#if text(row.sub)}
        <span class={["sub", row.subTone?.() ?? '', { excerpt: row.excerpt }]}>{@render highlighted(text(row.sub), row.excerpt)}</span>
      {/if}
    </span>
  {/if}
  {#if row.swatches && control?.type === "popup"}
    <span class="swatches palette" aria-hidden="true">
      {#each row.swatches as item (item.color)}
        <span class="swatch" style:background={item.color}></span>
      {/each}
    </span>
  {/if}
  {#if badge}<span class="chip">{badge}</span>{/if}
  {#if control?.type === "value"}
    <span class={["value", { off }]}>{text(control.text)}</span>
  {:else if control?.type === "seg"}
    <span class={["segmented", { off }]} role="radiogroup" aria-label={text(row.label)}>
      {#each control.options() as option (option.value)}
        <button role="radio" aria-checked={control.get() === option.value} disabled={off} onclick={() => control.set(option.value)}>{option.label}</button>
      {/each}
    </span>
  {:else if control?.type === "popup"}
    {const options = $derived(withCurrent(control.options(), control.get()))}
    <span class={["popup", { off }]}>
      <select
        aria-label={text(row.label)}
        disabled={off}
        value={String(control.get())}
        onkeydown={(event) => {
          if (!row.stepPopupWithArrows) return;
          const select = event.currentTarget;
          // Older macOS WebKit keeps the open menu's arrow events out of the page.
          // shortcut: Elsewhere without :open, use native keys until the WebView supports it.
          if (canDetectOpenSelect ? select.matches(":open") : !mac) return;
          const option = stepPopup(options, select.selectedIndex, event);
          if (option) control.set(option.value);
        }}
        onchange={(event) => {
          const option = options.find((o) => String(o.value) === event.currentTarget.value);
          if (option) control.set(option.value);
        }}
      >
        {#each options as option (option.value)}
          <option value={String(option.value)}>{option.label}</option>
        {/each}
      </select>
      <LucideIcon name="chevrons-up-down" size={12} color="var(--text2)" />
    </span>
  {:else if control?.type === "menu"}
    {const value = $derived(control.value())}
    <span class={["popup menu-popup", { off }]}>
      <button type="button" aria-label={`${text(row.label)}: ${value}`} aria-haspopup={control.dialog ? "dialog" : "menu"} aria-expanded={control.dialog ? undefined : popupOpen} disabled={off}
        onclick={(event) => {
          if (control.dialog) {
            // WebKit doesn't focus a button on click. Give the sheet a return target.
            event.currentTarget.focus({ preventScroll: true });
            control.dialog();
          } else popup = { anchor: event.currentTarget, revision: navigationRevision };
        }}
        onkeydown={(event) => {
          if (popupOpen) return;
          const step = popupArrowStep(event);
          if (step) control.step(step);
        }}><span>{value}</span></button>
      <LucideIcon name="chevrons-up-down" size={12} color="var(--text2)" />
    </span>
  {:else if control?.type === "switch"}
    <button class={["switch", { off }]} role="switch" aria-checked={control.get()} aria-label={text(row.label)} disabled={off} onclick={() => control.set(!control.get())}>
      <span></span>
    </button>
  {:else if control?.type === "edit"}
    {#if editing?.id === row.id}
      <!-- svelte-ignore a11y_autofocus -->
      <input
        class="field"
        bind:value={editing.value}
        placeholder={control.placeholder}
        spellcheck="false"
        autofocus
        onkeydown={(event) => {
          if (event.key === "Enter") saveEdit();
          else if (event.key === "Escape") editing = null;
        }}
      />
      <button class="button small" onclick={() => (editing = null)}>Cancel</button>
      <button class="button small primary" onclick={() => saveEdit()}>Save</button>
    {:else}
      <span class={["value", { off }]}>{control.shown?.() ?? control.get()}</span>
      <button class="button small" disabled={off} onclick={() => (editing = { id: row.id, value: control.get() })}>Edit</button>
    {/if}
  {:else if control?.type === "button"}
    <button class={["button small", { danger: control.danger }]} aria-label={control.ariaLabel} aria-expanded={row.swatches ? false : undefined} disabled={off} onclick={control.run}>{text(control.label)}</button>
  {:else if control?.type === "range"}
    <span class={["range", { off }]}>
      <input type="range" aria-label={text(row.label)} aria-valuetext={`${control.get()}${control.suffix ?? ""}`} min={control.min} max={control.max} step={control.step} value={control.get()} style:--range-fill="{100 * (control.get() - control.min) / (control.max - control.min)}%" disabled={off} oninput={(event) => control.set(Number(event.currentTarget.value))} onchange={() => control.commit?.()} onblur={() => control.commit?.()} />
      <span class="range-value">{control.get()}{control.suffix ?? ""}</span>
    </span>
  {:else if control?.type === "keys"}
    <ShortcutKeys id={control.id} />
  {/if}
</div>

{#if popupOpen && popup && control?.type === "menu" && control.entries}
  <Menu anchor={popup.anchor} anchored label={text(row.label)} entries={control.entries()} onClose={closePopup} />
{/if}

<style>
  .range {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: min(100%, 320px);
    min-width: 0;
  }

  .range input {
    -webkit-appearance: none;
    appearance: none;
    width: 100%;
    min-width: 0;
    height: 4px;
    border-radius: var(--radius-pill);
    background: linear-gradient(to right, var(--accent) var(--range-fill), var(--sep) var(--range-fill));
    cursor: pointer;
  }

  .range input::-webkit-slider-thumb {
    -webkit-appearance: none;
    width: 14px;
    height: 14px;
    border-radius: var(--radius-pill);
    background: var(--slider-thumb);
    border: 0.5px solid var(--panel-border);
    box-shadow: var(--ctrl-shadow);
  }

  .range-value {
    min-width: 4ch;
    text-align: right;
    font-variant-numeric: tabular-nums;
    font-size: var(--text-small);
    color: var(--text2);
  }

  .row {
    position: relative;
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 44px;
    padding: 7px 12px 7px 14px;
  }

  /* Rows are siblings in the panel, each its own component. */
  :global(.row) + .row {
    border-top: 0.5px solid var(--sep);
  }

  .row > :global(.setting-gear) {
    position: absolute;
    left: -27px;
    top: 50%;
    margin-top: -10px;
  }

  .row:hover > :global(.setting-gear) {
    opacity: 1;
  }

  .text {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
    line-height: 1.3;
  }

  mark { background: var(--found-bg); color: inherit; }

  .name {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .name.mono {
    font-family: var(--mono);
    font-size: var(--text-small);
  }

  .sub {
    overflow-wrap: anywhere;
    white-space: normal;
    font-size: var(--text-small);
    color: var(--text2);
  }

  .sub.excerpt {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
  }

  .text.unavailable .name {
    color: var(--text2);
  }

  .off {
    opacity: 0.4;
  }

  .avatar {
    width: 30px;
    height: 30px;
    border-radius: var(--radius-pill);
    flex-shrink: 0;
    background: var(--field);
  }

  .swatches {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }
  .swatches.tags {
    gap: var(--space-3);
    flex: 1;
    flex-wrap: wrap;
  }
  .palette .swatch { width: 10px; height: 10px; }

  .swatch {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
    border-radius: var(--radius-pill);
    box-shadow: inset 0 0 0 1px var(--sep);
  }

  .file {
    width: 26px;
    height: 26px;
    border-radius: 7px;
    background: var(--field);
    color: var(--icon);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }

  .file.missing {
    background: none;
    border: 1px dashed var(--glass-border);
    color: var(--text2);
  }

  .chip {
    flex-shrink: 0;
    height: 20px;
    line-height: 20px;
    padding: 0 9px;
    border-radius: var(--radius-pill);
    font-size: var(--text-caption);
    font-weight: 500;
    background: var(--field);
    color: var(--text2);
    white-space: nowrap;
  }

  .value {
    flex-shrink: 0;
    max-width: 50%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--text-small);
    color: var(--text2);
  }

  .field {
    flex: 0 1 260px;
    min-width: 120px;
    height: 26px;
    padding: 0 9px;
    border-radius: var(--radius-m);
    border: 0.5px solid var(--field-border);
    background: var(--field-focus-bg);
    color: var(--field-ink);
    font: inherit;
    font-size: var(--text-small);
    outline: 2px solid var(--focus-color);
    outline-offset: 0;
  }

  .button.small {
    min-width: 72px;
  }

  .segmented {
    gap: 2px;
  }

  .segmented button {
    min-width: 72px;
    height: 24px;
    padding: 0 12px;
    text-align: center;
    font-size: var(--text-small);
  }

  .popup {
    position: relative;
    flex-shrink: 0;
    display: flex;
    align-items: center;
  }

  .popup :is(select, button) {
    -webkit-appearance: none;
    appearance: none;
    height: 26px;
    padding: 0 26px 0 11px;
    border: 1px solid currentColor;
    border-radius: var(--radius-m);
    background: var(--field);
    color: var(--text);
    font: inherit;
    font-size: var(--text-small);
    outline: 0;
  }

  .popup :is(select, button):focus-visible {
    box-shadow: var(--focus-ring);
  }

  .menu-popup {
    max-width: 50%;
  }

  .menu-popup button {
    min-width: 0;
    max-width: 100%;
  }

  .menu-popup button span {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .popup button[aria-expanded="true"] {
    background: var(--hover-wash);
  }

  .popup > :global(svg) {
    position: absolute;
    right: 7px;
    pointer-events: none;
  }

  .switch {
    width: 36px;
    height: 20px;
    border-radius: var(--radius-pill);
    background: var(--switch-off);
    position: relative;
    flex-shrink: 0;
    transition: background 0.15s;
  }

  .switch span {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 16px;
    height: 16px;
    border-radius: var(--radius-pill);
    background: #ffffff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: left 0.15s;
  }

  .switch[aria-checked="true"] {
    background: var(--accent);
  }

  .switch[aria-checked="true"] span {
    left: 18px;
  }

  .sub.warn {
    color: var(--orange);
  }

  .sub.error {
    color: var(--danger);
  }

  @media (max-width: 780px) {
    .row {
      display: grid;
      grid-template-columns: 26px minmax(0, 1fr);
      gap: 6px 8px;
      padding: 10px 12px;
    }

    .row > .tags { grid-column: 1 / -1; grid-row: 1; }
    .row > .palette { grid-column: 2; grid-row: 2; flex-wrap: wrap; }
    .text {
      grid-column: 1 / -1;
      grid-row: 1;
    }

    .row.has-file .text {
      grid-column: 2;
    }

    .file,
    .avatar {
      grid-column: 1;
      grid-row: 1;
    }

    .name,
    .sub {
      white-space: normal;
      overflow: visible;
      overflow-wrap: anywhere;
    }

    .row > :global(.setting-gear) {
      position: static;
      grid-column: 1;
      grid-row: 2;
      margin: 0;
      opacity: 1;
    }

    .row > :not(:global(.setting-gear)):not(.file):not(.avatar):not(.text):not(.swatches) {
      grid-column: 2;
      justify-self: end;
      min-width: 0;
    }

    .value {
      max-width: 100%;
      white-space: normal;
      overflow-wrap: anywhere;
    }

    .menu-popup {
      max-width: 100%;
    }

    .segmented {
      flex-wrap: wrap;
      justify-content: flex-end;
    }

    .field {
      width: min(260px, 100%);
      min-width: 0;
    }
  }
</style>
