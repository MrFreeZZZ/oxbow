import { compareRef } from "../compareRefs.ts";
import type { FavoriteEntry, FavoriteKey, RefInfo } from "../types";

export function commitKey(oid: string, format: "sha1" | "sha256") {
  if (oid.length !== (format === "sha1" ? 40 : 64) || !/^[0-9a-f]+$/i.test(oid) || /^0+$/.test(oid)) return null;
  return { kind: "commit", oid: oid.toLowerCase() } as const;
}

export function branchKey(ref: RefInfo) {
  if (ref.kind !== "local" && ref.kind !== "remote") return null;
  return { kind: "branch", ref: compareRef(ref.kind, ref.name) } as const;
}

export function keyOf(key: FavoriteKey): string {
  const value = key.kind === "commit" ? key.oid : key.kind === "branch" ? key.ref : key.path;
  return JSON.stringify([key.kind, value]);
}

function branchLinks(refs: readonly RefInfo[]) {
  const links = new Map<string, string>();
  const remotes = new Set(refs.filter(r => r.kind === "remote").map(r => compareRef("remote", r.name)));
  const locals = new Map<string, string | null>();
  for (const ref of refs) {
    const remote = ref.upstreamRef;
    if (ref.kind !== "local" || !remote || !remotes.has(remote)) continue;
    const unique = !locals.has(remote) && !ref.tracking?.gone;
    locals.set(remote, unique ? compareRef("local", ref.name) : null);
  }
  for (const [remote, local] of locals) {
    if (!local) continue;
    links.set(local, remote);
    links.set(remote, local);
  }
  return links;
}

/** Pass null for incomplete refs or stale tracking. Rebuild before retrying a conflicted add. */
export function favoriteIndex(entries: readonly FavoriteEntry[], refs: readonly RefInfo[] | null) {
  const saved = new Map(entries.map(entry => [keyOf(entry.key), entry]));
  const links = branchLinks(refs ?? []);

  function entryFor(key: FavoriteKey): FavoriteEntry | undefined {
    const exact = saved.get(keyOf(key));
    if (exact || key.kind !== "branch") return exact;
    const ref = links.get(key.ref);
    return ref ? saved.get(keyOf({ kind: "branch", ref })) : undefined;
  }

  function canAdd(key: FavoriteKey, pending: readonly FavoriteKey[] = []): boolean {
    if ((key.kind === "branch" && !refs) || entryFor(key)) return false;
    const exact = keyOf(key);
    const linked = key.kind === "branch" ? links.get(key.ref) : undefined;
    return !pending.some(other => keyOf(other) === exact || (other.kind === "branch" && other.ref === linked));
  }

  return { entryFor, canAdd, linkedRef: (ref: string) => links.get(ref) };
}

const noteLimit = 16 * 1024;
const utf8 = new TextEncoder();

export function favoriteNote(input: string) {
  const text = input.trim() ? input : "";
  const bytes = utf8.encode(text).length;
  return { text, bytes, showCount: bytes >= Math.ceil(noteLimit * 9 / 10), tooLong: bytes > noteLimit };
}
