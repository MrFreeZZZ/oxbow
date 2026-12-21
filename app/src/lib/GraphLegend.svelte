<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import LucideIcon from "./LucideIcon.svelte";
  import { popoverEscape } from "./popoverEscape";
  // "How to Read the Graph": what each mark of the graph means, each with an example from the
  // open repository that a click selects.

  import type { History, HistoryRow } from "./types";
  import { lane, relativeTime } from "./format";

  let {
    history,
    shown,
    onShow,
  }: {
    /** The whole history, where the examples come from. */
    history: History;
    /** The history the graph shows: the whole one, or Current Branch Only with its cut lines. */
    shown: History;
    /** Select a commit in the graph and scroll to it. */
    onShow: (id: string) => void;
  } = $props();

  let open = $state(false);

  type Mark = "head" | "trunk" | "branch" | "merge" | "unpushed" | "fork" | "mergeFork" | "tag" | "stash" | "leadIn" | "noBranch" | "cut" | "parent";
  interface Entry {
    mark: Mark;
    name: string;
    text: string;
    /** The first commit in the graph that shows the mark; none, the repository has none. */
    row?: HistoryRow;
  }

  /** Lane colors outside the branch palettes: stashes and commits on no branch. */
  const STASH = 10;
  const NO_BRANCH = 11;
  const commits = $derived(history.rows.filter((r) => !r.worktree));
  const find = (test: (r: HistoryRow) => boolean) => commits.find(test);
  const isStash = (r: HistoryRow) => r.labels.some((l) => l.kind === "stash");
  const isMerge = (r: HistoryRow) => r.parents.length > 1 && !isStash(r);
  const isFork = (r: HistoryRow) => r.graph.forkColors.length > 0;
  const cut = $derived(shown.rows.find((r) => !!r.graph.cuts?.length));

  const entries = $derived.by((): Entry[] => {
    const trunk = history.trunk ?? "main";
    const shownIds = shown === history ? null : new Set(shown.rows.map((r) => r.id));
    const findExample = (test: (r: HistoryRow) => boolean) =>
      shown.rows.find((r) => !r.worktree && test(r)) ?? (shownIds ? find((r) => !shownIds.has(r.id) && test(r)) : undefined);
    const mergeFork = findExample((r) => isMerge(r) && isFork(r));
    const isUnpushed = (r: HistoryRow) => r.unpushed && !isStash(r) && !isMerge(r);
    const list: Entry[] = [
      { mark: "head", name: "HEAD", text: "The commit you have checked out. Its branch takes the leftmost line.", row: find((r) => r.id === history.head.commit) },
      { mark: "trunk", name: trunk, text: `The production branch: its first-parent line, thicker and in Steel.`, row: find((r) => r.graph.color === 0) },
      { mark: "branch", name: "Branch", text: "Every other branch keeps one color, picked by its name.", row: find((r) => r.id !== history.head.commit && r.graph.color > 0 && r.graph.color < STASH && r.labels.some((l) => l.kind === "local" || l.kind === "remote")) },
      { mark: "merge", name: "Merge", text: "A thin outer ring. Side lines below the commit lead to the other parents.", row: findExample((r) => isMerge(r) && !isFork(r)) ?? mergeFork },
      { mark: "unpushed", name: "Not pushed", text: "Dashed line, hollow dot: the remote doesn’t have this commit yet.", row: findExample((r) => isUnpushed(r) && !isFork(r)) ?? findExample(isUnpushed) },
      { mark: "fork", name: "Branch point", text: "A thin outer ring in the commit’s lane color. One or more branches start here.", row: findExample((r) => isFork(r) && !r.unpushed && !isMerge(r) && !isStash(r)) ?? findExample((r) => isFork(r) && !isMerge(r) && !isStash(r)) ?? mergeFork },
      { mark: "mergeFork", name: "Merge and branch point", text: "A light center and a thin outer ring. A branch also starts at this merge.", row: mergeFork },
      { mark: "tag", name: "Tag", text: "Yellow capsule. A dashed edge: the remote doesn’t have the tag yet.", row: find((r) => r.labels.some((l) => l.kind === "tag")) },
      { mark: "stash", name: "Stash", text: "Gray dashed line down to the commit it was made on.", row: find(isStash) },
      { mark: "leadIn", name: "Starts lower", text: "A gray dotted line leads to the checked-out side branch when newer commits come first.", row: history.leadIns.length ? history.rows[history.leadIns[0].row] : undefined },
      { mark: "noBranch", name: "On no branch", text: "Gray: made on a detached HEAD. Nothing keeps it once you switch away.", row: find((r) => r.noBranch) },
    ];
    if (cut) list.push({ mark: "cut", name: "Hidden line", text: "Current Branch Only hides where this line goes: it stops short.", row: cut });
    list.push({ mark: "parent", name: "Parent", text: "Select a commit to mark its parents. For a merge, each parent is numbered (↑ parent 1, ↑ parent 2, and so on)." });
    return list;
  });

  function forkDash(row: HistoryRow | undefined): string | undefined {
    if (!row) return;
    // The incoming curve is stored on the row above the fork.
    const shownIndex = shown.rows.indexOf(row);
    const previous = shownIndex >= 0 ? shown.rows[shownIndex - 1] : history.rows[history.rows.indexOf(row) - 1];
    const { column, forkColors } = row.graph;
    const curve = previous?.graph.segments.find((seg) => seg.color === forkColors[0] && seg.to === column && seg.from !== column);
    return curve?.dashed ? "2 5" : undefined;
  }

