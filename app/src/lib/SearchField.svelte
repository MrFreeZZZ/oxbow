<script lang="ts">
  import SearchControl from "./SearchControl.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import { useRepoScope } from "./repoScope";
  import { shortcut } from "./keys";
  // The toolbar search field: a mode token (Message, Code, Author, File, SHA), the text, and the
  // place of the selected commit among the matches with arrows to the previous and next one.

  import type { HistoryRow } from "./types";
  import { MODES } from "./search.svelte";

  const scope = useRepoScope();
  const { search, nav } = scope;

  let {
    rows,
    matches,
    selected,
    onGo,
    onLeave,
  }: {
    rows: HistoryRow[];
    /** Matching commits in graph order. */
    matches: string[];
    selected: string | null;
    onGo: (id: string) => void;
    /** Escape on an empty field hands the keyboard to the commit list. */
    onLeave?: () => void;
  } = $props();

  let field = $state<SearchControl>();
  const parsed = $derived(search.parsed);
  const label = $derived(MODES.find((m) => m.mode === parsed.mode)?.label ?? "Message");
  const at = $derived(selected ? matches.indexOf(selected) : -1);
  const modes = $derived(MODES.filter((m) => m.mode !== "sha" || search.looksLikeSha || parsed.mode === "sha"));

  export function focus() {
    field?.focus();
  }

  /** The next match below the selected commit, or the previous one above it. */
  export function step(by: 1 | -1) {
    if (!matches.length) return;
    let next: number;
    if (at >= 0) next = (at + by + matches.length) % matches.length;
    else {
      // The selected commit isn't a match: go to the nearest one in that direction.
      const index = selected ? rows.findIndex((r) => r.id === selected) : -1;
      const order = new Map(rows.map((r, i) => [r.id, i]));
      // Matches further down than the loaded history come after every loaded row.
      const below = matches.findIndex((id) => (order.get(id) ?? Infinity) > index);
      next = by === 1 ? (below < 0 ? 0 : below) : below <= 0 ? matches.length - 1 : below - 1;
    }
    onGo(matches[next]);
    search.remember();
  }

  const count = (n: number | null | undefined) => (n === undefined ? "" : n === null ? "…" : n === 1 ? "1 commit" : `${n.toLocaleString()} commits`);
</script>

<SearchControl
  bind:this={field} bind:value={search.input} {label} {at} {step} {onLeave}
  placeholder="Search history" title="Search History" active={search.active}
  busy={search.busy && !search.result} count={matches.length}
  clear={() => search.clear()} onInput={() => search.takePrefix()} onBlur={() => search.remember()}
  onOpen={() => search.countModes(rows)}
>
  {#snippet children(close)}
    <div class="heading">{parsed.text ? `Search “${parsed.text}” in` : "Search in"}</div>
    {#each modes as m (m.mode)}
      <button class={["mode", { on: m.mode === parsed.mode }]} role="menuitemradio" aria-checked={m.mode === parsed.mode} onclick={() => { search.pick(m.mode); close(); }}>
        <span class="check">{#if m.mode === parsed.mode}<LucideIcon name="check" size={14} />{/if}</span>
        <span class="what">
          <span class="name">{m.menu}</span>
          <span class="sub">{m.sub}</span>
        </span>
        {#if parsed.text}<span class="n">{count(search.counts[m.mode])}</span>{/if}
        <span class="flag">{m.flag}</span>
      </button>
    {/each}
    <div class="sep"></div>
    <button
      class="mode"
      role="menuitem"
      onclick={() => {
        close(false);
        nav.quickOpen = true;
      }}
    >
      <span class="check"></span>
      <span class="what">
        <span class="name">Find in a file…</span>
        <span class="sub">pick a file, then search its text and history</span>
      </span>
      {#if shortcut("quickOpen")}<span class="flag">{shortcut("quickOpen")}</span>{/if}
    </button>
    {#if search.recent.length}
      <div class="sep"></div>
      <div class="heading">Recent searches</div>
      {#each search.recent as r (r.mode + r.text)}
        <button
          class="recent"
          role="menuitem"
          onclick={() => {
            search.recall(r);
            close();
          }}
        >
          <LucideIcon name="clock" size={16} color="var(--text2)" />
          <span class="chip">{MODES.find((m) => m.mode === r.mode)?.label}</span>
          <span class="name">{r.text}</span>
        </button>
      {/each}
    {/if}
    <div class="sep"></div>
    <div class="tip">Or start with a prefix: <code>code:</code>, <code>author:</code>, <code>path:</code>, <code>msg:</code></div>
  {/snippet}
</SearchControl>

<style>
  .heading {
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
    padding: 6px 10px 4px;
  }
  .mode,
  .recent {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 10px 0 6px;
    border-radius: var(--radius-m);
    text-align: left;
  }
  .mode {
    min-height: 40px;
  }
  .recent {
    height: 28px;
  }
  .mode:hover,
  .recent:hover {
    background: var(--side-sel);
  }
  .mode.on {
    background: var(--side-sel);
  }
  .check {
    display: grid;
    place-items: center;
    width: 14px;
    font-size: var(--text-small);
    font-weight: 700;
    flex-shrink: 0;
    text-align: center;
  }
  .what {
    flex-grow: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    line-height: 1.25;
  }
  .what .name {
    font-weight: 600;
  }
  .sub {
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .n {
    font-size: var(--text-caption);
    color: var(--text2);
    white-space: nowrap;
  }
  .flag {
    font-family: var(--mono);
    font-size: var(--text-caption);
    color: var(--text2);
    background: var(--field);
    border-radius: var(--radius-s);
    padding: 2px 6px;
    min-width: 52px;
    text-align: center;
  }
  .chip {
    font-size: var(--text-caption);
    font-weight: 600;
    background: var(--field);
    border-radius: var(--radius-s);
    padding: 1px 7px;
  }
  .recent .name {
    flex-grow: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sep {
    height: 1px;
    background: var(--sep);
    margin: 5px 8px;
  }
  .tip {
    font-size: var(--text-caption);
    color: var(--text2);
    padding: 4px 10px 6px;
  }
  .tip code {
    font-family: var(--mono);
    color: var(--text);
  }
</style>
