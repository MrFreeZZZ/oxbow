<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { tick, untrack } from "svelte";
  import FileLineCounts from "./FileLineCounts.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import StashFiles from "./StashFiles.svelte";
  import { openMenuWithKey } from "./changesMenu";
  import { fileFocusDirection, fileFocusOrigin, focusFileRow, focusHistoryFileEdge } from "./diffFileNavigation";
  import { fileDeletionWidth, lane, plate, relativeTime, shortId, tint } from "./format";
  import { historyFileAt, historyFileTop, type HistoryFilesViewport } from "./historyFiles";
  import { listView } from "./listView.svelte";
  import { stashName } from "./stash";
  import { stashSummary } from "./stashList";
  import type { StashMenuTarget, StashRow, StashTarget } from "./stashView";
  import { keyFocus } from "./tabs";

  let { rows, onNearby, picked, expanded, target, words, here, visible = true, onToggle, onOpen, onFilter, onCheck, onMenu, onRetry }: {
    rows: StashRow[]; onNearby: (ids: string[]) => void; picked: string | null; expanded: ReadonlySet<string>; target: StashTarget | null;
    words: string[]; here: string; visible?: boolean;
    onToggle: (key: string, activate: boolean) => void;
    onOpen: (target: StashTarget, focusDiff: boolean) => void;
    onFilter: (key: string, query: StashRow["query"]) => void;
    onCheck: (key: string, paths: string[]) => void;
    onMenu: (event: MouseEvent, row: StashRow, target?: StashMenuTarget) => void;
    onRetry: (key: string) => void;
  } = $props();

  const listId = $props.id();
  let viewport = $state<HTMLDivElement>();
  let top = $state(0);
  let height = $state(0);
  let width = $state(0);
  let revision = $state(0);
  const views = new Map<string, HistoryFilesViewport>();
  const files: Record<string, StashFiles | undefined> = {};
  const indices = $derived(new Map(rows.map(({ key }, i) => [key, i])));
  const block = (key: string) => viewport?.querySelector<HTMLElement>(`[data-stash="${CSS.escape(key)}"]`);
  const card = (key: string) => block(key)?.querySelector<HTMLButtonElement>(".card");
  const navigationRoot = (key: string) => block(key)?.querySelector<HTMLElement>(".stash-files");

  export function navigationFiles(): HTMLElement | null {
    if (!visible || !target || !expanded.has(target.id)) return null;
    return navigationRoot(target.id) ?? null;
  }

  export async function reveal(key: string, path: string) {
    await tick();
    await files[key]?.reveal(path);
  }

  export function focusCard(key: string) {
    const button = card(key);
    if (!button) return;
    keyFocus(button, true);
    button.scrollIntoView({ block: "nearest" });
  }

  export function focusFirst() {
    if (rows[0]) focusCard(rows[0].key);
  }

  function viewFor(key: string): HistoryFilesViewport {
    const known = views.get(key);
    if (known) return known;
    const view: HistoryFilesViewport = {
      get node() { return viewport; },
      get top() { return top; },
      get height() { return height; },
      get layout() { return [revision, width, visible]; },
      scrollPadding: 0,
      scrollTo(value) {
        if (!viewport) return;
        viewport.scrollTop = value;
        syncScroll();
      },
      lists: new Map(),
      onBoundary(by) {
        const index = indices.get(key);
        const row = index === undefined ? undefined : rows[index + (by === 1 ? 1 : 0)];
        if (row) focusCard(row.key);
      },
    };
    views.set(key, view);
    return view;
  }

  // The card heights include their variable-sized file lists. Locate the card at a scroll offset
  // without measuring every stash when stepping through a large list.
  function at(offset: number) {
    const entries = viewport?.children;
    if (!entries?.length) return;
    let low = 0, high = entries.length;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if ((entries[mid] as HTMLElement).offsetTop <= offset) low = mid;
      else high = mid;
    }
    return entries[low] as HTMLElement;
  }

  let anchor: { id: string; key?: string; offset: number } | null = null;
  function syncScroll() {
    if (!viewport || !viewport.clientHeight) return;
    top = viewport.scrollTop;
    const entry = at(top);
    const id = entry?.dataset.stash;
    if (!entry || !id) return;
    const view = views.get(id);
    const hit = view && historyFileAt(view, top);
    anchor = { id, key: hit?.key, offset: top - (hit?.top ?? entry.offsetTop) };
  }

  function layout() {
    if (!viewport?.clientHeight) return;
    revision++;
    // A folder, a late metadata response or a list above the viewport can move this row.
    // Keep a pending user scroll, but restore the anchor if the browser simply
    // clamped scrollTop to the new end after a list above it collapsed.
    const expected = Math.min(top, viewport.scrollHeight - viewport.clientHeight);
    if (anchor && Math.abs(viewport.scrollTop - expected) < 1) {
      const entry = block(anchor.id);
      const view = views.get(anchor.id);
      const start = anchor.key && view ? historyFileTop(view, anchor.key) : undefined;
      if (entry) viewport.scrollTop = (start ?? entry.offsetTop) + anchor.offset;
    }
    syncScroll();
  }

  $effect(() => {
    const current = indices;
    for (const id of views.keys()) {
      if (!current.has(id) || !expanded.has(id)) views.delete(id);
    }
  });

  $effect.pre(() => {
    rows;
    expanded;
    visible;
    listView.tree;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !viewport?.contains(active)) return;
    const owner = active.closest<HTMLElement>("[data-stash]")?.dataset.stash;
    const file = active.dataset.fileFocus;
    void tick().then(() => {
      if (active.isConnected || document.activeElement !== document.body || !visible) return;
      const replacement = owner && file && block(owner)?.querySelector<HTMLElement>(`[data-file-focus="${CSS.escape(file)}"]`);
      if (replacement) return keyFocus(replacement, true);
      if (owner && card(owner)) focusCard(owner);
      else focusFirst();
    });
  });

  let frame = 0;
  let resized = false;
  function schedule(resize: boolean) {
    resized ||= resize;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (resized) layout();
      else syncScroll();
      resized = false;
    });
  }

  // A single observer covers late metadata and changes to any expanded list.
  const sizes = new ResizeObserver(() => schedule(true));
  const near = new Set<HTMLElement>();
  let intersection: IntersectionObserver | undefined;
  function publish() {
    onNearby([...near].map(node => node.dataset.sha!));
  }
  function observe(node: HTMLElement) {
    sizes.observe(node);
    intersection?.observe(node);
    return { destroy() {
      sizes.unobserve(node);
      intersection?.unobserve(node);
      if (near.delete(node)) publish();
    } };
  }
  $effect(() => {
    const root = viewport;
    if (!root || !visible) return;
    intersection = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        if (entry.isIntersecting && root.contains(node)) near.add(node);
        else near.delete(node);
      }
      publish();
    }, { root, rootMargin: "200px 0px" });
    for (const node of root.children) intersection.observe(node);
    return () => {
      intersection?.disconnect();
      intersection = undefined;
      near.clear();
      publish();
    };
  });
  $effect(() => () => {
    sizes.disconnect();
    cancelAnimationFrame(frame);
  });
  $effect(() => {
    rows;
    expanded;
    visible;
    height;
    width;
    schedule(true);
  });

  function edge(key: string, by: 1 | -1) {
    const root = navigationRoot(key);
    const view = views.get(key);
    const from = document.activeElement;
    return root && view && from instanceof HTMLElement && focusHistoryFileEdge(root, view, from, by);
  }

  function page(from: HTMLElement, by: 1 | -1) {
    if (!viewport) return;
    const origin = from.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop;
    const offset = Math.max(0, Math.min(viewport.scrollHeight - 1, origin + by * height));
    const key = at(offset)?.dataset.stash;
    if (!key) return;
    const root = navigationRoot(key);
    const view = views.get(key);
    if (root && view && offset >= root.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop) {
      const hit = historyFileAt(view, offset, true);
      if (hit) return focusFileRow(root, hit.key, from, hit.location);
    }
    focusCard(key);
  }

  function navigation(event: KeyboardEvent) {
    if (event.defaultPrevented || !rows.length) return;
    const from = fileFocusOrigin(event) ?? (event.target instanceof HTMLButtonElement && event.target.matches(".card") ? event.target : null);
    if (!from || event.altKey || event.shiftKey) return;
    if (event.metaKey || event.ctrlKey) {
      if (event.key === "ArrowUp") {
        event.preventDefault();
        focusFirst();
        if (!event.repeat) onOpen({ id: rows[0].key, path: null }, false);
      }
      return;
    }
    const last = rows[rows.length - 1].key;
    switch (event.key) {
      case "Home": focusFirst(); break;
      case "End": if (!edge(last, -1)) focusCard(last); break;
      case "PageUp": page(from, -1); break;
      case "PageDown": page(from, 1); break;
      default: return;
    }
    event.preventDefault();
  }

  function cardKey(event: KeyboardEvent, key: string, index: number, open: boolean) {
    if (openMenuWithKey(event)) return;
    if ((event.key === "Tab" || event.code === "Tab") && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const action = block(key)?.querySelector<HTMLButtonElement>(".open-changes");
      if (action) {
        event.preventDefault();
        keyFocus(action, true);
      }
      return;
    }
    const by = fileFocusDirection(event);
    if (by) {
      event.preventDefault();
      const neighbor = rows[index + by];
      if (by === 1 ? edge(key, 1) : neighbor && edge(neighbor.key, -1)) return;
      if (neighbor) focusCard(neighbor.key);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!["Enter", " ", "ArrowRight", "ArrowLeft"].includes(event.key)) return;
    event.preventDefault();
    if (event.repeat) return;
    if (event.key === "ArrowRight" && open) edge(key, 1);
    else if (event.key !== "ArrowLeft" || open) onToggle(key, event.key === "Enter");
  }

  function actionKey(event: KeyboardEvent, key: string) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.shiftKey && (event.key === "Tab" || event.code === "Tab")) {
      event.preventDefault();
      focusCard(key);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!event.repeat) onOpen({ id: key, path: null }, false);
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (handles paging from focused cards and file rows) -->
<div class="stash-list" role="tree" tabindex="-1" aria-label="Stashes, newest first" bind:this={viewport}
  bind:clientHeight={height} bind:clientWidth={width} onscroll={() => schedule(false)} onkeydown={navigation}>
  {#each rows as item, index (item.key)}
    {const s = $derived(item.stash)}
    {const key = $derived(item.key)}
    {const open = $derived(expanded.has(key))}
    {const metadata = $derived(item.files)}
    {const summary = $derived(stashSummary(metadata, words))}
    {const filesId = $derived(`${listId}-stash-files-${index}`)}
    {const branch = $derived(s.branch ? (item.gone ? `${s.branch} was deleted` : `Stashed on ${s.branch}`) : "Stashed on a detached HEAD")}
    {const time = $derived(relativeTime(s.time))}
    <div data-stash={key} class={{ "expanded-capsule": open, active: open && picked === key }}
      style:--cap-lane={lane(item.color)} style:--stash-selection={tint(item.color, "head")}
      data-sha={s.id} {@attach fromAction(observe)}>
      <div class={["card-wrap", { open, picked: picked === key }]}>
        <button class="card" role="treeitem" data-id={key} aria-expanded={open} aria-selected={picked === key} aria-controls={open ? filesId : undefined}
          aria-current={target?.id === key && target.path === null ? "true" : undefined}
          onclick={(event) => { event.currentTarget.focus({ preventScroll: true }); onToggle(key, true); }}
          onkeydown={(event) => cardKey(event, key, index, open)} oncontextmenu={(event) => onMenu(event, item)}>
          <span class="line name">
            <svg class={["triangle", { open }]} viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" stroke="none" d="M5.75 4.5v7L10.25 8Z" /></svg>
            <strong class="cut" data-tooltip={s.title}>{s.title}</strong>
            <span class="mono ref">{stashName(s)}</span>
          </span>
          <span class="line stats" data-tooltip={`${branch} · ${time}${s.untracked ? " · + untracked" : ""}`}>
            <span class={["pill cut", { gone: item.gone }]} style:color={plate(item.color)} style:background={tint(item.color, "label")} data-tooltip={branch}>{s.branch ?? shortId(s.base)}</span>
            <span class="cut">{time}</span>
            {#if item.files?.untracked.length || (!item.files && s.untracked)}<span class="tag cut">+ untracked</span>{/if}
            {#if summary}
              <span class="total" style:--file-deletion-width={fileDeletionWidth([], summary.del)}>
                {#if item.shown && item.shown.tracked.length + item.shown.untracked.length !== summary.count}
                  {item.shown.tracked.length + item.shown.untracked.length} of
                {/if}
                {summary.count} {summary.count === 1 ? "file" : "files"}
                <FileLineCounts add={summary.add} del={summary.del} />
              </span>
            {/if}
          </span>
          <span class="line names">
            {#if summary}
              <span class="cut" data-tooltip={summary.names.join(", ")}>{summary.names.join(", ")}</span>
              {#if summary.more}<span class="more">+{summary.more}</span>{/if}
            {:else}
              <span class="cut">{item.error ? "Couldn’t load files" : "Loading files…"}</span>
            {/if}
          </span>
        </button>
        <button class="open-changes bar-button" aria-label="Open Changes" data-tooltip="Open Changes"
          onkeydown={(event) => actionKey(event, key)}
          onclick={() => onOpen({ id: key, path: null }, false)}>
          <LucideIcon name="file-diff" size={15} />
        </button>
      </div>
      {#if open}
        <StashFiles {filesId} {item} {target} {visible} {here} view={viewFor(key)} bind:this={files[key]}
          {onOpen} {onFilter} {onCheck} {onMenu} {onRetry} {focusCard} />
      {/if}
    </div>
  {/each}
</div>

<style>
  .stash-list { flex: 1; min-height: 0; overflow: auto; overflow-anchor: none; position: relative; padding: 0 8px 20px; }
  [data-stash] { display: flow-root; }
  .card-wrap { position: relative; background: color-mix(in srgb, var(--text) 3%, transparent); border-radius: var(--radius-m); margin-bottom: 7px; }
  .expanded-capsule { margin-bottom: 12px; }
  .card-wrap:hover { background: var(--hover-wash); }
  .card-wrap.picked:not(.open) {
    background: var(--stash-selection);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cap-lane) 46%, transparent);
  }
  .card-wrap.picked:not(.open):hover { background: color-mix(in srgb, var(--cap-lane) 16%, transparent); }
  .card-wrap.open { margin-bottom: 0; border-radius: var(--fl-capsule-radius) var(--fl-capsule-radius) 0 0; background: transparent; }
  .card-wrap.open.picked { background: color-mix(in srgb, var(--cap-lane) var(--history-cap-head-wash), transparent); }
  .card-wrap.open:hover { background: var(--row-hover); }
  .card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px 10px 6px;
    width: 100%;
    text-align: left;
    border-radius: inherit;
    color: var(--text);
  }
  .card:is(:focus-visible, :global(.key-focus)) {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--cap-lane);
  }
  .line { display: flex; align-items: center; width: 100%; min-width: 0; white-space: nowrap; line-height: 16px; min-height: 16px; }
  .name { gap: 11px; }
  .name strong { font-size: var(--text-body); font-weight: 600; }
  .ref, .more, .total { margin-left: auto; flex: none; }
  .ref, .stats, .names { color: var(--text2); font-size: var(--text-small); }
  .stats, .names { gap: 6px; padding-left: 27px; }
  .cut { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .total { display: inline-flex; gap: 6px; }
  .triangle { width: 16px; height: 16px; flex: none; color: var(--icon); }
  .triangle.open { transform: rotate(90deg); }
  .pill, .tag { border-radius: 50px; padding: 0 7px; line-height: 17px; }
  .pill { font-weight: 530; }
  .pill.gone { text-decoration: line-through; }
  .tag { box-shadow: inset 0 0 0 1px var(--sep); }
  .open-changes { right: 6px; top: 6px; }
  .card-wrap:is(:hover, :has(.open-changes:focus)) .ref { margin-right: 25px; }
</style>
