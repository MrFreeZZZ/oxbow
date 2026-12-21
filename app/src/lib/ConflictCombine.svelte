<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { onMount } from "svelte";
  import Icon from "./LucideIcon.svelte";
  import { splitPath } from "./format";
  import { modal } from "./modal";
  import { diffSyntaxTheme } from "./prefs.svelte";
  import { paintWithSyntax } from "./syntax";
  import { syntaxClass } from "./syntaxPaint";
  import { readSyntaxLines, type SyntaxLineRanges } from "./syntaxViewport";
  import type { Combination } from "./conflictCombine";
  import type { ConflictRow } from "./conflictRows";

  let { value, k, path, roles, branches, first, baseLine, at, close, apply, busy }: {
    value: Combination;
    k: number;
    path: string;
    roles: string[];
    branches: string[];
    first: ConflictRow["first"];
    baseLine?: number | null;
    at: number;
    close: () => void;
    apply: () => void;
    busy: boolean;
  } = $props();

  let expanded = $state(false);
  let dialog: HTMLDialogElement;
  let ranges = $state.raw<SyntaxLineRanges>();
  const rows = $derived(expanded ? [0, 1, 2, 3] : [0, 3]);
  const labels = $derived(["Base", ...roles, "Result"]);
  const numbers = $derived([baseLine, first.ours, first.theirs, at]);
  const id = $props.id();

  onMount(() => {
    dialog.showModal();
    dialog.querySelector("h2")?.focus({ preventScroll: true });
    return () => dialog.close();
  });

  $effect(() => {
    const request = new AbortController();
    const lines = value.lines.map(parts => parts.map(p => p.text).join(""));
    void readSyntaxLines(path, lines, request.signal, 2000, (_, read) => {
      ranges = read;
    }, undefined, diffSyntaxTheme()).catch(() => {});
    return () => request.abort();
  });

  const painted = $derived(value.lines.map((parts, i) => {
    const ink = ranges?.(i) ?? [];
    let start = 0;
    return parts.map(part => {
      const offset = start;
      start += part.text.length;
      const marks = ink.filter(r => r.to > offset && r.from < start).map(r => ({
        ...r, from: Math.max(0, r.from - offset), to: Math.min(start, r.to) - offset,
      }));
      return { ...part, pieces: paintWithSyntax(part.text, null, marks, null, true) };
    });
  }));
</script>

