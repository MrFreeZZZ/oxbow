<script lang="ts">
  import CompareChanges from "./CompareChanges.svelte";
  import { shortId } from "./format";
  import { menuIcons } from "./Menu.svelte";
  import type { OperationActions } from "./operationLogMenu";
  import { operationName, operationSources, type StepTarget } from "./operationLogView";
  import { useRepoScope } from "./repoScope";
  import { refLine, type SnapshotComparisonState } from "./snapshotComparison.svelte";
  import type { Comparison, HeadState, OpEntry, OperationSource } from "./types";
  import WhyNote from "./WhyNote.svelte";

  let { entry, target, actions, live, comparison, color, retry }: {
    entry: OpEntry;
    target: StepTarget;
    actions: OperationActions;
    live: boolean;
    comparison: SnapshotComparisonState;
    color: number;
    retry: () => void;
  } = $props();

  const { api } = useRepoScope();
  const labels = { commit: "Committed changes", head: "HEAD", index: "Staging area", worktree: "Working files" };
  const sources = $derived(operationSources(entry));
  let selected = $state<OperationSource>();
  const source = $derived(selected && sources.includes(selected) ? selected : sources[0]);
  const id = $derived(entry.id);
  const unavailable = $derived(!entry.before.index || !entry.after.index);
  const canRead = $derived(!!source && !(source === "index" && unavailable));
  const refs = $derived(entry.refs.filter(ref => !(entry.headAfter.branch &&
    ref.name === "refs/heads/" + entry.headAfter.branch &&
    ref.before === entry.headBefore.commit && ref.after === entry.headAfter.commit)));
  let attempt = $state(0);
  let recorded = $state.raw<Comparison>();
  let failure = $state<string>();
  const result = $derived(live ? comparison.preview : null);
  const diff = $derived(live ? result?.comparison : recorded);
  const count = $derived(diff?.files.length ?? 0);
  const step = $derived(operationName(entry).toLowerCase());
  const action = $derived(actions.label.replace("…", ""));

  // The result belongs to this step and source only. Watcher updates never replace it.
  $effect.pre(() => {
    if (live || !canRead) return;
    attempt;
    let active = true;
    recorded = undefined;
    failure = undefined;
    api.operationChanges(id, source).then(
      files => { if (active) recorded = files; },
      error => { if (active) failure = String(error); },
    );
    return () => { active = false; };
  });

  let viewer = $state<CompareChanges>();
  export function savePosition() {
    return viewer?.savePosition();
  }
</script>

<section aria-label={live ? "Compare with Now" : "Operation changes"}
  aria-busy={live ? comparison.loading : canRead && !recorded && !failure}>
  {#if result}
    {@const sameHead = result.headThen.commit === result.headNow.commit && result.headThen.branch === result.headNow.branch}
    <div class="summary">
      <strong>Working files</strong>
      <span>{target.after ? "After" : "Before"} {step}{#if !sameHead} · {@render head(result.headThen)}{/if}</span>
      <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4" /></svg>
      <span>Now{#if !sameHead} · {@render head(result.headNow)}{/if}</span>
      {#if sameHead}<span class="note">HEAD unchanged · {@render head(result.headNow)}</span>{/if}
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
    {#if !count}
      <p role="status">Your files are as they were then.{result.stagingDiffers ? " The staging area has changed." : ""}</p>
    {/if}
  {:else if !live}
    {#if source}
      <div class="summary">
        {#if sources.length > 1}
          <div class="segmented" role="radiogroup" aria-label="Changed in this operation">
            {#each sources as option}
              <button role="radio" aria-checked={option === source} onclick={() => selected = option}>{labels[option]}</button>
            {/each}
          </div>
        {:else}
          <strong>{labels[source]}</strong>
        {/if}
        {#if source === "commit"}
          {#if recorded}
            {#if recorded.from === "4b825dc642cb6eb9a060e54bf8d69288fbee4904"}
              <span>Empty tree</span>
            {:else}
              <span>Parent · <span class="mono" title={recorded.from}>{shortId(recorded.from)}</span></span>
            {/if}
            <span>→</span><span>Commit · {@render head(entry.headAfter)}</span>
          {/if}
        {:else}
          <span>Before {step}{#if source === "head"} · {@render head(entry.headBefore)}{/if}</span>
          <span>→</span>
          <span>After {step}{#if source === "head"} · {@render head(entry.headAfter)}{/if}</span>
          {#if source === "index" && entry.before.worktree === entry.after.worktree}
            <span class="note">Working files unchanged</span>
          {/if}
        {/if}
        {#if recorded}<span class="count">{count} {count === 1 ? "file" : "files"} changed</span>{/if}
      </div>
    {/if}
    {#if !source || !count && recorded}
      <p role="status">{source === "commit" ? "This commit changed no files." :
        source === "index" ? "No changes in the staging area." :
        source === "head" ? "Both commits have the same files." : "No changes to working files."}</p>
    {:else if failure}
      <p role="alert">{failure} <button class="button small" onclick={() => attempt++}>Retry</button></p>
    {:else if canRead && !recorded}
      <p role="status">Reading saved changes…</p>
    {/if}
    {#if unavailable}
      <WhyNote text="The staging area was not saved on both sides of this step. Its changes are unavailable." warn />
    {/if}
    {#if refs.length || entry.stash || entry.headBefore.branch !== entry.headAfter.branch}
      <div class="refs thin-scroll">
        {#if entry.headBefore.branch !== entry.headAfter.branch}
          <div>HEAD · {entry.headBefore.branch ?? "Detached"} → {entry.headAfter.branch ?? "Detached"}</div>
        {/if}
        {#each refs as ref (ref.name)}
          <div>{ref.name} · {ref.before ? shortId(ref.before) : "New"} → {ref.after ? shortId(ref.after) : "Deleted"}</div>
        {/each}
        {#if entry.stash}<div>Stashes changed · {entry.stash.before.length} → {entry.stash.after.length}</div>{/if}
      </div>
    {/if}
  {:else if comparison.error}
    <p role="alert">{comparison.error} <button class="button small" onclick={retry}>Retry</button></p>
  {:else}
    <p role="status">Comparing with your files…</p>
  {/if}
  {#if diff && count}
    <div class="comparison">
      <CompareChanges bind:this={viewer} embedded comparison={diff} base={live ? "then" : "before"} target={live ? "now" : "after"}
        {color} copy={actions.copy} onPickCommit={() => {}} />
    </div>
  {/if}
  {#if live}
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
  {/if}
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
  .summary .segmented { flex-wrap: wrap; max-width: 100%; }
  .summary .segmented button { padding: var(--space-1) var(--space-2); }
  strong { font-weight: 600; }
  .count { margin-left: auto; }
  .note { color: var(--text2); }
  .refs { max-height: 60px; overflow: auto; padding: var(--space-1) var(--space-3); font-size: var(--text-small); color: var(--text2); overflow-wrap: anywhere; }
  .comparison { position: relative; flex: 1 0 clamp(184px, 24vh, 360px); min-height: 140px; overflow: hidden; }
  p { margin: 0; padding: var(--space-4) var(--space-3); overflow-wrap: anywhere; }
  p[role=alert] { color: var(--red); }
  .buttons { margin-top: var(--space-2); }
  .buttons button:first-child { margin-right: auto; }
</style>
