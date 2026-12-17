import { EMPTY_RANGES, MAX_CODE_BYTES, MAX_CODE_LINES, SYNTAX_BLOCK_LINES, nextSyntaxRun, syntaxRange, syntaxRanges, type CodeRange, type PartialBoundary } from "./browseCodeSyntax.ts";
import { lineText } from "./diffRows.ts";
import { syntaxPalette } from "./syntaxPalette.ts";
import { sameSyntaxLook } from "./diffSyntaxThemes.ts";
import type { DiffLine, FileDiff } from "./types.ts";

export { EMPTY_RANGES, MAX_CODE_BYTES, MAX_CODE_LINES } from "./browseCodeSyntax.ts";
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export type CodeSide = "left" | "right";
type LineRange = [first: number, last: number];
export type CodeLimits = Partial<Record<CodeSide, LineRange>>;
export type CodeRanges = (line: DiffLine, side: CodeSide, text: string) => readonly CodeRange[];
type CodeText = { start: number; text: string };
export type CodeRun = NonNullable<ReturnType<typeof codeRun>>;

export type SyntaxSlot<T> = { value: T | undefined };
export const plainSyntaxSlot = <T>(): SyntaxSlot<T> => ({ value: undefined });

const TOKEN_BITS = 21;
const TOKEN_MASK = (1 << TOKEN_BITS) - 1;
const MAX_RANGE_LENGTH = (1 << (32 - TOKEN_BITS)) - 1;
type DiffCodeBlock = {
  ranges: Uint32Array;
  packed: boolean;
  generation?: number;
  theme?: string;
  /** Lines from the start of the run. Omitted for a complete block, including the last one. */
  throughLine?: number;
  stalled?: boolean;
  stale?: boolean;
};

/** Keep the worker's shared triples on the wire and pack the diff's retained copy. */
export function packDiffRanges(ranges: Uint32Array): DiffCodeBlock {
  const generation = syntaxPalette.generation;
  if (ranges.length % 3 !== 0) return { ranges, generation, packed: false };
  const packed = new Uint32Array(ranges.length / 3 * 2);
  for (let i = 0, j = 0; i < ranges.length; i += 3, j += 2) {
    const length = ranges[i + 1] - ranges[i];
    if (length <= 0 || length > MAX_RANGE_LENGTH || ranges[i + 2] > TOKEN_MASK) return { ranges, generation, packed: false };
    packed[j] = ranges[i];
    packed[j + 1] = length << TOKEN_BITS | ranges[i + 2];
  }
  return { ranges: packed, generation, packed: true };
}

export function diffPartial(run: CodeRun, block: number, theme?: string): PartialBoundary | undefined {
  const prefix = run.blocks[block].value;
  if (!prefix || prefix.stale || prefix.stalled || prefix.generation !== syntaxPalette.generation || prefix.theme !== theme) return;
  const { throughLine } = prefix;
  if (throughLine === undefined || throughLine <= block * SYNTAX_BLOCK_LINES
    || throughLine >= Math.min((block + 1) * SYNTAX_BLOCK_LINES, run.hashes.length)) return;
  return { block, throughLine, offset: run.offsets[throughLine] };
}

/** Repack the complete block before reserving space. Neither input changes on a refused extension. */
export function appendDiffRanges(prefix: DiffCodeBlock, tail: Uint32Array, offset: number, end: number) {
  const { ranges, packed } = prefix;
  if (ranges.length % (packed ? 2 : 3) || tail.length % 3) return;
  let next = offset;
  for (let i = 0; i < tail.length; i += 3) {
    if (tail[i] < next || tail[i + 1] <= tail[i] || tail[i + 1] > end) return;
    next = tail[i + 1];
  }
  const length = packed ? ranges.length / 2 * 3 : ranges.length;
  const joined = new Uint32Array(length + tail.length);
  if (packed) {
    for (let i = 0, j = 0; i < ranges.length; i += 2, j += 3) {
      joined[j] = ranges[i];
      joined[j + 1] = ranges[i] + (ranges[i + 1] >>> TOKEN_BITS);
      joined[j + 2] = ranges[i + 1] & TOKEN_MASK;
    }
  } else joined.set(ranges);
  if (length && joined[length - 2] >= offset) return;
  joined.set(tail, length);
  return packDiffRanges(joined);
}

function packedSyntaxRanges(ranges: Uint32Array, start: number, end: number): readonly CodeRange[] {
  let left = 0;
  let right = ranges.length / 2;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (ranges[2 * mid] + (ranges[2 * mid + 1] >>> TOKEN_BITS) <= start) left = mid + 1;
    else right = mid;
  }
  const result: CodeRange[] = [];
  for (let i = 2 * left; i < ranges.length && ranges[i] < end; i += 2) {
    const from = ranges[i];
    const to = from + (ranges[i + 1] >>> TOKEN_BITS);
    result.push(syntaxRange(Math.max(from, start) - start, Math.min(to, end) - start, ranges[i + 1] & TOKEN_MASK));
  }
  return result.length ? result : EMPTY_RANGES;
}

export const codePath = (diff: FileDiff, side: CodeSide) =>
  side === "left" ? diff.file.oldPath ?? diff.file.path : diff.file.path;
