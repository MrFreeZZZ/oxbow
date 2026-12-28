<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { modal } from "../modal";
  import { shortId } from "../format";
  import HistoryIcon from "../HistoryIcon.svelte";
  import LucideIcon from "../LucideIcon.svelte";
  import { useRepoScope } from "../repoScope";
  import type { FavoritesState } from "./state.svelte";
  import FavoriteNote from "./FavoriteNote.svelte";
  import FavoriteNoteEditor from "./FavoriteNoteEditor.svelte";

  let { form, repo, reveal, hidden }: {
    form: NonNullable<FavoritesState["form"]>;
    repo: string;
    reveal: (id: string) => void;
    hidden: (id: string) => boolean;
  } = $props();

  const { favorites, favoriteActions, isActive, confirm } = useRepoScope();
  const { drafts } = favorites;
  const title = $props.id();
  const entry = $derived(form.id ? favorites.entry(form.id) ?? drafts.removed.find(e => e.id === form.id) : undefined);
  const target = $derived(entry ?? form.target);
  const key = $derived(target.key);
  const detail = $derived(key.kind === "commit" ? shortId(key.oid) : key.kind === "file" ? "File" :
    key.ref.startsWith("refs/heads/") ? "Local branch" : "Remote branch");
  const taken = $derived(!form.id && favorites.index.entryFor(key));
  const error = $derived(taken ? "Already in Favorites." : favorites.status !== "ready" ? "Favorites unavailable."
    : !favorites.validTarget(form.target) || key.kind === "branch" && form.version !== favorites.gitVersion
      ? "The target changed. Copy your note and reopen the menu." : undefined);
  let selection = $state({ start: 0, end: 0, direction: "none" as "forward" | "backward" | "none" });
  let busy = $state(false);

  function close() {
    if (favorites.form !== form) return;
    if (!form.id) drafts.addText = "";
    favorites.form = null;
  }

  async function add() {
    if (busy || form.id || error || !isActive() || favorites.form !== form) return;
    busy = true;
    const ok = await favoriteActions.addWithNote(form.target.key, drafts.addText, form.target);
    busy = false;
    if (ok) close();
  }

  async function showExisting() {
    if (busy || !taken) return;
    const id = taken.id;
    busy = true;
    if (await favoriteActions.showExisting(form, id)) reveal(id);
    busy = false;
  }

  function escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        confirm.request || !isActive() || busy || (form.id && entry)) return;
    event.preventDefault();
    close();
  }
</script>

<svelte:window onkeydown={escape}/>
<div class="dim" inert={!!confirm.request}>
  <div class="sheet thin-scroll" {@attach fromAction(modal)} role="dialog" aria-modal="true" aria-labelledby={title}>
    <div class="line heading">
      <LucideIcon name="star" size={18} color="var(--favorite)"/>
      <strong id={title}>{form.id ? "Edit Personal Note" : "Add to Favorites"}</strong>
    </div>
    <div class="object line">
      {#if key.kind === "file"}<HistoryIcon path={key.path}/>
      {:else}<LucideIcon name={key.kind === "commit" ? "git-commit-horizontal" : "git-branch"}/>{/if}
      <div><b>{target.label}</b><div class="meta">{detail} · {repo}</div></div>
    </div>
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
      {#if taken}
        <button class="button" disabled={busy} onclick={showExisting}>Show in Favorites</button>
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
  .button { align-self: flex-end; }
</style>
