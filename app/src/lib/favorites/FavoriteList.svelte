<script lang="ts">
  import { tick } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import BranchName from "../BranchName.svelte";
  import FileList from "../FileList.svelte";
  import FileListMode from "../FileListMode.svelte";
  import FileListRow from "../FileListRow.svelte";
  import FileTree from "../FileTree.svelte";
  import LucideIcon from "../LucideIcon.svelte";
  import { openMenuWithKey } from "../changesMenu";
  import { fileTree, openFileAncestors } from "../fileTree";
  import { fullDate, shortId } from "../format";
  import { listView } from "../listView.svelte";
  import { useRepoScope } from "../repoScope";
  import { keyFocus } from "../tabs";
  import { dirty } from "./drafts";
  import FavoritePager from "./FavoritePager.svelte";
  import { favoritePage, kinds, type FavoritePosition, type FavoriteRow, type Kind } from "./selectors";

  let { groups, position = $bindable(), branch, collapsed, fold, select, show, context, onSearch }: {
    groups: Record<Kind, FavoriteRow[]>;
    position: FavoritePosition;
    branch: string | null;
    collapsed: Kind[];
    onSearch: (query: string) => void;
    fold: (kind: Kind) => void;
    select: (id: string, detail: boolean) => void;
    show: (item: FavoriteRow) => void;
    context: (event: MouseEvent, item: FavoriteRow, anchor?: boolean) => void;
  } = $props();

  const { favorites } = useRepoScope();
  const labels = { commit: "Commits", branch: "Branches", file: "Files" };
  let root = $state<HTMLDivElement>();
  const folders = $derived(position.folders);
  const closed = $derived(new SvelteSet(folders));

  function toggle(key: string) {
    position = { ...position, folders: closed.has(key) ? folders.filter(k => k !== key) : [...folders, key] };
  }

  export function restoreScroll() {
    if (root) root.scrollTop = position.scroll;
  }

  function expandedFolders(path: string) {
    const next = new SvelteSet(folders);
    openFileAncestors(next, "files", path);
    return [...next];
  }

  export async function expand(path: string) {
    position = { ...position, folders: expandedFolders(path) };
    await tick();
  }

  export function focus(id = position.id, moveFocus = true) {
    if (!id) return;
    const key = CSS.escape(id);
    const row = root?.querySelector<HTMLButtonElement>(`[data-favorite="${key}"], [data-file-focus="${key}"]`);
    if (row) {
      if (moveFocus) keyFocus(row, true);
      row.scrollIntoView({ block: "nearest" });
    }
  }

  export function move(from: EventTarget | null, delta: number) {
    if (!root) return false;
    const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-favorite], [data-file-focus]"));
    const index = buttons.findIndex(b => b === from);
    const button = buttons[index + delta];
    if (!button) return index !== 0 || delta !== -1;
    const id = button.dataset.favorite ?? button.dataset.fileFocus!;
    if (position.order.includes(id)) select(id, false);
    keyFocus(button);
    return true;
  }

  async function change(kind: Kind, limit: number, id?: string) {
    const top = root?.scrollTop ?? 0;
    const path = id && kind === "file" && groups.file.find(e => e.id === id)?.title;
    position = { ...position, limits: { ...position.limits, [kind]: limit }, folders: path ? expandedFolders(path) : folders };
    await tick();
    if (root) root.scrollTop = top;
    if (id) focus(id);
  }
</script>

