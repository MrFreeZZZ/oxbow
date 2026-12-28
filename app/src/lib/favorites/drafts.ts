import { SvelteMap } from "svelte/reactivity";
import type { FavoriteChange, FavoriteEntry } from "../types";
import { keyOf } from "./model.ts";

export interface Draft {
  base: string;
  noteRevision: number;
  text: string;
  start: number;
  end: number;
  direction: "forward" | "backward" | "none";
  mode: "form" | "card";
  latest: boolean;
  removed: boolean;
}

export function dirty(draft: Draft) {
  return draft.removed || draft.text !== draft.base;
}

export function noteChanged(draft: Draft, entry: FavoriteEntry) {
  return draft.noteRevision !== entry.noteRevision || draft.base !== entry.note;
}

function editor(entry: FavoriteEntry, mode: Draft["mode"]): Draft {
  return {
    mode, base: entry.note, noteRevision: entry.noteRevision, text: entry.note,
    start: entry.note.length, end: entry.note.length, direction: "none", latest: false, removed: false,
  };
}

/** A deleted ID keeps its last known binding until the user discards or restores the draft. */
export class FavoriteDrafts {
  #drafts = new SvelteMap<string, Draft>();
  #known = new SvelteMap<string, FavoriteEntry>();
  readonly relinked = new SvelteMap<string, string>();
  #form = new SvelteMap<string, string>();

  get addText() { return this.#form.get("add") ?? ""; }
  set addText(value: string) { this.#form.set("add", value); }

  get count() {
    return [...this.#drafts.values()].filter(dirty).length + Number(!!this.addText);
  }

  get removed() {
    return [...this.#drafts].filter(([, d]) => d.removed).map(([id]) => this.#known.get(id)!);
  }

  get(id: string) { return this.#drafts.get(id); }

  edit(entry: FavoriteEntry, mode: Draft["mode"]) {
    const current = this.get(entry.id);
    if (!current) this.#known.set(entry.id, entry);
    this.#drafts.set(entry.id, current ? { ...current, mode } : editor(entry, mode));
  }

  update(id: string, patch: Partial<Pick<Draft, "text" | "start" | "end" | "direction" | "latest">>) {
    const d = this.get(id);
    if (d) this.#drafts.set(id, { ...d, ...patch });
  }

  showLatest(id: string) { this.update(id, { latest: true }); }
  keepMine(id: string) { this.update(id, { latest: false }); }

  conflict(id: string) {
    const draft = this.get(id);
    const saved = this.#known.get(id);
    return draft && saved && !draft.removed && noteChanged(draft, saved)
      ? "This note was updated in another tab." : null;
  }

  // sync() retains dirty editors on removal. Only discard the text the user approved.
  discardRemoved(id: string, approved: Draft) {
    const current = this.get(id);
    if (current?.removed && current.text === approved.text) this.discard(id);
  }

  discard(id: string) {
    this.#drafts.delete(id);
    this.#known.delete(id);
    this.relinked.delete(id);
  }

  restore(entry: FavoriteEntry, draft: Draft) {
    this.#known.set(entry.id, entry);
    this.#drafts.set(entry.id, draft);
  }

  sync(entries: FavoriteEntry[], change?: FavoriteChange, before: FavoriteEntry[] = []) {
    const current = new Map(entries.map(e => [e.id, e]));
    const moved = change?.kind === "relink" || change?.kind === "undoRelink" ? change.id : null;
    const saved = change?.kind === "edit" ? change.id : change?.kind === "restoreDraft" ? change.entry.id : null;
    for (const old of before) {
      if (!current.has(old.id)) this.relinked.delete(old.id);
      else if (!this.#drafts.has(old.id)) this.#compareKeys(old, current.get(old.id)!, moved);
    }
    for (const [id, draft] of this.#drafts) {
      const entry = current.get(id);
      if (!entry) {
        if (dirty(draft)) this.#drafts.set(id, { ...draft, removed: true, latest: false });
        else this.discard(id);
        continue;
      }
      this.#compareKeys(this.#known.get(id)!, entry, moved);
      this.#known.set(id, entry);
      if (saved === id) {
        // Input can continue while the previous text is in flight.
        this.#drafts.set(id, { ...draft, base: entry.note, noteRevision: entry.noteRevision, removed: false, latest: false });
      } else if (!dirty(draft) && noteChanged(draft, entry)) this.#drafts.set(id, editor(entry, draft.mode));
      else if (draft.removed) this.#drafts.set(id, { ...draft, removed: false });
    }
  }

  #compareKeys(old: FavoriteEntry, entry: FavoriteEntry, moved: string | null) {
    if (keyOf(old.key) === keyOf(entry.key)) return;
    if (entry.id === moved) this.relinked.delete(entry.id);
    else this.relinked.set(entry.id, `This favorite was relinked to ${entry.label} in another tab.`);
  }

  clear() {
    this.#drafts.clear();
    this.#known.clear();
    this.relinked.clear();
    this.#form.clear();
  }
}

function unsaved(tabs: readonly FavoriteDrafts[]) {
  const count = tabs.reduce((sum, drafts) => sum + drafts.count, 0);
  return count ? `${count} unsaved Favorites ${count === 1 ? "draft" : "drafts"}` : null;
}

export async function confirmDraftClose(tabs: readonly FavoriteDrafts[], ask: (message: string) => Promise<boolean>) {
  const text = unsaved(tabs);
  return !text || ask(`Do you really want to discard ${text} and close the affected tabs?`);
}

export function closeWarning(kind: string, why: string | null, tabs: readonly FavoriteDrafts[]) {
  const text = unsaved(tabs);
  if (!text && why === null) return null;
  const problem = why === null ? "" : `Oxbow couldn’t save your ${kind} draft: ${why.replace(/\.$/, "")}. `;
  return problem + (text ? `You have ${text}. Do you really want to close without saving?` : "Do you really want to close without it?");
}

export function restartProblem(tabs: readonly FavoriteDrafts[]) {
  return unsaved(tabs) ? "Save or discard your Favorites drafts before restarting to install the update." : null;
}
