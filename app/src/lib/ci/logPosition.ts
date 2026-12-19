import { sameRun } from "./selection.ts";
import { BrowseMatches, scanBrowseMatches } from "../browseTree.ts";
import type { JobKey, LogChunk, LogCursor, LogWindow } from "./types.ts";

export function sameJob(request: JobKey, selected?: JobKey) {
  return !!selected && request.id === selected.id && request.attempt === selected.attempt && sameRun(request.run, selected.run);
}

// Keep the stable prefix in the editor so that CodeMirror maps the reader's
// selection through appends and progress updates without moving it.
export function logChange(previous: string, text: string) {
  if (previous === text) return;
  let from = previous.length;
  if (!text.startsWith(previous)) {
    from = previous.lastIndexOf("\n") + 1;
    if (!text.startsWith(previous.slice(0, from))) from = 0;
  }
  return { from, to: previous.length, insert: text.slice(from) };
}

// Resizing or wrapping can clamp scrollTop to a smaller maximum without reader input.
export function returnedToEnd(endAtInput: number | undefined, top: number, max: number) {
  return endAtInput === max && max > 0 && max - top <= 2;
}

export function logAnchor(tail: boolean, hit: number | undefined, error: number) {
  if (tail) return "end";
  if (hit != null) return hit;
  return error >= 0 ? error : "snapshot";
}

// Refreshes can arrive faster than a large trace. Coalesce pending reads,
// and drop both errors and data after switching jobs or attempts.
export function logReader(key: JobKey, selected: () => JobKey | undefined,
  read: (key: JobKey, cursor?: LogCursor) => Promise<LogChunk>, accept: (result: LogWindow) => void, fail: (reason: unknown) => void) {
  let reading = false, queued = false;
  let previous: LogChunk | undefined;
  return async () => {
    if (reading) { queued = true; return; }
    reading = true;
    try {
      do {
        queued = false;
        try {
          const chunk = await read(key, previous?.cursor);
          if (!sameJob(key, selected())) return;
          const text = chunk.append && previous ? previous.text + chunk.text : chunk.text;
          previous = { ...chunk, text };
          accept(previous);
        } catch (reason) {
          previous = undefined;
          if (sameJob(key, selected())) fail(reason);
        }
      } while (queued && sameJob(key, selected()));
    } finally { reading = false; }
  };
}

// Browse Files indexes only every 128th hit. Even a one-letter query in a
// full window should not allocate millions of offsets on the UI thread.
export function logMatches(text: string, query: string, matchCase: boolean) {
  const scan = scanBrowseMatches(text, query, matchCase);
  let result = scan.next();
  while (!result.done) result = scan.next();
  return new BrowseMatches(text, query, matchCase, result.value);
}
