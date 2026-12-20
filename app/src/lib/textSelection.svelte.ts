import { prefs } from "./prefs.svelte";
import { useRepoScope } from "./repoScope";
import { filterChoices, ignoreSpaces } from "./textFilters";

export const defaultFiltersKey = "oxbow.diff.defaultTextFilters";

export function useTextSelection() {
  const { textSelection: selected } = useRepoScope();
  const choices = $derived(filterChoices(prefs.get("oxbow.diff.textFilters")));
  const defaults = $derived(choices.filter(c => prefs.get(defaultFiltersKey).includes(c.id)));
  const active = $derived(choices.filter(c => selected.has(c.id)));
  const atDefaults = $derived(active.length === defaults.length && defaults.every(c => selected.has(c.id)));
  return {
    get ignoring() { return selected.has(ignoreSpaces); },
    get choices() { return choices; },
    get active() { return active; },
    get defaults() { return defaults; },
    get atDefaults() { return atDefaults; },
    get resetLabel() { return defaults.length ? "Reset to Defaults" : "Reset All Filters"; },
    toggle(id: string) {
      if (selected.has(id)) selected.delete(id);
      else selected.add(id);
    },
    disable() { selected.clear(); },
    reset() {
      selected.clear();
      for (const c of defaults) selected.add(c.id);
    },
  };
}
