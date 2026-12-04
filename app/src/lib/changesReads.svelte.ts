import type { RepoScope } from "./repoScope";
// What Changes reads from git: the files and the changelists with each reload, their changed
// lines once counted, and the diffs of the diff column, a page at a time.

import { stopped } from "./api";
import type { Changelists, FileDiff, Side, WorkingTree } from "./types";
import type { Grouped } from "./changelists";
import { sameShown, type Shown } from "./changesView";

/** Lines of diff a page of every file of a side brings, about what the diff shows at first. */
const PAGE_LINES = 4000;
/** Lanes of the diff reads of each side: a newer read in a lane stops the older one. */
const LANES: Record<Side | "counts", string> = { unstaged: "changes-unstaged", staged: "changes-staged", counts: "changes-counts" };

/** What the diffs shown were asked for: later pages must be of the same. */
interface Ask {
  side: Side;
  paths: string[];
  whole: boolean;
  reading: number | null;
  settings: string;
  round: number;
  target: Shown;
}

function sameAsk(a: Ask, b: Ask) {
  return sameShown(a.target, b.target) && a.side === b.side && a.whole === b.whole && a.reading === b.reading && a.settings === b.settings && a.round === b.round && a.paths.length === b.paths.length && a.paths.every((p, i) => p === b.paths[i]);
}

export class ChangesReads {
  tree = $state<WorkingTree | null>(null);
  /** The changelists, read with the files; null until read, or when they can't be. */
  lists = $state<Changelists | null>(null);
  error = $state<string | null>(null);
  diffError = $state<string | null>(null);
  /** Goes up with each reading of the files, so the diffs are read again. */
  loads = $state(0);
  /** Which history snapshot the displayed files and changelists have caught up with. */
  snapshot = $state<number | null>(null);
  /** The diffs in the diff column, and what they were read for. While a new read is pending,
   *  the column keeps the old diffs in place. */
  diffs = $state<FileDiff[]>([]);
  diffsOf = $state<Shown | null>(null);
  #diffResult = $state.raw<{ round: number; ready: boolean } | null>(null);
  /** The first page for the current working changes has arrived or reported an error. */
  get diffSettled(): boolean {
    return this.#diffResult?.round === (this.sectionOf?.source ?? this).loads;
  }
  /** The first page of the latest diff request is ready for actions. */
  get diffReady(): boolean {
    return this.diffSettled && this.#diffResult?.ready === true;
  }
  /** Where the next page of diffs starts (null once all are loaded), and how many files are still to come. */
  more = $state<number | null>(null);
  pending = $state(0);

