<script lang="ts">
  // The toolbar's branch button: a list of local branches, and picking one checks it out.

  import LucideIcon from "./LucideIcon.svelte";
  import type { History } from "./types";
  import { lane, NO_BRANCH_COLOR, shortId, tint } from "./format";
  import { onNoBranch } from "./branches";
  import { branchAccessibleName, branchTracking } from "./branchAccessibility";
  import BranchTrackingCounts from "./BranchTrackingCounts.svelte";
  import { worktreeOf } from "./worktrees";

  let {
    history,
    colorOf,
    onPick,
  }: {
    history: History;
    colorOf: (name: string) => number;
    onPick: (branch: string) => void;
  } = $props();

  let open = $state(false);
  let query = $state("");
  let field = $state<HTMLInputElement>();
  let active = $state(0);

  // A rebase detaches HEAD, but the branch it is rebasing is the one the user is on.
  const head = $derived(history.head.branch ?? (history.operation?.kind === "rebase" ? history.operation.branch : null));
  /** While an operation is in progress, checking out another branch is refused by git. */
  const busy = $derived(
    history.operation
      ? `Finish or abort the ${history.operation.kind === "cherryPick" ? "cherry-pick" : history.operation.kind === "am" ? "patches" : history.operation.kind} first`
      : history.bisect
        ? `${history.bisect.found ? "Finish" : "Stop"} the bisect first`
        : null,
  );
  /** While bisecting, the button says so instead of "Detached at". */
  const bisecting = $derived(
    history.bisect ? (history.bisect.found ? `Bisect done · ${shortId(history.bisect.found)}` : `Bisecting · ${shortId(history.head.commit ?? "")}`) : null,
  );
  const lost = $derived(onNoBranch(history).length);
  /** While detached: the tag HEAD is at, unless commits were made there since. */
  const detachedAt = $derived.by(() => {
    const commit = history.head.commit;
    if (head || !commit) return null;
    const tag = lost ? null : history.refs.find((r) => r.kind === "tag" && r.target === commit)?.name;
    return tag ?? shortId(commit);
  });
  const time = $derived(new Map(history.rows.map((r) => [r.id, r.time])));
  /** The checked-out branch first, then the rest by latest commit, like the sidebar. */
  const branches = $derived(
    history.refs
      .filter((r) => r.kind === "local")
      .sort((a, b) => Number(b.name === head) - Number(a.name === head) || (time.get(b.target) ?? 0) - (time.get(a.target) ?? 0) || a.name.localeCompare(b.name)),
  );
  const shown = $derived(query.trim() ? branches.filter((b) => b.name.toLowerCase().includes(query.trim().toLowerCase())) : branches);

  function toggle() {
    if (busy) return;
    open = !open;
    query = "";
    active = 0;
    if (open) requestAnimationFrame(() => field?.focus());
  }

  /** Open the list, from the Command Palette. */
  export function show() {
    if (!open) toggle();
  }

  function pick(name: string) {
    open = false;
    if (name !== head) onPick(name);
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      open = false;
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      active = (active + step + shown.length) % Math.max(shown.length, 1);
    } else if (event.key === "Enter" && shown[active]) {
      event.preventDefault();
      pick(shown[active].name);
    }
  }
</script>

