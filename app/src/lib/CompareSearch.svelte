<script lang="ts">
  import { onMount, tick } from "svelte";
  import LucideIcon, { type LucideName } from "./LucideIcon.svelte";
  import { compareRef } from "./compareRefs";
  import { shortId, relativeTime, lane } from "./format";
  import { keys } from "./keys";
  import { useRepoScope } from "./repoScope";
  import { stopped } from "./api";
  import { split } from "./search.svelte";
  import type { History, HistoryRow, CompareCommit } from "./types";

  let { history, viewport, anchor, other, onPick, onClose }: {
    history: History;
    viewport: HTMLElement;
    anchor: HTMLElement;
    other: HistoryRow;
    onPick: (base: string) => void;
    onClose: () => void;
  } = $props();

  type Candidate = CompareCommit & { authorEmail: string };
  type Item = {
    value: string; title: string; id: string; icon: LucideName;
    disabled?: boolean; row?: Candidate; email?: boolean;
  };
  const { api } = useRepoScope();
  const listId = $props.id();
  let query = $state("");
  let input: HTMLInputElement;
  let list: HTMLDivElement;
  let popup: HTMLDivElement;
  let active = $state(0);
  let above = $state(false);
  let busy = $state(false);
  let problem = $state("");
  let matches = $state.raw<Candidate[]>([]);
  const words = $derived(query.trim().toLowerCase().split(/\s+/).filter(Boolean));

  // Blank search shows recent commits immediately. A query also reaches beyond the loaded graph.
  $effect(() => {
    const text = query.trim();
    const exclude = other.id;
    problem = "";
    busy = !!text;
    matches = [];
    if (!text) return;
    let live = true;
    let running = false;
    const timer = setTimeout(async () => {
      running = true;
      try {
        const result = await api.compareCandidates(text, exclude);
        if (live) matches = result;
      } catch (error) {
        if (live && !stopped(error)) problem = String(error);
      } finally {
        running = false;
        if (live) busy = false;
      }
    }, 160);
    return () => {
      live = false;
      clearTimeout(timer);
      if (running) void api.stopReads(["compareCandidates"]).catch(() => {});
    };
  });

  const groups = $derived.by(() => {
    const result: { title: string; items: Item[] }[] = [];
    for (const [kind, title, icon] of [["local", "Branches", "git-branch"], ["remote", "Remote", "cloud"], ["tag", "Tags", "tag"]] as const) {
      const items = history.refs.filter(r => r.kind === kind && (kind !== "remote" || !r.name.endsWith("/HEAD"))
        && words.every(w => r.name.toLowerCase().includes(w)))
        .map(r => ({ value: compareRef(kind, r.name), title: r.name, id: r.target, icon, disabled: r.target === other.id }));
      if (items.length) result.push({ title, items });
    }
    const commits = words.length ? matches : history.rows.slice(0, 52).filter(r => !r.worktree && r.id !== other.id).slice(0, 50);
    const items: Item[] = commits.map(row => ({
      value: row.id, title: row.summary, id: row.id, icon: "git-commit-horizontal", row,
      email: words.some(w => row.authorEmail.toLowerCase().includes(w) && !row.authorName.toLowerCase().includes(w)),
    }));
    if (items.length) result.push({ title: "Commits", items });
    return result;
  });
  const options = $derived(groups.flatMap(g => g.items).filter(o => !o.disabled));
  const indices = $derived(new Map(options.map((item, i) => [item.value, i])));
  const current = $derived(options[active]);

  onMount(() => {
    // When the graph fills the window, leave room for the picker beside its rows.
    function align() {
      if (!anchor.isConnected || !anchor.getClientRects().length) {
        onClose();
        return;
      }
      const room = window.innerWidth - viewport.getBoundingClientRect().left;
      viewport.style.maxWidth = Math.max(room * 0.34, room - 390) + "px";
      const rect = anchor.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      const start = Math.max(bounds.top, rect.top);
      const end = Math.min(bounds.bottom, rect.bottom);
      if (start >= end) {
        onClose();
        return;
      }
      // Choose once for the available space, independent of how many results match.
      const below = window.innerHeight - start - 8;
      const upward = end - 8;
      above = below < 600 && upward > below;
      popup.style.top = above ? "auto" : start + "px";
      popup.style.bottom = above ? window.innerHeight - end + "px" : "auto";
      popup.style.left = rect.right + 6 + "px";
      popup.style.maxHeight = Math.min(600, above ? upward : below) + "px";
      popup.style.width = Math.min(530, window.innerWidth - rect.right - 16) + "px";
      popup.style.visibility = "visible";
    }
    align();
    const observer = new ResizeObserver(align);
    observer.observe(viewport);
    observer.observe(anchor);
    const changes = new MutationObserver(align);
    changes.observe(anchor, { attributes: true, attributeFilter: ["style"] });
    window.addEventListener("resize", align);
    viewport.addEventListener("scroll", align);
    input.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      changes.disconnect();
      window.removeEventListener("resize", align);
      viewport.removeEventListener("scroll", align);
      viewport.style.removeProperty("max-width");
    };
  });

  function reset() {
    active = 0;
    list.scrollTop = 0;
  }

  async function key(event: KeyboardEvent) {
    if (event.isComposing) return;
    const k = event.key;
    if (!["Escape", "Enter", "ArrowDown", "ArrowUp", "Tab"].includes(k)) return;
    event.preventDefault();
    event.stopPropagation();
    if (k === "Escape") return onClose();
    if (k === "Enter") {
      if (current) onPick(current.value);
      return;
    }
    if (!options.length) return;
    const step = k === "ArrowUp" || (k === "Tab" && event.shiftKey) ? -1 : 1;
    active = (active + step + options.length) % options.length;
    await tick();
    list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }

  function parts(text: string, terms: string[]) {
    let pieces = [{ text, hit: false }];
    for (const term of terms) pieces = pieces.flatMap(p => p.hit ? [p] : split(p.text, term));
    return pieces;
  }
