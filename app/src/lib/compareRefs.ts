import type { RefInfo } from "./types";

type Tip = Pick<RefInfo, "name" | "tipTime">;

/** Compare pickers sort before pagination, independently of the visible history page. */
export function newestRefFirst(a: Tip, b: Tip) {
  return (b.tipTime ?? -Infinity) - (a.tipTime ?? -Infinity) || a.name.localeCompare(b.name);
}

// Compare keeps full Git revisions in its query and short names in its controls.
const prefixes = {
  local: "refs/heads/",
  remote: "refs/remotes/",
  tag: "refs/tags/",
} as const;

export function compareRef(kind: keyof typeof prefixes, name: string): string {
  return prefixes[kind] + name;
}

export const isCompareSha = (rev: string): boolean => /^[0-9a-f]{4,64}$/i.test(rev);

export function compareLabel(rev: string): string {
  for (const prefix of Object.values(prefixes)) {
    if (rev.startsWith(prefix)) return rev.slice(prefix.length);
  }
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(rev) ? rev.slice(0, 7) : rev;
}

export function compareHead(branch: string | null): string {
  return branch === null ? "HEAD" : compareRef("local", branch);
}

export function quoteGitArg(arg: string): string {
  return /^[\w./:=@+,%^-]+$/.test(arg) ? arg : "'" + arg.replace(/'/g, "'\\''") + "'";
}

// Reference rows have a fixed height. Keep the active option in the DOM for the combobox
// even when the user scrolls past it, so arrows and Enter still act on the same row.
export function refWindow<T>(items: readonly T[], top: number, active: T | undefined) {
  const size = 26;
  const first = Math.max(0, Math.min(items.length - 40, Math.floor(top / size) - 6));
  const end = Math.min(items.length, first + 40);
  const pin = active === undefined ? -1 : items.indexOf(active);
  const indices = Array.from({ length: end - first }, (_, i) => first + i);
  if (pin >= 0 && pin < first) indices.unshift(pin);
  if (pin >= end) indices.push(pin);
  const rows = indices.map((i, k) => ({
    item: items[i], before: (i - (k ? indices[k - 1] + 1 : 0)) * size,
  }));
  return { rows, after: (items.length - (indices.at(-1) ?? -1) - 1) * size };
}
