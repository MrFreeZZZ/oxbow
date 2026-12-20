// Browse Files at This Commit: the rows of a commit's folder tree as it is opened, finding a
// file by name, and the steps of the keyboard through the rows.
import { compileFileOptions, optionCount, type FileFilterState } from "./fileFilter.ts";
import type { TreeItem } from "./types";

export type BrowseLocation = {
  rev: string;
  line?: number;
  label: string | null;
  path: string | null;
  origin?: "commit" | "ref" | "stash";
  snapshot?: boolean;
};

export type BrowseJump = { line: number; query: string; matchCase: boolean };

export function browseTitle({ rev, label, origin, snapshot }: Omit<BrowseLocation, "path">): string {
  return label && (snapshot || origin === "ref" || origin === "stash")
    ? `Files of ${label}`
    : `Files at ${rev.slice(0, 7)}`;
}

/** A row of the tree: an entry and how deep it is. */
export type TreeRow = { item: TreeItem; depth: number };

/** The rows shown: the top folder's entries, and inside every open folder whose entries have
 *  been read, its own. */
export function treeRows(folders: Map<string, TreeItem[]>, open: Set<string>, dir = "", depth = 0): TreeRow[] {
  const out: TreeRow[] = [];
  for (const item of folders.get(dir) ?? []) {
    out.push({ item, depth });
    if (item.kind === "folder" && open.has(item.path)) out.push(...treeRows(folders, open, item.path, depth + 1));
  }
  return out;
}

/** The folders a file is in, outermost first: what opens to show it. */
export function foldersOf(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** Build just the matching branches, retaining the worker's order within each folder. */
export function matchingFolders(paths: string[]): Map<string, TreeItem[]> {
  const tree = new Map<string, TreeItem[]>([["", []]]);
  for (const path of paths) {
    let dir = "";
    for (const folder of foldersOf(path)) {
      if (!tree.has(folder)) {
        const name = folder.slice(dir ? dir.length + 1 : 0);
        tree.get(dir)!.push({ path: folder, name, kind: "folder", size: 0 });
        tree.set(folder, []);
      }
      dir = folder;
    }
    tree.get(dir)!.push(pathItem(path));
  }
  return tree;
}

export function pathItem(path: string): TreeItem {
  return { path, name: path.slice(path.lastIndexOf("/") + 1), kind: "file", size: 0 };
}

/** The files whose path has every word of `query`, in that order, case aside: the ones whose
 *  name has the last word first, then by path. */
export type FileSearchCursor = { pass: number; index: number };

export class FileSearch {
  #paths: { path: string; lower: string; name: string }[];

  constructor(paths: string[]) {
    this.#paths = paths.map((path) => {
      const lower = path.toLowerCase();
      return { path, lower, name: lower.slice(lower.lastIndexOf("/") + 1) };
    }).sort((a, b) => a.path.localeCompare(b.path));
  }

  find(query: string, limit = 200): string[] {
    return query.trim() ? this.page(query, limit).hits : [];
  }

  page(query: string, limit: number, after: FileSearchCursor | null = null, reveal?: string, filter?: FileFilterState): { hits: string[]; next: FileSearchCursor | null } {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const hits: string[] = [];
    if (limit <= 0) return { hits, next: null };
    const matches = filter && optionCount(filter) ? compileFileOptions(filter) : null;
    if (!words.length && !matches) {
      // On return from Tree or a search, include the page containing the restored row.
      const start = after?.index ?? 0;
      const at = !after && reveal ? this.#paths.findIndex(entry => entry.path === reveal) : -1;
      const end = at < 0 ? start + limit : (Math.floor(at / limit) + 1) * limit;
      return {
        hits: this.#paths.slice(start, end).map(entry => entry.path),
        next: end < this.#paths.length ? { pass: 0, index: end } : null,
      };
    }
    const last = words.at(-1) ?? "";
    // The cursor points to the first match left over from the previous page.
    for (let pass = after?.pass ?? 0; pass < (words.length ? 2 : 1); pass++) {
      for (let index = pass === after?.pass ? after.index : 0; index < this.#paths.length; index++) {
        const entry = this.#paths[index];
        if (entry.name.includes(last) !== (pass === 0)) continue;
        let at = 0;
        let ok = true;
        for (const word of words) {
          const found = entry.lower.indexOf(word, at);
          if (found < 0) { ok = false; break; }
          at = found + word.length;
        }
        if (ok && (!matches || matches(entry))) {
          if (hits.length === limit) return { hits, next: { pass, index } };
          hits.push(entry.path);
        }
      }
    }
    return { hits, next: null };
  }
}

