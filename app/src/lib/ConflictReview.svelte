<script lang="ts">
  import { onMount } from "svelte";
  import Comparison from "./ConflictComparison.svelte";
  import Icon from "./LucideIcon.svelte";
  import HistoryIcon from "./HistoryIcon.svelte";
  import PathName from "./PathName.svelte";
  import { analysisDiff, emptyComparison, type Version } from "./conflictAnalysis";
  import { changeRanges, type Origin, type ReviewDraft } from "./conflictReview";
  import { useRepoScope } from "./repoScope";
  import { withKeys } from "./keys";
  import { combo, pressed, saveResolution } from "./shortcuts";
  import type { ConflictDiff } from "./types";

  let { path, stages, roles, ours, theirs, target, base, draft, pending, busy, stage, back }: {
    path: string;
    stages: string;
    roles: [string, string];
    ours: string;
    theirs: string;
    target: string;
    base: boolean;
    draft: ReviewDraft;
    pending: number;
    busy: boolean;
    stage: () => void;
    back: () => void;
  } = $props();

  const scope = useRepoScope();
  const versions = $derived<Version[]>(base ? ["ours", "theirs", "base"] : ["ours", "theirs"]);
  const names = $derived({ ours, theirs, base: "Common ancestor" });
  const labels = $derived({ ours: roles[0], theirs: roles[1], base: "Base", both: "Combined", manual: "Edited", pending: "Unresolved" });
  const tones = {
    ours: "var(--conflict-current)", theirs: "var(--conflict-incoming)", base: "var(--text2)",
    both: "linear-gradient(180deg,var(--conflict-current) 50%,var(--conflict-incoming) 50%)",
    manual: "var(--accent)", pending: "var(--orange)",
  };
  let side = $state<Version>("ours");
  let current = $state(0);
  let controls: HTMLDivElement;
  let loaded = $state.raw<{ draft: ReviewDraft; side: Version; diff: ConflictDiff }>();
  let error = $state("");
  const diff = $derived(loaded?.draft === draft && loaded.side === side ? loaded.diff : undefined);
  const hunks = $derived(diff?.hunks);
  const stats = $derived(hunks && analysisDiff(path, hunks).file);
  const ranges = $derived(changeRanges(hunks?.[0]));
  const total = $derived(ranges.length);
  // Raw stage picks may join two unterminated lines. Never shift the markers
  // onto unrelated lines when the resulting file has different boundaries.
  const sources = $derived(hunks?.length && hunks[0].newLines === draft.origins.length ? draft.origins : []);
  const origins = $derived((Object.keys(tones) as Origin[]).filter(s => sources.includes(s)));
  const canStage = $derived(!!hunks && !pending && !busy);

  $effect(() => {
    const snapshot = draft;
    const version = side;
    let live = true;
    current = 0;
    error = "";
    loaded = undefined;
    scope.api.conflictReview(path, stages, version === "base" ? null : version, snapshot.picks, snapshot.text).then(
      diff => { if (live) loaded = { draft: snapshot, side: version, diff }; },
      err => { if (live) error = String(err); },
    );
    return () => { live = false; };
  });

  function lineMarker(n: number) {
    const kind = sources[n - 1];
    if (kind) return { origin: kind, color: tones[kind], title: "Line " + n + " · " + labels[kind] };
  }

  export function move(by: 1 | -1) {
    if (!total) return false;
    current = (current + by + total) % total;
    return true;
  }

  function focusVersion() {
    controls.querySelector<HTMLButtonElement>('[data-version="' + side + '"]')?.focus();
  }
  onMount(focusVersion);

  function tabKey(e: KeyboardEvent) {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    side = versions[(versions.indexOf(side) + step + versions.length) % versions.length];
    focusVersion();
  }

  function keys(e: KeyboardEvent) {
    if (!scope.isActive() || scope.confirm.request || e.isComposing || !controls?.getClientRects().length) return;
    if ((e.target as HTMLElement)?.closest("input,textarea,[role=dialog]")) return;
    const save = saveResolution(e);
    if (!save && e.key !== "Escape" && !pressed("undo", e) && !pressed("redo", e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key === "Escape") back();
    else if (save && canStage && !e.repeat) stage();
  }
  let barHeight = $state(0);
  export function footerHeight() {
    return barHeight;
  }
</script>

<svelte:window onkeydowncapture={keys} />
<section class="review" aria-label="Review Result">
  <header>
    <div class="identity">
      <Icon name="file-diff" size={18}/><strong>Review Result</strong>
      <span class="rule"></span>
      <span class="filename" data-tooltip={path}><HistoryIcon {path}/><PathName {path} nameFirst strong/></span>
    </div>
    <div class="segmented" role="radiogroup" aria-label="Compare Result with" bind:this={controls}>
      {#each versions as version}
        <button role="radio" data-version={version} tabindex={version === side ? 0 : -1}
          aria-checked={side === version} onkeydown={tabKey} onclick={() => side = version}>
          {labels[version]}
        </button>
      {/each}
    </div>
    <div class="step">
      {#if stats}
        <span class="stats"><b>+{stats.additions}</b> <em>−{stats.deletions}</em></span>
        <span class="rule"></span>
      {/if}
      <button class="toolbar-control" data-tooltip={withKeys("Previous Change", combo("previousChange"))} aria-label="Previous Change"
        disabled={total < 2} onclick={() => move(-1)}><Icon name="arrow-up" size={18}/></button>
      <span aria-live="polite">{total ? current + 1 : 0} of {total}</span>
      <button class="toolbar-control" data-tooltip={withKeys("Next Change", combo("nextChange"))} aria-label="Next Change"
        disabled={total < 2} onclick={() => move(1)}><Icon name="arrow-down" size={18}/></button>
    </div>
  </header>
  <div class="heads">
    <div class="head" style:--lane={tones[side]}>
      <Icon name={side === "base" ? "layers" : "git-branch"} size={15}/>
      <strong>{names[side]}</strong><span>{labels[side]}</span>
    </div>
    <div class="head" style:--lane={pending ? "var(--orange)" : "var(--green)"}>
      <Icon name="pencil" size={15}/><strong>Result {target}</strong><span>Working draft</span>
      <span class="spacer"></span>
      <span class={["state", { warning: pending > 0 }]}>
        <Icon name={pending ? "circle-dashed" : "circle-check"} size={14}/>
        {pending ? pending + " unresolved" : "All conflicts resolved"}
      </span>
    </div>
  </div>
  {#if diff}
    <Comparison hunks={diff.hunks} {path} {lineMarker} focus={ranges[current] ?? null}
      empty={emptyComparison(diff, "Result", "Result matches " + labels[side] + ".")} />
  {:else}
    <p role="status" class={{ warning: !!error }}>{error || "Comparing files…"}</p>
  {/if}
  <footer bind:offsetHeight={barHeight}>
    {#if origins.length}
      <div class="legend">
        <span>Line origins</span>
        {#each origins as kind}
          <span><i data-origin={kind} style:background={tones[kind]}></i>{labels[kind]}</span>
        {/each}
      </div>
    {/if}
    <span class="spacer"></span>
    <div class="actions">
      <button class="button" data-tooltip="Back to Editor (Esc)" onclick={back}><Icon name="arrow-left" size={15}/>Back to Editor</button>
      <button class={["button", { primary: !pending }]} disabled={!canStage} onclick={stage}>Save and Stage</button>
    </div>
  </footer>
</section>

<style>
  .review {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    flex: 1;
    --toolbar-control-height: 27px;
  }
  .spacer { flex: 1; }
  .identity, .filename, .step, .stats, .head, footer, .actions, .legend, .legend span, .state {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  header, .heads, footer { flex: none; }
  header {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    align-items: center;
    padding: 9px 13px 10px;
    gap: 14px;
  }
  .identity { font-size: 14px; white-space: nowrap; }
  .filename { gap: 5px; font-size: 13px; overflow: hidden; }
  .identity :global(svg), .head :global(svg) { color: var(--icon); flex: none; }
  strong { font-weight: 600; color: var(--text); }
  .rule { height: 15px; width: 1px; background: var(--sep); margin-inline: 6px; flex: none; }
  .segmented > button { height: 26px; padding: 0 15px; font-size: 12px; min-width: 80px; }
  .step {
    gap: 4px;
    justify-self: end;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    color: var(--text2);
  }
  .stats { gap: 8px; }
  b, em { font-style: normal; font-weight: 600; }
  b, .state { color: var(--green); }
  em { color: var(--red); }
  .warning { color: var(--orange); }
  .heads { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; padding: 0 9px 10px; }
  .head {
    padding: 9px 12px;
    color: var(--text2);
    font-size: 12px;
    border-radius: 9px;
    background: color-mix(in srgb, var(--lane) 16%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--lane) var(--diff-bar-border), transparent);
  }
  .head strong { font-size: 13px; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
  .head > span { white-space: nowrap; }
  .head .state :global(svg) { color: inherit; }
  .head .state { gap: 5px; flex: none; }
  footer { min-height: 50px; border-top: 1px solid var(--sep); padding: 9px 13px; gap: 12px; flex-wrap: wrap; }
  .legend { font-size: 12px; gap: 14px; color: var(--text2); flex-wrap: wrap; }
  .legend span { gap: 5px; }
  i { height: 13px; width: 4px; border-radius: 2px; }
  /* Match the legend to each marker without relying on branch names or colour alone. */
  .review :global(.no.marked::before) {
    top: calc(var(--code-line) / 2);
    left: 8px;
    bottom: auto;
    height: 13px;
    transform: translate(-50%, -50%);
  }
  .review :global(.no[data-origin="theirs"]::before), i[data-origin="theirs"] {
    width: 7px;
    height: 7px;
    border-radius: 50%;
  }
  .review :global(.no[data-origin="manual"]::before), i[data-origin="manual"] {
    width: 8px;
    height: 8px;
    clip-path: polygon(50% 0, 100% 50%, 50% 100%, 0 50%);
  }
  .review :global(.no[data-origin="base"]::before), i[data-origin="base"] { width: 7px; height: 3px; }
  .review :global(.no[data-origin="both"]::before), i[data-origin="both"] {
    width: 7px;
    height: 12px;
    clip-path: polygon(0 0, 100% 0, 100% 42%, 0 42%, 0 58%, 100% 58%, 100% 100%, 0 100%);
  }
  .review :global(.no[data-origin="pending"]::before), i[data-origin="pending"] {
    width: 8px;
    height: 8px;
    clip-path: polygon(50% 0, 100% 100%, 0 100%);
  }
  .actions { gap: 9px; }
  .button { gap: 6px; white-space: nowrap; }
  .button.primary { --theme-button-bg: var(--green); --theme-button-fg: var(--win); }
  p { margin: auto; padding: 16px; overflow-wrap: anywhere; }
  @container (max-width: 940px) {
    .filename :global(.dir), .head .state { display: none; }
    .segmented > button { min-width: auto; padding: 0 11px; }
    .actions { margin-left: auto; }
  }
  @container (720px < width <= 795px) or (max-width: 470px) {
    .identity > strong, .identity > .rule, .identity > :global(svg) { display: none; }
  }
  @container (max-width: 720px) {
    header { grid-template-columns: 1fr auto; gap: 8px; }
    .segmented { grid-row: 2; grid-column: 1 / -1; justify-self: center; }
    .head { padding: 7px 8px; }
    .head > span:not(.state) { display: none; }
    .legend { gap: 9px; }
    .legend > span:first-child { display: none; }
  }
  @container (max-width: 500px) {
    .stats, .step .rule { display: none; }
    .legend { width: 100%; }
    .actions { margin-inline: auto; }
  }
</style>
