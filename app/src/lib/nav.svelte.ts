// Screens opened from deep inside other components, such as File History from a diff's header.

import type { BrowseLocation } from "./browseTree";

export type FileMode = "changes" | "blame";

const RECENT_KEY = "oxbow.recentFiles";

function loadRecent(): Record<string, string[]> {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

export class Nav {
  /** File History's file, history base (null for HEAD), and the commit to start on; null when it isn't open. Back and Forward
   *  also bring back Blame's revision and the line that was followed. `seq` tells each request
   *  from the one before, even for the same file. */
  file = $state<{ path: string; base: string | null; commit: string | null; at?: { rev: string; path: string } | null; line?: number | null; seq: number } | null>(null);
  /** How File History is now: its file, selected commit, Blame's revision and followed line;
   *  `seq` is the request of `file` it has finished bringing back, so until it matches, File
   *  History is still on its way there and this is how it was before. */
  fileHere = $state<{ path: string; commit: string | null; at: { rev: string; path: string } | null; line: number | null; seq: number } | null>(null);
  private fileSeq = 0;
  /** A number for the next request of `file`. */
  nextFile = () => ++this.fileSeq;
  fileMode = $state<FileMode>("blame");
  /** Find in file: the text, whether case matters, how many matches File History shows and which one is current. */
  find = $state({ text: "", matchCase: false });
  found = $state({ count: 0, at: 0 });

  /** File History flushes pending input and waits for the new matches before a step. */
  applyFind: (() => Promise<boolean>) | null = null;

  /** The next match, or the previous one, wrapping around. */
  async findStep(by: 1 | -1) {
    const apply = this.applyFind;
    if (apply) {
      const changed = await apply();
      if (this.applyFind !== apply || changed) return;
    }
    const { count, at } = this.found;
    if (count) this.found = { count, at: (at + by + count) % count };
  }

  /** Browse Files at This Commit: the commit, the branch or tag it was opened from, and the file
   *  to show; null until it is asked for. `seq` tells each request from the one before. */
  browse = $state<(BrowseLocation & { seq: number }) | null>(null);

  openBrowse(rev: string, label: string | null = null, path: string | null = null, options?: Pick<BrowseLocation, "origin" | "snapshot">) {
    this.browse = { rev, label, path, origin: "commit", ...options, seq: this.nextFile() };
  }

  /** Quick Open (⌘P): pick a file to open File History on. */
  quickOpen = $state(false);
  /** Quick Open lists only the files a Git LFS pattern matches. */
  quickPattern = $state<string | null>(null);
  /** Put the cursor in Find in file once File History is up, after Quick Open. */
  focusFind = $state(false);
  /** Files opened in File History lately, newest first, per repository. */
  recentFiles = $state<Record<string, string[]>>(loadRecent());
  /** The repository the recent files are kept for. */
  repo = $state("");

  /** File History of `path` with `commit` selected. Browse can set the history base and Blame revision. */
  openFile(path: string, commit: string | null = null, { base = null, at = null }: { base?: string | null; at?: string | null } = {}) {
    this.file = { path, base, commit, at: at ? { rev: at, path } : null, seq: this.nextFile() };
    if (!this.repo) return;
    const list = [path, ...(this.recentFiles[this.repo] ?? []).filter((p) => p !== path)].slice(0, 8);
    this.recentFiles = { ...this.recentFiles, [this.repo]: list };
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify({ ...loadRecent(), [this.repo]: list }));
    } catch {
      // Private mode or full storage: recent files last until the app quits.
    }
  }
}

export const nav = new Nav();
