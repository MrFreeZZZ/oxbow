// Code overlays shared by Diff and Blame.

import type { WordPart } from "./types";
import type { CodeRange, SyntaxRole } from "./browseCodeSyntax";

/** What a piece of code is, as the theme colors it. */
export type Role = SyntaxRole | null;

/** A run of text with one color, whether it is a changed word of the line, and whether it is
 *  text being searched for. */
export interface Piece {
  text: string;
  role: Role;
  style?: number;
  changed: boolean;
  found?: boolean;
  /** Which occurrence of the searched text in the line this piece belongs to. */
  hit?: number;
}

/** Keep syntax and Find spans separate inside one background for adjacent changed pieces. */
export function wordRuns(pieces: Piece[]) {
  const runs: { word: boolean; parts: Piece[] }[] = [];
  for (const piece of pieces) {
    const current = runs.at(-1);
    if (current?.word === piece.changed) current.parts.push(piece);
    else runs.push({ word: piece.changed, parts: [piece] });
  }
  return runs;
}

export function paintWithSyntax(text: string, words: WordPart[] | null | undefined, ranges: readonly CodeRange[], find: string | null, matchCase: boolean): Piece[] {
  if (!ranges.length && !words && !find) return [{ text, role: null, style: undefined, changed: false }];

  const pieces: Piece[] = [];
  let at = 0;
  for (const { from, to, role, style } of ranges) {
    if (at < from) pieces.push({ text: text.slice(at, from), role: null, style: undefined, changed: false });
    pieces.push({ text: text.slice(from, to), role: role ?? null, style, changed: false });
    at = to;
  }
  if (at < text.length || !pieces.length) pieces.push({ text: text.slice(at), role: null, style: undefined, changed: false });
  return withFind(words ? withWords(pieces, words) : pieces, text, find, matchCase);
}

function withFind(pieces: Piece[], text: string, find: string | null, matchCase: boolean) {
  if (!find) return pieces;
  const inside = occurrences(text, find, matchCase);
  return inside.length ? mark(pieces, text, inside) : pieces;
}

/** Where `find` is in `text`: start and end of each occurrence, left to right. */
export function occurrences(text: string, find: string, matchCase = true): [number, number][] {
  const hay = matchCase ? text : text.toLowerCase();
  const needle = matchCase ? find : find.toLowerCase();
  const out: [number, number][] = [];
  if (!needle) return out;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) out.push([at, at + needle.length]);
  return out;
}

/** Count matches without storing ranges. The caller normalizes the needle once. */
export function countOccurrences(text: string, needle: string, matchCase: boolean): number {
  if (!needle) return 0;
  const hay = matchCase ? text : text.toLowerCase();
  let count = 0;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) count++;
  return count;
}

/** Cut the pieces where the occurrences start and end, and flag the ones inside them with the
 *  occurrence's number. One pass over both: the occurrences are in order and don't overlap. */
function mark(pieces: Piece[], text: string, inside: [number, number][]): Piece[] {
  const out: Piece[] = [];
  let offset = 0;
  // The first occurrence that ends after where the walk is.
  let k = 0;
  for (const piece of pieces) {
    const end = offset + piece.text.length;
    if (end === offset) out.push({ ...piece, found: false, hit: undefined });
    for (let at = offset; at < end; ) {
      while (k < inside.length && inside[k][1] <= at) k++;
      const next = inside[k];
      const within = !!next && next[0] <= at;
      const stop = Math.min(end, within ? next[1] : next ? next[0] : end);
      out.push({ ...piece, text: text.slice(at, stop), found: within, hit: within ? k : undefined });
      at = stop;
    }
    offset = end;
  }
  return out;
}

function withWords(runs: readonly Piece[], words: WordPart[] | null): Piece[] {
  if (!words) return runs.map((run) => ({ ...run, changed: false }));
  // Cut the colored runs where changed words start and end.
  const pieces: Piece[] = [];
  let r = 0;
  let used = 0;
  for (const word of words) {
    let left = word.text.length;
    while (left > 0 && r < runs.length) {
      const run = runs[r];
      const take = Math.min(left, run.text.length - used);
      pieces.push({ ...run, text: run.text.slice(used, used + take), changed: word.changed });
      left -= take;
      used += take;
      if (used === run.text.length) {
        r += 1;
        used = 0;
      }
    }
    // The words cover more than the runs (they should not): draw the rest uncolored.
    if (left > 0) pieces.push({ text: word.text.slice(word.text.length - left), role: null, style: undefined, changed: word.changed });
  }
  return pieces;
}