{#snippet more(item: FavoriteRow)}
  {const draft = $derived(favorites.drafts.get(item.id))}
  {#if draft && dirty(draft)}
    <span class="draft" role="img" aria-label="Unsaved note" data-tooltip="Unsaved note"><LucideIcon name="pencil" size={13}/></span>
  {/if}
  {#if !item.removed}
    <button class="more" aria-label="Actions for {item.title}" aria-haspopup="menu" data-tooltip="More Actions"
      onclick={e => context(e, item, true)}><LucideIcon name="ellipsis" size={16}/></button>
  {/if}
{/snippet}

{#snippet file(item: FavoriteRow)}
  {#snippet actions()}{@render more(item)}{/snippet}
  {#snippet preview()}{[item.reason, item.note].filter(Boolean).join(" · ")}{/snippet}
  <FileListRow fileKey={item.id} target={{ path: item.title }} selected={position.id === item.id}
    onclick={() => select(item.id, true)} onkeydown={openMenuWithKey} oncontextmenu={e => context(e, item)}
    {actions} preview={item.reason || item.note ? preview : undefined} />
{/snippet}

<div class="list thin-scroll" bind:this={root} onscroll={e => {
  if (e.currentTarget.clientHeight) position = { ...position, scroll: e.currentTarget.scrollTop };
}}>
  {#each kinds as kind (kind)}
    {const items = $derived(groups[kind])}
    {#if items.length}
      {const expanded = $derived(!collapsed.includes(kind))}
      {const limit = $derived(position.limits[kind])}
      {const page = $derived(favoritePage(items, position.id, limit))}
      <div class="heading">
        <button class="group" aria-expanded={expanded} onclick={() => fold(kind)}>
          <LucideIcon name={expanded ? "chevron-down" : "chevron-right"} size={13}/>
          {labels[kind]}<span>{page.total}</span>
        </button>
        {#if kind === "file" && expanded}<FileListMode />{/if}
      </div>
      {#if expanded}
        {#if kind === "file"}
          <FileList variant="history" total={0} externalTrigger sharedMode filter={{ text: "" }} onFilter={next => onSearch(next.text)}>
            {#if listView.tree}
              {const tree = $derived(fileTree(page.visible.map(item => ({ ...item, path: item.title })), "files", closed, item => item.id, "source"))}
              <FileTree rows={tree} row={file} unit="file" onToggle={toggle} enterToggles />
            {:else}
              {#each page.visible as item (item.id)}{@render file(item)}{/each}
            {/if}
          </FileList>
        {:else}
          {#each page.visible as item (item.id)}
            {const chosen = $derived(item.id === position.id)}
            <div class={["entry", { chosen }]}>
              <button class="object-row" data-favorite={item.id} aria-current={chosen ? "true" : undefined}
                onclick={() => select(item.id, true)} ondblclick={() => show(item)}
                onkeydown={openMenuWithKey} oncontextmenu={e => context(e, item)} data-tooltip={item.title}>
                <span class="name">
                  {#if item.key.kind === "commit"}
                    <LucideIcon name="git-commit-horizontal" size={16}/>
                    <span class="title">{item.title}</span><code>{shortId(item.key.oid)}</code>
                  {:else if item.key.kind === "branch"}
                    <LucideIcon name={item.key.ref.startsWith("refs/remotes/") ? "cloud" : "git-branch"} size={16}/>
                    <BranchName name={item.title}/>
                  {/if}
                </span>
                {#if item.reason}<span class="excerpt">{item.reason}</span>
                {:else if item.key.kind === "branch"}
                  <span class="excerpt">{[item.key.ref === "refs/heads/" + branch && branch ? "HEAD" : "",
                    item.fact?.upstream, item.fact?.commitTime != null ? fullDate(item.fact.commitTime) : ""].filter(Boolean).join(" · ")}</span>
                {/if}
                {#if item.note}<span class="excerpt">{item.note}</span>{/if}
              </button>
              {@render more(item)}
            </div>
          {/each}
        {/if}
        <FavoritePager label={labels[kind]} {limit} total={page.total} next={page.next} more={page.more}
          firstAdded={page.firstAdded} change={(n, focus) => change(kind, n, focus)}/>
      {/if}
    {/if}
  {/each}
</div>

<style>
  .list {
    flex: 1;
    overflow: auto;
    overflow-anchor: none;
    padding: 2px 9px 18px;
    --favorite-selection: color-mix(in srgb, var(--accent-text) 7%, var(--side-sel));
    --file-list-inset: 0px;
    --file-list-gap: 0px;
  }
  .heading, .group, .entry, .name, .more, .draft { display: flex; align-items: center; }
  .heading { justify-content: space-between; margin: 9px 0 2px; }
  .heading:first-child { margin-top: 0; }
  .group {
    gap: 5px;
    padding: 0 6px;
    height: 26px;
    color: var(--text2);
    font-size: var(--text-small);
    font-weight: 600;
    border-radius: var(--radius-s);
  }
  .group span { font-weight: 400; margin-left: 2px; font-variant-numeric: tabular-nums; }
  .entry { gap: 7px; border-radius: var(--radius-m); margin-bottom: 1px; padding-right: 6px; }
  .entry:hover, .group:hover, .more:hover { background: var(--hover-wash); }
  .entry.chosen { background: var(--favorite-selection); }
  .object-row { flex: 1; min-width: 0; text-align: left; padding: 7px 0 7px 8px; }
  .name { gap: 6px; font-weight: 500; }
  .title, .excerpt { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  code { color: var(--text2); font: 400 var(--text-caption) var(--mono); margin-left: auto; }
  .excerpt { margin: 3px 0 0 22px; color: var(--text2); font-size: var(--text-small); }
  .draft, .more { flex: none; color: var(--text2); }
  .more { width: 23px; height: 22px; justify-content: center; border-radius: var(--radius-s); }
  .more:hover { color: var(--text); }
  .entry:not(.chosen,:hover,:focus-within) .more,
  .list :global(.diff-list-file:not(.open,:hover,:focus-within) .more) { opacity: 0; }
  .entry:has(.object-row:is(:focus-visible,:global(.key-focus))) { outline: 2px solid var(--accent); outline-offset: -2px; }
  .object-row:is(:focus-visible,:global(.key-focus)) { outline: none; box-shadow: none; }
  .list :global(.history-inline-files) { padding: 0; }
  .list :global(.history-file-list) { --history-file-indent: 8px; }
  /* History uses a raised selection in each theme. Favorites uses the same fill across groups. */
  .list :global(.diff-list-file.open) { background: var(--favorite-selection) !important; box-shadow: none !important; }
</style>
