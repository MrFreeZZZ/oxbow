import type { RepoScope } from "./repoScope";
// What Changes reads from git: the files and the changelists with each reload, their changed
// lines once counted, and the diffs of the diff column, a page at a time.

import { stopped } from "./api";
import type { Changelists, FileChange, FileDiff, Side, WorkingTree } from "./types";
import type { Grouped } from "./changelists";
import { sameShown, type Shown } from "./changesView";

/** Lines of diff a page of every file of a side brings, about what the diff shows at first. */
const PAGE_LINES = 4000;
/** Lanes of the diff reads of each side: a newer read in a lane stops the older one. */
const LANES: Record<Side | "counts", string> = { unstaged: "changes-unstaged", staged: "changes-staged", counts: "changes-counts" };
// A reopened panel shares the tab's lane. Its first count must not race the previous Stop.
const stoppingCounts = new WeakMap<RepoScope["api"], Promise<void>>();

/** What the diffs shown were asked for: later pages must be of the same. */
interface Ask {
  side: Side;
  paths: string[];
  whole: boolean;
  reading: number | null;
  settings: string;
  round: number;
  target: Shown;
  keepPicked?: boolean;
}

function sameAsk(a: Ask, b: Ask) {
  // The main file view reads the same whole-file diff regardless of its changelist.
  const sameTarget = a.target.kind === "file" && b.target.kind === "file"
    ? a.target.path === b.target.path
    : sameShown(a.target, b.target);
  return sameTarget && a.side === b.side && a.whole === b.whole && a.reading === b.reading &&
    a.settings === b.settings && a.round === b.round && a.paths.length === b.paths.length &&
    a.paths.every((p, i) => p === b.paths[i]);
}

export class ChangesReads {
  tree = $state.raw<WorkingTree | null>(null);
  /** The changelists, read with the files; null until read, or when they can't be. */
  lists = $state<Changelists | null>(null);
  error = $state<string | null>(null);
  diffError = $state<string | null>(null);
  /** Goes up with each reading of the files, so the diffs are read again. */
  loads = $state(0);
  /** One retry after paint if the native tab changed before the UI saw the switch. */
  countRetry = $state(0);
  /** Which history snapshot the displayed files and changelists have caught up with. */
  snapshot = $state<number | null>(null);
  /** The diffs in the diff column, and what they were read for. While a new read is pending,
   *  the column keeps the old diffs in place. */
  diffs = $state.raw<FileDiff[]>([]);
  diffsOf = $state<Shown | null>(null);
  #diffResult = $state.raw<{ round: number; ready: boolean } | null>(null);
  /** The first page for the current working changes has finished, including a stopped read. */
  get diffSettled(): boolean {
    return this.#diffResult?.round === (this.sectionOf?.source ?? this).loads;
  }
  /** The first page of the latest diff request is ready for actions. */
  get diffReady(): boolean {
    return !(this.sectionOf?.source ?? this).#pendingFiles && this.diffSettled && this.#diffResult?.ready === true;
  }
  /** Where the next page of diffs starts (null once all are loaded), and how many files are still to come. */
  more = $state<number | null>(null);
  pending = $state(0);

