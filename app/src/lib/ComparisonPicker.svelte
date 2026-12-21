<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { onMount, tick } from "svelte";
  import BranchName from "./BranchName.svelte";
  import LucideIcon, { type LucideName } from "./LucideIcon.svelte";
  import { compareRef, isCompareSha, newestRefFirst, refWindow } from "./compareRefs";
  import { searchPattern } from "./comparePattern";
  import { candidatePages } from "./compareCandidates";
  import { SIDEBAR_INITIAL_LIMIT as initial, nextSidebarLimit, shownSidebarRefs } from "./sidebarLists";
  import { shortId, relativeTime, lane } from "./format";
  import { keys } from "./keys";
  import { referencePattern, strokeOf } from "./shortcuts";
  import { popoverEscape } from "./popoverEscape";
  import { useRepoScope } from "./repoScope";
  import { stopped } from "./api";
  import { split } from "./search.svelte";
  import type { History, CompareCommit, CompareCandidate } from "./types";

  let { reference, history, anchor, otherId, field, onPick, onClose }: {
    reference: boolean; history: History; anchor: HTMLElement; otherId: string;
    field: { label: "Base" | "Compare"; value: string; other: string };
    onPick: (revision: string, row?: CompareCommit) => void;
    onClose: () => void;
  } = $props();

  type Item = {
    value: string; title: string; id: string; icon: LucideName;
    disabled: boolean; row?: CompareCandidate; email?: boolean; note?: string;
    ref?: { name: string; kind: "local" | "remote" | "tag" };
    index?: number; gap?: number;
  };
  type Section = {
    title: string; shown: Item[]; collapsed: boolean; limit: number; total: number | null;
    selectedIndex?: number; more: boolean; before?: number; after?: number;
  };
  type State = Record<string, { collapsed?: boolean; limit?: number }>;
  const { api } = useRepoScope();
  const listId = $props.id();
  let query = $state("");
  let regex = $state(false);
  let input: HTMLInputElement;
  let list: HTMLDivElement;
  let popup: HTMLDivElement;
  let active = $state<string | null>(null);
  let pinned = $state.raw<Item>();
  let submitSha = false;
  let moving: { index: number; submit: boolean } | null = null;
  let busy = $state(false);
  let problem = $state("");
  let normal = $state.raw<State>({});
  let filtered = $state.raw<State>({});
  const groupState = $derived(query.trim() ? filtered : normal);
  const sortedRefs = $derived([...history.refs].sort(newestRefFirst));
  const words = $derived(query.trim().toLowerCase().split(/\s+/).filter(Boolean));
  const sha = $derived(!reference && words.length === 1 && isCompareSha(words[0]));
  const expression = $derived.by(() => {
    if (!regex || !query) return null;
    try { return new RegExp(query, "i"); } catch { return null; }
  });
  const invalid = $derived(regex && !!query && !expression);

  let hits = $state.raw<Map<string, [number, number]>>();
  let patternError = $state(false);
  const names = $derived([...new Set(sortedRefs.map(ref => ref.name))]);
  let pending = $state(false);
  $effect(() => {
    patternError = false;
    pending = !!expression;
    if (!expression) {
      hits = undefined;
      return;
    }
    return searchPattern(query, names, matches => {
      pending = false;
      patternError = !matches;
      hits = new Map(matches?.map(([name, start, length]) => [name, [start, length]]));
    });
  });

  function togglePattern() {
    regex = !regex;
    reset();
    input.focus();
  }

  type Search = ReturnType<typeof candidatePages>;
  let search = $state.raw<Search>();
  let page = $state.raw<ReturnType<Search["snapshot"]>>();
  const selectedId = $derived(field.value || null);
  $effect(() => {
    if (reference) return;
    const text = query.trim();
    problem = "";
    busy = true;
    page = undefined;
    const current = candidatePages(api, text, selectedId, () => {
      page = current.snapshot();
      busy = false;
      // Enter can beat the debounce, but only an unambiguous object may be selected.
      if (submitSha && page.directId && page.directId !== otherId && document.activeElement === input) {
        submitSha = false;
        onPick(page.directId, page.row(0));
      }
    }, error => {
      busy = false;
      page = undefined;
      if (!stopped(error)) problem = String(error);
    });
    search = current;
    const timer = setTimeout(() => void current.load(0), text ? 160 : 0);
    return () => {
      clearTimeout(timer);
      current.close();
    };
  });

  function references(): Section[] {
    const groups: Section[] = [];
    for (const [kind, title, icon] of [["local", "Branches", "git-branch"], ["remote", "Remote", "cloud"], ["tag", "Tags", "tag"]] as const) {
      const items = sortedRefs.filter(r => r.kind === kind && (kind !== "remote" || !r.name.endsWith("/HEAD"))
        && !invalid && (expression ? hits?.has(r.name) : words.every(w => r.name.toLowerCase().includes(w))))
        .map(r => {
          const value = compareRef(kind, r.name);
          const note = kind === "local" && r.name === history.head.branch ? "HEAD" : value === history.trunkRef ? "default branch" : "";
          return { value, title: r.name, id: r.target, icon, note, ref: { kind, name: r.name },
            disabled: r.target === otherId || value === field.other };
        });
      if (!items.length) continue;
      const collapsed = !!groupState[title]?.collapsed;
      const limit = groupState[title]?.limit ?? initial;
      const selected = items.find(item => item.value === field.value);
      const shown = collapsed ? [] : shownSidebarRefs(items, limit, selected?.ref ?? null);
      groups.push({ title, shown, collapsed, limit, selectedIndex: selected ? items.indexOf(selected) : -1, total: items.length, more: shown.length < items.length });
    }
    return groups;
  }

  function commit(row: CompareCandidate, index: number): Item {
    return {
      index, value: row.id, title: row.summary, id: row.id, icon: "git-commit-horizontal", row,
      disabled: row.id === otherId,
      email: words.some(w => row.authorEmail.toLowerCase().includes(w) && !row.authorName.toLowerCase().includes(w)),
    };
  }

  let scrollTop = $state(0);
  let width = $state(510);
  const height = $derived(width <= 335 ? 88 : width <= 480 ? 66 : 46);
  const limit = $derived(groupState.Commits?.limit ?? initial);
  const count = $derived(Math.min(limit, page?.total ?? (Number.isFinite(limit) ? limit : initial)));
  const extra = $derived(page?.selected && page.selectedAt >= count && count < (page.total ?? Infinity) ? page.selected : null);
  const length = $derived(count + (extra ? 1 : 0));
  const virtual = $derived(!reference && length > 36);
  const first = $derived(virtual ? Math.max(0, Math.min(length - 22, Math.floor(scrollTop / height) - 5)) : 0);
  const end = $derived(virtual ? Math.min(length, first + 22) : length);

  $effect(() => {
    if (!page || groupState.Commits?.collapsed) return;
    for (let i = first; i < Math.min(end, count); i++) {
      if (!page.row(i)) void search?.load(i);
    }
  });

  function commits(): Section[] {
    if (!page || !page.row(0)) return [];
    const collapsed = !!groupState.Commits?.collapsed;
    const shown: Item[] = [];
    let before = 0, after = 0;
    if (!collapsed) {
      before = first * height;
      after = (length - end) * height;
      let gap = 0;
      for (let i = first; i < end; i++) {
        const row = i === count ? extra : page.row(i);
        if (row) {
          shown.push({ ...commit(row, i), gap });
          gap = 0;
        } else gap += height;
      }
      after += gap;
    }
    return [{ title: "Commits", shown, collapsed, limit, total: page.total, selectedIndex: extra ? page.selectedAt : -1,
      more: limit !== Infinity && length < (page.total ?? Infinity), before, after }];
  }

  const sections = $derived(reference ? references() : commits());
  const options = $derived(sections.flatMap(g => g.shown).filter(o => !o.disabled));
  const indices = $derived(new Map(options.map((item, i) => [item.value, i])));
  const current = $derived.by(() => {
    if (active) return options.find(o => o.value === active) ?? (reference ? undefined : pinned);
    if (sha) return options.find(o => o.value === page?.directId);
    if (virtual && first && !groupState.Commits?.collapsed && page) {
      const i = page.row(0)?.id === otherId ? 1 : 0;
      const row = page.row(i);
      if (row) return commit(row, i);
    }
    return options[0];
  });

  const windowed = $derived.by(() => {
    let top = scrollTop;
    return sections.map(group => {
      top -= 26;
      const items = group.shown;
      const window = reference ? refWindow(items, top, current)
        : { rows: items.map(item => ({ item, before: item.gap ?? 0 })), after: 0 };
      top -= items.length * 26 + (!group.collapsed && (group.more || group.limit > initial) ? 31 : 0);
      return { group, window };
    });
  });

  onMount(() => {
    function align() {
      if (!anchor.isConnected || !anchor.getClientRects().length) {
        onClose();
        return;
      }
      const rect = anchor.getBoundingClientRect();
      width = Math.min(reference ? 360 : 510, window.innerWidth - 20);
      const left = field.label === "Compare" ? rect.right - width : rect.left;
      popup.style.width = width + "px";
      popup.style.left = Math.max(10, Math.min(left, window.innerWidth - width - 10)) + "px";
      popup.style.top = rect.bottom + 6 + "px";
      popup.style.maxHeight = Math.min(reference ? 570 : 620, window.innerHeight - rect.bottom - 16) + "px";
      popup.style.visibility = "visible";
    }
    align();
    const observer = new ResizeObserver(align);
    observer.observe(anchor);
    const dialog = anchor.closest('[role="dialog"]');
    const changes = new MutationObserver(align);
    if (dialog) changes.observe(dialog, { attributes: true, attributeFilter: ["style"] });
    dialog?.addEventListener("scroll", align, true);
    window.addEventListener("resize", align);
    input.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      changes.disconnect();
      dialog?.removeEventListener("scroll", align, true);
      window.removeEventListener("resize", align);
    };
  });

  function reset() {
    moving = null;
    filtered = {};
    active = null;
    pinned = undefined;
    submitSha = false;
    list.scrollTop = scrollTop = 0;
  }

  function update(title: string, change: State[string]) {
    moving = null;
    const next = { ...groupState, [title]: { ...groupState[title], ...change } };
    if (query.trim()) filtered = next;
    else normal = next;
    active = null;
    pinned = undefined;
  }

  async function toggleGroup(title: string, collapsed: boolean, event: MouseEvent) {
    const top = (event.currentTarget as HTMLButtonElement).parentElement!.offsetTop;
    update(title, { collapsed });
    await tick();
    if (collapsed && list.scrollTop > top) list.scrollTop = top;
    if (event.detail) input.focus({ preventScroll: true });
  }

  async function changeLimit(event: MouseEvent, group: Section, limit: number) {
    const footer = (event.currentTarget as HTMLButtonElement).parentElement!;
    const top = list.scrollTop;
    const keyboard = !event.detail;
    update(group.title, { limit });
    await tick();
    if (limit === initial) {
      footer.scrollIntoView({ block: "nearest" });
      if (keyboard) footer.querySelector("button")?.focus({ preventScroll: true });
      else input.focus({ preventScroll: true });
    } else {
      list.scrollTop = top;
      input.focus({ preventScroll: true });
      if (keyboard) {
        if (!reference) await moveCommit(group.limit, 1);
        else {
          active = sections.find(s => s.title === group.title)?.shown.slice(group.limit).find(item => !item.disabled)?.value ?? null;
          await reveal();
        }
      }
    }
  }

  function tabControls(e: KeyboardEvent) {
    if (e.key !== "Tab" || e.defaultPrevented) return;
    const controls = [...popup.querySelectorAll<HTMLElement>("input, button:not([tabindex='-1']):not(:disabled)")];
    const index = controls.indexOf(document.activeElement as HTMLElement);
    e.preventDefault();
    controls[(index + (e.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus();
  }

  async function reveal() {
    await tick();
    list?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }

  async function moveCommit(index: number, step: number) {
    const owner = search;
    if (!owner || !page || !length || groupState.Commits?.collapsed) return;
    const move = moving = { index, submit: false };
    for (let n = 0; n < length; n++) {
      const i = (index + step * n + length) % length;
      move.index = i;
      if (i < count && !page.row(i)) await owner.load(i);
      if (moving !== move || owner !== search || !page || !list?.isConnected) return;
      const row = i === count ? extra : page.row(i);
      if (!row || row.id === otherId) continue;
      moving = null;
      if (move.submit && document.activeElement === input) return onPick(row.id, row);
      if (virtual && (i < first || i >= end)) list.scrollTop = scrollTop = i * height;
      pinned = commit(row, i);
      active = row.id;
      await reveal();
      return;
    }
    moving = null;
  }

  function key(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    if (reference && strokeOf(event) === referencePattern) {
      event.preventDefault();
      togglePattern();
      return;
    }
    const k = event.key;
    if (!["Enter", "ArrowDown", "ArrowUp"].includes(k) && !(k === "End" && !reference && limit > initial)) return;
    event.preventDefault();
    event.stopPropagation();
    if (pending) return;
    if (k === "Enter") {
      // Enter can arrive before End or an arrow key has loaded its destination.
      if (moving) moving.submit = true;
      else if (busy && sha && !active) submitSha = true;
      else if (current) onPick(current.value, current.row);
      return;
    }
    submitSha = false;
    const step = k === "ArrowUp" ? -1 : 1;
    if (!reference) {
      if (k === "End") void moveCommit(length - 1, -1);
      else void moveCommit((moving?.index ?? current?.index ?? (step > 0 ? -1 : 0)) + step, step);
      return;
    }
    if (!options.length) return;
    const index = current ? options.indexOf(current) : step > 0 ? -1 : 0;
    active = options[(index + step + options.length) % options.length].value;
    void reveal();
  }

  function parts(text: string, terms: string[]) {
    if (expression) {
      const [start, length] = hits?.get(text) ?? [0, 0];
      if (!length) return [{ text, hit: false }];
      return [{ text: text.slice(0, start), hit: false }, { text: text.slice(start, start + length), hit: true },
        { text: text.slice(start + length), hit: false }];
    }
    let pieces = [{ text, hit: false }];
    for (const term of terms) pieces = pieces.flatMap(p => p.hit ? [p] : split(p.text, term));
    return pieces;
  }
</script>

<svelte:window onblur={onClose} onkeydown={tabControls} />

{#snippet mark(text: string)}{#each parts(text, words) as part, i (i)}<span class={{ hit: part.hit }}>{part.text}</span>{/each}{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="catcher" onclick={onClose} oncontextmenu={event => { event.preventDefault(); onClose(); }}></div>
<div class="pop" bind:this={popup} {@attach fromAction(popoverEscape, () => onClose)}
  role="dialog" aria-modal="true" aria-label={field.label}>
  <div class="field">
    <div class="search-control">
      <LucideIcon name="search" size={13} />
      <input bind:this={input} bind:value={query} oninput={reset} onkeydown={key}
        role="combobox" aria-controls={listId} aria-expanded="true" aria-autocomplete="list"
        aria-activedescendant={current ? listId + "-" + (indices.get(current.value) ?? "pinned") : undefined}
        aria-invalid={invalid} aria-label={reference ? "Search branches and tags" : "Search commits"} placeholder={regex ? "Regular expression" : reference ? "Branch or tag" : "Commit message, SHA or author"} autocomplete="off" spellcheck="false"/>
      {#if query}<button class="clear" tabindex="-1" aria-label="Clear the filter" data-tooltip="Clear the filter" onclick={() => { query = ""; reset(); input.focus(); }}><LucideIcon name="x" size={13} /></button>{/if}
      {#if reference}
       <button class="pattern" aria-label="Use Regular Expression" aria-pressed={regex} data-tooltip={"Use Regular Expression (" + keys(referencePattern) + ")"} onclick={togglePattern}>.*</button>
      {/if}
    </div>
  </div>
  <div class="list" id={listId} inert={pending} aria-busy={pending} role="listbox" aria-label="Revisions" bind:this={list} onscroll={() => scrollTop = list.scrollTop}>
    {#if current && !indices.has(current.value)}
      <div role="option" aria-selected="true" id={listId + "-pinned"} style="position:absolute;clip-path:inset(100%)">{current.title}</div>
    {/if}
    {#each windowed as { group, window } (group.title)}
      <div role="group" aria-label={group.title}>
        <button class="heading toggle" aria-expanded={!group.collapsed}
          onclick={e=>toggleGroup(group.title,!group.collapsed,e)}>
          <LucideIcon name={group.collapsed?"chevron-right":"chevron-down"} size={13}/>
          {group.title}{#if group.total !== null}<span>{group.total}</span>{/if}
        </button>
        {#if group.before}<div aria-hidden="true" style:height={group.before + "px"}></div>{/if}
        {#each window.rows as { item, before } (item.value)}
          {#if before}<div aria-hidden="true" style:height={before + "px"}></div>{/if}
          {const row = $derived(item.row)}
          {const i = $derived(indices.get(item.value) ?? -1)}
          <button role="option" aria-selected={current === item} aria-current={field.value === item.value ? "true" : undefined} disabled={item.disabled}
            id={i >= 0 ? listId + "-" + i : undefined} tabindex="-1" class={["item", { on: current === item, commit: !!row, virtual }]} style:height={virtual ? height + "px" : undefined}
            data-tooltip={row ? row.summary + " · " + row.authorEmail + " · " + new Date(row.time * 1000).toLocaleString() : item.title}
            onmousemove={() => { if (i >= 0) { moving = null; pinned = item; active = item.value; submitSha = false; } }} onmousedown={e => e.preventDefault()} onclick={() => onPick(item.value, row)}>
            <span class={["icon", { tag: item.icon === "tag" }]} style:color={item.icon === "git-branch" ? lane(0) : undefined}><LucideIcon name={item.icon} size={16} /></span>
            <span class="text">
              {#if !query && item.ref && item.ref.kind!=="tag"}
                <BranchName name={item.title}/>
              {:else}
                <span class="clip">{@render mark(item.title)}</span>
              {/if}
              {#if row}
                <span class="meta"><span class="sha">{@render mark(shortId(item.id))}</span> · {@render mark(row.authorName)}{#if item.email}<span class="email">{@render mark(row.authorEmail)}</span>{/if}</span>
              {/if}
            </span>
            {#if item.disabled}<span class="note">Already compared</span>
            {:else if row}<span class="date">{relativeTime(row.time)}</span>
            {:else}
              {#if item.note}<span class="note">{item.note}</span>{/if}
              <span class="sha">{shortId(item.id)}</span>
            {/if}
            <span class="check">{#if field.value === item.value}<LucideIcon name="check" size={14} />{/if}</span>
          </button>
        {/each}
        {#if window.after}<div aria-hidden="true" style:height={window.after + "px"}></div>{/if}
        {#if group.after}<div aria-hidden="true" style:height={group.after + "px"}></div>{/if}
        {#if !group.collapsed && (group.more || group.limit > initial && (group.total === null || group.total > initial))}
          {const next = $derived(nextSidebarLimit(group.limit, group.total ?? Infinity))}
          {const selected = $derived(group.selectedIndex ?? -1)}
          {const included = $derived(selected >= group.limit && (selected < next || next === group.total))}
          <div class="more-actions">
            {#if group.more}
              <button class="more" onclick={e=>changeLimit(e,group,next)}>
                <LucideIcon name="chevron-down" size={14}/>{group.total === null ? "Show more" : "Show " + (next - group.limit - Number(included)) + " more"}
              </button>
              {#if group.total !== null}
                <button class="more" onclick={e => changeLimit(e, group, Infinity)}>Show all {group.total}</button>
              {/if}
            {:else}
              <button class="more" onclick={e=>changeLimit(e,group,initial)}>
                <LucideIcon name="chevron-up" size={14}/>Show less
              </button>
            {/if}
          </div>
        {/if}
      </div>
    {/each}
    {#if invalid}
      <p role="alert">Invalid regular expression.</p>
    {:else if patternError}
      <p role="alert">Couldn’t finish the search. Try a simpler pattern.</p>
    {:else if expression && !hits}
      <p role="status">Searching branches and tags…</p>
    {:else if busy}
      <p role="status">Searching commits…</p>
    {:else if problem}
      <p role="alert">Couldn’t search commits. {problem}</p>
    {:else if !sections.length}
      <p role="status">{reference ? "No matching branches or tags." : "No matching commits."}</p>
    {/if}
  </div>
  <div class="foot">
    <span><kbd>↑</kbd> <kbd>↓</kbd> Navigate</span>
    <span><kbd>{keys("Enter")}</kbd> Select</span>
    <span><kbd>Esc</kbd> Cancel</span>
  </div>
</div>

<style>
  .catcher {
    position: fixed;
    inset: 0;
    z-index: 40;
    background: rgba(0,0,0,.08);
  }
  .pop {
    position: fixed;
    z-index: 41;
    visibility: hidden;
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--sheet);
    color: var(--text);
    border-radius: var(--radius-xl);
    backdrop-filter: blur(30px) saturate(1.8);
    -webkit-backdrop-filter: blur(30px) saturate(1.8);
    border: .5px solid var(--glass-border);
    box-shadow: var(--shadow-sheet);
  }
  .field,.foot,.item,.heading {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  .field {
    height: 48px;
    padding: 0 var(--space-3);
    border-bottom: 1px solid var(--sep);
  }
  .search-control {
    width: 100%;
  }
  .pattern {
    width: 24px;
    height: 20px;
    border-radius: var(--radius-s);
    text-align: center;
    font: 600 13px var(--mono);
    color: var(--text2);
  }
  .pattern:hover { background:var(--side-sel);color:var(--text); }
  .pattern[aria-pressed=true] {
    background:color-mix(in srgb,var(--accent) 15%,transparent);
    box-shadow:inset 0 0 0 1px var(--accent);
    color:var(--text);
  }
  .list {
    position: relative;
    scroll-padding-top: 26px;
    overflow-anchor: none;
    overflow-y: auto;
    min-height: 0;
    padding: 0 6px 6px;
    overscroll-behavior: contain;
  }
  .heading {
    padding: 7px 10px 4px;
    color: var(--text2);
    font-weight: 600;
    font-size: var(--text-caption);
  }
  .heading span {
    font-weight: 400;
    font-variant-numeric: tabular-nums;
  }
  .heading.toggle {
    position:sticky;
    top:-1px;
    z-index:1;
    width:100%;
    min-height:26px;
    padding:0 8px;
    gap:5px;
    font-size:var(--text-small);
    background:linear-gradient(var(--sheet),var(--sheet)),var(--win);
    border-radius:var(--radius-s);
  }
  .heading.toggle:hover {color:var(--text);background:color-mix(in srgb,var(--text) 6%,var(--win))}
  .more-actions{display:flex;align-items:center;justify-content:space-between;margin:2px 6px 3px}
  .more{display:flex;align-items:center;gap:6px;height:26px;padding:0 8px;border-radius:var(--radius-m);font-size:var(--text-small);color:var(--text2)}
  .more:hover{color:var(--text);background:var(--side-sel)}
  .item {
    width: 100%;
    min-height: 26px;
    gap: 10px;
    padding: 4px 10px;
    border-radius: var(--radius-m);
    text-align: left;
  }
  .commit {
    min-height: 46px;
  }
  .check {
    display: flex;
    flex: none;
    width: 14px;
    color: var(--accent);
  }
  .note {
    flex: none;
    font-size: var(--text-caption);
    color: var(--text2);
    white-space: nowrap;
  }
  .item:not(.commit), .heading { height: 26px; }
  .item:disabled {
    opacity: .62;
    cursor: default;
  }
  .item:disabled .note { color: var(--text); }
  .item.on {
    background: var(--side-sel);
  }
  .icon {
    display: flex;
    flex-shrink: 0;
    color: var(--text2);
  }
  .icon.tag {
    color: var(--tag-border);
  }
  .text {
    display: flex;
    flex-direction: column;
    min-width: 0;
    gap: 2px;
    flex: 1;
  }
  .clip,.meta {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .meta,.date,.foot,p,.sha {
    color: var(--text2);
    font-size: var(--text-small);
  }
  .sha {
    font-family: var(--mono);
  }
  .email::before {
    content: " · ";
  }
  .date,.sha {
    flex-shrink: 0;
    white-space: nowrap;
  }
  .hit {
    font-weight: 700;
    color: var(--text);
  }
  .foot {
    border-top: 1px solid var(--sep);
    min-height: 36px;
    padding: 0 14px;
    gap: 16px;
  }
  .foot span {
    white-space: nowrap;
  }
  kbd {
    font: inherit;
    font-size: var(--text-caption);
    background: var(--field);
    border-radius: var(--radius-s);
    padding: 1px 5px;
  }
  p {
    margin: 0;
    padding: 12px;
  }
  @container (max-width:480px){
    .foot {
      gap: 6px;
      padding-inline: 10px;
    }
    .item {
      gap: 6px;
      padding-inline: 7px;
    }
    .foot {
      justify-content: space-between;
      font-size: var(--text-caption);
    }
    .meta {
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .email {
      display: block;
    }
    .email::before {
      content: none;
    }
    .commit .clip {
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .commit {
      padding-block: 7px;
    }
  }
  @container (max-width:390px){
    .commit .note { white-space: normal; max-width: 70px; text-align: right; }
  }
  @container (max-width:335px){

    .foot {
      display: none;
    }
    .commit {
      display: grid;
      grid-template-columns: 16px minmax(0,1fr);
      row-gap: 2px;
    }
    .commit .date, .commit .note {
      grid-column: 2;
      max-width: none;
      text-align: left;
    }
    .commit .check { grid-area: 1 / 3; }
    .item:not(.commit) .sha {
      display: none;
    }
  }
  .virtual .meta, .virtual .clip {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
