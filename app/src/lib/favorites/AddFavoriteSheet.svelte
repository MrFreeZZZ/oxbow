<script lang="ts">
  import { onDestroy } from "svelte";
  import { fromAction } from "svelte/attachments";
  import { modal } from "../modal";
  import { shortId } from "../format";
  import HistoryIcon from "../HistoryIcon.svelte";
  import LucideIcon from "../LucideIcon.svelte";
  import { useRepoScope } from "../repoScope";
  import type { FavoriteTarget, HeadInfo, History } from "../types";
  import type { FavoritesState } from "./state.svelte";
  import { keyOf } from "./model";
  import { relinkLabel, verifyChoice } from "./picker";
  import FavoritePicker from "./FavoritePicker.svelte";
  import FavoriteNote from "./FavoriteNote.svelte";
  import FavoriteNoteEditor from "./FavoriteNoteEditor.svelte";

  let { form, repo, history, reload, reveal, hidden }: {
    form: NonNullable<FavoritesState["form"]>;
    repo: string;
    history: History | null;
    reload: () => void;
    reveal: (id: string) => void;
    hidden: (id: string) => boolean;
  } = $props();

  const { api, favorites, favoriteActions, isActive, confirm } = useRepoScope();
  const { drafts } = favorites;
  const title = $props.id();
  const lane = "favorites-choice-" + title;
  const entry = $derived(form.id ? favorites.entry(form.id) ?? drafts.removed.find(e => e.id === form.id) : undefined);
  const source = $derived(form.relink);
  const stale = $derived.by(() => {
    if (!source) return false;
    const saved = favorites.entry(source.id);
    const fact = favorites.git.facts.get(source.id);
    return !saved || keyOf(saved.key) !== keyOf(source.key) || !fact || keyOf(fact.key) !== keyOf(source.key) ||
      (fact.status !== "missing" && fact.status !== "outsideHistory");
  });
  let picked = $state.raw<{ target: FavoriteTarget; head: HeadInfo }>();
  const target = $derived(entry ?? form.target ?? picked?.target);
  const key = $derived(target?.key);
  const detail = $derived(key?.kind === "commit" ? shortId(key.oid) : key?.kind === "file" ? "File" :
    key?.ref.startsWith("refs/heads/") ? "Local branch" : "Remote branch");
  const taken = $derived(!form.id && key && favorites.index.entryFor(key));
  const error = $derived(taken ? "Already in Favorites." : favorites.status !== "ready" ? "Favorites unavailable."
    : target && (!favorites.validTarget(target) || form.target && key?.kind === "branch" && form.version !== favorites.gitVersion)
      ? picked ? "The target changed. Choose another item." : "The target changed. Copy your note and reopen the menu." : undefined);
  let selection = $state({ start: 0, end: 0, direction: "none" as "forward" | "backward" | "none" });
  let busy = $state(false);
  let checking = false;
  let problem = $state("");
  let picker = $state<FavoritePicker>();

  onDestroy(() => {
    if (checking) void api.stopReads([lane]).catch(() => {});
  });

  function close() {
    if (favorites.form !== form) return;
    if (!form.id && !source) drafts.addText = "";
    favorites.form = null;
  }

  async function check(choice: FavoriteTarget) {
    const current = favoriteActions.onScreen();
    const head = history?.head.commit ?? null;
    checking = true;
    try {
      if (await verifyChoice(api, favorites, choice, head, lane) && current() &&
          favorites.form === form && !stale && head === history?.head.commit) return true;
    } catch {
      problem = "Couldn’t verify this item. Try again.";
      return false;
    } finally {
      checking = false;
    }
    problem = "This item changed or is already in Favorites. Try again.";
    return false;
  }

  async function choose(choice: FavoriteTarget, current: () => boolean) {
    if (busy || !history || !current() || stale || !isActive() || favorites.form !== form) return;
    busy = true;
    problem = "";
    if (await check(choice) && current()) {
      if (source) {
        if (await favoriteActions.relink(source.id, choice)) close();
        else problem = "Couldn’t relink this favorite. Check the target and try again.";
      } else picked = { target: choice, head: history.head };
    }
    busy = false;
  }

  async function add() {
    if (busy || form.id || !target || error || !isActive() || favorites.form !== form) return;
    busy = true;
    problem = "";
    if (!picked || await check(target)) {
      const ok = await favoriteActions.addWithNote(target.key, drafts.addText, target, picked ? reveal : undefined);
      if (ok) close();
      else problem = "Couldn’t add this favorite. Check the target and try again.";
    }
    busy = false;
  }

  async function showExisting() {
    if (busy || !taken) return;
    const id = taken.id;
    busy = true;
    if (await favoriteActions.showExisting(form, id, key)) reveal(id);
    busy = false;
  }

  function escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        confirm.request || !isActive() || busy || (form.id && entry) ||
        document.querySelector('[role="menu"]:not([inert] *)') || (!target && picker?.clearSearch())) return;
    event.preventDefault();
    close();
  }
