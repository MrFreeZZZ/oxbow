<script lang="ts">
  import type { Snippet } from "svelte";
  import ConflictJump from "./ConflictJump.svelte";
  import { mac, withKeys } from "./keys";
  import { combo } from "./shortcuts";
  import type { ChangeMark } from "./conflictNavigation";
  import Icon from "./LucideIcon.svelte";
  import HistoryIcon from "./HistoryIcon.svelte";
  import PathName from "./PathName.svelte";
  import Analysis from "./ConflictAnalysis.svelte";
  import type { Inspector, Version } from "./conflictAnalysis";
  import type { Decision } from "./conflicts";
  import { browseText } from "./browseTree";
  import { baseHighlights, type ConflictRow } from "./conflictRows";
  import type { ConflictSide } from "./types";
  let {
    analysisSide = $bindable(), closePanel, inspector = $bindable(), trigger = $bindable(), useBase, picked, stages, busy,
    finder, center, roles, marks, jumpTo, listOpen = $bindable(),
    path,
    mode,
    deleted,
    count,
    total,
    position,
    ours,
    theirs,
    rows,
    base,
    active,
    baseText,
    numbers,
    showBase = $bindable(),
    auto,
    move,
    apply,
    undo,
    past,
    future,
    reset,
    dirty,
  }: {
    analysisSide: Version;
    inspector: Inspector | null;
    trigger: HTMLButtonElement | undefined;
    closePanel: () => void;
    useBase: (k: number) => void;
    picked: Decision[];
    stages: string;
    busy: boolean;
    finder: Snippet;
    center: number;
    roles: [string, string];
    marks: ChangeMark[];
    jumpTo: (mark: ChangeMark) => void;
    listOpen: boolean;
    path: string;
    mode: "blocks" | "text" | "file";
    deleted: ConflictSide | null;
    count: number;
    total: number;
    position: number;
    ours: string;
    theirs: string;
    rows: ConflictRow[];
    base: boolean;
    active: number;
    baseText: string | null | undefined;
    numbers: (number | null)[];
    showBase: boolean;
    auto: number;
    move: (by: 1 | -1, all?: boolean) => void;
    apply: (side: ConflictSide | "both") => void;
    undo: (redo: boolean) => void;
    past: boolean;
    future: boolean;
    reset: () => void;
    dirty: boolean;
  } = $props();

  $effect(() => {
    if (!showBase || mode !== "blocks") inspector = null;
  });
  const hint = $derived(mode === "blocks" ? " · " + (mac ? "Option" : "Alt") + "-click for all changes" : "");
  const highlightedLines = $derived(showBase ? baseHighlights(rows, numbers) : undefined);
  const text = $derived(showBase && baseText ? browseText(baseText) : "");
  const lineCount = $derived(text.split("\n").length);
  const jump = $derived.by(() => {
    const line = numbers[active];
    return line ? { line: Math.min(line, lineCount), query: "", matchCase: true } : null;
  });
</script>

