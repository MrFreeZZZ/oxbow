import fs from "node:fs";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import * as model from "../src/lib/favorites/model.ts";
import { WORKTREE_ID } from "../src/lib/types.ts";
import { ReadLane } from "../src/lib/reads.ts";
import { FavoriteDrafts } from "../src/lib/favorites/drafts.ts";
import type { FavoritesState } from "../src/lib/favorites/state.svelte.ts";
import type { FavoriteEntry, FavoriteSnapshot, RefInfo } from "../src/lib/types.ts";

const source = ["git", "state"].map(name =>
  fs.readFileSync(new URL(`../src/lib/favorites/${name}.svelte.ts`, import.meta.url), "utf8")).join("\n")
  .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
const compiled = compileModule(ts.transpile(source, { target: ts.ScriptTarget.ES2022 }), {
  filename: "state.svelte.js", generate: "client",
}).js.code.replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
const globals = { $: runtime, ...model, WORKTREE_ID, ReadLane, FavoriteDrafts };
const Base = Function(...Object.keys(globals), `${compiled}; return FavoritesState;`)(...Object.values(globals)) as typeof FavoritesState;

type Backend = ConstructorParameters<typeof Base>[0];
export class Store extends Base {
  constructor(backend: Pick<Backend, "favorites" | "changeFavorite"> & Partial<Backend>) {
    const unexpected = async (): Promise<never> => { throw new Error("Unexpected Git read"); };
    super({ favoriteFacts: unexpected, favoriteBranchCommits: unexpected, favoriteFileBranch: unexpected,
      fileHistory: unexpected, stopReads: async () => {}, ...backend });
  }
}

export const tick = () => new Promise(resolve => setImmediate(resolve));
export const entry: FavoriteEntry = {
  id: "a", key: { kind: "file", path: "A" }, label: "A", addedOrder: 1, addedAt: 123, note: "mine", noteRevision: 1,
};
export function snapshot(revision = 1, entries = [entry], repositoryKey = "atlas"): FavoriteSnapshot {
  return { revision, repositoryKey, entries, preferences: { sort: "recent", collapsed: [] } };
}
export const refs: RefInfo[] = [
  { kind: "local", name: "a", upstreamRef: "refs/remotes/origin/b", target: "a".repeat(40), remote: null,
    tracking: { branch: "b", remote: "origin", gone: false, ahead: 1, behind: 0, replay: null, rewritten: null } },
  { kind: "remote", name: "origin/b", target: "b".repeat(40), remote: "origin", tracking: null },
];
export const local: FavoriteEntry = { ...entry, key: { kind: "branch", ref: "refs/heads/a" }, label: "a" };
export const remote: FavoriteEntry = { ...entry, id: "b", key: { kind: "branch", ref: "refs/remotes/origin/b" }, label: "origin/b" };