export function findFiles(paths: string[], query: string, limit = 200): string[] {
  return new FileSearch(paths).find(query, limit);
}

/** Where ↑ and ↓ go from the row of `path` (`by` -1 or 1), staying in the list. */
export function stepRow(paths: string[], path: string | null, by: 1 | -1): string | null {
  if (!paths.length) return null;
  const at = path === null ? -1 : paths.indexOf(path);
  if (at < 0) return paths[by > 0 ? 0 : paths.length - 1];
  return paths[Math.max(0, Math.min(paths.length - 1, at + by))];
}

/** ← on a row: an open folder closes, anything else goes up to its folder; null at the top. */
export function leftOf(row: TreeRow, open: Set<string>): { close: string } | { go: string } | null {
  if (row.item.kind === "folder" && open.has(row.item.path)) return { close: row.item.path };
  const up = foldersOf(row.item.path).pop();
  return up ? { go: up } : null;
}

/** Remove the newline after the last drawn line, and keep CodeMirror's line offsets in LF. */
export function browseText(text: string): string {
  return text.replace(/\r(?=\n|$)/g, "").replace(/\n$/, "");
}

export function browseLiteral(text: string, matchCase: boolean): RegExp {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), matchCase ? "gu" : "giu");
}

const MATCH_BLOCK = 128;
const MATCH_SCAN_BATCH = 256 * 1024;
type MatchRange = { from: number; to: number };
export type BrowseMatchIndex = { count: number; blocks: Uint32Array };

/** The worker retains one offset per block and yields so a newer query can stop the scan. */
export function* scanBrowseMatches(text: string, query: string, matchCase: boolean): Generator<void, BrowseMatchIndex> {
  const blocks: number[] = [];
  let count = 0;
  // On ASCII text a one-character query needs no match objects or Unicode folding.
  if (query.length === 1 && query.charCodeAt(0) < 128 && !/[^\x00-\x7f]/.test(text)) {
    const upper = (matchCase ? query : query.toUpperCase()).charCodeAt(0);
    const lower = (matchCase ? query : query.toLowerCase()).charCodeAt(0);
    for (let at = 0; at < text.length; at++) {
      const code = text.charCodeAt(at);
      if (code === upper || code === lower) {
        if (count % MATCH_BLOCK === 0) blocks.push(at);
        count++;
      }
      if ((at + 1) % MATCH_SCAN_BATCH === 0) yield;
    }
  } else if (query) {
    const matcher = browseLiteral(query, matchCase);
    for (let match = matcher.exec(text); match; match = matcher.exec(text)) {
      if (count % MATCH_BLOCK === 0) blocks.push(match.index);
      if (++count % MATCH_SCAN_BATCH === 0) yield;
    }
  }
  return { count, blocks: Uint32Array.from(blocks) };
}

/** Resolve the worker's offsets into ranges for navigation and the editor's viewport. */
export class BrowseMatches {
  readonly count: number;
  #text: string;
  #matcher: RegExp;
  #blocks: Uint32Array;

  constructor(text: string, query: string, matchCase: boolean, { count, blocks }: BrowseMatchIndex) {
    this.#text = text;
    this.#matcher = browseLiteral(query, matchCase);
    this.count = count;
    this.#blocks = blocks;
  }

  at(index: number): MatchRange | undefined {
    if (index < 0 || index >= this.count) return;
    this.#matcher.lastIndex = this.#blocks[Math.floor(index / MATCH_BLOCK)];
    for (let i = index % MATCH_BLOCK; i > 0; i--) this.#matcher.exec(this.#text);
    const match = this.#matcher.exec(this.#text)!;
    return { from: match.index, to: match.index + match[0].length };
  }

  *between(from: number, to: number): IterableIterator<MatchRange> {
    if (!this.count || from >= to) return;
    let lo = 0;
    let hi = this.#blocks.length;
    // Start before a match that could overlap the left edge.
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.#blocks[mid] < from) lo = mid + 1;
      else hi = mid;
    }
    const matcher = new RegExp(this.#matcher);
    matcher.lastIndex = this.#blocks[Math.max(0, lo - 1)];
    for (let match = matcher.exec(this.#text); match && match.index < to; match = matcher.exec(this.#text)) {
      const end = match.index + match[0].length;
      if (end > from) yield { from: Math.max(from, match.index), to: Math.min(to, end) };
    }
  }
}
