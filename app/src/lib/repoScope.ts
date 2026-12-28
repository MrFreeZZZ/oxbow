import { getContext, setContext } from "svelte";
import { SvelteSet } from "svelte/reactivity";
import { api, apiForSession, type RepoSessionId } from "./api";
import { CiState } from "./ci/state.svelte";
import { Activity } from "./activity.svelte";
import { ConfirmState, confirm } from "./confirm.svelte";
import { DraftSaves } from "./draftSaves";
import { provideDiffHighlight } from "./diffHighlight.svelte";
import type { OutputLine } from "./types";
import { draftSaves } from "./conflictDrafts";
import { FavoriteActions } from "./favorites/actions";
import { FavoritesState } from "./favorites/state.svelte";
import { GitHubState, github } from "./github.svelte";
import { KeptScreens } from "./kept";
import { Lens, lens } from "./lens.svelte";
import { LfsState, lfs } from "./lfs.svelte";
import { Nav, nav } from "./nav.svelte";
import { provideWorkingFileStatuses } from "./openFile.svelte";
import { OplogState, oplog } from "./oplog.svelte";
import { ReadLane } from "./reads";
import { Search, search } from "./search.svelte";
import { Start, start } from "./start.svelte";
import { Tips, tips } from "./tips.svelte";

export function createRepoScope(id: RepoSessionId | null, isActive: () => boolean) {
  const filesChanged = new Set<() => void>();
  const textSelection = new SvelteSet<string>();
  const fileSteppers = new SvelteSet<Element>();
  const kept = new KeptScreens();
  const clone = { line: null as ((line: OutputLine) => void) | null };
  const bound = id === null ? api : apiForSession(id);
  const ci = new CiState(bound);
  const blameRead = new ReadLane(() => bound.stopReads(["history-blame"]));
  const favorites = new FavoritesState(bound);
  const log = id === null ? oplog : new OplogState(bound);
  const confirmation = id === null ? confirm : new ConfirmState(bound, log, false);
  const favoriteActions = new FavoriteActions(favorites, confirmation, isActive);
  if (id === null) {
    let activity: Activity | undefined;
    return {
      api, ci, favorites, favoriteActions, textSelection, blameRead, get activity() { return activity ??= new Activity(); },
      confirm, draftSaves, github, lens, lfs, nav, oplog, search, start, tips, isActive, clone, id, filesChanged, fileSteppers, kept,
    };
  }
  return {
    api: bound,
    favorites,
    favoriteActions,
    textSelection,
    ci,
    blameRead,
    activity: new Activity(bound, false),
    confirm: confirmation,
    draftSaves: new DraftSaves(bound),
    github: new GitHubState(bound),
    lens: new Lens(),
    lfs: new LfsState(bound),
    nav: new Nav(),
    oplog: log,
    search: new Search(bound),
    start: new Start(),
    tips: new Tips(confirmation),
    isActive,
    clone,
    filesChanged,
    fileSteppers,
    kept,
    id,
  };
}

export type RepoScope = ReturnType<typeof createRepoScope>;

const key = Symbol("repository");
let legacy: RepoScope | undefined;

export function provideRepoScope(scope: RepoScope) {
  setContext(key, scope);
  provideDiffHighlight(scope);
  provideWorkingFileStatuses(scope);
}

export function useRepoScope(): RepoScope {
  return getContext<RepoScope>(key) ?? (legacy ??= createRepoScope(null, () => true));
}
