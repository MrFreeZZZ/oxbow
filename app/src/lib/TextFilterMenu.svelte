<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { placeDiffOverlay } from "./diffScroll";
  import { prefs } from "./prefs.svelte";
  import { useRepoScope } from "./repoScope";
  import { builtIns, whitespace } from "./textFilters";
  import { defaultFiltersKey, useTextSelection } from "./textSelection.svelte";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import type { LucideName } from "./LucideIcon.svelte";
  import LucideIcon from "./LucideIcon.svelte";

  const scope = useRepoScope();
  const tab = useTextSelection();
  let anchor = $state<HTMLButtonElement>();
  const icons: Record<string, LucideName> = {
    "Normalize JSON": "file-json", "Normalize Embedded JSON": "code-xml",
    "Ignore Timestamps": "clock", "Ignore UUIDs": "key-round",
    "Ignore Whitespace": "space", "Show Invisible Characters": "pilcrow",
  };

  function entries(): MenuEntry[] {
    const choices = tab.choices.map(({ id, label }): MenuEntry => ({
      kind: "item", label, icon: icons[id] ?? "search-code", keepOpen: true,
      checked: scope.textSelection.has(id), accentKeys: true, run: () => tab.toggle(id),
      keys: tab.defaults.some(c => c.id === id) ? "Default" : undefined,
    }));
    const custom = choices.slice(builtIns.length, -whitespace.length);
    const items: MenuEntry[] = [
      { kind: "item", label: tab.resetLabel, icon: "rotate-ccw", iconTone: "orange",
        off: tab.atDefaults, keepOpen: true, run: tab.reset },
    ];
    if (tab.defaults.length) items.push({
      kind: "item", label: "Disable All Filters", icon: "eye-off", iconTone: "orange",
      detail: "Turn off filters in this tab only", off: !tab.active.length, keepOpen: true, run: tab.disable,
    });
    items.push({ kind: "sep" }, {
      kind: "item", label: "Save as Default", icon: "list-checks", iconTone: "accent",
      detail: "Use this selection in new repository tabs", off: !tab.active.length || tab.atDefaults,
      keepOpen: true, run: () => prefs.set(defaultFiltersKey, tab.active.map(c => c.id)),
    });
    if (tab.defaults.length) items.push({
      kind: "item", label: "Clear Default Filters", icon: "x", iconTone: "accent",
      detail: "Keep current tabs unchanged", keepOpen: true, run: () => prefs.reset(defaultFiltersKey),
    });
    const entries: MenuEntry[] = [
      ...items, { kind: "sep" }, { kind: "header", label: "Built-in Filters" },
      ...choices.slice(0, builtIns.length), { kind: "sep" },
      ...(custom.length ? [{ kind: "header" as const, label: "Custom Filters" }, ...custom] : []),
      { kind: "item", label: "Edit Text Filters…", icon: menuIcons.edit, run: () => scope.api.openSettings("diff") },
      { kind: "sep" },
      { kind: "header", label: "Whitespace" },
      ...choices.slice(-whitespace.length),
    ];
    for (const entry of entries) {
      if (entry.kind === "item" && entry.checked) entry.iconTone = "orange";
    }
    return entries;
  }
</script>

<button class="bar-button text-filter" aria-haspopup="menu" aria-expanded={!!anchor} data-tooltip="Text filters for this tab"
  onclick={e => anchor = e.currentTarget}>
  <LucideIcon name="sliders-horizontal" size={14} />
  Text
  {#if tab.active.length}
    <span class={["filter-count", { double: tab.active.length > 9 }]}>{tab.active.length}</span>
  {/if}
  <LucideIcon name="chevron-down" size={11} />
</button>
{#if anchor}
  <!-- Leave the conditional block in the header when its fixed overlay moves out. -->
  <div style:display="contents">
    <div style:display="contents" {@attach fromAction(placeDiffOverlay, () => true)}>
      <Menu {anchor} anchored belowAnchor alignRight label="Text filters" entries={entries()}
        onClose={() => { anchor?.focus({ preventScroll: true }); anchor = undefined; }} />
    </div>
  </div>
{/if}

<style>
  .text-filter {
    width: auto;
    height: 24px;
    gap: var(--space-1);
    padding-inline: var(--space-1);
    color: var(--icon);
    font-size: var(--text-small);
  }
  .filter-count {
    display: inline-grid;
    place-items: center;
    flex: none;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: var(--orange);
    color: var(--win);
    font-size: var(--text-caption);
    font-weight: 700;
    line-height: 1;
    font-variant-numeric: tabular-nums;
  }
  .filter-count.double { width: 18px; height: 18px; }
</style>