  /** Which reading of the files `tree` is, for diffs of the same one; null for one of its own. */
  #reading = $state<number | null>(null);
  get reading() { return this.#reading; }
  #load = 0;
  #asked: Ask | null = null;
  #loadingMore = false;
  #listed: (next: WorkingTree) => void;
  #diffsIn: () => void;

  /** `listed`: a new reading of the files is in, for what is shown and ticked to follow it.
   *  `diffsIn`: new diffs replaced the shown ones. */
  constructor(
    private readonly api: RepoScope["api"],
    listed: (next: WorkingTree) => void,
    diffsIn: () => void,
    private readonly sectionOf?: { source: ChangesReads; lane: string },
  ) {
    this.#listed = listed;
    this.#diffsIn = diffsIn;
  }

  /** An independent diff section over the same working-copy snapshot. */
  section(name: string) {
    return new ChangesReads(this.api, this.#listed, this.#diffsIn, { source: this, lane: `changes-section-${name}` });
  }

  /** Show the files of the reload, `given` as reading `snapshot`, or read them when it has none. */
  async load(given: WorkingTree | null, snapshot: number) {
    const mine = ++this.#load;
    try {
      const read = given ? snapshot : null;
      // The same reading again, counted here already: its counts stay.
      const kept = given && !given.counted && read === this.#reading && this.tree?.counted ? this.tree : null;
      const next = kept ?? given ?? (await this.api.workingTree());
      if (mine !== this.#load) return;
      let listsError: string | null = null;
      const found = await this.api.changelists(read).catch((err) => ((listsError = String(err)), null));
      if (mine !== this.#load) return;
      this.#reading = read;
      this.tree = next;
      this.lists = found;
      this.error = listsError;
      this.#listed(next);
      this.snapshot = snapshot;
      this.loads++;
      if (!next.counted && read !== null) this.#countLines(read, mine);
    } catch (err) {
      if (mine === this.#load) this.error = String(err);
    }
  }

  /** The changed lines of the files of reading `read`, which the history lists before they are
   *  counted: the list shows at once, and the counts come after. */
  async #countLines(read: number, mine: number) {
    const counted = await this.api.workingCounts(read, LANES.counts).catch(() => null);
    // A newer reading has counts of its own coming.
    if (counted && mine === this.#load && this.#reading === read) this.tree = counted;
  }

  /** Read the diffs of `target` for the diff column; `needle` filters every file of a side. Runs
   *  in an effect: it reads again when what it reads changes. */
  show(target: Shown | null, wholeFile: boolean, settings: string, grouped: Grouped, needle: () => string) {
    const source = this.sectionOf?.source ?? this;
    const round = source.loads;
    const t = source.tree;
    const g = grouped;
    if (!t || !target) {
      this.#start(null);
      this.diffs = [];
      this.diffsOf = target;
      return;
    }
    const n = target.kind === "all" ? needle() : "";
    const pool =
      target.side === "staged"
        ? t.staged
        : target.kind !== "all"
          ? [...t.conflicted, ...t.unstaged]
          : target.list
            ? (g.lists.find((l) => l.list.id === target.list)?.files ?? [])
            : target.untracked
              ? g.untracked
              : [...t.conflicted, ...g.tracked];
    const chosen = target.kind === "files" ? new Set(target.paths) : null;
    const paths = pool
      .filter((f) => (target.kind === "file" ? f.path === target.path : chosen ? chosen.has(f.path) : !n || f.path.toLowerCase().includes(n) || !!f.oldPath?.toLowerCase().includes(n)))
      .map((f) => f.path);
    const ask: Ask = { side: target.side, paths, whole: wholeFile, reading: source.reading, settings, round, target };
    // The counts of the same reading came in: the diffs shown or on their way are still the ones asked for.
    if (this.#asked && sameAsk(this.#asked, ask)) return;
    this.#start(ask);
  }

  get canRetry() {
    return this.diffError !== null && this.more === null;
  }

  retry() {
    if (this.canRetry) this.#start(this.#asked);
  }

  #start(ask: Ask | null) {
    this.#asked = ask;
    // Only the first page of this request can supply the next offset.
    this.more = null;
    this.pending = 0;
    this.#loadingMore = false;
    this.diffError = null;
    this.#diffResult = null;
    if (this.sectionOf && !ask) {
      this.diffs = [];
      this.diffsOf = null;
    }
    if (!ask) return;
    const first = ask.paths.length ? this.api.workingDiffPage(ask.paths, ask.side, ask.whole, ask.reading, 0, PAGE_LINES, this.sectionOf?.lane ?? LANES[ask.side]) : Promise.resolve({ diffs: [], next: null, files: 0 });
    first.then(
      (page) => {
        if (this.#asked !== ask) return;
        this.diffs = page.diffs;
        this.diffsOf = ask.target;
        this.more = page.next;
        this.pending = page.files - page.diffs.length;
        this.#diffsIn();
        this.#diffResult = { round: ask.round, ready: true };
      },
      (err) => {
        if (this.#asked === ask && !stopped(err)) {
          this.diffError = String(err);
          this.#diffResult = { round: ask.round, ready: false };
        }
      },
    );
  }

  /** The next page of the diffs of every file of a side. */
  loadMore() {
    const ask = this.#asked;
    const from = this.more;
    if (!ask || from === null || this.#loadingMore) return;
    this.#loadingMore = true;
    this.diffError = null;
    this.api.workingDiffPage(ask.paths, ask.side, ask.whole, ask.reading, from, PAGE_LINES, this.sectionOf?.lane ?? LANES[ask.side]).then(
      (page) => {
        if (this.#asked !== ask || this.more !== from) return;
        this.#loadingMore = false;
        this.diffs = [...this.diffs, ...page.diffs];
        this.more = page.next;
        this.pending = Math.max(0, this.pending - page.diffs.length);
      },
      (err) => {
        if (this.#asked !== ask) return;
        this.#loadingMore = false;
        if (!stopped(err)) this.diffError = String(err);
      },
    );
  }

  /** The panel closes: its reads stop, their answers would go nowhere. */
  stop() {
    this.#load++;
    this.#start(null);
    this.api.stopReads(this.sectionOf ? [this.sectionOf.lane] : Object.values(LANES)).catch(() => {});
  }
}
