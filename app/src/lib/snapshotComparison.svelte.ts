import type { StepTarget } from "./operationLogView";
import type { RepoScope } from "./repoScope";
import { shortId } from "./format";
import type { RefMove, SnapshotComparison } from "./types";

export class SnapshotComparisonState {
  /** While rechecking this same step, keep the mounted viewer, never authorize writes with it. */
  preview = $state.raw<SnapshotComparison | null>(null);
  loading = $state(false);
  error = $state<string | null>(null);

  get result() {
    return this.loading ? null : this.preview;
  }

  constructor(private readonly scope: RepoScope) {}

  #read?: { key: string; version: number; done: Promise<void> };

  #key(target: StepTarget) {
    return JSON.stringify([this.scope.id, target.id, target.after]);
  }

  matches(target: StepTarget, version: number) {
    return this.#read?.key === this.#key(target) && this.#read.version === version;
  }

  load(target: StepTarget, version: number): Promise<void> {
    const key = this.#key(target);
    if (this.#read?.key === key && this.#read.version === version) return this.#read.done;
    if (this.#read?.key !== key) this.invalidate();
    this.error = null;
    this.loading = true;
    const done = this.scope.api.compareSnapshot(target.id, target.after).then(
      result => {
        if (this.#read?.done !== done) return;
        // Both sides are immutable tree IDs. A watcher can report the same edit twice.
        const files = this.preview?.comparison;
        this.preview = files && files.from === result.comparison.from && files.targetId === result.comparison.targetId
          ? { ...result, comparison: files } : result;
        this.loading = false;
      },
      error => {
        if (this.#read?.done !== done) return;
        this.preview = null;
        this.error = String(error);
        this.loading = false;
      },
    );
    this.#read = { key, version, done };
    return done;
  }

  invalidate() {
    this.#read = undefined;
    this.preview = null;
    this.loading = false;
    this.error = null;
  }
}

export function refLine(move: RefMove): string {
  const name = move.name.replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "tag ");
  if (!move.before) return `${name} is new since then`;
  if (!move.after) return `${name} was at ${shortId(move.before)}, deleted since`;
  return `${name} was at ${shortId(move.before)}, now ${shortId(move.after)}`;
}
