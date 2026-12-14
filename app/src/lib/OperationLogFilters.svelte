<script lang="ts">
  import { tick } from "svelte";
  import Menu, { type MenuEntry } from "./Menu.svelte";
  import { modal } from "./modal";
  import { datePresets, reflogActions, reflogSources, stepBranches, stepDates, type StepDate } from "./operationLogFilters";
  import { popoverEscape } from "./popoverEscape";
  import { useRepoScope } from "./repoScope";

  const { oplog } = useRepoScope();
  const steps = $derived(oplog.screen.steps);
  const reflog = $derived(oplog.screen.tab === "reflog" ? oplog.screen.reflog : null);
  const filters = $derived(steps.filters);
  const kinds = $derived([...new Set(oplog.entries.map(entry => entry.kind))].sort());
  const branches = $derived([...new Set(oplog.entries.flatMap(stepBranches))].sort());
  const kindName = (kind: string) => kind === "cherry" ? "Cherry-pick" : kind[0].toUpperCase() + kind.slice(1);
  const selected = $derived(reflog?.date ?? steps.date);
  const dateLabel = $derived(typeof selected === "string" ? selected : selected.first + " – " + selected.last);

  let picker = $state.raw<{ anchor: HTMLButtonElement; label: string; entries: MenuEntry[] }>();
  let custom = $state<HTMLButtonElement>();
  let first = $state("");
  let last = $state("");
  let start = $state<HTMLInputElement>();
  const valid = $derived(!!stepDates({ first, last }, new Date()));

  function choices(key: "kind" | "branch", all: string, values: string[]): MenuEntry[] {
    return ["", ...values].map(value => ({
      kind: "item", label: !value ? all : key === "kind" ? kindName(value) : value,
      checked: filters[key] === value, run: () => steps.filters = { ...steps.filters, [key]: value },
    }));
  }

  function moveChoices(key: "source" | "kind", all: string, names: Record<string, string>): MenuEntry[] {
    return ["", ...Object.keys(names)].map(value => ({
      kind: "item", label: names[value] ?? all, checked: reflog?.filters[key] === value,
      run: () => oplog.screen.updateReflog({ [key]: value }),
    }));
  }

  function setDate(date: StepDate) {
    if (reflog) oplog.screen.updateReflog({ date });
    else steps.date = date;
  }

  function dates(anchor: HTMLButtonElement): MenuEntry[] {
    return [
      ...datePresets.map(date => ({
        kind: "item" as const, label: date, checked: selected === date, run: () => setDate(date),
      })),
      {
        kind: "item", label: "Custom Range…", checked: typeof selected !== "string",
        run: async () => {
          first = typeof selected === "string" ? "" : selected.first;
          last = typeof selected === "string" ? "" : selected.last;
          custom = anchor;
          await tick();
          start?.focus();
        },
      },
    ];
  }

  function closeRange() {
    custom?.focus();
    custom = undefined;
  }
</script>

<div class="filters">
  {#if reflog}
    {@render field("Source", reflogSources[reflog.filters.source] ?? "All sources", () => moveChoices("source", "All sources", reflogSources))}
    {@render field("Action", reflogActions[reflog.filters.kind] ?? "All actions", () => moveChoices("kind", "All actions", reflogActions))}
  {:else}
    {@render field("Action", filters.kind ? kindName(filters.kind) : "All actions", () => choices("kind", "All actions", kinds))}
    {@render field("Branch", filters.branch || "All branches", () => choices("branch", "All branches", branches))}
  {/if}
  {@render field("Date", dateLabel, dates)}
</div>

{#snippet field(label: string, value: string, entries: (anchor: HTMLButtonElement) => MenuEntry[])}
  <button class="toolbar-control toolbar-picker" aria-label="{label}: {value}" title={value} aria-haspopup="menu"
    aria-expanded={picker?.label === label}
    onclick={({ currentTarget }) => picker = { anchor: currentTarget, label, entries: entries(currentTarget) }}>
    {#if label === "Date"}
      <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="11" rx="1.5" /><path d="M5 1.5V5M11 1.5V5M2 7h12" /></svg>
    {/if}
    <span>{value}</span>
    <svg class="icon chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>
  </button>
{/snippet}

{#if picker}
  <Menu {...picker} anchored belowAnchor onClose={() => {
    picker?.anchor.focus();
    picker = undefined;
  }} />
{/if}
{#if custom}
  <div class="catcher" role="presentation" onclick={closeRange}></div>
  <div class="range" role="dialog" aria-modal="true" aria-label="Custom Range" use:modal use:popoverEscape={closeRange}>
    <strong>Custom Range</strong>
    <label>From <input type="date" bind:this={start} bind:value={first} /></label>
    <label>Through <input type="date" bind:value={last} /></label>
    {#if first && last && !valid}<span role="alert">End date must be on or after start date.</span>{/if}
    <div>
      <button class="button small" onclick={closeRange}>Cancel</button>
      <button class="button small primary" disabled={!valid} onclick={() => {
        setDate({ first, last });
        closeRange();
      }}>Apply</button>
    </div>
  </div>
{/if}

<style>
  .filters { display: flex; flex: 1 1 310px; max-width: 410px; gap: var(--space-2); }
  .toolbar-picker { flex: 1 1 0; min-width: 0; color: var(--text); justify-content: center; }
  .toolbar-picker span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .toolbar-picker[aria-expanded=true] { background: var(--side-sel); }
  .icon { flex: none; }
  .chevron { width: 12px; }
  .catcher { position: fixed; inset: 0; z-index: 30; }
  .range {
    position: absolute; z-index: 31; top: 100%; right: var(--space-4);
    display: grid; gap: var(--space-2); padding: var(--space-3);
    background: var(--menu-bg); color: var(--menu-fg); border: 0.5px solid var(--menu-border);
    -webkit-backdrop-filter: var(--menu-backdrop); backdrop-filter: var(--menu-backdrop);
    border-radius: var(--radius-xl); box-shadow: var(--shadow-pop);
  }
  .range label, .range div { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
  .range input { font: inherit; color: inherit; background: var(--field); border-radius: var(--radius-s); border: 0; padding: 4px; }
  .range span { color: var(--orange); font-size: var(--text-small); }
  .range div { justify-content: flex-end; }
</style>
