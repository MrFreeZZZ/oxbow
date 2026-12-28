<script lang="ts">
  import { tick, untrack } from "svelte";
  import { openMenuWithKey } from "../changesMenu";
  import { fullDate, lane, shortId } from "../format";
  import LucideIcon from "../LucideIcon.svelte";
  import Menu, { type MenuEntry } from "../Menu.svelte";
  import { useRepoScope } from "../repoScope";
  import { nextSidebarLimit } from "../sidebarLists";
  import type { CompareCommit, FileCommit } from "../types";
  import type { FavoriteDisplay } from "./detail";
  import FavoritePager from "./FavoritePager.svelte";
  import FavoriteStar from "./FavoriteStar.svelte";
  import { cardMenu } from "./menu";

  let { branch, color, display, reveal, jump }: {
    branch: boolean;
    color: number;
    display: FavoriteDisplay;
    reveal: (id: string) => void;
    jump: (oid: string) => void;
  } = $props();

  const scope = useRepoScope();
  const { favorites } = scope;
  const { git } = favorites;
  const label = $derived(branch ? "Recent commits" : "File history");
  const items: (CompareCommit | FileCommit)[] = $derived(branch ? git.recent?.items ?? [] : git.fileHistory?.commits ?? []);
  const more = $derived(branch && !!git.recent?.next);
  let limit = $state(untrack(() => display.limit));
  const next = $derived(nextSidebarLimit(limit, more ? Infinity : items.length));
  let menu = $state.raw<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  let root = $state<HTMLDivElement>();
  let focus = $state<string>();

  $effect(() => {
    if (scope.isActive() && more && items.length < limit && !git.loading && !git.error) untrack(() => git.more());
  });

  $effect(() => {
    if (menu) return git.watchMenu(() => menu = null);
  });

  $effect(() => {
    const id = focus;
    if (!id || !items.some(item => item.id === id)) return;
    void tick().then(() => {
      if (id === focus && scope.isActive()) root?.querySelector<HTMLButtonElement>(`[data-oid="${CSS.escape(id)}"]`)?.focus();
      focus = undefined;
    });
  });

  function target(c: CompareCommit) {
    return { key: { kind: "commit", oid: c.id }, label: c.summary, author: c.authorName, commitTime: c.time } as const;
  }

  function context(event: MouseEvent, c: CompareCommit) {
    event.preventDefault();
    menu = { x: event.clientX, y: event.clientY, entries: [
      { kind: "item", label: "Show in History", icon: "history", run: () => jump(c.id) },
      { kind: "sep" }, ...cardMenu(scope, target(c), reveal),
    ] };
  }
</script>

<div bind:this={root}>
  <h3>{label}</h3>
  {#each items.slice(0, limit) as commit (commit.id)}
    {#if favorites.validOid(commit.id)}
      <!-- Both buttons dispatch the same bubbling contextmenu on Shift+F10. -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="related" oncontextmenu={event => context(event, commit)}>
        <button class="jump" data-oid={commit.id} data-tooltip="Show in History" onclick={() => jump(commit.id)}
          onkeydown={openMenuWithKey}>
          <LucideIcon name="git-commit-horizontal" size={16} color={lane(color)}/>
          <span>
            {commit.summary}
            <span class="meta">{commit.authorName} · {fullDate(commit.time)}</span>
            {#if "path" in commit}
              <span class="meta">{commit.oldPath ? commit.oldPath + " → " : ""}{commit.path}</span>
            {/if}
          </span>
          <code>{shortId(commit.id)}</code>
        </button>
        <FavoriteStar target={target(commit)} {reveal}/>
      </div>
    {/if}
  {/each}
  {#if git.error}
    <p role="alert">{git.error} <button class="button mini" onclick={() => git.retry()}>Try Again</button></p>
  {:else if git.loading}
    <p role="status">Loading…</p>
  {:else if !items.length && (git.recent || git.fileHistory)}
    <p>No commits found.</p>
  {/if}
  {#if items.length}
    <FavoritePager {label} {limit} total={more ? null : items.length} {next}
      more={Math.max(0, next - limit)} firstAdded={items[limit]?.id}
      change={(value, id) => { limit = display.limit = value; focus = id; }}/>
  {/if}
</div>

{#if menu}
  <Menu x={menu.x} y={menu.y} label="Commit actions" entries={menu.entries} onClose={() => menu = null}/>
{/if}

<style>
  h3 { margin: 0 0 8px; font-size: var(--text-body); font-weight: 600; }
  .related, .jump { display: flex; align-items: center; gap: 7px; }
  .related { border-radius: var(--radius-m); padding-right: 5px; }
  .related:hover { background: var(--field); }
  .related:not(:hover,:focus-within) :global(.favorite-star:not(.saved)) { opacity: 0; }
  .jump { flex: 1; text-align: left; padding: 8px; overflow-wrap: anywhere; min-width: 0; }
  .meta, p { display: block; margin-top: 4px; font-size: var(--text-small); color: var(--text2); }
  code { margin-left: auto; font-size: var(--text-caption); font-family: var(--mono); color: var(--text2); }
</style>
