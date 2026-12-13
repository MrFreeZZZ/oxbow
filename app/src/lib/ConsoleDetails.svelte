<script lang="ts">
  import { tick } from "svelte";
  import CommandWords from "./CommandWords.svelte";
  import ConsoleOutput from "./ConsoleOutput.svelte";
  import ConsoleMatch from "./ConsoleMatch.svelte";
  import { menuIcons } from "./Menu.svelte";
  import { clock, consoleEntryKey, duration, failed, outputOpen, type ConsoleRan } from "./console";
  import { commandStatus, status, type Highlight, type Hit, type Layout, type Shown } from "./consoleView";

  let { entry, name, layout, marks, hit, expanded = $bindable(), flipped = $bindable(), flipWrap, openCopy, copy }: {
    entry: Shown; name: string; layout: Layout; marks: Map<string, Highlight[]>; hit?: Hit;
    expanded: boolean; flipped: Set<string>; flipWrap: () => void;
    openCopy: (event: MouseEvent) => void; copy: (text: string) => void;
  } = $props();

  let pane = $state<HTMLDivElement>();
  const key = $derived(consoleEntryKey(entry));
  const entryState = $derived(status(entry));
  const commands = $derived(entry.commands.map((ran, i) => ({ ran, i })));
  const own = $derived(commands.filter(({ ran }) => !ran.role));
  const helpers = $derived(commands.filter(({ ran }) => ran.role));
  const helperHit = $derived(helpers.some(({ i }) => matched(i)));
  const helperKey = $derived(key + ":h");
  const showHelpers = $derived(helperHit || flipped.has(helperKey) || (layout.helpers && helpers.length > 0));
  const openHelpers = $derived(helperHit || flipped.has(helperKey));

  function matched(i: number) {
    const field = hit?.field;
    return field === "cmd" + i || field === "role" + i || field === "state" + i || field?.startsWith(i + ":");
  }

  function flip(id: string) {
    const next = new Set(flipped);
    if (!next.delete(id)) next.add(id);
    flipped = next;
  }

  $effect(() => {
    const node = pane;
    if (!node || !hit) return;
    let active = true;
    tick().then(() => {
      if (active) node.querySelector("mark.current")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    return () => { active = false; };
  });
</script>

{#snippet text(value: string, field: string)}
  {#if marks.has(field)}<ConsoleMatch text={value} marks={marks.get(field)} />{:else}{value}{/if}
{/snippet}

{#snippet chevron(open: boolean)}
  <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d={open ? "M4 6l4 4 4-4" : "M6 4l4 4-4 4"} /></svg>
{/snippet}

{#snippet command(ran: ConsoleRan, i: number, index: number, helper: boolean)}
  {@const id = key + (helper ? ":h" : ":o") + index}
  {@const count = ran.output?.length ?? 0}
  {@const auto = !helper && (own.length === 1 || outputOpen(entry, ran))}
  {@const open = matched(i) || auto !== flipped.has(id)}
  {@const result = commandStatus(ran, entryState, own.length)}
  {@const ranges = marks.get("cmd" + i)}
  <section class:helper>
    <div class="label" title={ran.role}>
      {#if ran.role}<span>{@render text(ran.role, "role" + i)}</span>{:else}<span>Command</span>{/if}
      {#if result}
        <span class:warning={!helper && entry.failed && failed(ran)}>{@render text(result, "state" + i)}</span>
      {/if}
      {#if layout.duration && (helper || own.length > 1) && !ran.running}<small>{duration(ran.millis)}</small>{/if}
    </div>
    <div class="cmd" title={ran.role}>
      <div class="mono selectable" class:nowrap={!layout.wrap}>
        {#snippet decorate(value: string, offset: number)}
          <ConsoleMatch text={value} marks={ranges} {offset} />
        {/snippet}
        <CommandWords text={ran.display} decorate={ranges ? decorate : undefined} />
      </div>
      <button class="toolbar-control" title="Copy Command" aria-label="Copy Command" onclick={() => copy(ran.display)}>
        <svg class="icon" viewBox="0 0 16 16"><path d={menuIcons.copy} /></svg>
      </button>
    </div>
    {#if count || ran.running}
      <div class="output-label">
        <button class="fold" aria-expanded={!!open} disabled={!count || !!matched(i)} onclick={() => flip(id)}>
          {#if count}{@render chevron(!!open)}{/if}{open || !count ? "Output" : count + (count === 1 ? " line of output" : " lines of output")}
        </button>
        {#if !helper && !index && count}
          <label><input type="checkbox" checked={layout.wrap} onchange={flipWrap} /> Wrap Lines</label>
        {/if}
      </div>
      {#if !count}<p class="mono">Waiting for output…</p>
      {:else if open}<ConsoleOutput lines={ran.output ?? []} numbers={layout.numbers} wrap={layout.wrap} {marks} command={i} />{/if}
    {:else if !helper}
      <p>No output</p>
    {/if}
  </section>
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling of long output) -->
<div class="details" bind:this={pane} role="region" aria-label="Operation details" tabindex="0">
  <div class="heading">
    <h2 class="selectable">{@render text(entry.title, "title")}</h2>
    {#if entryState}<span class="badge" class:warning={entry.failed} class:running={entry.running}>{@render text(entryState, "status")}</span>{/if}
    <button class="toolbar-control toolbar-picker copy" aria-haspopup="menu" onmousedown={event => event.preventDefault()} onclick={openCopy}>
      <svg class="icon" viewBox="0 0 16 16"><path d={menuIcons.copy} /></svg> Copy {@render chevron(true)}
    </button>
    <button class="toolbar-control toolbar-picker" aria-label={expanded ? "Restore Split View" : "Expand Details"}
      title={expanded ? "Restore Split View" : "Expand Details"} onclick={() => expanded = !expanded}>
      <svg class="icon" viewBox="0 0 16 16"><path d={expanded ? menuIcons.split : menuIcons.open} /></svg>
    </button>
  </div>
  <div class="meta selectable" class:gix={entry.gitoxide} class:matched={hit?.field === "repo"}>
    {@render text(name, "repo")}{layout.timestamps ? " · " + clock(entry.time) : ""}{layout.duration && !entry.running ? " · " + duration(entry.millis) : ""}
    {#if entry.gitoxide} · gitoxide{entry.commands.length ? "" : " · no git process"}{/if}
  </div>
  {#if entry.note}<p class="mono selectable">{@render text(entry.note, "note")}</p>{/if}
  {#each own as item, index}
    {@render command(item.ran, item.i, index, false)}
  {/each}
  {#if showHelpers && helpers.length}
    <button class="fold helpers" disabled={helperHit} aria-expanded={openHelpers} onclick={() => flip(helperKey)}>
      {@render chevron(openHelpers)}Supporting commands <small>{helpers.length}</small>
    </button>
    {#if openHelpers}
      {#each helpers as item, index}
        {@render command(item.ran, item.i, index, true)}
      {/each}
    {/if}
  {/if}
</div>

<style>
  .details {
    height: 100%; overflow: auto; padding: 18px 22px;
    background: var(--term); overflow-wrap: anywhere;
  }
  .heading, .label, .cmd, .output-label, .fold, label {
    display: flex; align-items: center; gap: var(--space-2);
  }
  h2 { font-size: var(--text-title); margin: 0; min-width: 0; }
  .copy { margin-left: auto; }
  .badge { background: var(--field); padding: 2px 8px; border-radius: var(--radius-m); white-space: nowrap; font-size: var(--text-small); }
  .warning { color: var(--orange); background: var(--orange-soft); }
  .running { color: var(--accent-ink); background: var(--accent-quiet); }
  .meta, p, small, label { color: var(--text2); font-size: var(--text-small); }
  .meta { margin-top: 5px; }
  section, .helpers { border-top: 1px solid var(--term-border); margin-top: 17px; padding-top: 16px; }
  .label, .fold { font-weight: 600; }
  .fold:not(:disabled):hover { color: var(--accent-ink); }
  .label small, label { margin-left: auto; font-weight: 400; }
  label { gap: 5px; }
  input { accent-color: var(--accent); margin: 0; }
  .cmd { margin: 5px 0; justify-content: space-between; }
  .mono { font: var(--term-size) / var(--term-line) var(--term-font); white-space: pre-wrap; min-width: 0; }
  .nowrap { overflow-x: auto; white-space: pre; }
  .nowrap :global(button.word) { white-space: pre; }
  .output-label { margin: 16px 0 9px; }
  .helpers { width: 100%; }
  .helper { margin-top: 7px; padding: 8px 0 0 15px; }
  .helper .cmd { margin: 0; }
  .helper:not(:has(.output-label)) { display: flex; align-items: center; gap: 8px; }
  .helper:not(:has(.output-label)) .label { order: 2; flex-shrink: 0; max-width: 46%; }
  .helper:not(:has(.output-label)) .cmd { flex: 1; min-width: 0; }
  .helper:not(:has(.output-label)) .cmd button:not(:focus-visible) { opacity: 0; }
  .helper:not(:has(.output-label)):hover .cmd button { opacity: 1; }
  .helper:not(:has(.output-label)) .label span { min-width: 0; overflow-wrap: anywhere; }
  .helper .label { font-weight: 400; }
  .helper .label, .helper .output-label { font-size: var(--text-small); color: var(--text2); }
  .helper .output-label { margin: 4px 0; }
  @media (max-width: 799px) {
    .details { padding: 8px 14px; }
    .meta:not(.matched):not(.gix), section:not(.helper):first-of-type .label:has(> span:only-child) { display: none; }
    section:first-of-type:not(.helper) { border-top: none; margin-top: 0; padding-top: 0; }
    .output-label { border-top: 1px solid var(--term-border); margin: 6px 0; padding-top: 8px; }
    p { margin: 6px 0; }
  }
</style>
