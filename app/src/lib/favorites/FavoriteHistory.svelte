<script lang="ts">
  import { tick, untrack } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import HistoryFileRows from "../HistoryFileRows.svelte";
  import { historyFileTop, type HistoryFilesViewport } from "../historyFiles";
  import { openMenuWithKey } from "../changesMenu";
  import { fullDate, lane, shortId } from "../format";
  import LucideIcon from "../LucideIcon.svelte";
  import Menu, { type MenuEntry } from "../Menu.svelte";
  import { useRepoScope } from "../repoScope";
  import { nextSidebarLimit, SIDEBAR_INITIAL_LIMIT } from "../sidebarLists";
  import type { CompareCommit, FileCommit } from "../types";
  import type { FavoriteDisplay } from "./detail";
  import FavoritePager from "./FavoritePager.svelte";
  import FavoriteStar from "./FavoriteStar.svelte";
  import { favoriteMenu, historyTarget } from "./menu";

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
  const more = $derived(branch && git.moreRecent);
  let limit = $state(untrack(() => display.limit));
  const next = $derived(nextSidebarLimit(limit, more ? Infinity : items.length));
  let menu = $state.raw<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  let root = $state<HTMLDivElement>();
  const estimatedHeight = 52;
  let focus = $state<number>();
  let scroller = $state<HTMLDivElement>();
  let top = $state(0);
  let height = $state(0);
  let start = $state(0);
  let restore = $state(untrack(() => display.scroll));
  const lists: HistoryFilesViewport["lists"] = new Map();
  const view: HistoryFilesViewport = $derived({
    node: scroller, top, height, layout: start, lists, rowHeight: estimatedHeight,
    scrollTo: y => scroller?.scrollTo(0, y),
  });
  const rows = $derived(items.slice(0, limit).map(commit => ({ key: commit.id, commit })));
  const heights = new SvelteMap<string, number>();

  function measure(node: HTMLElement, id: string) {
    const observer = new ResizeObserver(() => {
      if (node.offsetHeight) heights.set(id, node.offsetHeight);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }

  function viewport(node: HTMLElement) {
    if (!branch) return;
    const panel = node.closest<HTMLDivElement>(".scroll")!;
    scroller = panel;
    function update() {
      top = panel.scrollTop;
      height = panel.clientHeight;
      start = node.getBoundingClientRect().top - panel.getBoundingClientRect().top + top;
      if (restore && top >= restore - 1) restore = 0;
    }
    function cancelRestore() { restore = 0; }
    const observer = new ResizeObserver(update);
    observer.observe(panel);
    observer.observe(panel.querySelector(".content")!);
    panel.addEventListener("scroll", update);
    panel.addEventListener("wheel", cancelRestore);
    panel.addEventListener("pointerdown", cancelRestore);
    untrack(update);
    return () => {
      observer.disconnect();
      panel.removeEventListener("scroll", update);
      panel.removeEventListener("wheel", cancelRestore);
      panel.removeEventListener("pointerdown", cancelRestore);
    };
  }

  $effect(() => {
    if (!scope.isActive() || !more || git.loading || git.error || !scroller || !height) return;
    const loaded = items.length;
    const bottom = Math.max(restore, top) + height;
    // Show all removes the cap. Fetch only up to the viewport or a pending keyboard target.
    const needsPage = limit === Infinity
      ? bottom + 400 >= scroller.scrollHeight || (focus ?? -1) >= loaded
      : loaded < limit;
    if (needsPage) untrack(() => git.more());
  });

  $effect(() => {
    if (menu) return git.watchMenu(() => menu = null);
  });

  $effect(() => {
    const index = focus;
    if (index === undefined) return;
    const id = rows[index]?.key;
    if (!id) return;
    void tick().then(async () => {
      if (index !== focus || !scope.isActive()) return;
      const y = historyFileTop(view, id);
      if (y !== undefined && scroller && (y < top || y + estimatedHeight > top + height)) {
        scroller.scrollTop = top = y;
        await tick();
      }
      if (index === focus && scope.isActive()) {
        root?.querySelector<HTMLButtonElement>(`[data-oid="${CSS.escape(id)}"]`)?.focus();
        focus = undefined;
      }
    });
  });

  function resize(value: number, first?: string) {
    focus = first === undefined ? undefined : Number(first);
    restore = 0;
    limit = display.limit = value;
    if (branch && value === SIDEBAR_INITIAL_LIMIT) git.collapse(value);
  }

  function context(event: MouseEvent, c: CompareCommit) {
    event.preventDefault();
    const target = historyTarget(favorites, c);
    if (!target) return;
    menu = { x: event.clientX, y: event.clientY, entries: [
      { kind: "item", label: "Show in History", icon: "history", run: () => jump(c.id) },
      { kind: "sep" }, ...favoriteMenu(scope, target, reveal, "card"),
    ] };
  }
</script>

{#snippet related(commit: CompareCommit | FileCommit)}
  {const target = $derived(historyTarget(favorites, commit))}
  {#if target}
    <!-- Both buttons dispatch the same bubbling contextmenu on Shift+F10. -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="related" oncontextmenu={event => context(event, commit)}
      style:height="auto" {@attach node => branch ? measure(node, commit.id) : undefined}>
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
      <FavoriteStar {target} {reveal}/>
    </div>
  {/if}
{/snippet}

<div bind:this={root} {@attach viewport}>
  <h3>{label}</h3>
  {#if branch}
    <HistoryFileRows {rows} {view} heightOf={row => heights.get(row.key) ?? estimatedHeight}>
      {#snippet row(item)}{@render related(item.commit)}{/snippet}
    </HistoryFileRows>
  {:else}
    {#each rows as row (row.key)}{@render related(row.commit)}{/each}
  {/if}
  {#if git.error}
    <p role="alert">{git.error} <button class="button mini" onclick={() => git.retry()}>Try Again</button></p>
  {:else if git.loading}
    <p role="status">Loading…</p>
  {:else if !items.length && (git.recent || git.fileHistory)}
    <p>No commits found.</p>
  {/if}
  {#if items.length}
    <FavoritePager {label} {limit} total={more ? null : items.length} {next}
      more={limit === Infinity ? 0 : Math.max(0, next - limit)} firstAdded={String(limit)} change={resize}/>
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
