import { SvelteMap } from "svelte/reactivity";
import type { BranchContext } from "../branches";
import type { Request } from "../confirm.svelte";
import type { DiffDisplayMemory } from "../DiffView.svelte";
import type { FavoriteKey, HistoryRow, RefInfo } from "../types";
import { branchKey, type favoriteIndex } from "./model.ts";
import { SIDEBAR_INITIAL_LIMIT } from "../sidebarLists.ts";

export type Destination = "linked" | "related";

export interface CardActions {
  ctx: BranchContext;
  version: number;
  lookup: (id: string) => HistoryRow | undefined;
  run: (request: Request) => Promise<boolean>;
  compare: (base: string, target: string) => void;
  canSplit: (id: string) => boolean;
  split: (row: HistoryRow, path: string) => void;
  unshallow: (() => void) | null;
}

export function linkedBranch(key: FavoriteKey, refs: RefInfo[], index: ReturnType<typeof favoriteIndex>) {
  if (key.kind !== "branch") return;
  const linked = index.linkedRef(key.ref);
  if (linked) return refs.find(ref => branchKey(ref)?.ref === linked);
}

export interface FavoriteDisplay extends DiffDisplayMemory {
  whole: boolean;
  scroll: number;
  files: number;
  limit: number;
}

/** Keep presentation only. The diff and file contents belong to the mounted reader. */
export function favoriteDisplay(displays: Map<string, FavoriteDisplay>, key: string, whole: boolean) {
  let display = displays.get(key);
  if (!display) {
    display = { folds: new SvelteMap(), whole, scroll: 0, extra: 0, files: 0, limit: SIDEBAR_INITIAL_LIMIT };
    displays.set(key, display);
  }
  return display;
}

/** A temporary bottom would engage diffScroll's bottom hold as subsequent pages arrive. */
export function restoreFavoriteScroll(node: Pick<HTMLElement, "clientHeight" | "scrollHeight" | "scrollTop">, top: number) {
  if (!node.clientHeight || node.scrollHeight - node.clientHeight < top - 1) return false;
  node.scrollTop = top;
  return true;
}
