<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  import { plate, shortId, tint } from "./format";
  import type { OperationActions } from "./operationLogMenu";
  import { indexSummary, operationName, timeline, timelinePoints, type StepTarget } from "./operationLogView";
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

</script>

  <div class="summary">
    <h3>{side} {operationName(entry).toLowerCase()}</h3>
    {#if entry.failed}<span class="warning">This operation was interrupted.</span>{/if}
    <div class="facts">
      <div class="heads" role="group" aria-label="HEAD before and after">
        {@render branch(before.branch)}
        {@render commit(before.commit, "before")}
        <span>→</span>
        {#if !sameBranch}{@render branch(after.branch)}{/if}
        {@render commit(after.commit, "after")}
        {#if sha}
          <button class="button mini icon-only" data-tooltip="Copy {side.toLowerCase()} SHA" aria-label="Copy {side.toLowerCase()} SHA"
            onclick={() => sha && actions.copy(sha, "Copied the commit SHA.")}><LucideIcon name="copy" size={13} /></button>
        {/if}
      </div>
      <span class="index" data-tooltip="Staging area before and after this step">
        <LucideIcon name={index === "Index unchanged" ? "circle-check" : index === "Index changed" ? "arrow-left-right" : "circle-alert"} size={16} />
        {index}
      </span>
      <span class="expiry" data-tooltip={expires.toLocaleString()}>
        <LucideIcon name="clock" size={16} /> Kept until {expires.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
      </span>
    </div>
    {#if refs.length}
      <div class="refs thin-scroll">
        {#each refs as ref (ref.name)}
          <div class="heads">
            <span class="ref" data-tooltip={ref.name}>{ref.name}</span>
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
              <div><span class="mono" data-tooltip={stash.id}>{shortId(stash.id)}</span> {stash.message}</div>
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
              data-tooltip={point.title + " · " + new Date(point.time * 1000).toLocaleString()}
              onclick={e => onSelect(point.id, e.currentTarget)}>
              <span class="dot"></span>
              <span class="name">{operationName(point)}</span>
              <span class="mono">{clock.format(point.time * 1000)}</span>
            </button>
          {/if}
        {/each}
        <span class="now">Now</span>
      </div>
      {#if entry.before.worktree || !actions.reason}
        <div class="consequence">
          <LucideIcon name="history" size={16} color="var(--orange)" />
          Restoring here will undo {target.later} later {target.later === 1 ? "step" : "steps"}.
        </div>
      {/if}
    {/if}
    {#if actions.reason && !actions.busy}<WhyNote text={actions.reason} warn />{/if}
    <div class="buttons">
      {#if entry.before.worktree}
        <button class="button" aria-label="Compare {side.toLowerCase()} “{entry.title}” with now" onclick={actions.compare}>
          <LucideIcon name="git-compare-arrows" size={16} /> Compare in History
        </button>
        <button class="button" onclick={actions.saved}><LucideIcon name="folder" size={16} /> Browse Saved Files</button>
      {:else if !actions.reason}
        <span>{target.after ? "Restore" : actions.label.replace("…", "")} only changes the stash list. Your files and staging area stay as they are.</span>
      {/if}
      <button class="button primary" disabled={!!actions.reason} data-tooltip={actions.reason ?? actions.label} onclick={actions.write}>
        {actions.label}
      </button>
    </div>
  </div>

{#snippet branch(name: string | null)}
  {#if name}
    {const color = $derived(colorOf(name))}
    <span class="chip" style:color={plate(color)} style:background={tint(color, "label")} data-tooltip={name}>
      <LucideIcon name="git-branch" size={16} /> <span class="name">{name}</span>
    </span>
  {:else}Detached{/if}
{/snippet}

{#snippet commit(id: string | null, side: string, missing = "Unborn")}
  {#if id}
    <button class="sha mono" data-tooltip="Copy {id}" aria-label="Copy {side} SHA {shortId(id)}"
      onclick={() => actions.copy(id, "Copied the commit SHA.")}>{shortId(id)}</button>
  {:else}{missing}{/if}
{/snippet}

<style>
  .facts, .heads, .index, .expiry, .chip, .buttons, .consequence {
    display: flex; align-items: center; gap: var(--space-2);
  }
  .point:hover { background: var(--row-hover); }
  .summary { display: flex; flex-direction: column; gap: var(--space-2); padding: var(--space-2) 0 0 var(--space-5); overflow-wrap: anywhere; }
  h3 { margin: 0; font-size: var(--text-title); font-weight: 600; }
  .facts, .heads, .buttons { flex-wrap: wrap; }
  .facts { column-gap: var(--space-5); }
  .heads { margin-right: auto; min-width: 0; }
  .index, .expiry { font-size: var(--text-small); }
  .expiry { padding-left: var(--space-5); border-left: 1px solid var(--sep); }
  .chip { max-width: 180px; padding: 2px var(--space-2); border-radius: var(--radius-xs); }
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
  .warning { color: var(--orange); }
  .buttons { margin-top: var(--space-1); }
  .primary { margin-left: auto; }
  @media (max-width: 900px) {
    .summary { padding-inline: var(--space-2); }
  }
</style>
