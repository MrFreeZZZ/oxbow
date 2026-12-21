<script lang="ts">
  import { WORKTREE_ID, type HistoryRow } from "./types";
  import { lane, plate, shortId, tint } from "./format";
  import { ARROW_GAP, ARROW_TIP, softArrows } from "./shapes";

  let {
    row,
    childIds,
    lookup,
    onSelect,
  }: { row: HistoryRow; childIds: string[]; lookup: (id: string) => HistoryRow | undefined; onSelect: (id: string) => void } = $props();

  // Soft arrows, as in the design's stack strip: newest on the left, each arrow points left.
  const HEIGHT = 42;
  const MAX_IDS = 2;
  const contentGap = ARROW_TIP + ARROW_GAP;

  type BlockKind = "worktree" | "child" | "current" | "parent";
  type Block = { ids: string[]; label: string; kind: BlockKind };
  let contentWidths = $state<Partial<Record<BlockKind, number>>>({});

  const blocks = $derived.by(() => {
    const list: Block[] = [];
    if (lookup(WORKTREE_ID)?.parents.includes(row.id)) list.push({ ids: [], label: "", kind: "worktree" });
    if (childIds.length) list.push({ ids: childIds, label: childIds.length === 1 ? "child" : `${childIds.length} children`, kind: "child" });
    list.push({ ids: [row.id], label: "this commit", kind: "current" });
    if (row.parents.length) list.push({ ids: row.parents, label: row.parents.length === 1 ? "parent" : `${row.parents.length} parents`, kind: "parent" });
    return list;
  });

  const widths = $derived(blocks.map((block) => contentWidths[block.kind] ?? 0));
  const width = $derived(widths.reduce((sum, content) => sum + content, ARROW_TIP + contentGap * (blocks.length - 1)));
  // Each arrow starts with a tip. All but the last also need room for the next arrow's notch.
  const shapes = $derived(widths.every((content) => content > 0)
    ? softArrows(blocks.length, width, HEIGHT, widths.map((content, i) => content + ARROW_TIP * (i < widths.length - 1 ? 2 : 1)))
    : []);

  const color = $derived(row.graph.color);
</script>

{#snippet worktreeLabel()}Uncommitted<br /> changes{/snippet}

<div class="chain-viewport">
  <div class="chain" style:padding-left="{ARROW_TIP}px" style:gap="{contentGap}px" role="group" aria-label="Commit chain">
    {#if shapes.length}
      <svg class="shape" aria-hidden="true" width={width} height={HEIGHT} viewBox="0 0 {width} {HEIGHT}" preserveAspectRatio="none">
        {#each shapes as shape, i (blocks[i].kind)}
          {const current = $derived(blocks[i].kind === "current")}
          {const worktree = $derived(blocks[i].kind === "worktree" || (current && !!row.worktree))}
          <path
            d={shape.path}
            style:fill={current ? tint(color, "head") : "var(--field)"}
            style:stroke={current || worktree ? `color-mix(in srgb, ${lane(color)} var(--tint-head-border), transparent)` : "transparent"}
            stroke-dasharray={worktree ? "3 3" : undefined}
          />
        {/each}
      </svg>
    {/if}
    {#each blocks as block (block.kind)}
      <div
        class="content"
        class:current={block.kind === "current"}
        class:worktree={block.kind === "worktree"}
        bind:borderBoxSize={null, (size: ResizeObserverSize[]) => (contentWidths[block.kind] = size[0]?.inlineSize ?? 0)}
      >
        <span class="ids">
          {#if block.kind === "worktree"}
            <button type="button" class="id link worktree-label" onclick={() => onSelect(WORKTREE_ID)}>{@render worktreeLabel()}</button>
          {:else if block.kind === "current"}
            {#if row.worktree}
              <span class="id worktree-label">{@render worktreeLabel()}</span>
            {:else}
              <span class="id mono selectable" style:color={plate(color)} data-tooltip={row.id}>{shortId(row.id)}</span>
              {#if row.summary}<span class="title" data-tooltip={row.summary}>{row.summary}</span>{/if}
            {/if}
          {:else}
            {#each block.ids.slice(0, MAX_IDS) as id (id)}
              {const target = $derived(lookup(id))}
              <button class="id mono link" disabled={!target} onclick={() => onSelect(id)} data-tooltip={target ? `${shortId(id)} ${target.summary}` : `${id} is not loaded`}
                >{shortId(id)}</button
              >
            {/each}
            {#if block.ids.length === 1}
              {const summary = $derived(lookup(block.ids[0])?.summary)}
              {#if summary}<span class="title" data-tooltip={summary}>{summary}</span>{/if}
            {/if}
            {#if block.ids.length > MAX_IDS}
              <span class="more" data-tooltip={block.ids.slice(MAX_IDS).map((id) => `${shortId(id)} ${lookup(id)?.summary ?? ""}`).join("\n")}
                >+{block.ids.length - MAX_IDS}</span
              >
            {/if}
          {/if}
        </span>
        {#if block.kind !== "worktree" && (block.kind !== "current" || !row.worktree)}
          <span class="label">{block.label}</span>
        {/if}
      </div>
    {/each}
  </div>
</div>

<style>
  .chain-viewport {
    max-width: calc(100% + var(--space-1));
    /* The rounded arrow tip sits inside its SVG box; align its visible edge with the subject. */
    margin-left: calc(-1 * var(--space-1));
    overflow: auto hidden;
    /* Keep the arrow row centered even when the chain scrolls horizontally. */
    scrollbar-width: none;
  }
  .chain-viewport::-webkit-scrollbar {
    display: none;
  }
  .chain {
    position: relative;
    display: flex;
    height: 42px;
  }
  .shape {
    position: absolute;
    left: 0;
    top: 0;
    overflow: visible;
    pointer-events: none;
  }
  .shape path {
    stroke-width: 1.5;
  }
  .content {
    position: relative;
    padding-right: 6px;
    padding-left: 12px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 1px;
    min-width: 72px; /* Keep room for the first SHA when a neighbor's title needs to shrink. */
  }
  .content:has(.id + .id) {
    min-width: max-content; /* A group of SHAs has no title to shorten. */
  }
  .content:not(.current, .worktree),
  .current:only-of-type {
    flex-grow: 1;
  }
  .current:not(:has(.title)),
  .worktree {
    flex-shrink: 0;
  }
  .ids {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
  }
  .id {
    font-size: var(--text-small);
    font-weight: 600;
    flex-shrink: 0;
  }
  .worktree-label {
    font-weight: 400;
    text-align: start;
  }
  /* The commit's title next to its id, cut short when the arrow is narrow. */
  .title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: var(--text-small);
    color: var(--text);
  }
  .link {
    color: var(--text2);
  }
  .link:hover:not(:disabled) {
    text-decoration: underline;
  }
  .link:disabled {
    color: var(--text2);
    cursor: default;
  }
  .more,
  .label {
    font-size: var(--text-caption);
    color: var(--text2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