  /** Which reading of the files `tree` is, for diffs of the same one; null for one of its own. */
  #reading = $state<number | null>(null);
  get reading() { return this.#reading; }
  #pendingFiles = $state.raw<{ tree: WorkingTree; reading: number | null } | null>(null);
  loaded: Promise<void> = Promise.resolve();
  /** The current request, kept after success so a History refresh can reuse it. */
  #request: { snapshot: number; revision: number; count: boolean } | null = null;
  #inFlightSnapshot: number | null = null;
  #load = 0;
  #countPauses = 0;
  #countWanted = 0;
  #count: { load: number; running: boolean } | null = null;
  #asked: Ask | null = null;
  #secretRulesRevision = 0;
  #beforeRules: Ask | null = null;
  #stoppingDiff: Promise<void> | null = null;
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
  load(given: WorkingTree | null, snapshot: number, deferCounts = false, filesReady?: (next: WorkingTree) => void, revision = 0) {
    if (this.#request?.snapshot === snapshot && this.#request.revision === revision) {
      if (!deferCounts) {
        this.#request.count = true;
        if (this.#inFlightSnapshot === null) this.count();
      }
      return this.loaded;
    }
    const mine = ++this.#load;
    const request = this.#request = { snapshot, revision, count: !deferCounts };
    const read = () => {
      if (mine === this.#load) return this.#loadFiles(mine, given, request, filesReady);
    };
    // A full refresh must see changes made while this snapshot's earlier list read was in flight.
    return this.loaded = this.#inFlightSnapshot === snapshot ? this.loaded.then(read) : this.#loadFiles(mine, given, request, filesReady);
  }

  async #loadFiles(mine: number, given: WorkingTree | null, request: { snapshot: number; count: boolean }, filesReady?: (next: WorkingTree) => void) {
    const { snapshot } = request;
    this.#inFlightSnapshot = snapshot;
    this.#pendingFiles = null;
    try {
      const read = given ? snapshot : null;
      // The same reading again, counted here already: its counts stay.
      const kept = given && !given.counted && read === this.#reading && this.tree?.counted ? this.tree : null;
      const next = kept ?? given ?? (await this.api.workingTree());
      if (mine !== this.#load) return;
      this.#pendingFiles = { tree: next, reading: read };
      this.loads++;
      filesReady?.(next);
      let listsError: string | null = null;
      const found = await this.api.changelists(read).catch((err) => {
        if (stopped(err)) throw err;
        listsError = String(err);
        return null;
      });
      if (mine !== this.#load) return;
      this.#reading = read;
      this.tree = next;
      this.lists = found;
      this.error = listsError;
      if (listsError !== null) this.#request = null;
      this.#listed(next);
      this.snapshot = snapshot;
      if (request.count) this.count();
    } catch (err) {
      if (mine === this.#load) {
        this.#request = null;
        if (!stopped(err)) this.error = String(err);
      }
    } finally {
      if (mine === this.#load) {
        this.#inFlightSnapshot = null;
        this.#pendingFiles = null;
      }
    }
  }

  count() {
    const read = this.#reading;
    if (read === null || this.tree?.counted || this.#count?.load === this.#load) return;
    this.#countWanted = this.#load;
    if (this.#countPauses) return;
    this.#count = { load: this.#load, running: false };
    void this.#countLines(read, this.#count);
  }

  /** An index write and an inactive tab can overlap. Neither interrupts the diff lanes. */
  suspendCounts() {
    this.#countPauses++;
    const running = this.#count?.running;
    this.#count = null;
    if (running) {
      const stop = this.api.stopReads([LANES.counts]).catch(() => {});
      stoppingCounts.set(this.api, stop);
      void stop.then(() => {
        if (stoppingCounts.get(this.api) === stop) stoppingCounts.delete(this.api);
      });
    }
  }

  resumeCounts() {
    // A replacement snapshot waits for its own diff and paint before requesting counts.
    if (--this.#countPauses === 0 && this.#countWanted === this.#load) this.count();
  }

  acceptsHunk(side: Side, path: string, header: string, check: string) {
    return this.diffReady && this.diffsOf?.side === side && this.diffs.some(diff =>
      diff.file.path === path && diff.hunks.some(hunk => hunk.header === header && (hunk.check ?? "") === check));
  }

  /** The changed lines of the files of reading `read`, which the history lists before they are
   *  counted: the list shows at once, and the counts come after. */
  async #countLines(read: number, mine: { load: number; running: boolean }) {
    const stop = stoppingCounts.get(this.api);
    if (stop) await stop;
    if (mine !== this.#count || mine.load !== this.#load) return;
    mine.running = true;
    const counted = await this.api.workingCounts(read, LANES.counts).catch(() => null);
    mine.running = false;
    if (mine !== this.#count || mine.load !== this.#load || this.#reading !== read) return;
    this.#count = null;
    const tree = this.tree;
    if (!tree || !counted || tree.staged.length !== counted.staged.length || tree.unstaged.length !== counted.unstaged.length) {
      this.countRetry = mine.load;
      return;
    }
    const apply = (side: Side) => tree[side].map((file, i) => ({ ...file, ...counted[side][i] }));
    this.tree = { ...tree, staged: apply("staged"), unstaged: apply("unstaged"), counted: true };
  }

  /** Drop old highlights even in hidden tabs. All sections share one Stop. */
  invalidateRules(revision: number, panels: ChangesReads[] = [this]) {
    const lanes: string[] = [];
    const stopping: ChangesReads[] = [];
    for (const panel of panels) {
      if (panel.#secretRulesRevision === revision) continue;
      panel.#secretRulesRevision = revision;
      const previous = panel.#asked;
      if (previous) panel.#beforeRules = previous;
      panel.#start(null);
      panel.diffs = [];
      panel.diffsOf = null;
      if (previous && !panel.#stoppingDiff) {
        lanes.push(panel.sectionOf?.lane ?? LANES[previous.side]);
        stopping.push(panel);
      }
    }
    if (!lanes.length) return;
    const stop = this.api.stopReads(lanes).catch(() => {}).finally(() => {
      for (const panel of stopping) panel.#stoppingDiff = null;
    });
    for (const panel of stopping) panel.#stoppingDiff = stop;
  }

  /** Read the diffs of `target` for the diff column; `matches` filters every file of a side. Runs
   *  in an effect: it reads again when what it reads changes. */
  show(target: Shown | null, wholeFile: boolean, settings: string, grouped: Grouped, matches?: (file: FileChange) => boolean, secretRulesRevision = 0) {
    this.invalidateRules(secretRulesRevision);
    const source = this.sectionOf?.source ?? this;
    const round = source.loads;
    const early = source.#pendingFiles;
    // The main file view shows the whole diff. Sections need the current changelist grouping.
    if (early && target && (this.sectionOf || target.kind !== "file")) return;
    const previous = this.#beforeRules;
    this.#beforeRules = null;
    const t = early?.tree ?? source.tree;
    const g = grouped;
    if (!t || !target) {
      this.#start(null);
      this.diffs = [];
      this.diffsOf = target;
      return;
    }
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
      .filter((f) => (target.kind === "file" ? f.path === target.path : chosen ? chosen.has(f.path) : !matches || matches(f)))
      .map((f) => f.path);
    const ask: Ask = { side: target.side, paths, whole: wholeFile, reading: early ? early.reading : source.reading, settings, round, target };
    if (previous && sameAsk(previous, ask)) ask.keepPicked = true;
    if (this.#asked && sameAsk(this.#asked, ask)) {
      if (!sameShown(this.#asked.target, target)) {
        this.#asked.target = target;
        if (this.#diffResult?.ready) this.diffsOf = target;
      }
      return;
    }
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
    if (this.#stoppingDiff) {
      void this.#stoppingDiff.then(() => {
        if (this.#asked === ask) this.#firstPage(ask);
      });
    } else this.#firstPage(ask);
  }

  #firstPage(ask: Ask) {
    const first = ask.paths.length ? this.api.workingDiffPage(ask.paths, ask.side, ask.whole, ask.reading, 0, PAGE_LINES, this.sectionOf?.lane ?? LANES[ask.side]) : Promise.resolve({ diffs: [], next: null, files: 0 });
    first.then(
      (page) => {
        if (this.#asked !== ask) return;
        this.diffs = page.diffs;
        this.diffsOf = ask.target;
        this.more = page.next;
        this.pending = page.files - page.diffs.length;
        if (!ask.keepPicked) this.#diffsIn();
        this.#diffResult = { round: ask.round, ready: true };
      },
      (err) => {
        if (this.#asked !== ask) return;
        if (!stopped(err)) this.diffError = String(err);
        this.#diffResult = { round: ask.round, ready: false };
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
    this.#request = null;
    this.#inFlightSnapshot = null;
    this.#pendingFiles = null;
    this.#start(null);
    if (!this.sectionOf) this.suspendCounts();
    this.api.stopReads(this.sectionOf ? [this.sectionOf.lane] : [LANES.unstaged, LANES.staged]).catch(() => {});
  }
}
