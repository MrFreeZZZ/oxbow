<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { stopped } from "./api";
  import { tick, untrack } from "svelte";
  import { useRepoScope } from "./repoScope";
  import { compareLabel, isCompareSha, quoteGitArg } from "./compareRefs";
  import type { CompareMode, Comparison, History, HistoryRow } from "./types";
  import { shortId } from "./format";
  import { withKeys } from "./keys";
  import { popoverEscape } from "./popoverEscape";
  import { combo } from "./shortcuts";
  import LucideIcon from "./LucideIcon.svelte";
  import Spinner from "./Spinner.svelte";
  import RefPicker from "./RefPicker.svelte";
  import CompareResults from "./CompareResults.svelte";

  import { commitSubject, comparisonTip, tracksBranch, scopeIcon, scopeLabel, type CompareLocation, type WorkingScope } from "./customComparison";
  import { workingSnapshotChanged, type PreparedDiff } from "./compareView";
  import WorkingScopeMenu from "./WorkingScopeMenu.svelte";
  import ExcludedConflicts from "./ExcludedConflicts.svelte";

  const scope = useRepoScope();
  const { api } = scope;
  let { history, base, target, mode, version, request = 0, workingVersion = 0, onReady, onFailed, colorOf, lookup, canSplit, onSplit,
    custom, onChange, copy, panelWidth, onGrip, onResize, layout = $bindable("both") }: {
    custom?: CompareLocation["custom"];
    history: History; base: string; target: CompareLocation["target"]; mode: CompareMode; version: number;
    request?: number; workingVersion?: number; onReady?: (mode: CompareMode) => void; onFailed?: () => void;
    colorOf: (name: string) => number;
    lookup: (id: string) => HistoryRow | undefined;
    canSplit: (id: string) => boolean;
    onSplit: (row: HistoryRow, path: string) => void;
    onChange: (next: CompareLocation, summary?: { id: string; text: string }) => void;
    copy: (text: string) => void;
    panelWidth: number; onResize: (delta: number) => void; onGrip: (event: PointerEvent) => void;
    layout?: "both" | "list" | "diff";
  } = $props();

  type Loaded = { key: string; revision?: string; result: Comparison; lane?: string; excluded?: string[]; prepared?: PreparedDiff };
  let loaded = $state.raw<Loaded>();
  let scopeMenu = $state(false);
  let scopeButton = $state<HTMLButtonElement>();
  const instance = $props.id();
  const working = $derived(typeof target === "string" ? null : target.scope);
  const branches = $derived(typeof target === "string" && tracksBranch(base, target));
  const baseId = $derived(comparisonTip(base, history));
  const targetId = $derived(typeof target === "string" ? comparisonTip(target, history) : undefined);
  const checkout = $derived(history.head.branch + ":" + history.head.commit);
  let error = $state<string | null>(null);
  let retry = $state(0);
  let paused = $state(false);
  let newer = $state(false);
  let busy = $state(false);
  let manual = false;
  let laneSeq = 0;
  const pauseLabel = $derived(paused ? "Resume Updates" : "Pause Updates");
  const refreshLabel = $derived(working ? "Refresh Working Copy" : "Refresh Comparison");
  const refreshTip = $derived(withKeys(refreshLabel, combo("reload")) + (newer ? " · New changes available" : ""));
  let commands = $state(false);
  let terminal = $state<HTMLButtonElement>();
  let results = $state<CompareResults>();
  const key = $derived(JSON.stringify([base, target, mode]));
  const result = $derived(loaded?.key === key ? loaded.result : undefined);
  const a = $derived(isCompareSha(base) && result ? result.baseId : base);
  const b = $derived(typeof target === "string" ? isCompareSha(target) && result ? result.targetId : target : "");
  const baseLabel = $derived(compareLabel(a));
  const targetLabel = $derived(working ? "Working Copy · " + scopeLabel(working) : compareLabel(b));
  const tips = $derived((result?.mode ?? mode) === "tips");
  const listLabel = $derived(layout === "diff" ? "Show List" : "Hide List");
  const diffLabel = $derived(layout === "list" ? "Show Diff" : "Hide Diff");

  // Keep the published snapshot alive until the replacement is on screen.
  const release = (lane?: string) => {
    if (lane) void api.stopReads([lane, lane + "-counts", lane + "-page"]).catch(() => {});
  };
  $effect(() => () => release(loaded?.lane));

  // A new comparison starts live. File events and a manual refresh keep the current mode.
  $effect.pre(() => {
    key;
    request;
    paused = false;
    newer = false;
    manual = false;
  });

  function refreshOnce() {
    manual = true;
    retry++;
  }

  export function refreshAfterReload() {
    if (branches || (working && paused)) refreshOnce();
  }

  $effect(() => {
    const current = key;
    const left = base, right = target, selectedMode = mode;
    const previous = untrack(() => loaded);
    const refresh = previous?.key === current && (branches || !!previous.lane);
    // Consume this click once. An interrupted read must not resume itself on tab activation.
    const requested = manual;
    manual = false;
    const checkOnly = refresh && paused && !requested;
    const source = working ? [workingVersion, baseId, checkout] : [baseId, targetId];
    const revision = JSON.stringify([request, retry, source]);
    if ((working || branches) && !scope.isActive()) return;
    if (branches && checkOnly) {
      // History already resolves both refs. Keep the commit lists and diff pinned to the displayed IDs.
      const changed = (baseId !== undefined && baseId !== previous.result.baseId)
        || (targetId !== undefined && targetId !== previous.result.targetId);
      newer = changed;
      if (!changed) error = null;
      return;
    }
    if (refresh && revision === previous.revision) {
      if (branches) error = null;
      return;
    }
    if (!refresh) error = null;
    commands = false;
    let active = true;
    const lane = "working-compare-" + instance + "-" + ++laneSeq;
    let retiring: string | undefined;
    let pending = false;
    async function read() {
      try {
        let next: Loaded;
        busy = !checkOnly;
        pending = true;
        if (typeof right === "string") {
          next = { key: current, revision, result: await api.compare(left, right, selectedMode, lane) };
          if (!active) return;
          release(lane);
        } else {
          const { comparison, unmergedPaths } = await api.compareWorkingTree(left, right.scope, lane);
          if (!active) return;
          if (checkOnly) {
            // Only inspect the tree IDs and exclusions. Keep all pages on the displayed snapshot.
            newer = workingSnapshotChanged(previous.result, previous.excluded ?? [], comparison, unmergedPaths);
            error = null;
            release(lane);
            pending = false;
            return;
          }
          const prepared = refresh ? await results?.prepare(comparison, lane, () => active && pending) : undefined;
          next = { key: current, revision, result: comparison, lane, excluded: unmergedPaths, prepared };
        }
        if (!active) return;
        pending = false;
        retiring = previous?.lane;
        loaded = next;
        newer = false;
        error = null;
        onReady?.(next.result.mode);
        await tick();
        if (!active) return;
        release(retiring);
        retiring = undefined;
      } catch (reason) {
        if (!active) return;
        if (pending) release(lane);
        pending = false;
        if (stopped(reason)) return;
        if (!refresh) {
          loaded = undefined;
          release(previous?.lane);
        }
        error = String(reason);
        onFailed?.();
      } finally {
        if (active) busy = false;
      }
    }
    const timer = refresh && !requested ? setTimeout(read, 100) : undefined;
    if (timer === undefined) void read();
    return () => {
      active = false;
      busy = false;
      clearTimeout(timer);
      release(retiring);
      if (pending) release(lane);
    };
  });

  function change(base: string, target: CompareLocation["target"], next = mode, summary?: { id: string; text: string }) {
    onChange({ base, target, mode: next }, summary);
  }

  function changeScope(scope: WorkingScope) {
    if (scope !== working) change(base, { kind: "workingCopy", scope }, "tips");
  }

  function changeMode(next: CompareMode) {
    if ((next === "tips") !== tips) change(base, target, next);
  }

  // A commit found by search may be outside the loaded graph.
  function subject(id: string) {
    if (!isCompareSha(id)) return;
    return lookup(id)?.summary
      ?? commitSubject(custom, id)
      ?? (result?.mergeBase?.id === id ? result.mergeBase.summary : undefined)
      ?? result?.ahead.find(c => c.id === id)?.summary
      ?? result?.behind.find(c => c.id === id)?.summary;
  }

  function headline(c: Comparison) {
    if (!c.mergeBase) return "No common ancestor. Comparing the two tips directly.";
    const count = (n: number) => n.toLocaleString() + (n === 1 ? " commit" : " commits");
    if (!c.aheadCount && !c.behindCount) return `${targetLabel} and ${baseLabel} point to the same commit.`;
    if (!c.behindCount) return `${targetLabel} is ${count(c.aheadCount)} ahead of ${baseLabel}`;
    if (!c.aheadCount) return `${targetLabel} is ${count(c.behindCount)} behind ${baseLabel}`;
    return `${targetLabel} is ${count(c.aheadCount)} ahead and ${count(c.behindCount)} behind ${baseLabel}`;
  }

  export function escape() {
    return results?.escape() ?? false;
  }

  function closeCommands() {
    commands = false;
    terminal?.focus();
  }

  async function toggleCommands() {
    commands = !commands;
    if (commands) {
      await tick();
      terminal?.parentElement?.querySelector<HTMLButtonElement>(".popup button")?.focus();
    }
  }
