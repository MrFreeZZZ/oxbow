<script lang="ts">
  import { tick } from "svelte";
  import LucideIcon from "../LucideIcon.svelte";
  import { useRepoScope } from "../repoScope";
  import type { FavoriteEntry } from "../types";
  import FavoriteNoteEditor from "./FavoriteNoteEditor.svelte";

  let { entry, hidden, reveal, close }: {
    entry: FavoriteEntry;
    close?: () => void;
    hidden: (id: string) => boolean;
    reveal: (id: string) => void;
  } = $props();

  const { favorites, favoriteActions, isActive } = useRepoScope();
  const { drafts } = favorites;
  const id = $derived(entry.id);
  const draft = $derived(!close && favorites.form?.id === id ? undefined : drafts.get(id));
  const conflict = $derived(drafts.conflict(id));
  const moved = $derived(drafts.relinked.get(id));
  const taken = $derived(draft?.removed && favorites.index.entryFor(entry.key));
  let editor = $state<FavoriteNoteEditor>();
  let trigger = $state<HTMLButtonElement>();
  let busy = $state(false);

  async function finish() {
    if (close) { close(); return; }
    await tick();
    if (isActive()) trigger?.focus({ preventScroll: true });
  }

  async function save() {
    if (!draft || busy) return;
    const saved = id;
    busy = true;
    const ok = draft.removed ? await favoriteActions.restoreDraft(saved)
      : await favoriteActions.saveNote(saved, draft.noteRevision, draft.text, {
        test: () => hidden(saved), show: () => reveal(saved),
      });
    busy = false;
    if (ok && !drafts.get(saved)) await finish();
    else await editor?.focus();
  }

  function cancel() {
    drafts.discard(id);
    void finish();
  }
</script>

<section class={{ sheet: !!close }}>
  <div class="line">
    <strong>Personal note</strong>
    {#if close && entry.note}<small>Clear to remove the note</small>{/if}
    {#if !draft && !close}
      <button bind:this={trigger} class="button text mini" onclick={() => favorites.editNote(id, "card")}>
        <LucideIcon name={entry.note ? "pencil" : "plus"} size={13}/>{entry.note ? "Edit" : "Add Note"}
      </button>
    {/if}
  </div>
  {#if moved}
    <div class="notice line" role="status">
      <span>{moved}</span>
      <button class="button icon-only mini" aria-label="Dismiss update" data-tooltip="Dismiss update"
        onclick={() => drafts.relinked.delete(id)}><LucideIcon name="x" size={13}/></button>
    </div>
  {/if}
  {#if draft}
    {#if draft.removed}
      <div class="notice">This favorite was removed in another tab. Your unsaved note is still available.</div>
    {:else if conflict}
      <div class="notice" role="alert">
        {conflict}
        {#if draft.latest}<p>{entry.note || "No personal note"}</p>{/if}
        <div class="line">
          <button class="button small" onclick={() => drafts.showLatest(id)}>Show Latest</button>
          <button class="button small" onclick={() => { drafts.keepMine(id); void editor?.focus(); }}>Keep My Draft</button>
        </div>
      </div>
    {/if}
    <FavoriteNoteEditor sheet={!!close} bind:this={editor} {draft} {busy} {save} {cancel} active={isActive}
      error={taken ? "Already in Favorites. Copy your draft before discarding it." : undefined}
      clearing={!!entry.note} update={patch => drafts.update(id, patch)}/>
  {:else}
    {#if entry.note}<p>{entry.note}</p>{/if}
    <small>Private · Only on this device</small>
  {/if}
</section>

<style>
  section {
    margin: 19px 0 21px;
    background: var(--panel);
    border: 1px solid var(--panel-border);
    border-radius: var(--radius-l);
    padding: 9px 12px 12px;
  }
  .sheet { margin: 0; padding: 0; background: transparent; border: 0; }
  .line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  strong, .line span { flex: 1; }
  small { display: block; margin-top: 5px; font-size: var(--text-caption); color: var(--text2); }
  .text { color: var(--accent-text); }
  p { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.55; margin: 5px 0 7px; user-select: text; }
  .notice {
    background: var(--accent-quiet);
    border-radius: var(--radius-m);
    padding: 9px;
    margin: 6px 0;
    line-height: 1.45;
    overflow-wrap: anywhere;
    font-size: var(--text-small);
  }
  .notice .line { margin-top: 7px; }
</style>
