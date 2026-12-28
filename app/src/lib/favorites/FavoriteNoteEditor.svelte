<script lang="ts">
  import { tick, untrack } from "svelte";
  import { keys } from "../keys";
  import { favoriteNoteKey } from "../shortcuts";
  import type { Draft } from "./drafts";
  import { favoriteNote } from "./model";

  let { draft, clearing, update, save, cancel, busy = false, error, active, adding = false, sheet = false }: {
    draft: Pick<Draft, "text" | "start" | "end" | "direction" | "removed">;
    adding?: boolean;
    sheet?: boolean;
    clearing: boolean;
    update: (patch: Partial<Pick<Draft, "text" | "start" | "end" | "direction">>) => void;
    save: () => void;
    cancel: () => void;
    busy?: boolean;
    error?: string;
    active: () => boolean;
  } = $props();

  let field = $state<HTMLTextAreaElement>();
  let composing = $state(false);
  const note = $derived(favoriteNote(draft.text));
  const blocked = $derived(busy || composing || note.tooLong || !!error);

  function remember(input = false) {
    if (!field) return;
    const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = field;
    if (input) update({ text: field.value, start, end, direction });
    else if (start !== draft.start || end !== draft.end || direction !== draft.direction) update({ start, end, direction });
  }

  export async function focus() {
    await tick();
    if (!field || !active()) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(draft.start, draft.end, draft.direction);
  }

  $effect(() => {
    if (active()) untrack(() => void focus());
  });

  function key(event: KeyboardEvent) {
    if (composing || event.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    const action = favoriteNoteKey(event, composing);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || busy) return;
    if (action === "save") { if (!blocked) save(); }
    else if (!draft.removed) cancel();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (editor shortcuts include its buttons) -->
<form onkeydown={key} onsubmit={event => { event.preventDefault(); if (!blocked) save(); }}>
  <textarea readonly={busy && adding} aria-label="Personal note" rows="4" bind:this={field} value={draft.text}
    oncompositionstart={() => composing = true} oncompositionend={() => composing = false}
    oninput={() => remember(true)} onselect={() => remember()} onkeyup={() => remember()}
    onclick={() => remember()} onblur={() => remember()}
    placeholder="What would you like to remember?"></textarea>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if sheet}<small class="privacy">Private · Only on this device</small>{/if}
  <div class="buttons">
    <small class={{ over: note.tooLong }} aria-live="polite">
      {#if note.showCount}{note.bytes.toLocaleString()} / 16,384 bytes
      {:else if clearing && !note.text && !draft.removed}Save to remove the note and keep the favorite.{/if}
    </small>
    <button class={sheet ? "button" : "button small"} type="button" disabled={busy || composing} onclick={cancel}>
      {draft.removed ? "Discard Draft" : "Cancel"}
    </button>
    <button class={sheet ? "button primary" : "button small quiet"} type="submit" disabled={blocked}
      data-tooltip={note.tooLong ? "Personal notes can be up to 16 KiB." : keys("Mod+Enter")}>
      {draft.removed ? "Restore to Favorites" : adding ? "Add to Favorites" : "Save"}
    </button>
  </div>
</form>

<style>
  textarea {
    display: block;
    width: 100%;
    margin: 8px 0;
    resize: vertical;
    min-height: 74px;
    padding: 8px 10px;
    border: 1px solid var(--field-border);
    background: var(--field-bg);
    color: var(--field-ink);
    border-radius: var(--radius-m);
    font: 400 var(--text-body)/1.5 var(--font);
    user-select: text;
  }
  textarea:focus { background: var(--field-focus-bg); box-shadow: var(--focus-ring); outline: none; }
  .buttons { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
  small { flex: 1; min-width: 115px; font-size: var(--text-caption); color: var(--text2); }
  .privacy { display: block; margin-bottom: 14px; }
  p, .over { color: var(--red); }
</style>
