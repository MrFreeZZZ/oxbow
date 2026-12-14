<script lang="ts">
  import { plate, shortId, tint } from "./format";
  import { menuIcons } from "./Menu.svelte";
  import type { OperationActions } from "./operationLogMenu";
  import { indexSummary, timeline, timelinePoints, type StepTarget } from "./operationLogView";
  import type { OpEntry } from "./types";
  import WhyNote from "./WhyNote.svelte";

  let { entry, all, target, actions, clock, colorOf, onSelect }: {
    entry: OpEntry;
    all: readonly OpEntry[];
    target: StepTarget;
    actions: OperationActions;
    clock: Intl.DateTimeFormat;
    colorOf: (name: string) => number;
    onSelect: (id: string, anchor: HTMLElement) => void;
  } = $props();

  let expanded = $state(false);
  const steps = $derived(timeline(all, entry.id));
  const points = $derived(timelinePoints(steps, expanded));
  const before = $derived(entry.headBefore);
  const after = $derived(entry.headAfter);
  const sha = $derived(target.after ? after.commit : before.commit);
  const sameBranch = $derived(before.branch === after.branch);
  // A move of the checked-out branch is already shown in the HEAD transition.
  const refs = $derived(entry.refs.filter(ref => !(sameBranch && before.branch &&
    ref.name === "refs/heads/" + before.branch && ref.before === before.commit && ref.after === after.commit)));
  const expires = $derived(new Date(entry.expires * 1000));
  const index = $derived(indexSummary(entry));
  const side = $derived(target.after ? "After" : "Before");

  function name(step: OpEntry) {
    return step.title.match(/^(?:(?:Soft|Mixed|Hard) reset|Check out|Create branch|\S+)/)?.[0] ?? step.kind;
  }
</script>