</script>

<svelte:window onkeydown={escape}/>
<div class="dim" inert={!!confirm.request}>
  <div class="sheet thin-scroll" {@attach fromAction(modal)} role="dialog" aria-modal="true" aria-labelledby={title}>
    <div class="line heading">
      <LucideIcon name="star" size={18} color="var(--favorite)"/>
      <strong id={title}>{source ? relinkLabel(source.key.kind) : form.id ? "Edit Personal Note" : "Add to Favorites"}</strong>
    </div>
    {#if !form.target}
      {#if source}
        <div class="object line">
          <LucideIcon name={source.key.kind === "commit" ? "git-commit-horizontal" : source.key.kind === "branch" ? "git-branch" : "file"}/>
          <div class="description"><b>{source.label}</b>
            <div class="meta">Choose a replacement. Your note and original date will stay with this favorite.</div>
          </div>
        </div>
      {/if}
      <div hidden={!!picked} class="picker">
        <FavoritePicker bind:this={picker} {history} {repo} {reload} {source} {choose} {busy} {stale}
          visible={!picked} {close} error={problem} reset={() => problem = ""}/>
      </div>
    {/if}
    {#if target && key}
      <div class="object line">
        {#if key.kind === "file"}<HistoryIcon path={key.path}/>
        {:else}<LucideIcon name={key.kind === "commit" ? "git-commit-horizontal" : "git-branch"}/>{/if}
        <div class="description"><b>{target.label}</b><div class="meta">{detail} · {repo}</div></div>
        {#if picked}
          <button class="button mini" disabled={busy} onclick={() => { picked = undefined; problem = ""; }}>Change…</button>
        {/if}
      </div>
      {#if picked && key.kind === "file" && (history?.head.commit !== picked.head.commit || history?.head.branch !== picked.head.branch)}
        <span role="status">HEAD changed. The path will be checked on {history?.head.branch ?? (history?.head.commit ? shortId(history.head.commit) : "the current branch")} before saving.</span>
      {/if}
      {#if form.id}
        {#if entry}
          <FavoriteNote {entry} {hidden} {reveal} {close}/>
        {:else}
          <span role="alert">This favorite was removed in another tab.</span>
          <button class="button" onclick={close}>Close</button>
        {/if}
      {:else}
        <div>
          <strong>Personal note</strong> <span>Optional</span>
          <FavoriteNoteEditor adding sheet {busy} {error} clearing={false} active={isActive}
            draft={{ ...selection, text: drafts.addText, removed: false }}
            update={({ text, ...range }) => {
              if (text !== undefined) drafts.addText = text;
              selection = { ...selection, ...range };
            }} save={add} cancel={close}/>
        </div>
        {#if problem && !error}<span role="alert">{problem}</span>{/if}
        {#if taken}
          <button class="button" disabled={busy} onclick={showExisting}>Show in Favorites</button>
        {/if}
      {/if}
    {/if}
  </div>
</div>

<style>
  .dim {
    position: fixed; inset: 0; z-index: 39; background: var(--dim);
    display: flex; align-items: flex-start; justify-content: center; padding-top: clamp(12px, 10vh, 90px);
  }
  .sheet {
    width: min(450px, calc(100vw - 24px)); max-height: 85vh; overflow-y: auto;
    padding: 18px 20px 16px; border-radius: var(--radius-sheet); background: var(--sheet);
    border: .5px solid var(--glass-border); box-shadow: var(--shadow-sheet);
    display: flex; flex-direction: column; gap: 14px;
  }
  .line { display: flex; align-items: center; gap: 8px; }
  .heading { font-size: var(--text-heading); }
  .heading :global(svg) { fill: currentColor; }
  .object { background: var(--panel); border-radius: var(--radius-m); padding: 10px; overflow-wrap: anywhere; }
  .meta, span { font-size: var(--text-small); color: var(--text2); }
  .meta { margin-top: 3px; }
  .sheet > .button { align-self: flex-end; }
  .picker:not([hidden]) { display: contents; }
  .description { min-width: 0; flex: 1; }
  .description .meta { white-space: normal; overflow-wrap: anywhere; }
  [role="alert"] { color: var(--danger); }
</style>
