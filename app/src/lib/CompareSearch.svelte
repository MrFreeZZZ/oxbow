<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { onMount, tick } from "svelte";
  import LucideIcon, { type LucideName } from "./LucideIcon.svelte";
  import { compareRef, isCompareSha, newestRefFirst, refWindow } from "./compareRefs";
  import { shortId, relativeTime, lane } from "./format";
  import { keys } from "./keys";
  import { popoverEscape } from "./popoverEscape";
  import { useRepoScope } from "./repoScope";
  import { stopped } from "./api";
  import { split } from "./search.svelte";
  import type { History, CompareCommit } from "./types";

  let { history, viewport, anchor, otherId, summary, field, onPick, onClose }: {
    history: History;
    viewport?: HTMLElement;
    anchor: HTMLElement;
    otherId: string;
    summary?: string;
    field?: { label: "Base" | "Compare"; value: string; other: string };
    onPick: (revision: string, summary?: string) => void;
    onClose: () => void;
  } = $props();

  type Candidate = CompareCommit & { authorEmail: string };
  type Item = {
    value: string; title: string; id: string; icon: LucideName;
    disabled: boolean; row?: Candidate; email?: boolean; note?: string;
  };
  const { api } = useRepoScope();
  const listId = $props.id();
  let query = $state("");
  let input: HTMLInputElement;
  let list: HTMLDivElement;
  let popup: HTMLDivElement;
  let active = $state<string | null>(null);
  let submitSha = false;
  let above = $state(false);
  let busy = $state(false);
  let problem = $state("");
  let matches = $state.raw<Candidate[]>([]);
  const sortedRefs = $derived([...history.refs].sort(newestRefFirst));
  const words = $derived(query.trim().toLowerCase().split(/\s+/).filter(Boolean));
  const sha = $derived(words.length === 1 && isCompareSha(words[0]) ? words[0] : null);

  // Blank search shows recent commits immediately. A query also reaches beyond the loaded graph.
  $effect(() => {
    const text = query.trim();
    problem = "";
    busy = !!text;
    matches = [];
    if (!text) return;
    let live = true;
    let running = false;
    const timer = setTimeout(async () => {
      running = true;
      try {
        const result = await api.compareCandidates(text);
        if (!live) return;
        matches = result;
        // Pasting a SHA and pressing Enter can beat the debounce.
        const prefix = sha;
        if (submitSha && prefix && query.trim() === text && document.activeElement === input) {
          const exact = result.filter(row => row.id.startsWith(prefix));
          if (exact.length === 1 && exact[0].id !== otherId) onPick(exact[0].id, exact[0].summary);
        }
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
      const items = sortedRefs.filter(r => r.kind === kind && (kind !== "remote" || !r.name.endsWith("/HEAD"))
        && words.every(w => r.name.toLowerCase().includes(w)))
        .map(r => {
          const value = compareRef(kind, r.name);
          const note = kind === "local" && r.name === history.head.branch ? "HEAD" : value === history.trunkRef ? "default branch" : "";
          return { value, title: r.name, id: r.target, icon, note, disabled: r.target === otherId || value === field?.other };
        });
      if (items.length) result.push({ title, items });
    }
    const commits = words.length ? matches : history.rows.slice(0, 51).filter(r => !r.worktree).slice(0, 50);
    const items: Item[] = commits.map(row => ({
      value: row.id, title: row.summary, id: row.id, icon: "git-commit-horizontal", row, disabled: row.id === otherId,
      email: words.some(w => row.authorEmail.toLowerCase().includes(w) && !row.authorName.toLowerCase().includes(w)),
    }));
    if (items.length) result.push({ title: "Commits", items });
    return result;
  });
  const options = $derived(groups.flatMap(g => g.items).filter(o => !o.disabled));
  const indices = $derived(new Map(options.map((item, i) => [item.value, i])));
  const current = $derived.by(() => {
    const prefix = sha;
    const hovered = options.find(o => o.value === active);
    if (hovered || !prefix) return hovered ?? options[0];
    // A disabled SHA must not silently select another commit that mentions it.
    const hit = matches.find(row => row.id.startsWith(prefix));
    return hit ? options.find(o => o.value === hit.id) : options[0];
  });

  let scrollTop = $state(0);
  const windowed = $derived.by(() => {
    let top = scrollTop;
    return groups.map(group => {
      top -= 26;
      const items = group.items;
      const window = !items[0]?.row ? refWindow(items, top, current)
        : { rows: items.map(item => ({ item, before: 0 })), after: 0 };
      top -= items.length * 26;
      return { group, window };
    });
  });

  onMount(() => {
    function align() {
      if (!anchor.isConnected || !anchor.getClientRects().length) {
        onClose();
        return;
      }
      if (!viewport) {
        const rect = anchor.getBoundingClientRect();
        const width = Math.min(510, window.innerWidth - 20);
        const left = field?.label === "Compare" ? rect.right - width : rect.left;
        popup.style.width = width + "px";
        popup.style.left = Math.max(10, Math.min(left, window.innerWidth - width - 10)) + "px";
        popup.style.top = rect.bottom + 6 + "px";
        popup.style.maxHeight = Math.min(570, window.innerHeight - rect.bottom - 16) + "px";
        popup.style.visibility = "visible";
        return;
      }
      // When the graph fills the window, leave room for the picker beside its rows.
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
    if (viewport) observer.observe(viewport);
    observer.observe(anchor);
    const changes = new MutationObserver(align);
    changes.observe(anchor, { attributes: true, attributeFilter: ["style"] });
    window.addEventListener("resize", align);
    viewport?.addEventListener("scroll", align);
    input.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      changes.disconnect();
      window.removeEventListener("resize", align);
      viewport?.removeEventListener("scroll", align);
      viewport?.style.removeProperty("max-width");
    };
  });

  function reset() {
    active = null;
    submitSha = false;
    list.scrollTop = scrollTop = 0;
  }

  async function key(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    const k = event.key;
    if (!["Enter", "ArrowDown", "ArrowUp", "Tab"].includes(k)) return;
    event.preventDefault();
    event.stopPropagation();
    if (k === "Enter") {
      if (busy && sha && !active) submitSha = true;
      else if (current) onPick(current.value, current.row?.summary);
      return;
    }
    if (!options.length) return;
    const step = k === "ArrowUp" || (k === "Tab" && event.shiftKey) ? -1 : 1;
    submitSha = false;
    const index = current ? options.indexOf(current) : step > 0 ? -1 : 0;
    active = options[(index + step + options.length) % options.length].value;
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

{#snippet mark(text: string)}{#each parts(text, words) as part, i (i)}<span class={{ hit: part.hit }}>{part.text}</span>{/each}{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="catcher" onclick={onClose} oncontextmenu={event => { event.preventDefault(); onClose(); }}></div>
<div class={["pop", { above }]} bind:this={popup} {@attach fromAction(popoverEscape, () => onClose)}
  role="dialog" aria-modal="true" aria-label={field?.label ?? "Compare with"}>
  {#if !field}
    <div class="context"><LucideIcon name="git-compare-arrows" size={16} /><strong>Compare with</strong><span class="sha">{shortId(otherId)}</span><span class="clip">{summary}</span></div>
  {/if}
  <div class="field">
    <div class="search-control">
      <LucideIcon name="search" size={13} />
      <input bind:this={input} bind:value={query} oninput={reset} onkeydown={key}
        role="combobox" aria-controls={listId} aria-expanded="true" aria-autocomplete="list"
        aria-activedescendant={current ? listId + "-" + indices.get(current.value) : undefined}
        aria-label="Search branches, tags and commits" placeholder="Branch, tag, commit message, SHA or author" autocomplete="off" spellcheck="false"/>
      {#if query}<button class="clear" tabindex="-1" aria-label="Clear the filter" data-tooltip="Clear the filter" onclick={() => { query = ""; reset(); input.focus(); }}><LucideIcon name="x" size={13} /></button>{/if}
    </div>
  </div>
  <div class="list" id={listId} role="listbox" aria-label="Revisions" bind:this={list} onscroll={() => scrollTop = list.scrollTop}>
    {#each windowed as { group, window } (group.title)}
      <div role="group" aria-label={group.title}>
        <div class="heading">{group.title}<span>{group.items.length}</span></div>
        {#each window.rows as { item, before } (item.value)}
          {#if before}<div aria-hidden="true" style:height={before + "px"}></div>{/if}
          {const row = $derived(item.row)}
          {const i = $derived(indices.get(item.value) ?? -1)}
          <button role="option" aria-selected={current === item} aria-current={field?.value === item.value ? "true" : undefined} disabled={item.disabled}
            id={i >= 0 ? listId + "-" + i : undefined} tabindex="-1" class={["item", { on: current === item, commit: !!row }]}
            data-tooltip={row ? row.summary + " · " + row.authorEmail + " · " + new Date(row.time * 1000).toLocaleString() : item.title}
            onmousemove={() => { if (i >= 0) { active = item.value; submitSha = false; } }} onmousedown={e => e.preventDefault()} onclick={() => onPick(item.value, item.row?.summary)}>
            <span class={["icon", { tag: item.icon === "tag" }]} style:color={item.icon === "git-branch" ? lane(0) : undefined}><LucideIcon name={item.icon} size={16} /></span>
            <span class="text">
              <span class="clip">{@render mark(item.title)}</span>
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
            {#if field}
              <span class="check">{#if field.value === item.value}<LucideIcon name="check" size={14} />{/if}</span>
            {/if}
          </button>
        {/each}
        {#if window.after}<div aria-hidden="true" style:height={window.after + "px"}></div>{/if}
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
  @container (max-width:390px){
    .note { white-space: normal; max-width: 70px; text-align: right; }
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
</style>
