// Which files of a commit start folded in its diff. "Smart" keeps a small commit readable at a
// glance and stops a big one from turning into one long scroll: big diffs, lock and generated
// files, deleted and binary files start folded, the rest open.

import { prefs } from "./prefs.svelte";
import type { FileDiff } from "./types";
import { imageType, isGenerated } from "./fileKinds";
export { isGenerated } from "./fileKinds";

/** Why the file starts folded in Smart mode, or null when it starts open. */
export function foldReason(diff: FileDiff, over = prefs.get("oxbow.diff.foldOver")): string | null {
  const f = diff.file;
  if (f.binary && !imageType(f.path)) return "Binary file";
  if (diff.tooLarge) return "Too large to show";
  if (f.status === "deleted") return "Deleted";
  if (isGenerated(f.path)) return "Generated file";
  if (f.additions + f.deletions > over) return `${f.additions + f.deletions} changed lines`;
  return null;
}

export function startsFolded(diff: FileDiff): boolean {
  const mode = prefs.get("oxbow.diff.files");
  if (mode === "expanded") return false;
  if (mode === "collapsed") return true;
  return foldReason(diff) !== null;
}