</script>

<svelte:window onblur={onClose} />

{#snippet mark(text: string)}{#each parts(text, words) as part}<span class:hit={part.hit}>{part.text}</span>{/each}{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="catcher" onclick={onClose} oncontextmenu={event => { event.preventDefault(); onClose(); }}></div>
<div class="pop" class:above bind:this={popup} role="dialog" aria-modal="true" aria-label="Compare with">
  <div class="context"><LucideIcon name="git-compare-arrows" size={16} /><strong>Compare with</strong><span class="sha">{shortId(other.id)}</span><span class="clip">{other.summary}</span></div>
  <div class="field">
    <div class="search-control">
      <LucideIcon name="search" size={13} />
      <input bind:this={input} bind:value={query} oninput={reset} onkeydown={key}
        role="combobox" aria-controls={listId} aria-expanded="true" aria-autocomplete="list"
        aria-activedescendant={current ? listId + "-" + active : undefined}
        aria-label="Search branches, tags and commits" placeholder="Branch, tag, commit message, SHA or author" autocomplete="off" spellcheck="false"/>
      {#if query}<button class="clear" tabindex="-1" aria-label="Clear the filter" title="Clear the filter" onclick={() => { query = ""; reset(); input.focus(); }}><LucideIcon name="x" size={13} /></button>{/if}
    </div>
  </div>
  <div class="list" id={listId} role="listbox" aria-label="Revisions" bind:this={list}>
    {#each groups as group (group.title)}
      <div role="group" aria-label={group.title}>
        <div class="heading">{group.title}<span>{group.items.length}</span></div>
        {#each group.items as item (item.value)}
          {@const row = item.row}
          {@const i = indices.get(item.value) ?? -1}
          <button role="option" aria-selected={current === item} class:on={current === item} disabled={item.disabled}
            id={i >= 0 ? listId + "-" + i : undefined} tabindex="-1" class="item" class:commit={!!row}
            title={row ? row.summary + " · " + row.authorEmail + " · " + new Date(row.time * 1000).toLocaleString() : item.title}
            onmousemove={() => { if (i >= 0) active = i; }} onmousedown={e => e.preventDefault()} onclick={() => onPick(item.value)}>
            <span class="icon" class:tag={item.icon === "tag"} style:color={item.icon === "git-branch" ? lane(0) : undefined}><LucideIcon name={item.icon} size={16} /></span>
            <span class="text">
              <span class="clip">{@render mark(item.title)}</span>
              {#if row}
                <span class="meta"><span class="sha">{@render mark(shortId(item.id))}</span> · {@render mark(row.authorName)}{#if item.email}<span class="email">{@render mark(row.authorEmail)}</span>{/if}</span>
              {/if}
            </span>
            {#if row}<span class="date">{relativeTime(row.time)}</span>
            {:else}<span class="sha">{item.disabled ? "same commit" : shortId(item.id)}</span>{/if}
          </button>
        {/each}
      </div>
    {/each}
    {#if busy}
      <p role="status">Searching commits…</p>
    {:else if problem}
      <p role="alert">Couldn’t search commits. {problem}</p>
    {:else if !groups.length}
      <p role="status">No matching branches, tags or commits.</p>
    {:else if matches.length === 100}
      <p role="status">Showing the first 100 commits. Type more to narrow the results.</p>
    {/if}
  </div>
  <div class="foot">
    <span><kbd>↑</kbd> <kbd>↓</kbd> Navigate</span>
    <span><kbd>{keys("Enter")}</kbd> Compare</span>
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
  .context,.field,.foot,.item,.heading {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  .context {
    padding: 14px 14px 0;
    color: var(--text2);
    font-size: var(--text-small);
    white-space: nowrap;
  }
  strong {
    color: var(--text);
    font-size: var(--text-body);
    font-weight: 600;
  }
  .field {
    height: 48px;
    padding: 0 var(--space-3);
    border-bottom: 1px solid var(--sep);
  }
  .above .field {
    order: 3;
    height: 43px;
    border-bottom: 0;
    border-top: 1px solid var(--sep);
  }
  .above .context {
    padding-block: 10px;
    border-bottom: 1px solid var(--sep);
  }
  .above .foot {
    display: none;
  }
  .search-control {
    width: 100%;
  }
  .list {
    overflow-y: auto;
    min-height: 0;
    padding: 4px 6px 6px;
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
    .context,.foot {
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
  @container (max-width:335px){
    .context .clip {
      display: none;
    }
    .foot {
      display: none;
    }
    .commit {
      display: grid;
      grid-template-columns: 16px minmax(0,1fr);
      row-gap: 2px;
    }
    .commit .date {
      grid-column: 2;
    }
    .item:not(.commit) .sha {
      display: none;
    }
  }
</style>
