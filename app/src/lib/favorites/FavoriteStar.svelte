<script lang="ts">
  import LucideIcon from "../LucideIcon.svelte";
  import { openMenuWithKey } from "../changesMenu";
  import { useRepoScope } from "../repoScope";
  import { sharedWith, type CardTarget } from "./menu";
  import { keyOf } from "./model";

  let { target, id, removed = false, shared, reveal, placement, oncontextmenu }: {
    target: CardTarget;
    id?: string;
    removed?: boolean;
    shared?: string;
    reveal?: (id: string) => void;
    placement?: "graph" | "sidebar" | "file";
    oncontextmenu?: (event: MouseEvent) => void;
  } = $props();

  const { favorites, favoriteActions, isActive } = useRepoScope();
  const saved = $derived(!removed && favorites.starred(target.key));
  const disabled = $derived(removed || saved === null || (target.key.kind === "branch" && !favorites.refsReady));
  const partner = $derived(shared ?? sharedWith(favorites, target.key));
  const label = $derived(removed ? "Removed in another tab" : disabled ? "Checking favorites…"
    : saved ? "Remove from Favorites" : "Add to Favorites");

  function toggle(event: MouseEvent) {
    event.stopPropagation();
    if (event.detail > 1 || disabled || !isActive()) return;
    if (id) {
      const entry = favorites.entry(id);
      if (entry && keyOf(entry.key) === keyOf(target.key)) void favoriteActions.remove(id);
    } else void favoriteActions.toggle(target.key, target, reveal);
  }
</script>

<button type="button" class={["button mini icon-only favorite-star", placement, { saved }]} {disabled}
  tabindex={placement === "graph" ? -1 : undefined} {oncontextmenu}
  aria-label="{label} · {target.label}" aria-pressed={saved ?? undefined}
  data-tooltip={partner ? label + "\nShared with " + partner : label}
  onkeydown={id ? undefined : event => openMenuWithKey(event)} onclick={toggle}>
  <LucideIcon name="star" size={placement ? 13 : 16}/>
</button>

<style>
  button { flex: none; color: var(--text2); }
  button.graph, button.file { width: 19px; height: 19px; padding: 0; }
  button.sidebar { width: 23px; height: 22px; padding: 0; position: absolute; right: 13px; top: 3px; }
  button.saved { color: var(--favorite); }
  .saved :global(svg) { fill: currentColor; }
</style>
