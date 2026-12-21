<script lang="ts">
  import { tick } from "svelte";
  import { useRepoScope } from "./repoScope";
  import { prefs } from "./prefs.svelte";
  import { shortId, shortTime, commitTimeTooltip } from "./format";
  import Icon from "./LucideIcon.svelte";
  import Comparison from "./ConflictComparison.svelte";
  import type { Inspector, LineRange } from "./conflictAnalysis";
  import type { Blame, ConflictHistory, ConflictRevision } from "./types";

  const { api } = useRepoScope();

  let { revision, range, view, history }: {
    revision: ConflictRevision;
    range: LineRange;
    view: Inspector["view"];
    history: () => void;
  } = $props();

  let selected = $state(0);
  let entries = $state.raw<ConflictHistory>();
  let blame = $state.raw<Blame>();
  let error = $state("");
  let annotation = $state<HTMLDivElement>();
  const current = $derived(entries?.entries[selected]);
  const from = $derived(Math.max(0, range.start - 7));
  const lines = $derived(blame?.lines.slice(from, range.end + 6) ?? []);

  $effect(() => {
    const { path, rev } = revision;
    const lane = "conflict-origins";
    let live = true;
    error = "";
    const fail = (err: unknown) => { if (live) error = String(err); };
    if (view === "History") {
      api.conflictHistory(path, rev, range.start, range.end, lane).then(
        (data) => { if (live) entries = data; }, fail,
      );
    } else {
      const options = {
        ignoreWhitespace: prefs.get("oxbow.blame.ignoreWhitespace"),
        ignoreRevs: prefs.get("oxbow.blame.ignoreRevs"),
      };
      api.blame(path, rev, options, lane).then(
        (data) => { if (live) blame = data; }, fail,
      );
    }
    return () => {
      live = false;
      void api.stopReads([lane]).catch(() => {});
    };
  });

  $effect(() => {
    const el = annotation;
    if (!el) return;
    void tick().then(() => {
      const first = el.querySelector(".inside");
      if (first) el.scrollTop += first.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientHeight / 3;
    });
  });
</script>

{#if error}
  <p>{error}</p>
{:else if view === "History"}
  {#if !entries}
    <p>Loading history…</p>
  {:else if current}
    <div class="history">
      <div class="list">
        {#each entries.entries as [item], i}
          <button class={{ chosen: selected === i }} aria-pressed={selected === i} onclick={() => selected = i}>
            <Icon name="git-commit-horizontal" size={16} />
            <div>
              <strong>{item.summary}</strong>
              <div class="by" data-tooltip={commitTimeTooltip(item.time)}>
                <span class="mono">{shortId(item.id)}</span> · {item.authorName} · {shortTime(item.time)}
              </div>
            </div>
          </button>
        {/each}
        {#if entries.more}<small>Showing the most recent changes only.</small>{/if}
      </div>
      <div class="meta"><span>Before</span><span class="mono">{shortId(current[0].id)}</span></div>
      {#key current}<Comparison hunks={current[1]} path={revision.path} />{/key}
    </div>
  {:else}
    <p>{entries.more ? "The history is too large to display here." : "No history found for these lines."}</p>
  {/if}
{:else if !blame}
  <p>Loading blame…</p>
{:else if range.end > blame.lines.length}
  <p>Blame is unavailable for this range.</p>
{:else}
  <div class="blame" bind:this={annotation}>
    {#each lines as line, i}
      {const n = $derived(from + i + 1)}
      {const inside = $derived(n >= range.start && n <= range.end)}
      {const item = $derived(blame.commits[line.commit])}
      {const show = $derived(!i || line.commit !== lines[i - 1].commit || n === range.start || n === range.end + 1)}
      {const description = $derived(item.summary + " · " + item.authorName + " · " + commitTimeTooltip(item.time))}
      {#snippet credit()}
        {#if show}
          <span class="mono">{shortId(item.id)}</span><span class="author">{item.authorName}</span>
          <span>{shortTime(item.time)}</span>
        {/if}
      {/snippet}
      <div class={["entry", { inside }]}>
        {#if inside}
          <button tabindex={show ? 0 : -1} class="credit" data-tooltip={description} aria-label="Show history of this conflict" onclick={() => { selected = 0; history(); }}>
            {@render credit()}
          </button>
        {:else}
          <div class="credit" data-tooltip={description}>{@render credit()}</div>
        {/if}
        <span class="lineno mono code-line-number">{n}</span><code class="mono">{line.text}</code>
      </div>
    {/each}
  </div>
{/if}

<style>
  .list button > div, .author {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .credit { gap: 8px; }
  .entry { grid-template-columns: 234px 62px minmax(0, 1fr); }
  code { overflow-wrap: anywhere; }
  .history, .blame { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; }
  .history { display: flex; flex-direction: column; background: var(--text-diff-surface); }
  .list { padding: 7px; overflow: auto; max-height: 62%; background: var(--win); }
  .list button {
    display: flex;
    width: 100%;
    text-align: left;
    padding: 8px;
    align-items: center;
    gap: 10px;
    border-radius: 6px;
    line-height: 1.4;
    color: var(--text2);
    font-size: 12px;
  }
  .list button:hover, .credit:is(button):hover { background: var(--field); }
  .list button.chosen { background: var(--side-sel); }
  strong { font-weight: 550; color: var(--text); font-size: 13px; }
  .by { margin-top: 2px; }
  .meta {
    display: grid;
    grid-template-columns: 1fr 1fr;
    border-block: 1px solid var(--sep);
    background: var(--win);
  }
  .meta span { padding: 7px 12px; }
  .blame { background: var(--text-diff-surface); padding: 10px 0; }
  .entry { display: grid; min-height: 24px; align-items: stretch; }
  .inside { background: var(--orange-soft); box-shadow: inset 3px 0 var(--orange); }
  .credit {
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-right: 1px solid var(--sep);
    padding-inline: 13px;
    color: var(--text2);
    font-size: 12px;
  }
  .inside .credit { color: var(--text); }
  .lineno { text-align: right; padding-right: 12px; line-height: 24px; }
  code { font-size: var(--code-size); color: var(--text); white-space: pre-wrap; line-height: 24px; }
  p { margin: auto; overflow: auto; padding: 14px; }
</style>