<dialog aria-modal="true" bind:this={dialog} {@attach fromAction(modal)} oncancel={close} aria-labelledby={id}>
  <header>
    <div class="tile"><Icon name="git-merge" size={22} /></div>
    <div class="heading">
      <h2 tabindex="-1" {id}>Combine changes</h2>
      <div class="subtitle" data-tooltip={path}>{splitPath(path).name} <span>·</span> Conflict {k + 1}</div>
    </div>
    <button class="toolbar-control" aria-label="Close preview" onclick={close}><Icon name="x" size={16} /></button>
  </header>
  <div class="summary">
    {#each value.edits as edit, i}
      <div class={["change", { incoming: i === 1 }]}>
        <div class="origin">
          <Icon name="git-branch" size={15} />
          <strong>{roles[i]}</strong>
          <span data-tooltip={branches[i]}>{branches[i]}</span>
        </div>
        <div class="delta mono">
          <span data-tooltip={edit.field}>{edit.field}</span>
          <span class="before" data-tooltip={edit.before}>{edit.before || "∅"}</span>
          <Icon name="arrow-right" size={15} />
          <b data-tooltip={edit.after}>{edit.after || "∅"}</b>
        </div>
      </div>
    {/each}
  </div>
  <div class="code" id={id + "-versions"}>
    {#each rows as i (i)}
      <div class={["line", { combined: i === 3 }]}>
        <strong>{labels[i]}</strong>
        <span class="number mono code-line-number">{numbers[i] || "–"}</span>
        <code class="mono">{#each painted[i] as part}{#if part.source && part.text}<span class={{ old: part.source === "base", ours: part.source === "ours", incoming: part.source === "theirs" }}>{part.text}</span>{:else}{#each part.pieces as piece}<span class={syntaxClass(piece)}>{piece.text}</span>{/each}{/if}{/each}</code>
      </div>
    {/each}
  </div>
  <footer>
    <button class="toolbar-control reveal" aria-expanded={expanded} aria-controls={id + "-versions"} onclick={() => expanded = !expanded}>
      <Icon name={expanded ? "chevron-down" : "chevron-right"} size={14} />{expanded ? "Hide source lines" : "Show source lines"}
    </button>
    <div class="actions">
      <button class="button" onclick={close}>Cancel</button>
      <button class="button primary" disabled={busy} onclick={apply}><Icon name="git-merge" size={16} />Combine</button>
    </div>
  </footer>
</dialog>
<style>
  dialog {
    --source: var(--conflict-current);
    width: min(600px,calc(100vw - 32px));
    max-width: 100%;
    max-height: calc(100dvh - 32px);
    margin: auto;
    overflow: auto;
    padding: 22px 22px 18px;
    border-radius: var(--radius-sheet);
    background: linear-gradient(var(--sheet),var(--sheet)),var(--win);
    border: 0.5px solid var(--glass-border);
    color: var(--text);
    box-shadow: var(--shadow-sheet);
    font-size: 13px;
  }
  dialog::backdrop { background: var(--dim); }
  header, footer, .tile, .origin, .actions, .reveal { display: flex; align-items: center; }
  header { gap: 12px; }
  .tile {
    flex: none;
    justify-content: center;
    width: 44px;
    height: 44px;
    border-radius: var(--radius-l);
    color: var(--accent);
    background: color-mix(in srgb,var(--accent) 12%,transparent);
  }
  .heading { min-width: 0; }
  h2 { outline: none; font-size: var(--text-heading); line-height: 1.3; font-weight: 700; margin: 0; }
  .subtitle {
    margin-top: 3px;
    color: var(--text2);
    font-size: var(--text-small);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .subtitle span { margin-inline: 3px; }
  header button { margin-left: auto; align-self: start; margin-right: -5px; }
  .summary { margin: 14px 0 12px; }
  .change {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 165px;
    align-items: center;
    gap: 14px;
    min-height: 35px;
    padding: 5px 8px 5px 2px;
  }
  .incoming { --source: var(--conflict-incoming); }
  .origin { min-width: 0; gap: 8px; }
  .origin :global(svg) { color: var(--source); flex: none; }
  .origin span { color: var(--text2); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  strong { flex: none; font-weight: 600; }
  .delta {
    display: grid;
    align-items: center;
    grid-template-columns: minmax(0, 1fr) minmax(3ch,auto) 15px minmax(3.4ch,auto);
    gap: 7px;
    font-size: var(--code-size);
  }
  .delta :global(svg), .before { color: var(--text2); text-align: right; }
  .delta>* { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .delta b { text-align: center; line-height: 20px; }
  .delta b, .ours, code .incoming {
    font-weight: 600;
    background: color-mix(in srgb,var(--source) 22%,transparent);
    border-radius: var(--radius-xs);
    color: var(--text);
  }
  .code {
    background: var(--text-diff-surface);
    border: 1px solid var(--sep);
    border-radius: var(--radius-l);
    overflow: hidden;
  }
  .line {
    display: grid;
    grid-template-columns: 84px 27px minmax(0, 1fr);
    align-items: baseline;
    padding: 10px 12px;
    font-size: var(--text-small);
  }
  .line:not(.combined) { color: var(--text2); }
  .line+.line { border-top: 1px solid var(--sep); }
  .number { padding-right: 11px; text-align: right; color: var(--text2); }
  code {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    line-height: var(--code-line);
    font-size: var(--code-size);
    user-select: text;
    -webkit-user-select: text;
  }
  .combined { background: color-mix(in srgb,var(--green) 6%,transparent); color: var(--code-fg); }
  .combined strong { color: var(--green); }
  code .old,code .ours, code .incoming {
    padding: 2px 3px;
    margin: 0 -3px;
    border-radius: var(--radius-xs);
  }
  code .old { background: var(--red-soft); color: var(--text); }
  footer { margin-top: 18px; gap: 8px; justify-content: space-between; flex-wrap: wrap; }
  .reveal {
    gap: 4px;
    padding-inline: 4px 8px;
    margin-left: -4px;
    color: var(--text2);
    font-size: var(--text-small);
  }
  .reveal:hover { color: var(--text); }
  .actions { gap: 8px; margin-left: auto; }
  @media (max-width:540px) {
    dialog { padding: 16px; }
    .change { grid-template-columns: minmax(0, 1fr) 134px; gap: 6px; padding-right: 0; }
    .delta { gap: 4px; }
    .origin { display: grid; grid-template-columns: 15px minmax(0, 1fr); gap: 2px 6px; }
    .origin span { grid-column: 2; font-size: var(--text-small); }
    .line { grid-template-columns: auto 1fr; padding: 8px 9px; gap: 4px 8px; }
    .number { text-align: left; }
    code { grid-column: 1/-1; text-wrap: pretty; }
    .summary,footer { margin-top: 12px; }
  }
</style>
