import type { ConfirmState, Request } from "../confirm.svelte";
import type { FavoriteChange, FavoriteKey, FavoriteSnapshot, FavoriteTarget } from "../types";
import type { FavoritesState } from "./state.svelte";
import { dirty, noteChanged, type Draft } from "./drafts.ts";
import { favoriteNote, keyOf } from "./model.ts";

type Target = FavoriteTarget & { sourceOid?: string };
type UndoRemove = Extract<FavoriteChange, { kind: "undoRemove" }>;
type UndoRelink = Extract<FavoriteChange, { kind: "undoRelink" }>;
type Current = () => boolean;
const conflict = "favorites_conflict";

function noteText(input: string) {
  const { text, tooLong } = favoriteNote(input);
  if (tooLong) throw new Error("Personal notes can be up to 16 KiB.");
  return text;
}

function targetFor(key: FavoriteKey): FavoriteTarget {
  const label = key.kind === "commit" ? key.oid : key.kind === "file" ? key.path : key.ref.replace(/^refs\/(heads|remotes)\//, "");
  return { key, label };
}

export class FavoriteActions {
  #state: FavoritesState;
  #confirm: ConfirmState;
  #active: Current;
  #screen = 0;
  #preferenceRequest = 0;
  #toast?: number;
  #session: object | null = null;
  #busy = new Set<{ id?: string; key?: FavoriteKey }>();

  constructor(state: FavoritesState, confirm: ConfirmState, active: Current) {
    this.#state = state;
    this.#confirm = confirm;
    this.#active = active;
  }

  onScreen() {
    const session = this.#state.session;
    const screen = this.#screen;
    return () => !!session && session === this.#state.session && screen === this.#screen && this.#active();
  }

  leave() {
    this.#screen++;
    if (this.#toast && this.#confirm.toast?.id === this.#toast) this.#confirm.dismiss();
    this.#toast = undefined;
  }

  #say(current: Current, text: string, label?: string, run?: () => void) {
    if (!current()) return;
    const action = label && run ? { label, run: () => { if (current()) run(); } } : undefined;
    this.#confirm.say(text, "done", action, action ? (label === "Add note…" ? 5000 : 8000) : undefined);
    this.#toast = this.#confirm.toast?.id;
  }

  #fail(error: unknown) {
    this.#confirm.fail(String(error) === conflict
      ? "Favorites changed. Review the latest version and try again." : error);
    this.#toast = this.#confirm.toast?.id;
  }

  // The tab owns the write queue. Only the latest caller on the same screen may report a failure.
  async setPreferences(preferences: FavoriteSnapshot["preferences"]) {
    const state = this.#state;
    if (state.status !== "ready" || !this.#active()) return;
    const request = ++this.#preferenceRequest;
    const session = state.session;
    const screen = this.#screen;
    try {
      await state.apply({ kind: "setPreferences", preferences });
    } catch (error) {
      if (request === this.#preferenceRequest && session === state.session &&
        screen === this.#screen && this.#active()) this.#fail(error);
    }
  }

  async #run(lock: { id?: string; key?: FavoriteKey }, run: (current: Current) => Promise<boolean>) {
    const state = this.#state;
    if (state.status !== "ready") return false;
    if (state.session !== this.#session) {
      this.#busy.clear();
      this.#session = state.session;
    }
    for (const busy of this.#busy) {
      if ((!busy.key && !busy.id) || (!lock.key && !lock.id) || (lock.id && lock.id === busy.id) ||
          (lock.key && busy.key && state.sameStar(lock.key, busy.key))) return false;
    }
    const current = this.onScreen();
    if (!current()) return false;
    this.#busy.add(lock);
    try {
      return await run(current);
    } catch (error) {
      if (current()) this.#fail(error);
      return false;
    } finally {
      this.#busy.delete(lock);
    }
  }

  // Resolve the local sheet before showing an action toast or asking again with fresh counts.
  async #ask(request: Pick<Request, "title" | "button" | "body">, write: () => Promise<void>) {
    let conflicted = false;
    const session = this.#state.session;
    const ok = await this.#confirm.run({
      ...request, always: true, danger: true, icon: "warn",
      local: { commands: [], run: async () => {
        if (session !== this.#state.session) throw conflict;
        try { await write(); }
        catch (error) {
          if (String(error) !== conflict) throw error;
          conflicted = true;
        }
        return "";
      } },
    });
    if (conflicted) throw conflict;
    return ok;
  }

  #validTarget(key: FavoriteKey, target: Target) {
    return keyOf(target.key) === keyOf(key) && this.#state.validTarget(target);
  }

  toggle(key: FavoriteKey, target: Target = targetFor(key), openCard?: (id: string) => void) {
    if (!this.#validTarget(key, target)) return Promise.resolve(false);
    const entry = this.#state.index.entryFor(key);
    if (entry) return this.remove(entry.id, key);
    return this.#add(target, "", true, openCard);
  }

  addWithNote(key: FavoriteKey, note: string, target: Target = targetFor(key), reveal?: (id: string) => void) {
    if (!this.#validTarget(key, target)) return Promise.resolve(false);
    return this.#add(target, note, false, reveal);
  }

  #add(target: Target, input: string, quick: boolean, openCard?: (id: string) => void) {
    const state = this.#state;
    const { key } = target;
    return this.#run({ key }, async current => {
      if (!state.index.canAdd(key)) return false;
      const result = await state.apply({ kind: "add", target, note: noteText(input) });
      const entry = result.entries.find(e => keyOf(e.key) === keyOf(key));
      if (!entry) return false;
      if (!quick && state.drafts.addText === input) state.drafts.addText = "";
      this.#say(current, "Added to Favorites", quick ? "Add note…" : undefined, () => {
        const saved = state.entry(entry.id);
        if (!saved) return;
        state.editNote(saved.id, openCard ? "card" : "form");
        openCard?.(saved.id);
      });
      if (!quick && current()) openCard?.(entry.id);
      return true;
    });
  }

  async showExisting(form: NonNullable<FavoritesState["form"]>, id: string, key = form.target?.key) {
    const state = this.#state;
    const text = state.drafts.addText;
    const current = this.onScreen();
    const matches = () => current() && state.form === form && !form.id && state.status === "ready" &&
      !!key && state.index.entryFor(key)?.id === id && state.drafts.addText === text;
    if (!matches()) return false;
    if (text && !await this.#ask({
      title: "Discard Unsaved Note?", button: "Discard and Show",
      body: ["This item was added in another tab. Do you really want to discard your unsaved note and show the existing favorite?"],
    }, async () => {})) return false;
    if (!matches()) return false;
    state.drafts.addText = "";
    state.form = null;
    return true;
  }

  saveNote(id: string, expectedNoteRevision: number, input: string, hidden?: { test: () => boolean; show: () => void }) {
    const state = this.#state;
    return this.#run({ id }, async current => {
      const entry = state.entry(id);
      if (!entry) return false;
      const note = noteText(input);
      const draft = state.drafts.get(id);
      const overwrite = entry.noteRevision !== expectedNoteRevision || (draft && noteChanged(draft, entry));
      const viaRef = state.inheritedRef(entry);
      const revision = overwrite ? state.revision : undefined;
      const write = async () => {
        await state.apply({ kind: "edit", id, expectedNoteRevision: entry.noteRevision, note, ...(viaRef && { viaRef }) }, revision);
      };
      if (note !== entry.note) {
        try {
          if (!overwrite) await write();
          else if (!await this.#ask({
            title: "Overwrite Personal Note?", button: "Overwrite",
            body: ["This note was updated in another tab. Do you really want to replace the latest version with your draft?"],
          }, write)) return false;
        } catch (error) {
          if (String(error) !== conflict || state.status !== "ready" || state.entry(id)?.note !== note) throw error;
        }
      }
      if (state.drafts.get(id)?.text === input) state.drafts.discard(id);
      if (note !== entry.note) {
        if (current() && hidden?.test()) this.#say(current, "Note saved · Hidden by current filters", "Show", hidden.show);
        else this.#say(current, "Note saved");
      }
      return true;
    });
  }

  remove(id: string, from?: FavoriteKey) {
    const state = this.#state;
    const entry = state.entry(id);
    return this.#run({ id, key: entry?.key }, async current => {
      if (!entry) return false;
      if (entry.key.kind === "branch" && !state.refsReady) return false;
      const version = state.gitVersion;
      const linked = entry.key.kind === "branch" && state.index.linkedRef(entry.key.ref);
      const other = linked && state.index.entryFor({ kind: "branch", ref: linked });
      const partner = other && other.id !== id ? other : null;
      const previousPartner = partner ? { id: partner.id, key: partner.key } : null;
      const draft = state.drafts.get(id);
      const revision = draft && dirty(draft) ? state.revision : undefined;
      const write = async () => {
        if (!current() || entry.key.kind === "branch" && (!state.refsReady || version !== state.gitVersion || linked !== state.index.linkedRef(entry.key.ref))) throw conflict;
        const viaRef = from?.kind === "branch" && keyOf(from) !== keyOf(entry.key) ? from.ref : undefined;
        await state.apply({ kind: "remove", id, ...(viaRef && { viaRef }) }, revision);
        if (draft) state.drafts.discardRemoved(id, draft);
      };
      if (draft && dirty(draft)) {
        if (!await this.#ask({
          title: "Remove from Favorites?", button: "Remove from Favorites",
          body: ["Do you really want to remove this favorite? Your unsaved draft and the saved note will be lost."],
        }, write)) return false;
      } else await write();
      const text = partner ? `Favorite removed. Now shared with ${partner.label}.` : "Removed from Favorites";
      this.#say(current, text, "Undo", () => void this.undoRemove({ kind: "undoRemove", entry, previousPartner }, draft));
      return true;
    });
  }

  undoRemove(change: UndoRemove, draft?: Draft) {
    const { entry } = change;
    return this.#run(entry, async () => {
      const state = this.#state;
      const session = state.session;
      try {
        await state.apply(change);
        return true;
      } finally {
        if (draft && session === state.session && !state.drafts.get(entry.id)) {
          state.drafts.restore(entry, draft);
          state.drafts.sync(state.snapshot?.entries ?? []);
        }
      }
    });
  }

  restoreDraft(id: string) {
    const state = this.#state;
    const entry = state.drafts.removed.find(e => e.id === id);
    return this.#run({ id, key: entry?.key }, async () => {
      const draft = state.drafts.get(id);
      if (!entry || !draft?.removed || state.index.entryFor(entry.key)) return false;
      const viaRef = state.inheritedRef(entry);
      await state.apply({ kind: "restoreDraft", entry, note: noteText(draft.text), ...(viaRef && { viaRef }) });
      if (state.drafts.get(id)?.text === draft.text) state.drafts.discard(id);
      return true;
    });
  }

  relink(id: string, target: FavoriteTarget) {
    const state = this.#state;
    return this.#run({ id, key: target.key }, async current => {
      const entry = state.entry(id);
      if (!entry || entry.key.kind !== target.key.kind || !state.index.canAdd(target.key) ||
          (target.key.kind === "commit" && !state.validOid(target.key.oid))) return false;
      const { id: _id, note: _note, noteRevision: _revision, addedAt: _at, addedOrder: _order, ...originalTarget } = entry;
      await state.apply({ kind: "relink", id, expectedKey: entry.key, target });
      this.#say(current, `Favorite relinked to ${target.label}`, "Undo", () =>
        void this.undoRelink({ kind: "undoRelink", id, expectedKey: target.key, originalTarget }));
      return true;
    });
  }

  undoRelink(change: UndoRelink) {
    return this.#run({ id: change.id, key: change.originalTarget.key }, async () => {
      await this.#state.apply(change);
      return true;
    });
  }

  clearFavorites() {
    const state = this.#state;
    return this.#run({}, async current => {
      while (current() && state.snapshot && state.status === "ready") {
        const { entries, revision } = state.snapshot;
        if (!entries.length) return false;
        const notes = entries.filter(e => e.note).length;
        const drafts = entries.flatMap(({ id, label }) => {
          const draft = state.drafts.get(id);
          return draft && dirty(draft) ? [{ id, label, draft }] : [];
        });
        const lost = drafts.length
          ? ` You will lose ${drafts.length} unsaved ${drafts.length === 1 ? "draft" : "drafts"} for ${drafts.map(e => e.label).join(", ")}.` : "";
        const total = `${entries.length} ${entries.length === 1 ? "favorite" : "favorites"} and ${notes} saved ${notes === 1 ? "note" : "notes"}`;
        try {
          return await this.#ask({
            title: "Clear Favorites?", button: "Clear Favorites",
            body: [`Do you really want to clear all ${total} in this repository?${lost}`],
          }, async () => {
            await state.apply({ kind: "clear" }, revision);
            for (const { id, draft } of drafts) state.drafts.discardRemoved(id, draft);
          });
        } catch (error) {
          if (String(error) !== conflict || state.revision === revision) throw error;
        }
      }
      return false;
    });
  }
}
