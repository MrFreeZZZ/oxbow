<script lang="ts">
  import LucideIcon from "../LucideIcon.svelte";
  import { openMenuWithKey } from "../changesMenu";
  import { useRepoScope } from "../repoScope";
  import type { CardTarget } from "./menu";
  import { keyOf } from "./model";

  let { target, id, removed = false, shared, reveal }: {
    target: CardTarget;
    id?: string;
    removed?: boolean;
    shared?: string;
    reveal: (id: string) => void;
  } = $props();

  const { favorites, favoriteActions } = useRepoScope();
  const saved = $derived(!removed && favorites.starred(target.key));
  const disabled = $derived(removed || saved === null || (target.key.kind === "branch" && !favorites.refsReady));
  const label = $derived(removed ? "Removed in another tab" : disabled ? "Checking favorites…"
    : saved ? "Remove from Favorites" : "Add to Favorites");

  function toggle() {
    if (disabled) return;
    if (id) {
      const entry = favorites.entry(id);
      if (entry && keyOf(entry.key) === keyOf(target.key)) void favoriteActions.remove(id);
    } else void favoriteActions.toggle(target.key, target, reveal);
  }
</script>

<button class={["button mini icon-only favorite-star", { saved }]} {disabled}
  aria-label="{label} · {target.label}" aria-pressed={saved ?? undefined}
  data-tooltip={shared ? label + "\nShared with " + shared : label}
  onkeydown={id ? undefined : openMenuWithKey} onclick={toggle}>
  <LucideIcon name="star" size={16}/>
</button>

<style>
  button { flex: none; color: var(--text2); }
  button.saved { color: var(--favorite); }
  .saved :global(svg) { fill: currentColor; }
</style>
