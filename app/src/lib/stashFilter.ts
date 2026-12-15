// The Stashes list's filter and the short list of files on each card. No imports, so the tests
// run it as it is.

/** What the filter looks through on a stash card. */
export interface StashFacts {
  /** `stash@{n}`. */
  name: string;
  title: string;
  /** The branch it was made on; null on a detached `HEAD`. */
  branch: string | null;
  /** The commit it was made on, in full. */
  base: string;
  /** Its files, tracked and untracked; null until they are loaded. */
  paths: string[] | null;
  pathsLowercase?: boolean;
}

/** The words of a filter, lowercased: a stash matches when it has every one of them. */
export function filterWords(filter: string): string[] {
  return filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** Whether a stash has each word in its title, branch, name, base commit or file paths. A base
 *  commit matches from its start only, as a short SHA is typed. */
export function stashMatches(s: StashFacts, words: string[]): boolean {
  if (!words.length) return true;
  const title = s.title.toLowerCase(), branch = s.branch?.toLowerCase(), name = s.name.toLowerCase();
  const base = s.base.toLowerCase();
  return words.every((word) => title.includes(word) || branch?.includes(word) || name.includes(word)
    || base.startsWith(word) || !!s.paths?.some((path) => (s.pathsLowercase ? path : path.toLowerCase()).includes(word)));
}

/** The file part of a path. */
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Up to `max` file names for a card, the ones the filter found first, and how many are left. */
export function filesBrief(paths: string[], words: string[], max = 3): { names: string[]; more: number } {
  const hits: string[] = [], rest: string[] = [];
  for (const path of paths) {
    if (hits.length >= max || (!words.length && rest.length >= max)) break;
    const lower = words.length ? path.toLowerCase() : "";
    if (words.some((w) => lower.includes(w))) hits.push(fileName(path));
    else if (rest.length < max) rest.push(fileName(path));
  }
  const names = hits.concat(rest.slice(0, max - hits.length));
  return { names, more: paths.length - names.length };
}
