<script lang="ts">
  import { tick } from "svelte";
  import { useRepoScope } from "./repoScope";
  import { compareLabel, isCompareSha, quoteGitArg } from "./compareRefs";
  import type { CompareMode, Comparison, History, HistoryRow } from "./types";
  import { shortId } from "./format";
  import { withKeys } from "./keys";
  import { popoverEscape } from "./popoverEscape";
  import { combo } from "./shortcuts";
  import LucideIcon from "./LucideIcon.svelte";
  import RefPicker from "./RefPicker.svelte";
  import CompareResults from "./CompareResults.svelte";

  const { api } = useRepoScope();
  let { history, base, target, mode, version, colorOf, lookup, canSplit, onSplit,
    onChange, copy, panelWidth, onGrip, onResize, layout = $bindable("both") }: {
    history: History; base: string; target: string; mode: CompareMode; version: number;
    colorOf: (name: string) => number;
    lookup: (id: string) => HistoryRow | undefined;
    canSplit: (id: string) => boolean;
    onSplit: (row: HistoryRow, path: string) => void;
    onChange: (next: { base: string; target: string; mode: CompareMode }) => void;
    copy: (text: string) => void;
    panelWidth: number; onResize: (delta: number) => void; onGrip: (event: PointerEvent) => void;
    layout?: "both" | "list" | "diff";
  } = $props();

  let loaded = $state.raw<{ key: string; result: Comparison }>();
  let error = $state<string | null>(null);
  let retry = $state(0);
  let commands = $state(false);
  let terminal = $state<HTMLButtonElement>();
  let results = $state<CompareResults>();
  const key = $derived(JSON.stringify([base, target, mode]));
  const result = $derived(loaded?.key === key ? loaded.result : undefined);
  const a = $derived(isCompareSha(base) && result ? result.baseId : base);
  const b = $derived(isCompareSha(target) && result ? result.targetId : target);
  const baseLabel = $derived(compareLabel(a));
  const targetLabel = $derived(compareLabel(b));
  const tips = $derived((result?.mode ?? mode) === "tips");
  const listLabel = $derived(layout === "diff" ? "Show List" : "Hide List");
  const diffLabel = $derived(layout === "list" ? "Show Diff" : "Hide Diff");

  $effect(() => {
    const request = key;
    version;
    retry;
    error = null;
    commands = false;
    let active = true;
    api.compare(base, target, mode).then(c => {
      if (active) loaded = { key: request, result: c };
    }, reason => {
      if (!active) return;
      loaded = undefined;
      error = String(reason);
    });
    return () => { active = false; };
  });

  function change(base: string, target: string, next = mode) {
    onChange({ base, target, mode: next });
  }

  // A commit found by search may be outside the loaded graph.
  function subject(id: string) {
    if (!isCompareSha(id)) return;
    return lookup(id)?.summary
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

<svelte:window onpointerdown={e => { if (!(e.target as Element).closest(".compare .terminal")) commands = false; }} />

<div class="compare">
  <div class="bar">
    <div class="refs">
      <RefPicker label="Base" value={a} subject={subject(a)} other={b} otherId={result?.targetId} {history} {colorOf} onPick={x => change(x, target)} />
      <button class="toolbar-control" data-tooltip="Swap" aria-label="Swap Base and Compare" onclick={() => change(target, base)}>
        <LucideIcon name="arrow-left-right" size={16} />
      </button>
      <RefPicker label="Compare" value={b} subject={subject(b)} other={a} otherId={result?.baseId} {history} {colorOf} onPick={y => change(base, y)} />
    </div>
    <div class="segmented" role="radiogroup" aria-label="File comparison mode">
      <button role="radio" disabled={!!result && !result.mergeBase} aria-checked={!tips} onclick={() => change(base, target, "split")}
        data-tooltip="Compare the common ancestor with the Compare side (git diff A...B)">From Common Ancestor</button>
      <button role="radio" aria-checked={tips} onclick={() => change(base, target, "tips")}
        data-tooltip="Compare the two snapshots directly (git diff A..B)">Tip to Tip</button>
    </div>
    <div class="terminal">
      <button class="toolbar-control" bind:this={terminal} disabled={!result} aria-expanded={commands} data-tooltip="Git Commands" aria-label="Git Commands" onclick={toggleCommands}>
        <LucideIcon name="square-terminal" size={16} />
      </button>
      {#if commands && result}
        <div class="popup" use:popoverEscape={closeCommands}>
          <strong>Git Commands</strong>
          {#each [result.command, "git log " + quoteGitArg(a + ".." + b) + " --", "git log " + quoteGitArg(b + ".." + a) + " --", "git merge-base " + quoteGitArg(a) + " " + quoteGitArg(b)] as cmd}
            <button data-tooltip="Copy {cmd}" onclick={() => { copy(cmd); closeCommands(); }}>
              <span class="mono">{cmd}</span><LucideIcon name="copy" size={14} />
            </button>
          {/each}
        </div>
      {/if}
    </div>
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
    <p role="alert">{error} <button class="button small" onclick={() => retry++}>Retry</button></p>
  {:else if result}
    <div class="summary" aria-live="polite">
      <strong class="cut" data-tooltip={headline(result)}>{headline(result)}</strong>
      {#if !tips && result.behindCount && !result.aheadCount}
        <button class="tip" onclick={() => change(base, target, "tips")}>Compare Tip to Tip <LucideIcon name="arrow-right" size={13} /></button>
      {:else if result.from !== result.baseId || !result.mergeBase}
        <span class="range" data-tooltip="Compared snapshots"><span class="cut">{shortId(result.from)}</span><LucideIcon name="arrow-right" size={13} /><span class="cut">{targetLabel}</span></span>
      {/if}
    </div>
    {#if result.baseId === result.targetId}
      <p role="status">There are no changes to show.</p>
    {:else}
      {#key key}
        <CompareResults bind:this={results} comparison={result} {baseLabel} {targetLabel} {history} {colorOf} {lookup} {canSplit} {onSplit}
          {version} {layout} {panelWidth} {onGrip} {onResize} onOpen={() => { if (layout === "list") layout = "both"; }} />
      {/key}
    {/if}
  {:else}
    <p role="status">Comparing…</p>
  {/if}
</div>

<style>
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
  }
  @container comparison (max-width: 690px) {
    .bar { flex-wrap: wrap; }
    .refs { flex-basis: 100%; }
    .refs :global(.picker) { flex: 1; min-width: 0; }
    .terminal { margin-left: auto; }
    .summary { padding: 6px 10px; }
    .range { display: none; }
  }
  @container comparison (max-width: 410px) {
    .segmented button { font-size: var(--text-caption); padding: 0 6px; }
    .terminal .toolbar-control { padding: 0; min-width: 22px; }
    .panes { padding-left: 2px; gap: 0; }
  }
</style>
