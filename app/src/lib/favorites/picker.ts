import type { api } from "../api";
import { candidatePages } from "../compareCandidates.ts";
import { nextSidebarLimit } from "../sidebarLists.ts";
import type { FavoriteEntry, FavoriteFact, FavoriteTarget, RefInfo } from "../types";
import { branchTarget, historyTarget } from "./menu.ts";
import { keyOf } from "./model.ts";
import type { FavoritesState } from "./state.svelte";

type Client = Pick<typeof api, "favoriteFacts" | "compareCandidatesPage" | "compareCandidatesTotal" | "stopReads">;
export type Matches = { items: FavoriteTarget[]; directId: string | null; total: number | null };
let sequence = 0;

export function pickerPage(limit: number, loaded: number, total: number | null) {
  const next = nextSidebarLimit(limit, total ?? Infinity);
  const more = total === null ? Number(limit !== Infinity && loaded > 0) : Math.max(0, next - limit);
  return { next, more };
}

export function fileSnapshot(read: typeof api.filesAt) {
  let current: { oid: string; result: Promise<string[] | undefined> } | undefined;
  return (oid: string) => {
    if (current?.oid === oid) return current.result;
    const result: Promise<string[] | undefined> = read(oid).then(paths =>
      current?.result === result ? [...new Set(paths)] : undefined, error => {
      if (current?.result !== result) return undefined;
      current = undefined;
      throw error;
    });
    current = { oid, result };
    return result;
  };
}

function shortRef(ref: string) {
  return ref.replace(/^refs\/(heads|remotes)\//, "");
}

export function branchChoices(state: FavoritesState, refs: readonly RefInfo[], query: string, relink: boolean) {
  const search = query.trim().toLowerCase();
  return refs.flatMap(ref => {
    const target = branchTarget(state, ref);
    if (!target || target.key.kind !== "branch" || (!relink && state.starred(target.key))) return [];
    const linked = state.index.linkedRef(target.key.ref);
    const local = ref.kind === "local";
    const detail = (local ? "Local" : "Remote") +
      (linked ? (local ? " · Tracks " : " · Tracked by ") + shortRef(linked) : "");
    if (!target.key.ref.toLowerCase().includes(search) && !detail.toLowerCase().includes(search)) return [];
    return [{ target, detail }];
  });
}

export function recoveryTarget(state: FavoritesState, entry: FavoriteEntry, fact?: FavoriteFact) {
  const ref = entry.lastLinkedRef;
  if (!ref || entry.key.kind !== "branch" || fact?.status !== "missing" || keyOf(fact.key) !== keyOf(entry.key) ||
      state.validBranch(entry.key.ref) || !state.validBranch(ref)) return;
  const key = { kind: "branch", ref } as const;
  const occupied = state.starred(key);
  if (occupied !== null) return { target: { key, label: shortRef(ref) }, occupied };
}

async function available(api: Pick<Client, "favoriteFacts">, target: FavoriteTarget, head: string | null, lane: string) {
  const [fact] = await api.favoriteFacts({ keys: [target.key], head, lane, includeFileDates: false });
  if (!fact || fact.status === "unknown" || keyOf(fact.key) !== keyOf(target.key))
    throw new Error("Couldn’t verify this item.");
  return fact.status === "available";
}

/** Both Enter and click go through here. Rust checks the target again on write. */
export async function verifyChoice(api: Pick<Client, "favoriteFacts">, state: FavoritesState,
  target: FavoriteTarget, head: string | null, lane: string) {
  const session = state.session;
  const version = state.gitVersion;
  const current = () => state.session === session && version === state.gitVersion && state.refsReady &&
    state.validTarget(target) && state.starred(target.key) === false;
  return current() && await available(api, target, head, lane) && current();
}

/** Use the cursor, never the raw count. Keep one lookahead so a full last page has no empty Next. */
export function commitChoices(api: Client, state: FavoritesState, query: string, head: string | null, relink: boolean) {
  const lane = "favorites-direct-" + ++sequence;
  let failure: unknown;
  const pages = candidatePages(api, query, null, () => {}, e => { failure = e; }, { count: false });
  const seen = new Set<string>();
  const items: FavoriteTarget[] = [];
  let start = 0;
  let done = false;
  let closed = false;
  let checking = false;

  async function fill(limit: number): Promise<Matches | undefined> {
    while (!closed && !done && items.length <= limit) {
      await pages.load(start);
      if (closed) return;
      const page = pages.page(start);
      if (!page || (!page.items.length && page.next)) throw failure ?? new Error("Couldn’t load commits.");
      const { directId } = pages.snapshot();
      for (const row of page.items) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        const target = historyTarget(state, row);
        if (!target || (!relink && state.starred(target.key))) continue;
        // Filter::walk may produce this one before it has visited any history roots.
        if (row.id === directId) {
          checking = true;
          try {
            if (!await available(api, target, head, lane)) continue;
          } finally {
            checking = false;
          }
          if (closed) return;
        }
        items.push(target);
      }
      start += page.items.length;
      done = !page.next;
    }
    if (!closed) return { items: items.slice(), total: done ? items.length : null, directId: pages.snapshot().directId };
  }

  // A scroll event and a pager click can request the same cursor in one turn.
  let queue = Promise.resolve();
  function load(limit: number) {
    const result = queue.then(() => fill(limit));
    queue = result.then(() => {}, () => {});
    return result;
  }

  function close() {
    closed = true;
    pages.close();
    if (checking) void api.stopReads([lane]).catch(() => {});
  }
  return { load, close };
}

export function firstCommit(state: FavoritesState, result: Matches, input: string) {
  const prefix = input.trim().toLowerCase();
  if (/^[0-9a-f]{4,64}$/.test(prefix)) {
    const id = result.directId;
    if (!id || !id.startsWith(prefix) || !state.validOid(id)) return;
    return result.items.find(({ key }) => key.kind === "commit" && key.oid === id && !state.starred(key));
  }
  return result.items.find(({ key }) => !state.starred(key));
}

export function relinkLabel(kind: FavoriteTarget["key"]["kind"]) {
  return "Relink " + ({ commit: "Commit", branch: "Branch", file: "File" })[kind];
}
