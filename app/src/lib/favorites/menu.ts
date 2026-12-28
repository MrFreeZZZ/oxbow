import type { MenuEntry } from "../Menu.svelte";
import type { RepoScope } from "../repoScope";
import type { FavoriteTarget } from "../types";

export type CardTarget = FavoriteTarget & { sourceOid?: string };

export function cardMenu(scope: RepoScope, target: CardTarget, reveal: (id: string) => void): MenuEntry[] {
  const { favorites, favoriteActions } = scope;
  const { key } = target;
  if (favorites.status !== "ready" || (key.kind === "commit" && !favorites.validOid(key.oid)) ||
    (target.sourceOid !== undefined && !favorites.validOid(target.sourceOid))) return [];
  const saved = favorites.index.entryFor(key);
  if (!saved) return [{ kind: "item", label: "Add to Favorites", icon: "star", run: () => {
    if (!favorites.starred(key)) void favoriteActions.toggle(key, target, reveal);
  } }];
  const current = () => favorites.index.entryFor(key)?.id === saved.id;
  return [
    { kind: "item", label: "Show in Favorites", icon: "star", run: () => { if (current()) reveal(saved.id); } },
    { kind: "item", label: saved.note ? "Edit Personal Note…" : "Add Personal Note…", icon: "pencil", run: () => {
      const entry = favorites.entry(saved.id);
      if (entry && current()) {
        favorites.editNote(entry.id, "card");
        reveal(entry.id);
      }
    } },
    { kind: "item", label: "Remove from Favorites", icon: "star", run: () => {
      if (current()) void favoriteActions.remove(saved.id);
    } },
  ];
}
