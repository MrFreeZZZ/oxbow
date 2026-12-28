<script lang="ts">
  import { untrack } from "svelte";
  import { canAlignReplacements } from "../diffRows";
  import { useRepoScope } from "../repoScope";
  import type { FileChange, HistoryRow } from "../types";
  import type { CommitFile } from "../commitFiles";
  import { commitChanges } from "../commitChanges.svelte.ts";
  import { commitFilePopup } from "../commitFilePopup.svelte";
  import CommitChanges from "../CommitChanges.svelte";
  import Menu from "../Menu.svelte";
  import type { FavoriteDisplay } from "./detail";
  import { favoriteMenu, fileTarget } from "./menu";
  import FavoriteStar from "./FavoriteStar.svelte";

  let { id, summary, row, version, color, display, find, reveal, compare, split, onUnshallow }: {
    find: string | null;
    id: string;
    summary: string;
    row?: HistoryRow;
    version: number;
    color: number;
    display: FavoriteDisplay;
    reveal: (id: string) => void;
    compare: (file: CommitFile) => void;
    split: ((path: string) => void) | null;
    onUnshallow: (() => void) | null;
  } = $props();

  const scope = useRepoScope();
  const { api, nav, favorites } = scope;
  const instance = $props.id();
  let whole = $state(untrack(() => display.whole));
  const changes = commitChanges(api, instance, {
    get id() { return id; },
    get repo() { return nav.repo; },
    get whole() { return whole; },
    get version() { return version; },
    tab: null, ignoring: false, showDetails: true,
  });

  // Reopen only the pages that were visible before leaving this commit.
  $effect(() => {
    const count = changes.diffs.length;
    if (!changes.summary || changes.error) return;
    if (count < display.files && changes.summary.next !== null) untrack(changes.loadMore);
    else display.files = count;
  });

  function target(file: FileChange) {
    return fileTarget(favorites, id, file);
  }

  const popup = commitFilePopup(scope, () => id, file => ({
    summary: changes.detail?.summary ?? summary,
    inHead: favorites.git.inHead, compare, split,
    favorites: favoriteMenu(scope, target(file), reveal, "card"),
  }));
  const menu = $derived(popup.menu);
  $effect(() => {
    if (menu) return favorites.git.watchMenu(popup.close);
  });
</script>

<div aria-label="Diff" class="changes">
  <CommitChanges inline {changes} {id} {color} {find} matchCase={false}
    bind:whole={() => whole, value => whole = display.whole = value}
    fullWidthOneSided alignReplacements={canAlignReplacements(row)}
    {onUnshallow} openFileMenu={popup.openFileMenu} menuPath={menu?.buttonPath ?? null}
    displayMemory={display}>
    {#snippet fileActions(diff)}
      {const favorite = $derived(target(diff.file))}
      {#if favorite}<FavoriteStar target={favorite} {reveal}/>{/if}
    {/snippet}
  </CommitChanges>
</div>

{#if menu}
  <Menu x={menu.x} y={menu.y} alignRight={menu.alignRight} label={menu.label} entries={menu.entries} onClose={popup.close}/>
{/if}

<style>
  .changes { container: favorite-diff / inline-size; border-top: 1px solid var(--sep); }
  .changes :global(.header-container) { margin-left: calc(-1 * var(--diff-rail-inset)); }
  .changes :global(.bar:not(:hover,:focus-within) .favorite-star:not(.saved)) { opacity: 0; }
  @container favorite-diff (width < 420px) {
    .changes :global(.file .bar) { gap: 3px; }
    .changes :global(.file .file-actions) { gap: 0; }
  }
</style>
