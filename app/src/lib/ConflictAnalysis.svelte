<script lang="ts">
  import { tick } from "svelte";
  import { useRepoScope } from "./repoScope";
  import Icon from "./LucideIcon.svelte";
  import BrowseCode from "./BrowseCode.svelte";
  import Comparison from "./ConflictComparison.svelte";
  import Origins from "./ConflictOrigins.svelte";
  import { emptyComparison, versionRange, type Inspector, type Version } from "./conflictAnalysis";
  import type { BrowseJump } from "./browseTree";
  import type { Decision } from "./conflicts";
  import type { ConflictRow } from "./conflictRows";
  import type { ConflictDiff, ConflictRevision, ConflictSide } from "./types";
  import { shortId } from "./format";

  const { api } = useRepoScope();

  let {
    side = $bindable(), inspector = $bindable(), rows, active, numbers, roles, ours, theirs, base,
    path, stages, text, baseText, jump, highlightedLines, picked, useBase, close, go, busy, deleted,
  }: {
    side: Version;
    inspector: Inspector | null;
    rows: ConflictRow[];
    active: number;
    numbers: (number | null)[];
    roles: [string, string];
    ours: string;
    theirs: string;
    base: boolean;
    path: string;
    stages: string;
    text: string;
    baseText: string | null | undefined;
    jump: BrowseJump | null;
    highlightedLines?: ReadonlySet<number>;
    picked: Decision[];
    useBase?: (k: number) => void;
    close: () => void;
    go: (k: number) => void;
    busy: boolean;
    deleted: ConflictSide | null;
  } = $props();

  const versions: Version[] = ["base", "ours", "theirs"];
  const views: Inspector["view"][] = ["History", "Blame"];
  const names = $derived({ ours, theirs, base: "Common ancestor" });
  const options = $derived({ base: "Original", ours: "Compare with " + roles[0], theirs: "Compare with " + roles[1] });
  const block = $derived(rows.find(r => r.k === active));
  const used = $derived(picked[active] === "base");
  const replacing = $derived(picked[active] != null && !used);
  const empty = $derived(!block?.base.length && !deleted);
  const origin = $derived(inspector?.side ?? "base");
  const total = $derived(useBase ? picked.length : numbers.length);
  const range = (s: Version) => versionRange(block, s, numbers);
  const current = $derived(range(origin));
  let confirming = $state(false);
  let panel: HTMLDivElement;
  let revisions = $state.raw<Record<Version, ConflictRevision | null>>();
  let problem = $state("");
  let diff = $state.raw<ConflictDiff>();
  let error = $state("");

  $effect(() => {
    active;
    picked;
    confirming = false;
  });

  $effect(() => {
    let live = true;
    revisions = undefined;
    problem = "";
    api.conflictRevisions(path, stages).then(
      ([base, ours, theirs]) => { if (live) revisions = { base, ours, theirs }; },
      (err) => { if (live) problem = String(err); },
    );
    return () => { live = false; };
  });

  $effect(() => {
    if (side === "base" || !base) return;
    let live = true;
    diff = undefined;
    error = "";
    api.conflictComparison(path, stages, side).then(
      (data) => { if (live) diff = data; },
      (err) => { if (live) error = String(err); },
    );
    return () => { live = false; };
  });

  function location(s: Version) {
    const at = range(s);
    if (!at) return "Line unavailable";
    if (at.end < at.start) return "No lines";
    return at.start === at.end ? "Line " + at.start : "Lines " + at.start + "–" + at.end;
  }

  function unavailable(s: Version) {
    if (!useBase) return "Select a conflict in the block editor";
    const at = range(s);
    if (!at || at.start > at.end) return "No lines in this version";
    if (problem) return problem;
    if (!revisions) return "Identifying version…";
    return revisions[s] ? "" : "No matching commit for this version";
  }

  function open(s: Version, view: Inspector["view"]) {
    inspector = { side: s, view };
    confirming = false;
    void tick().then(() => panel.querySelector<HTMLButtonElement>(".back")?.focus({ preventScroll: true }));
  }

  function back() {
    if (!inspector) return;
    const action = inspector.side + inspector.view;
    inspector = null;
    void tick().then(() => panel.querySelector<HTMLButtonElement>('[data-action="' + action + '"]')?.focus({ preventScroll: true }));
  }

  function viewKey(event: KeyboardEvent) {
    if (!inspector || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    const view = inspector.view === "History" ? "Blame" : "History";
    inspector = { ...inspector, view };
    panel.querySelector<HTMLButtonElement>('[data-view="' + view + '"]')?.focus();
  }

  function key(event: KeyboardEvent, s: Version) {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    side = versions[(versions.indexOf(s) + (event.key === "ArrowRight" ? 1 : 2)) % 3];
    confirming = false;
    panel.querySelector<HTMLButtonElement>('[data-version="' + side + '"]')?.focus();
  }
</script>

{#snippet label(s: Version)}
  <div class="label">
    <Icon name={s === "base" ? "layers" : "git-branch"} size={15} />
    <strong data-tooltip={names[s]}>{names[s]}</strong>
    {#if s === "base" && revisions?.base}
      <span class="mono sha" data-tooltip={revisions.base.rev}>{shortId(revisions.base.rev)}</span>
    {/if}
  </div>
{/snippet}

{#snippet source(s: Version)}
  <div class="source">
    {@render label(s)}
    <div class="tools">
      {#each views as action}
        <button class="button small text" data-action={s + action}
          data-tooltip={unavailable(s) || action + " · " + names[s] + " · " + location(s)}
          disabled={!!unavailable(s)} onclick={() => open(s, action)}>
          <Icon name={action === "History" ? "history" : "user"} size={14} />{action}
        </button>
      {/each}
    </div>
  </div>
{/snippet}

<div class="analysis base" role="dialog" aria-label="Conflict analysis" bind:this={panel}>
  <div class="top">
    {#if inspector}
      <div class="label">
        {#if !inspector.direct}
          <button class="toolbar-control back" aria-label="Back to Base" data-tooltip="Back to Base" onclick={back}><Icon name="arrow-left" size={17} /></button>
        {/if}
        {@render label(origin)}
      </div>
      <div class="segmented" role="radiogroup" aria-label="Line details">
        {#each views as view}
          <button aria-checked={inspector.view === view} role="radio" data-view={view}
            tabindex={inspector.view === view ? 0 : -1} onkeydown={viewKey}
            onclick={() => { if (inspector) inspector = { ...inspector, view }; }}>{view}</button>
        {/each}
      </div>
    {:else}
      <div class="label"><Icon name="layers" size={17} /><strong>Base</strong></div>
      <div class="segmented" role="radiogroup" aria-label="Compare Base">
        {#each versions as s}
          <button data-version={s} role="radio" aria-checked={side === s} tabindex={side === s ? 0 : -1}
            onclick={() => { side = s; confirming = false; }} onkeydown={e => key(e, s)}>{options[s]}</button>
        {/each}
      </div>
    {/if}
    <button class="toolbar-control close" data-tooltip="Close (Esc)" aria-label="Close" onclick={close}><Icon name="x" size={17} /></button>
  </div>
  {#if inspector}
    {const revision = $derived(revisions?.[origin])}
    {#if revision && current && !unavailable(origin)}
      {#key origin + active}
        <Origins {revision} range={current} view={inspector.view}
          history={() => { if (inspector) inspector = { ...inspector, view: "History" }; }} />
      {/key}
    {:else}
      <p>{unavailable(origin)}</p>
    {/if}
  {:else}
    <div class="sources">
      {@render source("base")}
      {#if side !== "base"}{@render source(side)}{/if}
    </div>
    {#if side === "base"}
      {#if baseText === undefined}<p>Loading common ancestor…</p>
      {:else if baseText === null}<p>Common ancestor unavailable for this file.</p>
      {:else if !baseText}<p>The common ancestor is empty.</p>
      {:else}
        <BrowseCode {path} {text} {highlightedLines} {jump} matches={null} at={0} scrollToFind={false} />
      {/if}
    {:else if diff}
      <Comparison hunks={diff.hunks} {path} before={range("base")} after={range(side)}
        empty={emptyComparison(diff, roles[side === "ours" ? 0 : 1])} />
    {:else}
      <p>{error || "Comparing versions…"}</p>
    {/if}
  {/if}
  <div class="foot">
    {#if active >= 0 && total}
      <div class="steps">
        <button class="toolbar-control" aria-label="Previous conflict, including resolved" data-tooltip="Previous conflict, including resolved" disabled={total < 2}
          onclick={() => go((active + total - 1) % total)}><Icon name="chevron-left" size={16} /></button>
        <strong aria-live="polite">Conflict {active + 1} of {total}</strong>
        <button class="toolbar-control" aria-label="Next conflict, including resolved" data-tooltip="Next conflict, including resolved" disabled={total < 2}
          onclick={() => go((active + 1) % total)}><Icon name="chevron-right" size={16} /></button>
      </div>
      <span>{origin === "base" ? "Base" : origin === "ours" ? roles[0] : roles[1]} · {location(origin)}</span>
    {:else}
      <span>Select a conflict to inspect its lines.</span>
    {/if}
    {#if !inspector && block && useBase}
      <div class="tools end">
        {#if confirming}
          <span>{empty ? "Remove both additions?" : "Replace this resolution?"}</span>
          <button class="button small" onclick={() => confirming = false}>Cancel</button>
        {:else if empty}<span>Both sides added lines here</span>{/if}
        <button class="button small primary" disabled={!base || used || busy || baseText == null}
          data-tooltip="Use the common ancestor for this conflict only"
          onclick={() => {
            if ((replacing || empty) && !confirming) confirming = true;
            else useBase?.(active);
          }}>
          <Icon name={used ? "check" : "layers"} size={14} />
          {used ? "Base used" : confirming && empty ? "Remove additions" : "Use Base"}
        </button>
      </div>
    {/if}
  </div>
</div>

<style>
  p { margin: auto; padding: 14px; overflow: auto; }
  .analysis {
    position: absolute;
    top: calc(100% + 6px);
    left: 50%;
    transform: translateX(-50%);
    width: min(948px, 100% - 24px);
    height: min(492px, 65vh);
    background: var(--win);
    color: var(--text2);
    border: 1px solid var(--sep);
    border-radius: 11px;
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    font-size: 12px;
    --toolbar-control-height: 26px;
    user-select: text;
    container-type: inline-size;
  }
  .top, .foot, .label, .source, .sources, .tools, .steps {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-shrink: 0;
    white-space: nowrap;
    user-select: none;
  }
  .top {
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    padding: 10px 12px;
    border-bottom: 1px solid var(--sep);
  }
  .top strong { font-size: 14px; }
  .label { min-width: 0; flex-shrink: 1; overflow: hidden; }
  strong { color: var(--text); font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
  .close { justify-self: end; }
  .segmented > button { padding: 0 12px; height: 26px; font-size: 12px; }
  .sources { gap: 0; border-bottom: 1px solid var(--sep); background: var(--surface-main); }
  .source { flex: 1; min-width: 0; justify-content: space-between; padding: 5px 12px; }
  .source+.source { border-left: 1px solid var(--sep); }
  .tools { gap: 2px; }
  .tools .text { font-size: 12px; padding: 0 7px; gap: 5px; color: var(--text2); }
  .foot { border-top: 1px solid var(--sep); padding: 9px 13px 9px 6px; min-height: 46px; }
  .steps { gap: 2px; font-variant-numeric: tabular-nums; }
  .end { margin-left: auto; gap: 9px; }
  button:disabled { opacity: .5; }
  @container (max-width: 820px) {
    .sources:has(.source+.source) .sha { display: none; }
    .source { padding-inline: 8px; }
    .tools .text { padding: 0 4px; }
    .segmented > button { padding: 0 8px; }
  }
  @container (max-width: 680px) {
    .top { grid-template-columns: 1fr auto; }
    .segmented { grid-row: 2; grid-column: 1/-1; justify-self: center; }
    .source { flex-direction: column; gap: 2px; align-items: start; }
    .end span { white-space: normal; }
    .foot { flex-wrap: wrap; gap: 4px; }
    .foot > span { display: none; }
  }
</style>
