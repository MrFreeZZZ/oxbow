<script lang="ts">
  import SearchControl from "./SearchControl.svelte";
  import Icon, { type LucideName } from "./LucideIcon.svelte";
  import type { SearchArea } from "./conflictNavigation";

  let {
    roles, ours, theirs, matches, at, step, changed, text = $bindable(), area = $bindable(), matchCase = $bindable(),
  }: {
    roles: [string, string];
    ours: string;
    theirs: string;
    matches: Record<SearchArea, number[]>;
    at: number;
    step: (by: 1 | -1) => void;
    changed: () => void;
    text: string;
    area: SearchArea;
    matchCase: boolean;
  } = $props();

  let field = $state<SearchControl>();
  type Mode = { id: SearchArea; label: string; sub: string; prefix: string; icon: LucideName };
  const modes = $derived<Mode[]>([
    { id: "all", label: "All columns", sub: "All three columns", prefix: "all:", icon: "columns-3" },
    { id: "ours", label: roles[0], sub: ours, prefix: roles[0] === "Upstream" ? "upstream:" : "current:", icon: "git-branch" },
    { id: "result", label: "Result", sub: "Merged text and edits", prefix: "result:", icon: "pencil" },
    { id: "theirs", label: roles[1], sub: theirs, prefix: roles[1] === "Your commit" ? "commit:" : "incoming:", icon: "git-branch" },
  ]);
  const label = $derived(modes.find((m) => m.id === area)!.label);

  export function focus() {
    field?.focus();
  }

  function input() {
    const prefix = modes.find((m) => text.slice(0, m.prefix.length).toLowerCase() === m.prefix);
    if (prefix) {
      area = prefix.id;
      text = text.slice(prefix.prefix.length).trimStart();
    }
    changed();
  }
</script>

<SearchControl
  bind:this={field} bind:value={text} {label} {at} {step} active={!!text} count={matches[area].length}
  title="Search File" placeholder="Search file" onInput={input} clear={() => { text = ""; changed(); field?.focus(); }}
>
  {#snippet children(close)}
    <div class="heading">{text ? `Search “${text}” in` : "Search in"}</div>
    {#each modes as m (m.id)}
      {const n = $derived(matches[m.id].length)}
      <button class={["mode", { on: area === m.id }]} role="menuitemradio" aria-checked={area === m.id}
        onclick={() => { area = m.id; changed(); close(); }}>
        <Icon name={m.icon} size={15} color="var(--icon)" />
        <span class="what">
          <strong>{m.label}</strong>
          <span class="sub" data-tooltip={m.sub}>{m.sub}</span>
        </span>
        {#if text}<span class="n">{n.toLocaleString()} {n === 1 ? "match" : "matches"}</span>{/if}
        <code>{m.prefix}</code>
        <span class="check">{#if area === m.id}<Icon name="check" size={15} />{/if}</span>
      </button>
    {/each}
    <div class="sep"></div>
    <button class="mode" role="menuitemcheckbox" aria-checked={matchCase}
      onclick={() => { matchCase = !matchCase; changed(); close(); }}>
      <Icon name="text" size={15} color="var(--icon)" />
      <strong class="what">Match case</strong>
      <span class="check">{#if matchCase}<Icon name="check" size={15} />{/if}</span>
    </button>
    <div class="tip">Or start with a prefix: {#each modes as m, i}{i ? ", " : ""}<code>{m.prefix}</code>{/each}</div>
  {/snippet}
</SearchControl>

<style>
  .heading, .sub, .n, code, .tip {
    color: var(--text2);
    font-size: var(--text-caption);
    white-space: nowrap;
  }
  .heading, .sub {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .heading { padding: 6px 10px 4px; font-weight: 600; }
  .mode {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 40px;
    padding: 4px 10px;
    border-radius: var(--radius-m);
    text-align: left;
  }
  .mode.on, .mode:hover { background: var(--side-sel); }
  .mode :global(svg), .check, .n, code { flex: none; }
  .check { display: flex; width: 15px; color: var(--icon); }
  .what { display: flex; flex-direction: column; min-width: 0; flex: 1; line-height: 1.25; }
  strong { font-weight: 600; }
  code { font-family: var(--mono); }
  .mode code { padding: 2px 6px; background: var(--field); border-radius: var(--radius-s); min-width: 52px; text-align: center; }
  .sep { height: 1px; background: var(--sep); margin: 5px 8px; }
  .tip { padding: 4px 10px 6px; white-space: normal; }
  .tip code { color: var(--text); }
</style>