export const codeSource = (diff: FileDiff, side: CodeSide) => side === "left" ? diff.old : diff.new;

export function blobSyntaxKey(diff: FileDiff, side: CodeSide): string | undefined {
  const source = codeSource(diff, side);
  if (source?.kind === "blob") return `${codePath(diff, side)}\0${source.id}`;
}

export function includeCodeLine(limits: CodeLimits, side: CodeSide, line: number | null) {
  if (line === null) return;
  const range = limits[side];
  if (range) {
    range[0] = Math.min(range[0], line);
    range[1] = Math.max(range[1], line);
  } else limits[side] = [line, line];
}

export function codeLimits(lines: readonly DiffLine[], split: boolean, start = 0, end = lines.length): CodeLimits {
  const limits: CodeLimits = {};
  for (let index = start; index < end; index++) {
    const line = lines[index];
    if (split || line.kind === "removed") includeCodeLine(limits, "left", line.oldLine);
    includeCodeLine(limits, "right", line.newLine);
  }
  return limits;
}

export function decodeCode(data: Uint8Array): string {
  if (!data.length || data.length > MAX_CODE_BYTES || data.includes(0)) return "";
  const text = decoder.decode(data);
  return text.includes("\r") ? text.replace(/\r(?=\n|$)/g, "") : text;
}

/** Patch coordinates have gaps where the grammar state is unknown. */
export function patchCodeRuns(diff: FileDiff, side: CodeSide, maxLine = Infinity): CodeText[] {
  const runs: CodeText[] = [];
  let start = 0;
  let lines: string[] = [];
  let length = 0;
  let count = 0;
  for (const hunk of diff.hunks) {
    for (const line of hunk.lines) {
      const number = side === "left" ? line.oldLine : line.newLine;
      if (number === null || number > maxLine) continue;
      const text = lineText(line, side);
      length += text.length + 1;
      if (++count > MAX_CODE_LINES || length > MAX_CODE_BYTES) return [];
      if (number !== start + lines.length) {
        if (lines.length) runs.push({ start, text: lines.join("\n") + "\n" });
        if (runs.length === 256) return runs;
        start = number;
        lines = [];
      }
      lines.push(text);
    }
  }
  if (lines.length) runs.push({ start, text: lines.join("\n") + "\n" });
  return runs;
}

function hash(text: string, start: number, end: number) {
  let value = 0x811c9dc5;
  for (let at = start; at < end; at++) value = Math.imul(value ^ text.charCodeAt(at), 0x01000193);
  return value >>> 0;
}

export function codeRun({ start, text }: CodeText, slot = plainSyntaxSlot) {
  const offsets = [0];
  const hashes: number[] = [];
  for (let at = 0; at < text.length; ) {
    if (hashes.length === MAX_CODE_LINES) return;
    const newline = text.indexOf("\n", at);
    const end = newline < 0 ? text.length : newline;
    hashes.push(hash(text, at, end));
    at = end + 1;
    offsets.push(at);
  }
  const blocks = Array.from({ length: Math.ceil(hashes.length / SYNTAX_BLOCK_LINES) }, () => slot<DiffCodeBlock>());
  return {
    start, offsets: Uint32Array.from(offsets), hashes: Uint32Array.from(hashes), blocks, id: nextSyntaxRun(), textLength: text.length,
    bytes: (offsets.length + hashes.length) * 4 + blocks.length * 128,
    retry: undefined as { first: number; block: number; generation?: number; budgetMs?: number } | undefined,
  };
}

/** A match allows reusing the line index, but hashes cannot prove the grammar state. */
export function matchesCodeRun(run: CodeRun, text: string): boolean {
  return run.textLength === text.length && run.hashes.every((value, index) => {
    const start = run.offsets[index];
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline;
    return end + 1 === run.offsets[index + 1] && value === hash(text, start, end);
  });
}

export function codeAt(runs: readonly CodeRun[], number: number | null, text: string, theme?: string): readonly CodeRange[] {
  if (number === null || !text) return EMPTY_RANGES;
  let left = 0;
  let right = runs.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (runs[mid].start <= number) left = mid + 1;
    else right = mid;
  }
  const run = runs[left - 1];
  if (!run) return EMPTY_RANGES;
  const index = number - run.start;
  if (index < 0 || index >= run.hashes.length) return EMPTY_RANGES;
  const block = run.blocks[Math.floor(index / SYNTAX_BLOCK_LINES)]?.value;
  if (!block?.ranges.length || block.generation !== syntaxPalette.generation || !sameSyntaxLook(block.theme, theme)) return EMPTY_RANGES;

  if (block.throughLine !== undefined && index >= block.throughLine) return EMPTY_RANGES;
  const start = run.offsets[index];
  const end = run.offsets[index + 1] - 1;
  // Whitespace-filtered patches and worktree refreshes may show different text at this number.
  if (end - start !== text.length || run.hashes[index] !== hash(text, 0, text.length)) return EMPTY_RANGES;
  return block.packed ? packedSyntaxRanges(block.ranges, start, end) : syntaxRanges(block.ranges, start, end);
}