<nav aria-label="File conflicts" style:--center={center ? center + "px" : "50%"}>
  <strong data-tooltip={path}><HistoryIcon {path} /><PathName {path} nameFirst strong /></strong>
  <div class="actions" role="group" aria-label="All conflicts in this file">
    {#if mode !== "file"}
      <button class="toolbar-control" aria-label="Prev Conflict"
        data-tooltip={withKeys("Previous Unresolved Conflict", combo("previousChange")) + hint}
        disabled={!count && (mode !== "blocks" || !marks.length)}
        onclick={(e) => move(-1, e.altKey)}><Icon name="arrow-up" size={18} /></button>
      {#if total}
        <ConflictJump {marks} roles={mode === "text" ? ["Result", roles[1]] : roles} active={position} jump={jumpTo} bind:open={listOpen} />
      {/if}
      <button class="toolbar-control" aria-label="Next Conflict"
        data-tooltip={withKeys("Next Unresolved Conflict", combo("nextChange")) + hint}
        disabled={!count && (mode !== "blocks" || !marks.length)}
        onclick={(e) => move(1, e.altKey)}><Icon name="arrow-down" size={18} /></button>
      <span class="divider"></span>
      <button
        class="toolbar-control"
        data-tooltip={base ? "Show Base and Compare" : "No common ancestor for this file"}
        aria-label="Base"
        aria-expanded={showBase && !inspector?.direct}
        disabled={!base}
        onclick={(e) => {
          trigger = e.currentTarget;
          showBase = !showBase || !!inspector;
          inspector = null;
        }}><Icon name="layers" size={18} /></button
      >
      <span class="divider"></span>
      {#if mode === "blocks"}
        {#if deleted}
          {#each ["ours", "theirs"] as side}
            {@const remove = side === deleted}
            <button
              class="toolbar-control"
              aria-label={remove ? "Delete File" : "Keep File"} data-tooltip={remove ? "Delete File" : "Keep File"}
              disabled={!picked.includes(null)}
              onclick={() => apply(side as ConflictSide)}
            >
              <Icon name={remove ? "trash-2" : "file"} size={18} />
            </button>
          {/each}
        {:else}
          <button
            class="toolbar-control"
            data-tooltip="Take {ours} for Unresolved Conflicts"
            aria-label="Take Current"
            disabled={!picked.includes(null)}
            onclick={() => apply("ours")}><Icon name="arrow-right" size={18} /></button
          >
          <button
            class="toolbar-control"
            aria-label="Take Both"
            data-tooltip="Take Both for Unresolved Conflicts ({ours} first)"
            disabled={!picked.includes(null)}
            onclick={() => apply("both")}
          >
            <span class="pair"><Icon name="arrow-right" size={18} /><Icon name="arrow-left" size={18} /></span>
          </button>
          <button
            class="toolbar-control"
            data-tooltip="Take {theirs} for Unresolved Conflicts"
            aria-label="Take Incoming"
            disabled={!picked.includes(null)}
            onclick={() => apply("theirs")}><Icon name="arrow-left" size={18} /></button
          >
        {/if}
        <span class="divider"></span>
        <button class="toolbar-control" aria-label="Undo" data-tooltip="Undo" disabled={!past} onclick={() => undo(false)}><Icon name="undo-2" size={18} /></button>
        <button class="toolbar-control" aria-label="Redo" data-tooltip="Redo" disabled={!future} onclick={() => undo(true)}
          ><span class="flip"><Icon name="undo-2" size={18} /></span></button
        >
        <span class="divider"></span>
        <button
          class="toolbar-control"
          data-tooltip="Reset File — restore the original conflicts and automatic changes"
          aria-label="Reset File"
          disabled={!dirty}
          onclick={reset}><Icon name="rotate-ccw" size={18} /></button
        >
      {/if}
      {#if showBase && !listOpen && (base || inspector)}
        <Analysis {rows} {active} {numbers} {roles} {ours} {theirs} {base} {path} {text} {jump} {highlightedLines}
          {stages} {baseText} {picked} {busy} {deleted} useBase={mode === "blocks" ? useBase : undefined}
          bind:side={analysisSide} bind:inspector close={closePanel}
          go={(k) => {
            const mark = marks.find(m => m.k === k);
            if (mark) jumpTo(mark);
          }} />
      {/if}
    {/if}
  </div>
  {#if mode !== "file"}<div class="searchSlot">{@render finder()}</div>{/if}
  <div class="counts">
    {#if auto}<span class="ok summary">{auto} auto-merged</span>{/if}
    <span class:ok={!count} aria-live="polite"
      >{mode === "file" ? "Choose a version" : count ? count + " unresolved" : mode === "text" ? "Review text" : "Ready to stage"}</span
    >
  </div>
</nav>

<style>
  nav {
    padding: 0 10px;
    flex-shrink: 0;
    color: var(--text2);
    font-size: 12px;
    gap: 4px;
  }
  nav strong {
    color: var(--text);
    font-size: 14px;
    font-weight: 600;
  }
  .actions,
  .actions > span {
    display: flex;
    align-items: center;
  }
  .ok {
    color: var(--green);
  }
  .flip {
    transform: scaleX(-1);
  }
  .pair :global(svg + svg) {
    margin-left: -2px;
  }
  .actions .pair {
    display: flex;
    align-items: center;
    gap: 0;
  }
  nav {
    display: grid;
    align-items: center;
    grid-template-columns: minmax(0, 1fr) auto auto;
    column-gap: 12px;
    height: 44px;
    background: var(--surface-main);
    position: relative;
    z-index: 4;
  }
  nav > strong {
    grid-area: 1 / 1;
    max-width: calc(var(--center) - 255px);
    display: flex;
    align-items: center;
    gap: var(--fl-gap);
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .searchSlot {
    grid-area: 1 / 2;
    --search-height: 30px;
  }
  .counts {
    grid-area: 1 / 3;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 10px;
    white-space: nowrap;
  }
  .actions {
    grid-area: 1 / 1 / 2 / -1;
    justify-self: center;
    --button-center: clamp(228px, var(--center), 100% + 20px - 228px);
    margin-right: calc(100% + 20px - 2 * var(--button-center));
    gap: 0;
    --toolbar-control-height: 28px;
  }
  .actions .toolbar-control {
    gap: 0;
  }
  .actions .toolbar-control[aria-expanded="true"] {
    background: var(--field);
  }
  .divider {
    width: 1px;
    height: 14px;
    background: var(--sep);
    margin: 0 6px;
  }
  :global(:root:not([data-contrast="more"])) .divider {
    opacity: 0.7;
  }
  @container (max-width: 780px) {
    .summary {
      display: none;
    }
    .actions .toolbar-control {
      padding-inline: 7px;
    }
  }

  @container (max-width: 1540px) {
    nav { grid-template-columns: minmax(0, calc(var(--center) - 465px)) auto 1fr auto; }
    nav > strong { max-width: 100%; }
    .counts { grid-area: 1 / 2; }
    .searchSlot { grid-area: 1 / 4; }
  }
  @container (max-width: 1130px) {
    nav {
      height: auto;
      grid-template-columns: minmax(0, 1fr) auto auto;
      padding-block: 5px;
    }
    .actions { grid-row: 2; }
    .searchSlot { grid-area: 1 / 3; }
  }
  @container (max-width: 620px) {
    nav { grid-template-columns: 1fr auto; }
    .searchSlot { grid-area: 2 / 1 / 3 / -1; justify-self: center; }
    .actions {
      grid-row: 3;
      --button-center: clamp(198px, var(--center), 100% + 20px - 198px);
    }
    .actions .toolbar-control { padding-inline: 5px; }
    .divider { margin-inline: 3px; }
  }
</style>
