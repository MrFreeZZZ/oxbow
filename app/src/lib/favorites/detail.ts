import { SvelteMap } from "svelte/reactivity";
import type { BranchContext } from "../branches";
import type { Request } from "../confirm.svelte";
import type { DiffDisplayMemory } from "../DiffView.svelte";
import type { FavoriteKey, History, HistoryRow, RefInfo } from "../types";
import { branchKey, type favoriteIndex } from "./model.ts";
import { localBranchIndex, SIDEBAR_INITIAL_LIMIT } from "../sidebarLists.ts";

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

export type CardCommand = {
  kind: "item"; label: string; off: boolean; tooltip?: string; run: () => void; detail?: string;
};

function command(label: string, run: () => void, reason?: string, tooltip?: string): CardCommand {
  return { kind: "item", label, off: !!reason, tooltip: reason ?? tooltip, run: () => { if (!reason) run(); } };
}

export function branchCommands(source: RefInfo, history: Pick<History, "head" | "refs">,
  index: ReturnType<typeof favoriteIndex>, checkout: (ref: RefInfo, linked?: RefInfo) => void,
  compare: CardActions["compare"]) {
  const { head, refs } = history;
  const key = branchKey(source)!;
  const linked = linkedBranch(key, refs, index);
  const current = source.kind === "local" && head.branch === source.name;
  const here = "Already checked out";
  function checkoutReason() {
    if (current) return here;
    if (source.kind !== "remote") return;
    if (!source.remote || !source.name.startsWith(source.remote + "/")) return "Couldn’t verify this remote branch.";
    if (linked) return linked.name === head.branch ? here : undefined;
    const locals = localBranchIndex(refs);
    const short = source.name.slice(source.remote.length + 1);
    if (locals.trackedBy(source.remote, short)?.length || locals.byName.has(short)) return "Choose a local branch in the sidebar.";
  }
  return [
    command("Checkout", () => checkout(source, linked), checkoutReason()),
    command("Compare", () => compare(head.commit!, key.ref),
      current ? here : !head.commit ? "There is no HEAD commit to compare." : undefined,
      "Compare with " + (head.branch ?? head.commit?.slice(0, 7))),
  ];
}

export function fileCommands(actions: {
  revealLabel: string; open: () => void; reveal: () => void; copy: () => void; browse: () => void; switchBranch: () => void;
}, available: boolean, working: { label: string; reason?: string }, alternative: string | null) {
  const commands: CardCommand[] = [];
  if (alternative) commands.push({ ...command("Switch Branch", actions.switchBranch, undefined, "Checkout " + alternative),
    detail: alternative.replace(/^refs\/heads\//, "") });
  if (available) commands.push(command("Open File", actions.open, working.reason, working.label),
    command(actions.revealLabel, actions.reveal, working.reason));
  commands.push(command("Copy Path", actions.copy));
  if (available) commands.push(command("Browse", actions.browse));
  return commands;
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
