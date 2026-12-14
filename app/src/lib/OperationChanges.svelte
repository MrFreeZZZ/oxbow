<script lang="ts">
  import CompareChanges from "./CompareChanges.svelte";
  import { shortId } from "./format";
  import { menuIcons } from "./Menu.svelte";
  import type { OperationActions } from "./operationLogMenu";
  import { operationName, type StepTarget } from "./operationLogView";
  import { refLine, type SnapshotComparisonState } from "./snapshotComparison.svelte";
  import type { HeadState, OpEntry } from "./types";
  import WhyNote from "./WhyNote.svelte";

  let { entry, target, actions, comparison, color, retry }: {
    entry: OpEntry;
    target: StepTarget;
    actions: OperationActions;
    comparison: SnapshotComparisonState;
    color: number;
    retry: () => void;
  } = $props();

  const result = $derived(comparison.preview);
  const count = $derived(result?.comparison.files.length ?? 0);
  const step = $derived(entry.kind === "reset" ? "reset" : operationName(entry).toLowerCase());
  const action = $derived(actions.label.replace("…", ""));

  let viewer = $state<CompareChanges>();
  export function savePosition() {
    return viewer?.savePosition();
  }
</script>

<section aria-label="Operation changes" aria-busy={comparison.loading}>
  {#if result}
    <div class="summary">
      <span>{target.after ? "After" : "Before"} {step} · {@render head(result.headThen)}</span>
      <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4" /></svg>
      <span>Now · {@render head(result.headNow)}</span>
      {#if result.stagingDiffers}<strong>Index differs</strong>{/if}
      <span class="count">{count} {count === 1 ? "file differs" : "files differ"}</span>
    </div>
    {#if result.refs.length || result.headThen.branch !== result.headNow.branch}
      <div class="refs thin-scroll">
        {#if result.headThen.branch !== result.headNow.branch}
          <div>HEAD · {result.headThen.branch ?? "Detached"} → {result.headNow.branch ?? "Detached"}</div>
        {/if}
        {#each result.refs as ref (ref.name)}<div>{refLine(ref)}</div>{/each}
      </div>
    {/if}
    {#if count}
      <div class="comparison">
        <CompareChanges bind:this={viewer} embedded comparison={result.comparison} base="then" target="now" {color} copy={actions.copy} onPickCommit={() => {}} />
      </div>
    {:else}
      <p role="status">Your files are as they were then.{result.stagingDiffers ? " The staging area has changed." : ""}</p>
    {/if}
  {:else if comparison.error}
    <p role="alert">{comparison.error} <button class="button small" onclick={retry}>Retry</button></p>
  {:else}
    <p role="status">Comparing with your files…</p>
  {/if}
  {#if actions.reason && !actions.busy}<WhyNote text={actions.reason} warn />{/if}
  <div class="buttons">
    <button class="button" onclick={actions.saved}>
      <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d={menuIcons.folder} /></svg>
      Browse Saved Files
    </button>
    {#if comparison.loading && result}
      <span role="status">Refreshing comparison…</span>
    {:else if result && !actions.reason}
      <span>{#if target.after}
        Restoring here will undo {target.later} later {target.later === 1 ? "step" : "steps"}.
      {:else if count}
        {action} restores the files from before this {step}.
      {:else if result.stagingDiffers}
        {action} restores the staging area.
      {:else}
        {action} would change no files on disk.
      {/if}</span>
    {/if}
    <button class="button primary" disabled={!!actions.reason || !comparison.result} title={actions.reason ?? actions.label} onclick={actions.write}>
      {actions.label}
    </button>
  </div>
</section>

{#snippet head(value: HeadState)}
  <span class="mono" title={(value.branch ?? "Detached") + " · " + (value.commit ?? "No commit yet")}>
    {value.commit ? shortId(value.commit) : "Unborn"}
  </span>
{/snippet}

<style>
  section { min-height: 0; flex: 1; display: flex; flex-direction: column; padding-top: var(--space-1); }
  .summary, .buttons { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-3); font-size: var(--text-small); }
  .summary, .comparison { border: 1px solid var(--sep); border-radius: var(--radius-m); }
  .summary { min-height: 30px; background: var(--field); padding: var(--space-1) var(--space-3); overflow-wrap: anywhere; }
  strong { font-weight: 600; }
  .count { margin-left: auto; }
  .refs { max-height: 60px; overflow: auto; padding: var(--space-1) var(--space-3); font-size: var(--text-small); color: var(--text2); overflow-wrap: anywhere; }
  .comparison { position: relative; flex: 1 0 clamp(184px, 24vh, 360px); min-height: 140px; overflow: hidden; }
  p { margin: 0; padding: var(--space-4) var(--space-3); overflow-wrap: anywhere; }
  p[role=alert] { color: var(--red); }
  .buttons { margin-top: var(--space-2); }
  .buttons button:first-child { margin-right: auto; }
</style>