<div class="picker">
  <button class={["toolbar-control toolbar-picker", { off: !!busy }]} onclick={toggle} aria-haspopup="menu" aria-expanded={open} data-tooltip={busy ?? (open ? undefined : "Check out a branch")}>
    <LucideIcon name="git-branch" color={head ? lane(colorOf(head)) : lane(NO_BRANCH_COLOR)} />
    <span>{bisecting ?? head ?? (detachedAt ? `Detached at ${detachedAt}` : "No commits")}</span>
    {#if !busy}<LucideIcon name="chevron-down" size={14} color="var(--text2)" />{/if}
  </button>
  {#if open}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="catcher" onclick={() => (open = false)}></div>
    <div class="pop" role="menu" aria-label="Check out branch">
      <label class="search search-control">
        <LucideIcon name="search" size={13} />
        <input bind:this={field} bind:value={query} oninput={() => (active = 0)} onkeydown={onKey} placeholder="Switch to branch…" aria-label="Switch to branch" spellcheck="false" autocomplete="off" />
      {#if query}<button type="button" class="clear" onclick={() => { query = ""; active = 0; }} aria-label="Clear the filter" data-tooltip="Clear the filter"><LucideIcon name="x" size={13} /></button>{/if}
      </label>
      <div class="heading">Local branches</div>
      <div class="list">
        {#each shown as b, i (b.name)}
          {const color = $derived(colorOf(b.name))}
          {const current = $derived(b.name === head)}
          {const tracking = $derived(branchTracking(history, b))}
          {const worktree = $derived(worktreeOf(history, b.name))}
          <button
            role="menuitemradio"
            aria-checked={current}
            aria-label={branchAccessibleName({ name: b.name, current, tracking, worktree })}
            data-tooltip={tracking.title}
            style:background={current ? tint(color) : i === active && query ? "var(--side-sel)" : undefined}
            onclick={() => pick(b.name)}
            onpointerenter={() => (active = i)}
          >
            <span class="dot" style:background={lane(color)}></span>
            <span class={["name", { bold: current }]}>{b.name}</span>
            {#if worktree}<span class="note" data-tooltip="Checked out in {worktree.name}">in {worktree.name}</span>{/if}
            <BranchTrackingCounts ahead={tracking.ahead} behind={tracking.behind} />
            {#if tracking.gone}<span class="note">gone</span>{/if}
            <span class="check" style:color={lane(color)}>{#if current}<LucideIcon name="check" size={14} />{/if}</span>
          </button>
        {:else}
          <div class="empty">No branch matches “{query.trim()}”.</div>
        {/each}
      </div>
      <div class="sep"></div>
      <div class="foot">
        {lost
          ? `The ${lost} ${lost === 1 ? "commit" : "commits"} on no branch stay behind when you switch. Create a branch first to keep them.`
          : "Uncommitted changes move with you to the branch you check out."}
      </div>
    </div>
  {/if}
</div>

<style>
  /* In a narrow toolbar the title gives way first (it shrinks 100 times faster), then this. A
     shrink factor under 1 would leave the picker overflowing once the title is gone. */
  .picker {
    position: relative;
    display: flex;
    min-width: 0;
  }
  .toolbar-picker {
    min-width: 0;
    max-width: 100%;
  }
  .toolbar-picker span {
    color: var(--text);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .catcher {
    position: fixed;
    inset: 0;
    z-index: 19;
  }
  .pop {
    position: absolute;
    left: 0;
    top: calc(100% + 6px);
    z-index: 20;
    width: 300px;
    padding: 6px;
    border-radius: var(--radius-xl);
    background: var(--sheet);
    -webkit-backdrop-filter: blur(30px) saturate(1.8);
    backdrop-filter: blur(30px) saturate(1.8);
    border: 0.5px solid var(--glass-border);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
  }
  .search {
    margin: 0 2px 4px;
  }
  .heading {
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
    padding: 6px 10px 4px;
  }
  .list {
    max-height: 340px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
  }
  .list button {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 28px;
    flex-shrink: 0;
    padding: 0 10px;
    border-radius: var(--radius-m);
  }
  .list button:hover {
    background: var(--side-sel);
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: var(--radius-pill);
    flex-shrink: 0;
  }
  .name {
    flex-grow: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .bold {
    font-weight: 600;
  }
  .note {
    flex-shrink: 0;
    max-width: 35%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .check {
    display: grid;
    place-items: center;
    width: 14px;
    flex-shrink: 0;
    font-size: var(--text-small);
    font-weight: 700;
  }
  .empty {
    padding: 6px 10px;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .sep {
    height: 1px;
    margin: 6px 8px;
    background: var(--sep);
  }
  .foot {
    font-size: var(--text-small);
    color: var(--text2);
    padding: 2px 10px 6px;
    line-height: 1.4;
  }
  .toolbar-picker.off {
    opacity: 0.75;
  }
</style>
