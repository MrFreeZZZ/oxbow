<script lang="ts" generics="T">
  import LucideIcon from "./LucideIcon.svelte";
  import { tick, untrack, type Snippet } from "svelte";
  import {
    operationAnchor, operationLayout, operationScrollTop, visibleColumns, visibleOperations,
    type OperationAnchor, type OperationColumn, type OperationRow,
  } from "./operationLogView";

  let { rows, columns, compact, state: selection, label, name, cell, details, actions, onContext, tip, empty }: {
    rows: OperationRow<T>[];
    columns: OperationColumn[];
    compact: boolean;
    state: { selected: string | null; expanded: string | null; collapsed: string[]; anchor: OperationAnchor | null };
    label: string;
    name: (entry: T) => string;
    cell: Snippet<[T, string]>;
    details: Snippet<[T]>;
    actions?: Snippet<[T]>;
    onContext?: (entry: T, event: MouseEvent) => void;
    tip?: string;
    empty: string;
  } = $props();

  let viewport = $state<HTMLDivElement>();
  let height = $state(0);
  let width = $state(0);
  let top = $state(0);
  let detailsHeight = $state(0);
  const model = $derived(operationLayout(rows, selection.collapsed, compact, selection.expanded, detailsHeight, tip));
  const rendered = $derived(visibleOperations(model, top, height));
  const selected = $derived.by(() => {
    const index = selection.selected ? model.locations.get(selection.selected) : undefined;
    if (index !== undefined && model.rows[index].kind === "entry") return selection.selected;
    return model.rows.find(item => item.kind === "entry")?.key;
  });

  function remember() {
    if (!viewport || !height || !model.rows.length) return;
    top = Math.max(0, viewport.scrollTop);
    selection.anchor = top ? operationAnchor(model, top) : null;
  }

  let previous: typeof model | undefined;
  // Restore after the stack changes size, including a measurement of the open panel.
  $effect(() => {
    const element = viewport;
    const layout = model;
    const old = previous;
    previous = layout;
    if (!element || !height || !layout.rows.length) return;
    untrack(() => {
      element.scrollTop = operationScrollTop(old, layout, top, height, selection.anchor);
      remember();
    });
  });

  export function latest() {
    const first = rows[0];
    if (!first) return;
    selection.selected = first.key;
    selection.expanded = null;
    selection.collapsed = selection.collapsed.filter(key => key !== first.group?.key);
    selection.anchor = null;
    if (viewport) viewport.scrollTop = top = 0;
    void tick().then(() => focusRow(first.key));
  }

  export async function focusRow(key = selected) {
    if (!viewport || !key) return;
    const index = model.locations.get(key);
    if (index === undefined) return;
    const item = model.rows[index];
    const bottom = item.top + model.rowHeight;
    if (item.top < top) viewport.scrollTop = item.top;
    else if (bottom > top + height) viewport.scrollTop = bottom - height;
    remember();
    await tick();
    viewport?.querySelector<HTMLButtonElement>(`.toggle[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  }

  export function closeDetails() {
    const key = model.panel?.key;
    if (!key) return false;
    selection.expanded = null;
    selection.selected = key;
    void tick().then(() => focusRow(key));
    return true;
  }

  function rowKey(event: KeyboardEvent, key: string) {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const direction = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    if (direction) {
      event.preventDefault();
      const index = model.locations.get(key);
      if (index === undefined) return;
      for (let i = index + direction; model.rows[i]; i += direction) {
        const next = model.rows[i];
        if (next.kind !== "entry") continue;
        selection.selected = next.key;
        void focusRow(next.key);
        break;
      }
    } else if (event.key === "ArrowRight" || event.key === "ArrowLeft" || event.key === " ") {
      event.preventDefault();
      if (event.key === " " ? !event.repeat : (event.key === "ArrowRight") !== (selection.expanded === key)) toggle(key);
    }
  }

  function fold(key: string) {
    const folded = new Set(selection.collapsed);
    if (!folded.delete(key)) folded.add(key);
    selection.collapsed = [...folded];
  }

  function toggle(key: string) {
    selection.selected = key;
    selection.expanded = selection.expanded === key ? null : key;
  }

  const shown = $derived(visibleColumns(columns, width));
  let drag = $state<{ key: string; x: number; initial: number; size: number }>();
  const size = (column: OperationColumn) => drag?.key === column.key ? drag.size : column.width;
  const grid = $derived("40px " + shown.map(c => size(c) ? size(c) + "px" : "minmax(0, 1fr)").join(" "));
  const main = $derived(shown.findIndex(column => !column.width));
  function clamp(column: OperationColumn, value: number) {
    const other = shown.reduce((sum, c) => sum + (c === column ? 0 : c.width ?? 140), 40);
    return Math.max(56, Math.min(480, width - other, Math.round(value)));
  }
</script>

<div class="table" style:--columns={grid} style:--height={model.rowHeight + "px"}>
  <div class="columns" style:width={width + "px"}>
    <span></span>
    {#each shown as column, index (column.key)}
      <div class="column">
        <span>{column.label}</span>
        {#if column.resize && column.width}
          {const direction = $derived(index < main ? 1 : -1)}
          <button class={["grip", { left: direction === -1 }]} aria-label="Resize {column.label}"
            data-tooltip="Resize {column.label} with the left and right arrow keys"
            onpointerdown={event => {
              if (event.button !== 0 || !event.isPrimary) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              drag = { key: column.key, x: event.clientX, initial: column.width!, size: column.width! };
            }}
            onpointermove={event => {
              if (drag?.key === column.key) drag.size = clamp(column, drag.initial + direction * (event.clientX - drag.x));
            }}
            onpointerup={() => {
              if (drag?.key === column.key && drag.size !== drag.initial) column.resize?.(drag.size);
              drag = undefined;
            }}
            onlostpointercapture={() => drag = undefined}
            onkeydown={event => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              column.resize?.(clamp(column, column.width! + direction * (event.key === "ArrowLeft" ? -8 : 8)));
            }}></button>
        {/if}
      </div>
    {/each}
  </div>
  <div class="viewport" bind:this={viewport} bind:clientHeight={height} onscroll={remember}>
    {#if !rows.length}<div class="empty" role="status">{empty}</div>{/if}
    <div role="list" aria-label={label} class="stack" bind:clientWidth={width} style:height={model.height + "px"}>
      {#each rendered as item (item.key)}
        <div class="item" role="listitem" style:top={item.top + "px"}>
          {#if item.kind === "group"}
            <button class="day" aria-expanded={!item.collapsed} onclick={() => fold(item.group.key)}>
              {@render chevron(!item.collapsed)}{item.group.label}
            </button>
          {:else}
            {const open = $derived(selection.expanded === item.key)}
            {const entry = $derived(item.row.entry)}
            <div class={["line", { selected: item.key === selected }]} role="presentation"
              oncontextmenu={event => onContext?.(entry, event)}>
              <button class="toggle" data-key={item.key} aria-expanded={open} aria-label="Details for {name(entry)}"
                onfocus={() => selection.selected = item.key} onkeydown={e => rowKey(e, item.key)}
                onclick={e => { e.currentTarget.focus({ preventScroll: true }); toggle(item.key); }}>
                {@render chevron(open)}
                {#each shown as column (column.key)}
                  <span class="cell">{@render cell(entry, column.key)}</span>
                {/each}
              </button>
              {#if actions && shown.at(-1)?.key === "actions"}
                <div class="actions" style:width={size(shown[shown.length - 1]) + "px"}>{@render actions(entry)}</div>
              {/if}
            </div>
            {#if open}
              <div class="details" bind:offsetHeight={detailsHeight}>{@render details(entry)}</div>
            {/if}
          {/if}
        </div>
      {/each}
    </div>
  </div>
</div>

{#snippet chevron(open: boolean)}
  <span class="chevron"><LucideIcon name={open ? "chevron-down" : "chevron-right"} size={14} /></span>
{/snippet}

<style>
  .table { flex: 1; min-height: 0; display: flex; flex-direction: column; }
  .columns, .toggle { display: grid; grid-template-columns: var(--columns); align-items: center; text-align: left; }
  .columns { flex: none; height: 30px; border-block: 1px solid var(--sep); color: var(--text2); font-size: var(--text-small); }
  .column { position: relative; display: flex; align-items: center; height: 100%; padding-inline: 5px; }
  .column span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .grip { position: absolute; z-index: 1; top: 0; bottom: 0; right: -4px; width: 9px; cursor: col-resize; touch-action: none; }
  .grip.left { right: auto; left: -4px; }
  .grip::after { content: ""; position: absolute; inset: 5px 4px; background: var(--sep); }
  .grip:is(:hover, :focus-visible, :active)::after { background: var(--accent); }
  .viewport { flex: 1; min-height: 0; overflow: auto; overflow-anchor: none; }
  .stack, .line { position: relative; }
  .item { position: absolute; inset-inline: 0; }
  .day, .toggle { width: 100%; height: var(--height); }
  .day { display: flex; align-items: center; height: 32px; background: var(--field); font-weight: 600; }
  .chevron { display: grid; place-items: center; flex: none; width: 40px; }
  .line { margin-inline: 5px; border-radius: var(--radius-m); box-shadow: inset 0 -0.5px var(--sep); }
  .line:hover, .day:hover { background: var(--row-hover); }
  .line.selected { background: color-mix(in srgb, var(--accent) 15%, transparent); box-shadow: inset 0 0 0 1px var(--accent); }
  .toggle { width: calc(100% + 10px); margin-inline: -5px; border-radius: var(--radius-m); }
  .day:focus-visible { outline-offset: -3px; }
  .line:has(> .toggle:is(:focus-visible, :global(.key-focus))) { box-shadow: inset 0 0 0 2px var(--focus-color); }
  .toggle:is(:focus-visible, :global(.key-focus)) { outline: none; }
  .cell { display: flex; align-items: center; gap: var(--space-2); overflow: hidden; padding-inline: 5px; white-space: nowrap; }
  .actions { position: absolute; top: 0; bottom: 0; right: -5px; display: grid; place-items: center; }
  .empty { padding: var(--space-4); text-align: center; color: var(--text2); }
</style>
