import type { HistoryRow, RefInfo } from "./types";

/** Keep configured upstreams separate from the same-name fallback for checkout. */
export function localBranchIndex(refs: readonly RefInfo[], onlyRemote?: string) {
  const byName = new Map<string, RefInfo>();
  const byUpstream = new Map<string, RefInfo[]>();
  const key = (remote: string, branch: string) => remote + "\0" + branch;
  for (const ref of refs) {
    if (ref.kind !== "local") continue;
    byName.set(ref.name, ref);
    if (!ref.tracking || (onlyRemote !== undefined && ref.tracking.remote !== onlyRemote)) continue;
    const upstream = key(ref.tracking.remote, ref.tracking.branch);
    const matches = byUpstream.get(upstream);
    if (matches) matches.push(ref);
    else byUpstream.set(upstream, [ref]);
  }
  const trackedBy = (remote: string, branch: string) => byUpstream.get(key(remote, branch));
  return { byName, trackedBy };
}

export function sidebarRemoteBranches(remote: string, refs: RefInfo[], rows: ReadonlyMap<string, HistoryRow>) {
  const { byName, trackedBy } = localBranchIndex(refs, remote);
  const all = refs
    .filter(r => r.kind === "remote" && r.remote === remote)
    .map(ref => {
      const short = ref.name.slice(remote.length + 1);
      const row = rows.get(ref.target);
      // Only a configured upstream counts as tracking. A matching name is a fallback for checkout.
      const sameName = byName.get(short);
      const tracking = trackedBy(remote, short);
      const locals = tracking ?? (sameName ? [sameName] : []);
      return { ref, short, locals, tracked: !!tracking, time: row?.time ?? ref.tipTime ?? 0, color: row?.graph.color ?? 0, author: row?.authorName ?? "" };
    })
    .sort((a, b) => b.time - a.time || a.ref.name.localeCompare(b.ref.name));
  return { own: all.filter(b => !b.tracked), tracked: all.filter(b => b.tracked) };
}

export type RemoteBranchRow = ReturnType<typeof sidebarRemoteBranches>["own"][number];

type SidebarRef = Pick<RefInfo, "name" | "kind">;

export function sameSidebarRef(ref: SidebarRef, focused: SidebarRef | null): boolean {
  return ref.name === focused?.name && ref.kind === focused.kind;
}

export const SIDEBAR_INITIAL_LIMIT = 10;

export function nextSidebarLimit(limit: number, total: number): number {
  return Math.min(limit + 25, total);
}

/** The selected ref stays visible even when its place in the list is past the limit. */
export function shownSidebarRefs<T extends { ref: SidebarRef }>(
  items: T[],
  limit: number,
  focused: SidebarRef | null,
): T[] {
  if (items.length <= limit) return items;
  const head = items.slice(0, limit);
  if (!focused) return head;
  const index = items.findIndex((item) => sameSidebarRef(item.ref, focused));
  return index < limit ? head : [...head, items[index]];
}