<div class="overview">
  <div class="tabs">
    <span aria-current="page">Overview</span>
    <button onclick={actions.compare}>Changes</button>
    <button onclick={actions.saved}>Saved Files</button>
    {#if entry.rewrites?.length}
      <button class="series" onclick={actions.series}>{@render icon(menuIcons.compare)} Compare Series</button>
    {/if}
  </div>
  <div class="summary">
    <h3>{side} {name(entry).toLowerCase()}</h3>
    {#if entry.failed}<span class="warning">This operation was interrupted.</span>{/if}
    <div class="facts">
      <div class="heads" role="group" aria-label="HEAD before and after">
        {@render branch(before.branch)}
        {@render commit(before.commit, "before")}
        <span>→</span>
        {#if !sameBranch}{@render branch(after.branch)}{/if}
        {@render commit(after.commit, "after")}
        {#if sha}
          <button class="button mini icon-only" title="Copy {side.toLowerCase()} SHA" aria-label="Copy {side.toLowerCase()} SHA"
            onclick={() => sha && actions.copy(sha, "Copied the commit SHA.")}>{@render icon(menuIcons.copy)}</button>
        {/if}
      </div>
      <span class="index" title="Staging area before and after this step">
        <svg class="icon" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.5" />
          <path d={index === "Index unchanged" ? "M4.5 8l2.5 2.5 4-5" : index === "Index changed" ? menuIcons.compare : "M8 5v3M8 11v.1"} />
        </svg>
        {index}
      </span>
      <span class="expiry" title={expires.toLocaleString()}>
        {@render icon(menuIcons.history)} Kept until {expires.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
      </span>
    </div>
    {#if refs.length}
      <div class="refs thin-scroll">
        {#each refs as ref (ref.name)}
          <div class="heads">
            <span class="ref" title={ref.name}>{ref.name}</span>
            {@render commit(ref.before, "before", "New")} → {@render commit(ref.after, "after", "Deleted")}
          </div>
        {/each}
      </div>
    {/if}
    {#if entry.stash}
      <details>
        <summary>Stashes changed · {entry.stash.before.length} → {entry.stash.after.length}</summary>
        <div class="refs thin-scroll">
          {#each [entry.stash.before, entry.stash.after] as records, i}
            <strong>{i ? "After" : "Before"}</strong>
            {#each records as stash}
              <div><span class="mono" title={stash.id}>{shortId(stash.id)}</span> {stash.message}</div>
            {:else}None{/each}
          {/each}
        </div>
      </details>
    {/if}
    {#if target.after}
      <div class="timeline thin-scroll" role="group" aria-label="Restore timeline">
        {#each points as point, i (typeof point === "number" ? "more" : point.id)}
          {#if typeof point === "number"}
            <button class="point more" aria-label="Show {point} hidden steps" onclick={() => expanded = true}>
              <span>+{point} steps</span>
            </button>
          {:else}
            <button class="point" aria-current={i === 0 ? "step" : undefined}
              aria-label="{point.title}, {clock.format(point.time * 1000)} · {i ? 'will be undone' : 'restore point'}"
              title={point.title + " · " + new Date(point.time * 1000).toLocaleString()}
              onclick={e => onSelect(point.id, e.currentTarget)}>
              <span class="dot"></span>
              <span class="name">{name(point)}</span>
              <span class="mono">{clock.format(point.time * 1000)}</span>
            </button>
          {/if}
        {/each}
        <span class="now">Now</span>
      </div>
      <div class="consequence">
        {@render icon(menuIcons.reset)}
        Restoring here will undo {target.later} later {target.later === 1 ? "step" : "steps"}.
      </div>
    {/if}
    {#if actions.reason && !actions.busy}<WhyNote text={actions.reason} warn />{/if}
    <div class="buttons">
      <button class="button" aria-label="Compare {side.toLowerCase()} “{entry.title}” with now" onclick={actions.compare}>
        {@render icon(menuIcons.compare)} Compare with Now
      </button>
      <button class="button" onclick={actions.saved}>{@render icon(menuIcons.folder)} Browse Saved Files</button>
      <button class="button primary" disabled={!!actions.reason} title={actions.reason ?? actions.label} onclick={actions.write}>
        {actions.label}
      </button>
    </div>
  </div>
</div>

{#snippet icon(path: string)}
  <svg class="icon" aria-hidden="true" viewBox="0 0 16 16"><path d={path} /></svg>
{/snippet}

{#snippet branch(name: string | null)}
  {#if name}
    {@const color = colorOf(name)}
    <span class="chip" style:color={plate(color)} style:background={tint(color, "label")} title={name}>
      {@render icon(menuIcons.branch)} <span class="name">{name}</span>
    </span>
  {:else}Detached{/if}
{/snippet}

{#snippet commit(id: string | null, side: string, missing = "Unborn")}
  {#if id}
    <button class="sha mono" title="Copy {id}" aria-label="Copy {side} SHA {shortId(id)}"
      onclick={() => actions.copy(id, "Copied the commit SHA.")}>{shortId(id)}</button>
  {:else}{missing}{/if}
{/snippet}

<style>
  .overview { padding: 0 var(--space-6) var(--space-3) 40px; margin-inline: 5px; box-shadow: inset 0 -0.5px var(--sep); }
  .tabs, .tabs > *, .facts, .heads, .index, .expiry, .chip, .buttons, .consequence {
    display: flex; align-items: center; gap: var(--space-2);
  }
  .tabs { gap: 0; border-bottom: 1px solid var(--sep); flex-wrap: wrap; }
  .tabs > * { padding-inline: var(--space-5); min-height: 32px; }
  .tabs [aria-current] { box-shadow: inset 0 -2px var(--accent); font-weight: 600; }
  .tabs button:hover, .point:hover { background: var(--row-hover); }
  .tabs .series { margin-left: auto; padding-inline: var(--space-2); color: var(--accent-text); }
  .summary { display: flex; flex-direction: column; gap: var(--space-2); padding: var(--space-2) 0 0 var(--space-5); overflow-wrap: anywhere; }
  h3 { margin: 0; font-size: var(--text-title); font-weight: 600; }
  .facts, .heads, .buttons { flex-wrap: wrap; }
  .facts { column-gap: var(--space-5); }
  .heads { margin-right: auto; min-width: 0; }
  .index, .expiry { font-size: var(--text-small); }
  .expiry { padding-left: var(--space-5); border-left: 1px solid var(--sep); }
  .chip { max-width: 180px; padding: 2px var(--space-2); border-radius: var(--radius-xs); }
  .chip .icon { flex: none; }
  .sha:hover { color: var(--accent-text); text-decoration: underline; }
  .refs { overflow: auto; max-height: 96px; }
  .ref { color: var(--text2); }
  .timeline { display: flex; overflow: auto; padding: var(--space-1); }
  .point { position: relative; display: flex; flex-direction: column; align-items: center; flex: 1 0 100px; min-width: 0; gap: 2px; padding: 6px 0; border-radius: var(--radius-s); }
  .point::before { content: ""; position: absolute; inset: 12px 0 auto; height: 1px; background: var(--orange); }
  .point:first-child::before { left: 50%; }
  .dot { z-index: 1; width: 13px; height: 13px; border-radius: 50%; background: var(--win); border: 1.5px solid var(--orange); margin-bottom: 4px; }
  .point[aria-current] .dot { background: var(--accent); border-color: var(--accent); box-shadow: 0 0 0 2px var(--win), 0 0 0 3px var(--accent); }
  .more span { z-index: 1; padding-inline: var(--space-2); background: var(--win); color: var(--accent-text); }
  .name { max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .point .mono { color: var(--text2); font-size: var(--text-small); }
  .now { padding: var(--space-1) var(--space-3); }
  .warning, .consequence .icon { color: var(--orange); }
  .buttons { margin-top: var(--space-1); }
  .primary { margin-left: auto; }
  @media (max-width: 900px) {
    .overview { padding-inline: var(--space-2); }
    .summary, .tabs > * { padding-inline: var(--space-2); }
  }
</style>
