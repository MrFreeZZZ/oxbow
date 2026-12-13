<script lang="ts">
  import { tick, untrack } from "svelte";
  import { clock, duration, consoleEntryKey as keyOf } from "./console";
  import { anchoredTop, scrollAnchor, rowEntry, logRows, visibleRows, hitAt, status, type Layout, type Shown, type Result } from "./consoleView";
  import { menuIcons } from "./Menu.svelte";
  import ConsoleMatch from "./ConsoleMatch.svelte";

  let { entries, layout, narrow, all, nameOf, selected, current, following, pause, pick, context,
    pattern, matches, at, empty }: {
    entries: Shown[]; layout: Layout; narrow: boolean; all: boolean; nameOf: (path: string | null) => string;
    selected: Set<string>; current?: Shown; following: boolean; pause: () => void;
    pick: (entry: Shown, event: MouseEvent | KeyboardEvent) => void; context: (event: MouseEvent, entry: Shown) => void;
    pattern: RegExp | null; matches: Map<string, Result>; at: number; empty: string;
  } = $props();

  let viewport = $state<HTMLDivElement>();
  let height = $state(0);
  let top = $state(0);
  let folded = $state.raw(new Set<string>());
  let expanded = $state.raw(new Set<string>());
  let now = $state(Date.now());
  const compact = $derived(narrow || layout.compact);
  const model = $derived(logRows(entries, layout, compact, folded, expanded, matches, !!pattern));
  const active = $derived(current && keyOf(current));
  const displayKey = $derived(active && (model.collapsed.get(active) ?? active));
  const rendered = $derived(visibleRows(model.rows, top, height));
  const running = $derived(rendered.some(row => row.kind === "entry" && row.entry.running));

  $effect(() => {
    if (!running) return;
    now = Date.now();
    const timer = setInterval(() => now = Date.now(), 200);
    return () => clearInterval(timer);
  });

  function scroll(y: number) {
    if (viewport) viewport.scrollTop = top = Math.max(0, Math.min(model.height - height, y));
  }
  function ensure(key?: string) {
    const row = model.rows.find(item => item.key === key);
    if (!row) return;
    const heading = model.rows[row.dayIndex]?.height ?? 0;
    if (row.top < top + heading) scroll(row.top - heading);
    else if (row.top + row.height > top + height) scroll(row.top + row.height - height);
  }

  $effect(() => {
    if (following && viewport) scroll(model.height - height);
  });

  // User scrolling pauses Follow. Reposition only when the chosen operation
  // changes or a layout change moves it, never on a background arrival.
  $effect(() => {
    const id = displayKey;
    void compact;
    void layout.days;
    void layout.repeated;
    void pattern;
    void height;
    untrack(() => { if (id && !following) ensure(id); });
  });

  export function focus() { viewport?.focus({ preventScroll: true }); }
  export function reveal(entry: Shown) {
    folded = new Set();
    const key = keyOf(entry);
    const last = model.collapsed.get(key);
    if (last) {
      const row = model.rows.find(item => item.key === last);
      if (row?.kind === "entry" && row.group) expanded = new Set([...expanded, row.group]);
    }
    void tick().then(() => ensure(key));
  }
  export function reset() {
    folded = new Set();
    expanded = new Set();
  }
  export function restore(y: number) { scroll(y); }
  export function position() { return top; }

  // Retention can remove rows above the viewport without changing scrollHeight.
  let retaining = false;
  export function keepPosition() {
    if (retaining || !height || !top) return;
    const anchor = scrollAnchor(model.rows, top);
    if (!anchor) return;
    retaining = true;
    void tick().then(() => {
      retaining = false;
      if (following) return;
      const y = anchoredTop(model.rows, anchor);
      if (y !== undefined) scroll(y);
    });
  }

  function toggle(key: string, day: boolean) {
    pause();
    const next = new Set(day ? folded : expanded);
    if (!next.delete(key)) next.add(key);
    if (day) folded = next;
    else expanded = next;
  }

  export function move(event: KeyboardEvent) {
    const step = event.key === "ArrowDown" ? 1 : -1;
    const rows = model.rows;
    const index = rows.findIndex(row => row.key === displayKey);
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const row = rows[index];
      if (row?.kind === "entry" && row.group && expanded.has(row.group) === (event.key === "ArrowLeft")) {
        toggle(row.group, false);
      } else return;
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      let i = index < 0 ? (step > 0 ? -1 : rows.length) : index;
      for (i += step; rows[i]; i += step) {
        const row = rows[i];
        if (row.kind === "entry") {
          pick(row.entry, event);
          break;
        }
      }
    } else return;
    event.preventDefault();
    focus();
  }

  function onScroll() {
    if (!viewport) return;
    const movedUp = viewport.scrollTop < top - 1;
    top = viewport.scrollTop;
    // WebKit can clamp scrollTop before the resize observer reports a taller viewport.
    if (following && movedUp && top + viewport.clientHeight < viewport.scrollHeight - 2) pause();
  }
</script>