</script>

<svelte:window onpointerdown={e => { if (!(e.target instanceof Element) || !e.target.closest(".compare .terminal")) commands = false; }} />

{#snippet updateControls()}
  <div class="updates" role="group" aria-label={working ? "Working Copy updates" : "Comparison updates"}>
    <button class={["toolbar-control", { paused }]} aria-label={pauseLabel} data-tooltip={pauseLabel}
      aria-disabled={busy || !result} onclick={() => { if (!busy && result) paused = !paused; }}>
      <LucideIcon name={paused ? "play" : "pause"} size={16} />
    </button>
    <button class="toolbar-control" aria-label={refreshLabel} data-tooltip={refreshTip}
      aria-busy={busy} aria-disabled={busy} onclick={() => { if (!busy) refreshOnce(); }}>
      {#if busy}<Spinner size={16} />{:else}<LucideIcon name="refresh-cw" size={16} />{/if}
      {#if newer && !busy}<span class="dot" aria-hidden="true"></span>{/if}
    </button>
    <span class="sr-only" role="status">{newer ? "New changes available" : paused ? "Updates paused" : ""}</span>
  </div>
{/snippet}

<div class="compare">
  <div class={["bar", { "live-controls": !!working, branches }]}>
    {#if working}
      <div class="refs working">
        <RefPicker label="Base" value={a} subject={subject(a)} other="" {history} {colorOf} onPick={(id, text) => change(id, target, mode, text ? { id, text } : undefined)} />
        <LucideIcon name="arrow-right" size={15} />
        <div class="scope">
          <button class="toolbar-control toolbar-picker" bind:this={scopeButton} aria-label={targetLabel} aria-haspopup="menu"
            aria-expanded={scopeMenu} onclick={() => scopeMenu = true}>
            <LucideIcon name={scopeIcon(working)} size={15} color="var(--lane-0)" />
            <span>Working Copy</span><strong>{scopeLabel(working)}</strong><LucideIcon name="chevron-down" size={13} />
          </button>
          {@render updateControls()}
        </div>
      </div>
    {:else}
    <div class="refs">
      <RefPicker label="Base" value={a} subject={subject(a)} other={b} {history} {colorOf} onPick={(id, text) => change(id, target, mode, text ? { id, text } : undefined)} />
      <button class="toolbar-control" data-tooltip="Swap" aria-label="Swap Base and Compare" onclick={() => change(b, a)}>
        <LucideIcon name="arrow-left-right" size={16} />
      </button>
      <RefPicker label="Compare" value={b} subject={subject(b)} other={a} {history} {colorOf} onPick={(id, text) => change(base, id, mode, text ? { id, text } : undefined)} />
      {#if branches}{@render updateControls()}{/if}
    </div>
    <div class="segmented" role="radiogroup" aria-label="File comparison mode">
      <button role="radio" disabled={!!result && !result.mergeBase} aria-checked={!tips} onclick={() => changeMode("split")}
        data-tooltip="Compare the common ancestor with the Compare side (git diff A...B)">From Common Ancestor</button>
      <button role="radio" aria-checked={tips} onclick={() => changeMode("tips")}
        data-tooltip="Compare the two snapshots directly (git diff A..B)">Tip to Tip</button>
    </div>
    <div class="terminal">
      <button class="toolbar-control" bind:this={terminal} disabled={!result} aria-expanded={commands} data-tooltip="Git Commands" aria-label="Git Commands" onclick={toggleCommands}>
        <LucideIcon name="square-terminal" size={16} />
      </button>
      {#if commands && result}
        <div class="popup" {@attach fromAction(popoverEscape, () => closeCommands)}>
          <strong>Git Commands</strong>
          {#each [result.command, "git log " + quoteGitArg(a + ".." + b) + " --", "git log " + quoteGitArg(b + ".." + a) + " --", "git merge-base " + quoteGitArg(a) + " " + quoteGitArg(b)] as cmd, i (i)}
            <button data-tooltip="Copy {cmd}" onclick={() => { copy(cmd); closeCommands(); }}>
              <span class="mono">{cmd}</span><LucideIcon name="copy" size={14} />
            </button>
          {/each}
        </div>
      {/if}
    </div>
    {/if}
    <div class="panes" role="group" aria-label="Compare view">
      <button class="bar-button" aria-label={listLabel} data-tooltip={withKeys(listLabel, combo("expand"))} aria-expanded={layout !== "diff"}
        disabled={layout === "list"} onclick={() => layout = layout === "diff" ? "both" : "diff"}>
        <LucideIcon name="panel-left" size={15} paneFilled={layout !== "diff"} />
      </button>
      <button class="bar-button" aria-label={diffLabel} data-tooltip={withKeys(diffLabel, combo("details"))} aria-expanded={layout !== "list"}
        disabled={layout === "diff"} onclick={() => layout = layout === "list" ? "both" : "list"}>
        <LucideIcon name="panel-right" size={15} paneFilled={layout !== "list"} />
      </button>
    </div>
  </div>
  {#if error}
    <p role="alert" class={{ stale: !!result }}>{result ? "This comparison is out of date. " : ""}{error} <button class="button small" onclick={refreshOnce}>Retry</button></p>
  {/if}
  {#if result}
    {#if working}
      {#if loaded?.excluded?.length}<ExcludedConflicts paths={loaded.excluded} />{/if}
    {:else}
    <div class="summary" aria-live="polite">
      <strong class="cut" data-tooltip={headline(result)}>{headline(result)}</strong>
      {#if !tips && result.behindCount && !result.aheadCount}
        <button class="tip" onclick={() => change(base, target, "tips")}>Compare Tip to Tip <LucideIcon name="arrow-right" size={13} /></button>
      {:else if result.from !== result.baseId || !result.mergeBase}
        <span class="range" data-tooltip="Compared snapshots"><span class="cut">{shortId(result.from)}</span><LucideIcon name="arrow-right" size={13} /><span class="cut">{targetLabel}</span></span>
      {/if}
    </div>
    {/if}
    {#if !working && result.baseId === result.targetId}
      <p role="status">There are no changes to show.</p>
    {:else}
      {#key key}
        <CompareResults bind:this={results} comparison={result} workingScope={working} prepared={loaded?.prepared}
          excluded={!!loaded?.excluded?.length} {baseLabel} {targetLabel} {history} {colorOf} {lookup} {canSplit} {onSplit}
          {version} {layout} {panelWidth} {onGrip} {onResize} onOpen={() => { if (layout === "list") layout = "both"; }} />
      {/key}
    {/if}
  {:else if !error}
    <p role="status">Comparing…</p>
  {/if}
</div>

{#if scopeMenu && scopeButton && working}
  <WorkingScopeMenu anchor={scopeButton} selected={working} onPick={changeScope}
    onClose={() => { scopeMenu = false; scopeButton?.focus(); }} />
{/if}

<style>
  .refs.working { gap: 10px; }
  .scope, .updates { display: flex; align-items: center; flex: none; gap: 4px; }
  .updates { gap: 2px; }
  .branches .updates { margin-left: 4px; }
  .updates button { position: relative; width: 30px; padding: 0; }
  .updates .paused { background: var(--side-sel); color: var(--accent-text); }
  .updates [aria-disabled=true] { cursor: default; }
  .dot {
    position: absolute;
    top: 3px;
    right: 3px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent-text);
    box-shadow: 0 0 0 1.5px var(--surface-toolbar);
    pointer-events: none;
  }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .working span { color: var(--text2); }
  .working strong { font-weight: 500; }
  .working button { white-space: nowrap; flex: none; }
  .stale { margin: 6px 12px; font-size: var(--text-small); }
  .compare {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    container: comparison / inline-size;
    --toolbar-control-height: 30px;
  }
  .bar, .refs, .summary, .range, .panes, .tip, .popup button { display: flex; align-items: center; }
  .bar { padding: 8px 12px; gap: 12px; background: var(--surface-toolbar); border-block: 1px solid var(--sep); z-index: 6; }
  .refs { min-width: 0; gap: 4px; flex: 1; }
  .segmented button { height: 26px; padding: 0 11px; font-size: var(--text-small); white-space: nowrap; }
  .segmented button:disabled { opacity: .45; }
  .terminal { position: relative; }
  .terminal button[aria-expanded=true], .popup button:hover { background: var(--side-sel); }
  .popup {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    width: min(460px, calc(100cqw - 90px));
    padding: 6px;
    border: 1px solid var(--glass-border);
    border-radius: var(--radius-xl);
    box-shadow: var(--shadow-pop);
    background: var(--sheet);
    backdrop-filter: blur(32px);
    font-size: var(--text-small);
  }
  .popup strong { display: block; padding: 6px 8px; }
  .popup button { justify-content: space-between; width: 100%; padding: 7px 8px; gap: 8px; border-radius: var(--radius-s); text-align: left; }
  .popup .mono { font-size: var(--text-caption); overflow-wrap: anywhere; user-select: text; }
  .panes { gap: 2px; border-left: 1px solid var(--sep); padding-left: 6px; flex: none; }
  .summary { justify-content: space-between; gap: 12px; padding: 7px 15px; font-size: var(--text-small); border-bottom: 1px solid var(--sep); }
  .range { gap: 6px; max-width: 42%; color: var(--text2); font-family: var(--mono); font-size: var(--text-caption); }
  .cut { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; min-width: 0; }
  .tip { gap: 4px; color: var(--accent); font-weight: 500; white-space: nowrap; }
  .tip:hover { text-decoration: underline; }
  p { text-align: center; margin: 24px 12px; color: var(--text2); overflow-wrap: anywhere; }
  @container comparison (max-width: 850px) {
    .bar { gap: 6px; padding: 8px; }
    .segmented button { padding: 0 7px; }
    .refs { gap: 0; }
    .bar.branches { flex-wrap: wrap; }
    .branches .refs { flex-basis: 100%; }
    .branches .refs :global(.picker) { min-width: 0; }
    .branches .terminal { margin-left: auto; }
  }
  @container comparison (max-width: 690px) {
    .bar { flex-wrap: wrap; }
    .refs { flex-basis: 100%; }
    .refs :global(.picker) { min-width: 0; }
    .terminal { margin-left: auto; }
    .summary { padding: 6px 10px; }
    .range { display: none; }
    .refs.working { flex-basis: 0; }
  }
  @container comparison (max-width: 560px) {
    .bar.live-controls { gap: 4px; padding: 6px; }
    .refs.working { gap: 4px; }
    .refs.working :global(.picker) { min-width: 100px; }
    .live-controls .panes { display: none; }
  }
  @container comparison (max-width: 410px) {
    .refs.working { flex-wrap: wrap; }
    .segmented button { font-size: var(--text-caption); padding: 0 6px; }
    .terminal .toolbar-control { padding: 0; min-width: 22px; }
    .panes { padding-left: 2px; gap: 0; }
  }
</style>
