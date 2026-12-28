import { untrack } from "svelte";
import { stopped, type api as repoApi } from "./api";
import { diffSettings } from "./prefs.svelte";
import type { CommitDetail, DiffPage, FileChange, FileDiff } from "./types";

type Backend = Pick<typeof repoApi, "commitDetail" | "commitDiff" | "commitDiffPage" | "stopReads">;

/** One instance per mounted panel. An inactive History list keeps only the file metadata. */
export function commitChanges(api: Backend, instance: string, source: {
  id: string;
  repo: string;
  tab: string | null;
  whole: boolean;
  showDetails: boolean;
  ignoring: boolean;
  version: number;
}) {
  const id = $derived(source.id);
  const tab = $derived(source.tab);
  const whole = $derived(source.whole);
  const ignoring = $derived(source.ignoring);
  const showDetails = $derived(source.showDetails);
  let detailError = $state<string | null>(null);
  let diffError = $state<string | null>(null);
  const error = $derived(detailError && diffError && detailError !== diffError
    ? `${detailError}\n${diffError}` : detailError ?? diffError);
  let scroller = $state<HTMLDivElement>();
  let detailRequest = 0;
  /** Lines of diff a page of the Summary brings, about what the diff shows at first. */
  const PAGE_LINES = 4000;

  let detail = $state.raw<CommitDetail | null>(null);
  let diffs = $state.raw<FileDiff[]>([]);
  let summary = $state.raw<DiffPage | null>(null);
  let summaryKey = "";
  let shownTab = $state<string | null>(null);
  let diffRequest = 0;
  /** Summary's first page of diffs for a commit, whose files the counted list then skips. */
  let firstPage: { id: string; files: Promise<FileChange[]> } | null = null;
  /** The files of that first page, with their counts. */
  let firstFiles = $state.raw<Map<string, FileChange>>(new Map());
  let loadingMore = $state(false);

  /** The files as far as they are known: until the counted list comes, a loaded diff has counts. */
  const files = $derived.by(() => {
    if (!detail) return [];
    const from = detail.countedFrom;
    if (detail.counted) return from ? detail.files.map((f, i) => (i < from ? (firstFiles.get(f.path) ?? f) : f)) : detail.files;
    const loaded = new Map(diffs.map((d) => [d.file.path, d.file]));
    return detail.files.map((f) => loaded.get(f.path) ?? f);
  });
  const totals = $derived(
    detail?.counted ? files.reduce((t, f) => ({ add: t.add + f.additions, del: t.del + f.deletions }), { add: 0, del: 0 }) : null,
  );
  /** Lanes of this panel's reads: a newer read in a lane stops the older one. */
  const QUICK = `panel-quick-${instance}`;
  const COUNTS = `panel-counts-${instance}`;
  const DIFF = `panel-diff-${instance}`;
  const FULL = `panel-full-${instance}`;

  /** The commit's details: the list of files at once, then their line counts. */
  function loadDetail(current: string) {
    const request = ++detailRequest;
    const valid = () => request === detailRequest && id === current;
    api.commitDetail(current, true, QUICK).then(
      (d) => {
        if (!valid()) return;
        if (!detail?.counted) detail = d;
        detailError = null;
        if (d.shallowEnd) return;
        // The files of Summary's first page are counted by their diffs already.
        const first = firstPage?.id === current ? firstPage.files : Promise.resolve([]);
        first
          .then((known) => {
            if (!valid()) return null;
            firstFiles = new Map(known.map((f) => [f.path, f]));
            return api.commitDetail(current, false, COUNTS, known.length);
          })
          .then(
            (counted) => {
              if (counted && valid()) detail = counted;
            },
            // Counts are a nicety: the list stays without them.
            () => {},
          );
      },
      // An answer for a commit that is no longer shown must not cover the current one.
      (err) => {
        if (valid() && !stopped(err)) detailError = String(err);
      },
    );
  }

  /** The diffs to show: Summary's first page, or the file of the tab. */
  function loadDiffs(current: string, path: string | null, wholeFile: boolean, keep = false) {
    const request = ++diffRequest;
    const settings = diffSettings(ignoring);
    const key = JSON.stringify([current, wholeFile, settings]);
    if (summaryKey !== key || keep) {
      summaryKey = key;
      summary = null;
    }
    loadingMore = false;
    const still = () => request === diffRequest && id === current && tab === path && whole === wholeFile && diffSettings(ignoring) === settings;
    const show = (loaded: FileDiff[]) => {
      diffError = null;
      if (shownTab !== path && scroller) scroller.scrollTop = 0;
      shownTab = path;
      diffs = loaded;
    };
    const failed = (err: unknown) => {
      if (still() && !stopped(err)) diffError = String(err);
    };
    if (!keep && summary) {
      if (path === null) {
        show(summary.diffs);
        return;
      }
      const file = summary.diffs.find((d) => d.file.path === path);
      if (file) {
        show([file]);
        return;
      }
    }
    if (path === null) {
      const page = api.commitDiffPage(current, 0, PAGE_LINES, wholeFile, DIFF, ignoring);
      firstPage = { id: current, files: ignoring ? Promise.resolve([]) : page.then((p) => p.diffs.map((d) => d.file), () => []) };
      page.then((page) => {
        if (!still()) return;
        summary = page;
        show(page.diffs);
      }, failed);
    } else {
      api.commitDiff(current, path, wholeFile, false, DIFF, ignoring).then((d) => {
        if (still()) show(d);
      }, failed);
    }
  }

  /** The next page of Summary's diffs. */
  function loadMore() {
    const page = summary;
    if (!page || page.next === null || loadingMore || tab !== null || shownTab !== null) return;
    const current = id;
    const wholeFile = whole;
    const settings = diffSettings(ignoring);
    if (summaryKey !== JSON.stringify([current, wholeFile, settings])) return;
    const request = diffRequest;
    const still = () => request === diffRequest && id === current && tab === null && whole === wholeFile && diffSettings(ignoring) === settings;
    loadingMore = true;
    api
      .commitDiffPage(current, page.next, PAGE_LINES, wholeFile, DIFF, ignoring)
      .then(
        (more) => {
          if (!still()) return;
          // Cleared with the new files, so the view can ask for the next page right away.
          loadingMore = false;
          diffError = null;
          diffs = [...page.diffs, ...more.diffs];
          summary = { ...more, diffs };
        },
        (err) => {
          if (!still()) return;
          loadingMore = false;
          if (!stopped(err)) diffError = String(err);
        },
      );
  }

  $effect(() => {
    const current = id;
    source.repo;
    untrack(() => {
      shownTab = null;
      diffs = [];
      firstPage = null;
      summary = null;
      firstFiles = new Map();
      detail = null;
      detailError = null;
      loadDetail(current);
    });
    return () => {
      detailRequest++;
      diffRequest++;
      api.stopReads([QUICK, COUNTS, DIFF, FULL]).catch(() => {});
    };
  });

  $effect(() => {
    const current = id;
    source.repo;
    const path = tab;
    const wholeFile = whole;
    const active = showDetails;
    diffSettings(ignoring);
    untrack(() => {
      diffError = null;
      if (!active) {
        diffRequest++;
        api.stopReads([DIFF, FULL]).catch(() => {});
        diffs = [];
        summary = null;
        summaryKey = "";
        firstPage = null;
        shownTab = null;
        loadingMore = false;
        return;
      }
      loadDiffs(current, path, wholeFile);
    });
  });

  // A commit never changes, but what a submodule card says about it does: whether the submodule
  // is cloned here, which of its commits this clone has. A commit where a shallow clone stops
  // shows its changes once a fetch brings its parent, and one that failed to load may load now.
  // A reload asks again for these, keeping the panel on screen meanwhile.
  $effect(() => {
    source.version;
    untrack(() => {
      const again = !!detail?.shallowEnd || error !== null;
      if (!again && !diffs.some((d) => d.submodule) && !summary?.diffs.some((d) => d.submodule)) return;
      if (again) loadDetail(id);
      if (showDetails) loadDiffs(id, tab, whole, true);
    });
  });

  return {
    get detail() { return detail; },
    get files() { return files; },
    get totals() { return totals; },
    get firstFiles() { return firstFiles; },
    get diffs() { return diffs; },
    get summary() { return summary; },
    get tab() { return tab; },
    get shownTab() { return shownTab; },
    get error() { return error; },
    get scroller() { return scroller; },
    set scroller(node: HTMLDivElement | undefined) { scroller = node; },
    loadMore,
    loadFull: (d: FileDiff) => api.commitDiff(id, d.file.path, whole, true, FULL, ignoring).then(all => all[0]),
  };
}

export type CommitChangesState = ReturnType<typeof commitChanges>;