<div class="log" class:compact bind:this={viewport} bind:clientHeight={height} onscroll={onScroll}
  role="listbox" aria-label="Console entries" aria-multiselectable="true" tabindex="0"
  aria-activedescendant={rendered.some(r => r.key === displayKey) ? "entry-" + displayKey : undefined}>
  {#if !entries.length}<div class="empty" role="status">{empty}</div>{/if}
  <div class="stack" style:height={model.height + "px"}>
    {#each rendered as row (row.key)}
      <div class="row" class:heading={row.kind === "day"} style:top={row.top + "px"} style:height={row.height + "px"}>
        {#if row.kind === "day"}
          <button class="day" aria-expanded={!!pattern || !folded.has(row.key)} disabled={!!pattern} onclick={() => toggle(row.key, true)}>
            {row.label}
            <svg class="icon" viewBox="0 0 16 16"><path d={!pattern && folded.has(row.key) ? "M6 4l4 4-4 4" : "M4 6l4 4 4-4"} /></svg>
            <span>{row.count.toLocaleString("en-US")} {row.count === 1 ? "entry" : "entries"}</span>
          </button>
        {:else}
          {@const entry = rowEntry(row, model.collapsed, current)}
          {@const state = status(entry)}
          {@const result = matches.get(row.key)}
          {@const hit = hitAt(result, at)}
          {@const preview = hit ?? result?.fields[0]}
          {@const group = row.group}
          <button class="entry" id={"entry-" + row.key} class:picked={selected.has(row.key) || row.key === displayKey}
            data-entry-id={entry.id} data-entry-time={entry.time} title={entry.title + " · " + nameOf(entry.repo)}
            role="option" aria-selected={selected.has(row.key) || row.key === displayKey} tabindex="-1"
            onclick={event => { pick(entry, event); focus(); }} oncontextmenu={event => context(event, entry)}>
            <span class="summary">
              {#if compact && layout.timestamps}<span class="time">{clock(entry.time)}</span>{/if}
              {#if entry.running}<span class="spinner" aria-label="Running"></span>
              {:else}
                <svg class="icon" class:warning={entry.failed} viewBox="0 0 16 16" aria-label={state || "Done"}>
                  <path d={entry.stopped ? menuIcons.bad : entry.failed ? "M8 2.2 14.2 13H1.8zM8 6.4v3M8 11.2v.1" : menuIcons.good} />
                </svg>
              {/if}
              <span class="title">{entry.title}</span>
              {#if state && !entry.running}<span class="badge" class:warning={entry.failed}>{state}</span>{/if}
              {#if row.repeats > 1}<span>× {row.repeats}</span>{/if}
              {#if compact && all}<span class="repository">{nameOf(entry.repo)}</span>{/if}
              {#if layout.duration}<span class="elapsed">{duration(entry.running ? Math.max(entry.millis, now - entry.time) : entry.millis)}</span>{/if}
            </span>
            {#if !compact}
              <span class="meta">{nameOf(entry.repo)}{layout.timestamps ? " · " + clock(entry.time) : ""}</span>
            {/if}
            {#if preview && pattern}
              <span class="preview"><ConsoleMatch text={preview.text} {pattern} active={hit?.occurrence ?? -1} /></span>
            {/if}
          </button>
          {#if group && row.repeats > 1}
            <button class="repeat" aria-label="Group of {row.repeats} repeated operations" aria-expanded={expanded.has(group)} onclick={() => toggle(group, false)}>
              <svg class="icon" viewBox="0 0 16 16"><path d={expanded.has(group) ? "M4 6l4 4 4-4" : "M6 4l4 4-4 4"} /></svg>
            </button>
          {/if}
        {/if}
      </div>
    {/each}
  </div>
</div>

<style>
  .log { overflow: auto; height: 100%; background: var(--side); }
  .log:focus-visible { outline-offset: -2px; }
  .stack { position: relative; }
  .row { position: absolute; inset-inline: 5px; border-bottom: 0.5px solid var(--sep); }
  .heading { z-index: 1; background: var(--theme-sidebar, var(--side-base)); }
  .day, .entry { width: 100%; height: 100%; text-align: left; padding: 0 12px; }
  .day, .summary { display: flex; align-items: center; gap: 8px; }
  .day { font-weight: 600; font-size: var(--text-body); }
  .day span, .elapsed { margin-left: auto; font-size: var(--text-small); color: var(--text2); font-weight: 400; }
  .day svg { opacity: 0; }
  .day:not(:disabled):hover svg, .day:focus-visible svg, .day[aria-expanded="false"] svg { opacity: 1; }
  .entry { display: flex; flex-direction: column; justify-content: center; gap: 4px; white-space: nowrap; border-radius: var(--radius-m); }
  .entry:hover { background: var(--row-hover); }
  .entry.picked { background: color-mix(in srgb, var(--accent) 23%, var(--side)); box-shadow: inset 0 0 0 1px var(--accent); }
  .summary { width: 100%; font-variant-numeric: tabular-nums; }
  .title, .meta, .preview, .repository { min-width: 0; text-overflow: ellipsis; overflow: hidden; }
  .title { font-weight: 550; }
  .entry.picked .title { color: var(--term-git); }
  .summary .icon { color: var(--text2); flex-shrink: 0; }
  .meta, .preview { margin-left: 24px; max-width: calc(100% - 24px); }
  .meta, .repository, .time { font-size: var(--text-small); color: var(--text2); }
  .preview, .time { font: var(--text-small) var(--term-font); }
  .badge { background: var(--field); padding: 1px 5px; font-size: var(--text-caption); border-radius: var(--radius-xs); }
  .warning { color: var(--orange) !important; }
  .badge.warning { background: var(--orange-soft); }
  .repeat { position: absolute; right: 4px; top: 0; height: 100%; width: 26px; }
  .entry:has(+ .repeat) { padding-right: 32px; }
  .compact .day, .compact .summary { font-size: var(--text-small); }
  .compact .entry { gap: 2px; }
  .spinner { width: 15px; height: 15px; flex-shrink: 0; border-radius: 50%; border: 2px solid var(--term-border); border-top-color: var(--accent); animation: spin 0.8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
