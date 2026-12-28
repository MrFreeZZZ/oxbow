import type { MenuEntry } from "../Menu.svelte";
import type { RepoScope } from "../repoScope";
import type { FavoriteKey, FavoriteTarget, FileChange, RefInfo } from "../types";
import { WORKTREE_ID } from "../types.ts";
import { branchKey, keyOf } from "./model.ts";
import type { FavoritesState } from "./state.svelte";

export type CardTarget = FavoriteTarget & { sourceOid?: string };
type Row = { id: string; summary: string; authorName: string; time: number; worktree?: unknown; labels?: { kind: string }[] };

export function fileTarget(state: FavoritesState, sourceOid: string, file: Pick<FileChange, "path" | "status">): CardTarget | null {
  if (!state.validOid(sourceOid) || file.status === "conflicted" || file.status === "untracked") return null;
  return { key: { kind: "file", path: file.path }, label: file.path, sourceOid };
}

export function historyTarget(state: FavoritesState, row: Row, file?: Pick<FileChange, "path" | "status">): CardTarget | null {
  if (row.id === WORKTREE_ID || row.worktree || row.labels?.some(l => l.kind === "stash") || !state.validOid(row.id)) return null;
  if (file) return fileTarget(state, row.id, file);
  return { key: { kind: "commit", oid: row.id }, label: row.summary, author: row.authorName, commitTime: row.time };
}

export function branchTarget(state: FavoritesState, ref: RefInfo): CardTarget | null {
  const key = branchKey(ref);
  if (!key || !state.validBranch(key.ref, ref.target)) return null;
  return { key, label: ref.name };
}

export function sharedWith(state: FavoritesState, key: FavoriteKey) {
  if (key.kind !== "branch") return;
  const linked = state.index.linkedRef(key.ref);
  const saved = state.index.entryFor(key);
  if (linked && saved && state.index.entryFor({ kind: "branch", ref: linked })?.id === saved.id)
    return linked.replace(/^refs\/(heads|remotes)\//, "");
}

export function favoriteMenu(scope: RepoScope, target: CardTarget | null, reveal: (id: string) => void,
  surface: "history" | "card" | "list" = "history"): MenuEntry[] {
  const { favorites, favoriteActions } = scope;
  if (!target || favorites.status !== "ready") return [];
  const { key } = target;
  const saved = favorites.index.entryFor(key);
  const list = surface === "list";
  const valid = () => list || favorites.validTarget(target);
  if (!valid()) return [];
  // Menu takes focus before the modal mounts. Give the sheet the original keyboard opener.
  const opener = globalThis.document?.activeElement;
  function restoreOpener() {
    if (opener?.isConnected && opener instanceof HTMLElement && !opener.closest('[role="menu"]'))
      opener.focus({ preventScroll: true });
  }
  const screen = favoriteActions.onScreen();
  const version = favorites.gitVersion;
  const current = () => {
    const now = favorites.index.entryFor(key);
    return screen() && favorites.status === "ready" && version === favorites.gitVersion && valid() &&
      (saved ? now?.id === saved.id && keyOf(now.key) === keyOf(saved.key) : !now);
  };
  const card = surface === "card";
  if (!saved) {
    if (list || favorites.starred(key)) return [];
    return [
      { kind: "item", label: "Add to Favorites", icon: "star", run: () => {
        if (current() && !favorites.starred(key)) void favoriteActions.toggle(key, target, card ? reveal : undefined);
      } },
      { kind: "item", label: "Add to Favorites with Note…", icon: "pencil", run: () => {
        if (!current() || favorites.starred(key)) return;
        restoreOpener();
        favorites.form = { target, version };
      } },
    ];
  }
  const entries: MenuEntry[] = [];
  if (!list) entries.push({ kind: "item", label: "Show in Favorites", icon: "star", run: () => {
    if (current()) reveal(saved.id);
  } });
  entries.push(
    { kind: "item", label: saved.note ? "Edit Personal Note…" : "Add Personal Note…", icon: "pencil", run: () => {
      if (!current()) return;
      if (!list && !card) restoreOpener();
      const viaRef = key.kind === "branch" && keyOf(key) !== keyOf(saved.key) ? key.ref : undefined;
      favorites.editNote(saved.id, card ? "card" : "form", viaRef);
      if (card) reveal(saved.id);
    } },
    { kind: "item", label: "Remove from Favorites", icon: "star", off: key.kind === "branch" && !favorites.refsReady,
      run: () => { if (current()) void favoriteActions.remove(saved.id, key); } },
  );
  return entries;
}