</script>

<span class="anchor">
  <button class={["legend-button", { on: open }]} onclick={() => (open = !open)} aria-expanded={open} aria-label="How to read the graph" data-tooltip="How to Read the Graph">
    <LucideIcon name="circle-help" size={15} />
  </button>
  {#if open}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="catcher" onclick={() => (open = false)}></div>
    <div class="pop" role="dialog" {@attach fromAction(popoverEscape, () => () => (open = false))} aria-label="How to read the graph">
      <span class="title">How to Read the Graph</span>
      <span class="lead">Examples come from this repository: click one to find it in the graph.</span>
      <ul>
        {#each entries as entry (entry.mark)}
          {const c = $derived(entry.row?.graph.color ?? (entry.mark === "noBranch" ? NO_BRANCH : 4))}
          <li>
            <svg class="glyph" viewBox="0 0 44 34" aria-hidden="true">
              {#if entry.mark === "head"}
                <path d="M32 0V34" stroke={lane(0)} stroke-width="3" opacity="0.35" />
                <path d="M12 0V34" stroke={lane(c)} stroke-width="2" />
                <circle cx="12" cy="17" r="4" fill={lane(c)} />
              {:else if entry.mark === "trunk"}
                <path d="M14 0V34" stroke={lane(0)} stroke-width="3" />
                <circle cx="14" cy="17" r="4" fill={lane(0)} />
              {:else if entry.mark === "branch"}
                <path d="M14 0V34" stroke={lane(0)} stroke-width="3" opacity="0.35" />
                <path d="M32 0V9C32 17 14 17 14 26" stroke={lane(c)} stroke-width="2" fill="none" />
                <circle cx="32" cy="8" r="4" fill={lane(c)} />
              {:else if entry.mark === "merge" || entry.mark === "fork" || entry.mark === "mergeFork" || entry.mark === "unpushed" || entry.mark === "cut" || entry.mark === "noBranch"}
                {const row = $derived(entry.row)}
                {const merge = $derived(row ? isMerge(row) : entry.mark === "merge" || entry.mark === "mergeFork")}
                {const fork = $derived(row ? isFork(row) : entry.mark === "fork" || entry.mark === "mergeFork")}
                {const unpushed = $derived(row?.unpushed ?? entry.mark === "unpushed")}
                {const hollow = $derived(unpushed && !merge)}
                {const hidden = $derived(entry.mark === "cut" ? row?.graph.cuts?.[0] : undefined)}
                {const color = $derived(lane(c))}
                {const y = $derived(entry.mark === "cut" ? 13 : 17)}
                {const radius = $derived(4)}
                {const dash = $derived(unpushed ? "2 5" : undefined)}
                <path d={hidden && hidden.from === hidden.to ? "M14 0V13" : "M14 0V34"} stroke={color} stroke-width={c === 0 ? 3 : 2} stroke-dasharray={dash} stroke-linecap="round" />
                {#if fork}
                  {const incomingDash = $derived(forkDash(row))}
                  <path d="M32 0C32 10 14 8 14 {y}" stroke={lane(row?.graph.forkColors[0] ?? 0)} stroke-width="2" stroke-dasharray={incomingDash} stroke-linecap={incomingDash ? "round" : undefined} fill="none" />
                {/if}
                {#if hidden}
                  {const end = $derived(hidden.to < hidden.from ? 4 : hidden.to === hidden.from ? 14 : 30)}
                  {const side = $derived(lane(hidden.color))}
                  <path d="M14 13C14 19 {end} 17 {end} 23" stroke={side} stroke-width="2" stroke-dasharray={hidden.dashed ? "2 5" : undefined} stroke-linecap="round" fill="none" />
                  <circle cx={end} cy="27" r="1.3" fill={side} />
                  <circle cx={end} cy="31" r="1.3" fill={side} />
                {:else if merge}
                  <path d="M14 17C14 26 32 26 32 34" stroke={lane(row?.graph.mergeColors[0] ?? 0)} stroke-width="2" stroke-dasharray={dash} fill="none" />
                {/if}
                {#if fork || merge}
                  <circle cx="14" cy={y} r={radius + 3} fill={color} />
                  <circle cx="14" cy={y} r={radius + 1.5} fill="var(--graph-bg)" />
                {/if}
                {#if merge && fork}
                  <circle cx="14" cy={y} r={radius} fill={color} />
                  <circle cx="14" cy={y} r={radius * 0.32} fill="var(--graph-bg)" />
                {:else if merge || fork || hollow}
                  <circle cx="14" cy={y} r={hollow ? radius - 0.5 : radius} fill={hollow ? "var(--graph-bg)" : color} stroke={hollow ? color : undefined} />
                {:else if entry.mark === "noBranch"}
                  <circle cx="14" cy={y} r={radius} fill={color} />
                {:else}
                  <circle cx="14" cy={y} r={radius + 1} fill={color} stroke="var(--graph-bg)" stroke-width="2" />
                {/if}
              {:else if entry.mark === "tag"}
                <rect x="4" y="10" width="36" height="14" rx="4.5" fill="color-mix(in srgb, var(--tag-border) 14%, transparent)" stroke="color-mix(in srgb, var(--tag-border) 48%, transparent)" />
                <path d="M9.5 14.5h3.2l2.8 2.5-2.8 2.5H9.5z" fill="none" stroke="var(--tag-fg)" stroke-width="1.1" stroke-linejoin="round" />
                <text x="18" y="20.2" fill="var(--tag-fg)">v1.2</text>
              {:else if entry.mark === "stash"}
                <path d="M14 0V34" stroke={lane(0)} stroke-width="3" opacity="0.35" />
                <path d="M32 8C32 17 14 17 14 26" stroke={lane(STASH)} stroke-width="2" stroke-dasharray="2 5" stroke-linecap="round" fill="none" />
                <circle cx="32" cy="8" r="3.5" fill="var(--graph-bg)" stroke={lane(STASH)} />
                <circle cx="14" cy="26" r="4" fill={lane(0)} />
              {:else if entry.mark === "leadIn"}
                <path d="M14 0V17" stroke="var(--lead-in)" stroke-width="2" stroke-dasharray="2 5" stroke-linecap="round" />
                <path d="M14 22V34" stroke={lane(c)} stroke-width="2" />
                <circle cx="14" cy="24" r="4" fill={lane(c)} />
              {:else}
                <path d="M14 0V34" stroke={lane(4)} stroke-width="2" />
                <circle cx="14" cy="8" r="4" fill={lane(4)} />
                <circle cx="14" cy="25" r="4" fill={lane(4)} />
                <text x="22" y="28" fill={lane(4)}>↑</text>
              {/if}
            </svg>
            <span class="words">
              <span class="name">{entry.name}</span>
              <span class="text">{entry.text}</span>
              {#if entry.row}
                {const row = $derived(entry.row)}
                <button class="example" onclick={() => onShow(row.id)} data-tooltip="Show in the graph">
                  <span class="summary">{row.summary || row.id.slice(0, 7)}</span>
                  <span class="when">{relativeTime(row.time)}</span>
                </button>
              {:else if entry.mark !== "parent"}
                <span class="none">None in this repository</span>
              {/if}
            </span>
          </li>
        {/each}
      </ul>
    </div>
  {/if}
</span>

<style>
  .anchor {
    position: relative;
    display: inline-flex;
    flex-shrink: 0;
  }
  .legend-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 6px;
    color: var(--text2);
  }
  .legend-button:hover {
    background: var(--field);
    color: var(--text);
  }
  .legend-button.on {
    background: var(--side-sel);
    color: var(--text);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--text) 10%, transparent);
  }
  .catcher {
    position: fixed;
    inset: 0;
    z-index: 19;
  }
  .pop {
    position: absolute;
    right: -6px;
    top: 28px;
    z-index: 20;
    width: 360px;
    max-width: calc(100vw - 32px);
    max-height: min(560px, calc(100vh - 140px));
    overflow-y: auto;
    padding: 14px 8px 8px 14px;
    border-radius: var(--radius-xl);
    background: var(--sheet);
    -webkit-backdrop-filter: blur(30px) saturate(1.8);
    backdrop-filter: blur(30px) saturate(1.8);
    border: 0.5px solid var(--glass-border);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
    gap: 4px;
    text-align: left;
    color: var(--text);
    font-weight: 400;
  }
  .title {
    font-size: var(--text-body);
    font-weight: 600;
  }
  .lead {
    font-size: var(--text-small);
    color: var(--text2);
    padding-right: 6px;
  }
  ul {
    list-style: none;
    margin: 6px 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  li {
    display: flex;
    gap: 10px;
    align-items: flex-start;
    padding: 5px 6px 5px 0;
  }
  .glyph {
    width: 44px;
    height: 34px;
    flex-shrink: 0;
    border-radius: var(--radius-m);
    background: var(--graph-bg);
  }
  .glyph text {
    font-size: 8.5px;
    font-weight: 600;
  }
  .words {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }
  .name {
    font-size: var(--text-small);
    font-weight: 600;
  }
  .text {
    font-size: var(--text-small);
    color: var(--text2);
    line-height: 1.35;
  }
  .example {
    display: flex;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
    max-width: 100%;
    margin-top: 2px;
    padding: 1px 6px;
    margin-left: -6px;
    border-radius: var(--radius-s);
    font-size: var(--text-small);
    color: var(--accent-text);
    text-align: left;
  }
  .example:hover {
    background: var(--field);
  }
  .example .summary {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .example .when {
    color: var(--text2);
    font-size: var(--text-caption);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .none {
    margin-top: 2px;
    font-size: var(--text-caption);
    color: var(--text2);
    opacity: 0.75;
  }
</style>
