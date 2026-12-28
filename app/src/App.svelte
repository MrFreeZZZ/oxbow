<script lang="ts">
  import { ask, open } from "@tauri-apps/plugin-dialog";
  import FavoriteStar from "./lib/favorites/FavoriteStar.svelte";
  import AddFavoriteSheet from "./lib/favorites/AddFavoriteSheet.svelte";
  import { favoriteMenu, historyTarget } from "./lib/favorites/menu";
  import type { Destination } from "./lib/favorites/detail";
  import type FavoritesScreen from "./lib/favorites/FavoritesView.svelte";
  import { newFavoritePosition, selectFavorites, showFavoriteCommit } from "./lib/favorites/selectors";
  import { keyOf } from "./lib/favorites/model";
  import { confirmDraftClose } from "./lib/favorites/drafts";
  import { settings, type RepoNotice } from "./lib/api";
  import { WORKTREE_ID, type Gone, type History, type HistoryRow, type ReadPart, type RecentRepo, type ReflogEntry, type RepoSummary } from "./lib/types";
  import { RepoSession } from "./lib/repoSession.svelte";
  import LucideIcon, { type LucideName } from "./lib/LucideIcon.svelte";
  import CiRunLink from "./lib/ci/CiRunLink.svelte";
  import { historyRuns, reviewRuns, sourceLocation, fullSha } from "./lib/ci/navigation";
  import { sameTarget } from "./lib/ci/selection";
  import type { RunKey } from "./lib/ci/types";
  import Sidebar from "./lib/Sidebar.svelte";
  import HistoryList from "./lib/HistoryList.svelte";
  import FileListMode from "./lib/FileListMode.svelte";
  import CollapseFilesButton from "./lib/CollapseFilesButton.svelte";
  import type { HistoryFilePane, HistoryFileTitle, HistoryFilesViewport } from "./lib/historyFiles";
  import GraphLegend from "./lib/GraphLegend.svelte";
  import { GRAPH_FIRST_LANE_X, focusedView } from "./lib/graph";
  import CommitPanel from "./lib/CommitPanel.svelte";
  import ChangesPanel from "./lib/ChangesPanel.svelte";
  import { savedMessage } from "./lib/commitDrafts.svelte";
  import FolderGone from "./lib/FolderGone.svelte";
  import { goneScreen, messageOf } from "./lib/gone";
  import { tilde } from "./lib/term";
  import ConfirmSheet from "./lib/ConfirmSheet.svelte";
  import { type Request } from "./lib/confirm.svelte";
  import BranchPicker from "./lib/BranchPicker.svelte";
  import { detachRequest, keepRequest as keepRequestInRepo, newBranchRequest as newBranchRequestInRepo, switchRequest as switchRequestInRepo, trackRequest, type BranchContext } from "./lib/branches";
  import { updates } from "./lib/updates.svelte";
  import DetachedBanner from "./lib/DetachedBanner.svelte";
  import OperationBanner from "./lib/OperationBanner.svelte";
  import { abortRequest, clearContinuationDraft, describe, resumeOperation, skipRequest } from "./lib/merge";
  import { applyPatchesRequest as applyPatchesRequestInRepo, choosePatchFiles, savePatchesRequest as savePatchesRequestInRepo, type PatchTarget } from "./lib/patches";
  import { stashRequest, restoreRequest as restoreStashRequest } from "./lib/stash";
  import { openInFileManagerLabel } from "./lib/openFile";
  import { newWorktreeRequest as newWorktreeRequestInRepo } from "./lib/worktrees";
  import StashesView from "./lib/StashesView.svelte";
  import { ancestors, cherryPickRequest } from "./lib/commits";
  import { amendPublished, lockedCommit } from "./lib/protect";
  import type { Operation } from "./lib/types";
  import MainMenu from "./lib/MainMenu.svelte";
  import Menu, { menuIcons, type MenuEntry } from "./lib/Menu.svelte";
  import { fetchRequest as fetchRequestInRepo, pullRequest as pullRequestInRepo, pushRequest as pushRequestInRepo, syncBlock, unshallowRequest as unshallowRequestInRepo, type RemoteContext, type SyncFix } from "./lib/remote";
  import SyncButtons from "./lib/SyncButtons.svelte";
  import Welcome from "./lib/Welcome.svelte";
  import { detailsChrome, noteDetailsChromeEdit, resizeDetailsChrome, resizeSidebar, setPanelWidth, setSidebarWidth } from "./lib/detailsChrome.svelte";
  import { clampSidebarWidth, DETAILS_PANEL_MIN, GRAPH_MIN, SIDEBAR_MAX } from "./lib/detailsChrome";
  import { useRepoScope } from "./lib/repoScope";
  import { repoTabDigit } from "./lib/repoTabNumbers";
  import { autoFetchScheduled, repoWorkOnFocus } from "./lib/tabWork";
  import type { OpenFrom, OpenTab } from "./lib/repoTabs";

  let { openedTab, cold = false, launched, openPath, closeTab, lostTab, tabStrip, showHome, stepRepoTab, jumpRepoTab, folderEditorName, sideHidden: savedSideHidden = $bindable() }: {
    openedTab?: OpenTab;
    cold?: boolean;
    launched: boolean;
    openPath?: (path: string, from: OpenFrom) => Promise<void>;
    closeTab?: () => Promise<void>;
    lostTab?: (gone: Gone) => Promise<void>;
    tabStrip?: Snippet<[((event: MouseEvent, extra: MenuEntry[]) => void) | undefined, (pick?: (path: string) => void) => void, (path: string) => void, Snippet | undefined]>;
    showHome?: () => void;
    stepRepoTab?: (by: 1 | -1) => Promise<void>;
    /** Open repository tab 1–9. Present while two or more tabs are open. */
    jumpRepoTab?: (n: number) => void;
    folderEditorName: string | null | undefined;
    /** The sidebar of a wide window put away with its button, kept between launches. */
    sideHidden: boolean;
  } = $props();
  const tabFilters = useTextSelection();
  const scope = useRepoScope();
  const { kept, ci, favorites, favoriteActions } = scope;
  const keepRequest = keepRequestInRepo.bind(null, scope);
  const newBranchRequest = newBranchRequestInRepo.bind(null, scope);
  const switchRequest = switchRequestInRepo.bind(null, scope);
  const { api, confirm, draftSaves, search, nav, start, oplog, activity, github, lfs, lens, tips } = scope;
  const applyPatchesRequest = applyPatchesRequestInRepo.bind(null, scope);
  const savePatchesRequest = savePatchesRequestInRepo.bind(null, scope);
  const newWorktreeRequest = newWorktreeRequestInRepo.bind(null, scope);
  const fetchRequest = fetchRequestInRepo.bind(null, scope);
  const pullRequest = pullRequestInRepo.bind(null, scope);
  const pushRequest = pushRequestInRepo.bind(null, scope);
  const unshallowRequest = unshallowRequestInRepo.bind(null, scope);
  const startPublish = startPublishInRepo.bind(null, scope);
  const startPublishGitLab = startPublishGitLabInRepo.bind(null, scope);
  const loadFixState = loadFixStateInRepo.bind(null, scope);
  const commitMenuOf = commitMenuOfInRepo.bind(null, scope);
  const splitRequest = splitRequestInRepo.bind(null, scope);

  let overviewShown = $state(false);
  const showRepositories = () => {
    closePickers();
    if (showHome) showHome();
    else overviewShown = true;
  };
  import { useTextSelection } from "./lib/textSelection.svelte";
  import { ignoreSpaces } from "./lib/textFilters";
  import { prefs } from "./lib/prefs.svelte";
  import SearchField from "./lib/SearchField.svelte";
  import SearchBar from "./lib/SearchBar.svelte";
  import { type Found } from "./lib/search.svelte";
  import { onMount, tick, untrack, type Snippet } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import FindField from "./lib/FindField.svelte";
  import type ConflictScreen from "./lib/ConflictsView.svelte";
  import type BrowseScreen from "./lib/BrowseView.svelte";
  import type CompareScreen from "./lib/CompareView.svelte";
  import type { BrowseLocation } from "./lib/browseTree";
  import QuickOpen from "./lib/QuickOpen.svelte";
  import ThemePicker from "./lib/ThemePicker.svelte";
  import CommandPalette from "./lib/CommandPalette.svelte";
  import ObjectPicker from "./lib/ObjectPicker.svelte";
  import { namedLike, notInHistory, objectsOf, type ObjectAction, type ObjectItem, type ObjectKind } from "./lib/objects";
  import { commandsFor, commandId, type UserCommand } from "./lib/userCommands";
  import type { PaletteItem } from "./lib/palette";
  import { Keymap, accelerator, bindingsOf, combo, commandOf, isImeEscape, pressed, type ShortcutId } from "./lib/shortcuts";
  import { menuBar, menuKey, type Available } from "./lib/appMenu";
  import { stepChange } from "./lib/diffRows";
  import { KEPT_CONFLICTS } from "./lib/conflicts";
  import { getCurrentWebview } from "@tauri-apps/api/webview";
  import { compareRef } from "./lib/compareRefs";
  import { commitSubject, locationOf, type ComparisonQuery, type CompareLocation, type Revision } from "./lib/customComparison";
  import { RecentComparisons } from "./lib/recentComparisons.svelte";
  import CustomComparison from "./lib/CustomComparison.svelte";
  import type { CompareMode } from "./lib/types";
  import { startPublish as startPublishInRepo, startPublishGitLab as startPublishGitLabInRepo } from "./lib/publish";
  import OperationLog from "./lib/OperationLog.svelte";
  import OperationLogScreen from "./lib/OperationLogScreen.svelte";
  import { shortcut, withKeys } from "./lib/keys";
  import { cannotRestore, isRedo, lostRow, undoRequest } from "./lib/oplog.svelte";
  import { canBack, canForward, crumbs, detailOfPlace, moveToPlace, nameOfPlace, newNavigationTrail, placeKey, recordPlace, resetNavigationTrail, type HistoryFileSelection, type HistoryPosition, type Place } from "./lib/backStack";
  import { stepQuery, type SeriesQuery } from "./lib/series";
  import { lane, relativeTime } from "./lib/format";
  import { failureShort, type ActivityItem } from "./lib/activity.svelte";
  import type { ForgeKind } from "./lib/forge";
  import LfsBanner from "./lib/LfsBanner.svelte";
  import StatusLine from "./lib/StatusLine.svelte";
  import { confirmedClean } from "./lib/reads";
  import type { WorktreeCounts } from "./lib/changesView";
  import TipCard from "./lib/TipCard.svelte";
  import { fixChoices, fixRequest, fixStateLine, loadFixState as loadFixStateInRepo, type FixContext, type FixChoice } from "./lib/fixes";
  import { bisectMarkRequest, bisectResetRequest } from "./lib/bisect";
  import { keys, mac } from "./lib/keys";
  import type { BisectMark, OpEntry } from "./lib/types";
  import { fitWindow } from "./lib/windowSize";
  import { keyFocus, stepperOf } from "./lib/tabs";
  import { Lazy } from "./lib/lazyScreen.svelte";
  import TrustSheet from "./lib/TrustSheet.svelte";
  import { browseCommitLabel, commitMenu as commitMenuOfInRepo } from "./lib/commitMenu";
  import { splitRequest as splitRequestInRepo } from "./lib/stack";
  import RestrictedBadge from "./lib/RestrictedBadge.svelte";
  import WindowTitle from "./lib/WindowTitle.svelte";
  import { windowTitle, type Screen, type Title } from "./lib/windowTitle";

  // Screens and sheets a window seldom shows load the first time they are (lazyScreen.svelte.ts).
  const ConflictsView = new Lazy(() => import("./lib/ConflictsView.svelte"));
  const FavoritesView = new Lazy(() => import("./lib/favorites/FavoritesView.svelte"));
  const FileHistoryView = new Lazy(() => import("./lib/FileHistoryView.svelte"));
  const LocalHistoryView = new Lazy(() => import("./lib/LocalHistoryView.svelte"));
  const BrowseView = new Lazy(() => import("./lib/BrowseView.svelte"));
  const CompareView = new Lazy(() => import("./lib/CompareView.svelte"));
  const SeriesView = new Lazy(() => import("./lib/SeriesView.svelte"));
  const PullRequestView = new Lazy(() => import("./lib/PullRequestView.svelte"));
  const CiView = new Lazy(() => import("./lib/ci/CiView.svelte"));
  const ReviewsView = new Lazy(() => import("./lib/ReviewsView.svelte"));
  const EditStackView = new Lazy(() => import("./lib/EditStackView.svelte"));
  const BisectBanner = new Lazy(() => import("./lib/BisectBanner.svelte"));
  const CloneSheet = new Lazy(() => import("./lib/CloneSheet.svelte"));
  const NewRepoSheet = new Lazy(() => import("./lib/NewRepoSheet.svelte"));
  const FixSheet = new Lazy(() => import("./lib/FixSheet.svelte"));
  const SplitSheet = new Lazy(() => import("./lib/SplitSheet.svelte"));
  const SubmodulePanel = new Lazy(() => import("./lib/SubmodulePanel.svelte"));
  const SnapshotPanel = new Lazy(() => import("./lib/SnapshotPanel.svelte"));
  const LostCommitPanel = new Lazy(() => import("./lib/LostCommitPanel.svelte"));

  let favoritesView = $state<FavoritesScreen>();
  let favoritePosition = $state.raw(newFavoritePosition());

  let pendingFavorite = $state<string>();

  function revealFavorite(id: string) {
    if (!scope.isActive() || !favorites.entry(id)) return;
    sideShown = false;
    resolving = false;
    view = "favorites";
    pendingFavorite = id;
  }

  // Wait for the lazy view to mount before expanding filters and focusing the target.
  $effect(() => {
    const id = pendingFavorite;
    if (!id) return;
    const visible = scope.isActive() && view === "favorites" && !showConflicts && !overviewShown;
    if (visible && !favoritesView) return;
    pendingFavorite = undefined;
    if (visible) untrack(() => void favoritesView?.reveal(id));
  });

  function hiddenFavorite(id: string) {
    const entry = favorites.entry(id);
    return !!entry && !selectFavorites([entry], favorites.git.facts, favoritePosition.filters).matchCount;
  }

  function forgetFavorites() {
    pendingFavorite = undefined;
    favoritePosition = newFavoritePosition();
    favoriteActions.leave();
    favorites.dispose();
    confirm.relinkRequired = false;
  }

  // Standalone hosts replace the repository here. Managed tabs use the window batch guard.
  const canReplace = () => confirmDraftClose([favorites.drafts], text =>
    ask(text, { title: "Unsaved Favorites", kind: "warning", okLabel: "Discard", cancelLabel: "Cancel" }));

  // The window's repository and its history: repoSession.svelte.ts, historyLoad.svelte.ts.
  const session = new RepoSession(scope, {
    leaving() {
      forgetFavorites();
      // The commit panel must not ask the new repository about the old one's commits.
      selected = null;
      commitOnClean = false;
      submoduleSel = null;
      search.clear();
      forgetPlaces();
      ci.clear();
      if (view === "compare" || view === "file" || view === "stack" || view === "pull" || view === "series" || view === "reviews" || view === "ci" || view === "browse") view = "history";
      // The Conflicts screen goes too, before the other repository opens: it saves its draft for
      // its own folder, and reads nothing of the new one.
      resolving = false;
    },
    opened(next) {
      void favorites.open();
      // Start on the checked-out commit, like the design: HEAD's latest commit is selected.
      selected = next.head.commit ?? next.rows[0]?.id ?? null;
      requestAnimationFrame(() => selected && list?.reveal(selected));
    },
    lost(gone) {
      if (lostTab) void lostTab(gone);
    },
    reloaded(next) {
      const id = selected;
      const fallback = next.head.commit ?? next.rows[0]?.id ?? null;
      if (id === WORKTREE_ID && commitOnClean && !loader.rowsById.has(id)) return;
      if (!id || id === WORKTREE_ID && !loader.rowsById.has(id)) selected = fallback;
      else if (next.focus) {
        if (!next.focus.rows.some((i) => next.rows[i].id === id)) selected = fallback;
      } else if (!loader.rowsById.has(id)) {
        // Older selections can fall past the loaded rows when new commits arrive above them.
        const ticket = session.tickets.take();
        void ensureLoaded(id).then((found) => {
          if (!found && session.tickets.current(ticket) && selected === id) selected = history?.head.commit ?? fallback;
        });
      }
    },
    closed() {
      forgetFavorites();
      selected = null;
      search.clear();
      forgetPlaces();
      view = "history";
      nav.quickOpen = false;
    },
  });
  const loader = session.loader;
  const repo = $derived(session.repo);
  const history = $derived(loader.history);
  export function tabHead() { return history?.head; }
  $effect(() => {
    const targets = history?.fetchTargets;
    if (targets) untrack(() => activity.reconcileFetchPauses(targets));
  });
  let worktreeCounts = $state.raw<{ reading: number; counts: WorktreeCounts } | null>(null);
  const showEditorButton = $derived(prefs.get("oxbow.windows.showOpenInEditor"));
  const editorButtonOff = $derived(folderEditorName === null && !prefs.get("oxbow.openIn.editor"));
  const reads = $derived(loader.reads);
  const error = $derived(session.error);
  const loading = $derived(session.loading);
  const paging = $derived(loader.paging);
  const focusOnly = $derived(loader.focusOnly);
  /** Goes up on every reload of the history, so the views showing it reload too. */
  const version = $derived(loader.version);
  let openingPath = $state(false);
  let alive = true;
  const load = async (path: string, restoring = false) => {
    if (!alive) return;
    if (!openPath) {
      if (!await canReplace() || !alive) return;
      overviewShown = false;
      return session.load(path);
    }
    if (openingPath) return;
    openingPath = true;
    try {
      await openPath(path, {
        live: () => alive,
        reopened: reopenTab,
        trust: askOpenTrust,
        fail: async (path, error) => {
          if (session.repo && restoring) confirm.say(String(error), "warn");
          else if (session.repo) confirm.fail(error);
          else await session.failed(path, error, session.tickets.take());
        },
      });
    } finally {
      openingPath = false;
    }
  };
  export const askOpenTrust: OpenFrom["trust"] = (name, findings) => session.askTrust(name, findings, true);
  export const reopenTab: OpenFrom["reopened"] = async (id, summary) => {
    if (scope.id !== id) return;
    overviewShown = false;
    if (!session.gone || !await canReplace() || !alive) return;
    const next = await loader.first();
    if (alive) session.attach(summary, next);
  };
  export const startup = (path: string, restoring = false) => load(path, restoring);
  export function showGone(gone: Gone) { session.showGone(gone); }
  export function recentFromMenu(path: string) {
    if (!loading && !openingPath && windowCommandsFree()) void load(path);
  }
  export function accountChanged() {
    if (session.repo) {
      github.accountChanged();
      ci.clear();
      if (ciAvailable) void ci.discover();
    }
  }
  export const trustChanged = (path: string) => session.trusted(path);
  export function windowFocused() {
    menuShown = "";
    untrack(showMenu);
  }
  export function notice(event: RepoNotice) {
    switch (event.event) {
      case "favorites-relink-required": confirm.relinkRequired = true; break;
      case "action-event": confirm.onEvent(event.payload); break;
      case "fetch-event": activity.onFetch(event.payload); break;
      case "clone-line": scope.clone.line?.(event.payload); break;
      case "outside-change":
        if (!event.payload.refsOnly) for (const refresh of scope.filesChanged) refresh();
        void loader.outsideChanged(event.payload);
        break;
      case "repo-touched": void refresh(); break;
      case "open-file-error": confirm.fail(event.payload); break;
      case "menu-command": fromMenu(event.payload as ShortcutId); break;
    }
  }
  export function changedOutside(event: Parameters<typeof loader.outsideChanged>[0]) {
    void loader.outsideChanged(event);
  }
  export const repoTouched = () => void refresh();
  export function fileOpenError(error: string) {
    if (overviewShown || !repo || !history) session.error = error;
    else confirm.fail(error);
  }
  export function canSwitch() {
    return !session.trustAsk && !start.sheet && !confirm.request;
  }
  const refresh = () => loader.refresh();
  const refreshQuietly = () => loader.refreshQuietly();
  let reviewRefresh = $state(0);
  const reload = async () => {
    reviewRefresh++;
    if (view === "ci") void ci.refresh();
    const screen = compareScreen;
    const request = compareRequest;
    await loader.reload();
    // Reload also refreshes the comparison once, even while paused.
    if (screen && screen === compareScreen && request === compareRequest) screen.refreshAfterReload();
  };
  const retryRead = (part: ReadPart) => loader.retryRead(part);
  const loadOlder = (until: string | null = null) => loader.loadOlder(until);
  const ensureLoaded = (id: string) => loader.ensureLoaded(id);
  const closeRepo = async () => {
    if (closeTab) return closeTab();
    if (await canReplace() && alive) await session.close();
  };
  const findFolder = (old: string) => session.findFolder(old, load);
  $effect(() => {
    if (loader.history?.unpushedPending) untrack(() => loader.settleUnpushed());
  });
  let selected = $state<string | null>(null);
  let commitOnClean = $state(false);
  let changesPanel = $state<ChangesPanel>();
  let list = $state<HistoryList>();
  const openFiles = new SvelteSet<string>();
  const filterTriggers = new SvelteMap<string, Snippet>();
  function setFilterTrigger(id: string, trigger: Snippet | undefined) {
    if (trigger) filterTriggers.set(id, trigger);
    else filterTriggers.delete(id);
  }
  const commitFiles = new SvelteMap<string, HistoryFilePane>();
  let worktreeFiles = $state<HistoryFilePane>();
  let historyFile = $state.raw<{ id: string; selection: HistoryFileSelection | null } | null>(null);
  let historyRestore = $state.raw<{ id: string; selection: HistoryFileSelection | null } | null>(null);
  let graphPick = $state.raw<{ commit: string; details: string } | null>(null);
  const graphSelection = $derived(graphPick && graphPick.details === selected ? graphPick.commit : selected);

  function showHistoryChanges(id: string) {
    showDetails();
    select(id);
    historyRestore = { id, selection: id === WORKTREE_ID ? { overview: true } : null };
  }

  /** Reopening the form only returns focus to Summary. Keep the file and graph selection. */
  async function commitFromHistory() {
    if (onChanges) showDetails();
    else showHistoryChanges(WORKTREE_ID);
    await tick();
    changesPanel?.openCommit();
  }

  function toggleHistoryFiles(id: string, activate: boolean) {
    if (!openFiles.delete(id)) openFiles.add(id);
    if (!activate) return;
    if (selected && !detailsChrome.detailsHidden) {
      graphPick = { commit: id, details: selected };
    } else {
      select(id);
    }
  }

  function chainJump(id: string) {
    jump(id);
    openFiles.add(id);
  }

  function activateHistoryFile(id: string) {
    graphPick = null;
    showDetails();
    if (selected !== id || pickedSubmodule || oplog.compare || oplog.lost) select(id, false);
  }

  let searchField = $state<SearchField>();
  let operationScreen = $state<OperationLogScreen>();
  let operationSearch = $state<HTMLInputElement>();
  let findField = $state<FindField>();
  let conflictView = $state<ConflictScreen>();
  let browseView = $state<BrowseScreen>();
  let compareScreen = $state<CompareScreen>();
  let stashesView = $state<StashesView>();
  /** The Conflicts screen is open in place of History. */
  let resolving = $state(false);
  const operation = $derived(history?.operation ?? null);
  const showConflicts = $derived(resolving && !!operation);
  /** The working folder whose saved conflict draft is known to be gone. */
  let draftGone: string | null = null;
  $effect(() => {
    // Finished or aborted: the decisions made in it go too, the draft on disk with them. Not
    // while git's state couldn't be read: the operation may still be there.
    if (!history || history.problems.some((p) => p.part === "operation")) return;
    if (operation?.kind !== "merge" && operation?.kind !== "squash") clearContinuationDraft(scope);
    if (operation) {
      draftGone = null;
      return;
    }
    kept.drop(KEPT_CONFLICTS);
    const folder = repo?.path ?? "";
    if (draftGone === folder) return;
    draftGone = folder;
    api.dropConflictDraft(folder).catch(() => (draftGone = null));
  });
  /** Below this width the sidebar steps aside, so the graph keeps its room: a toolbar button
   *  slides it in over the content, and Settings and New Branch go into the «…» menu. */
  const NARROW = 1180;
  let windowWidth = $state(1360);
  /** The sidebar slid in over a narrow window. */
  let sideShown = $state(false);
  // Give the three code columns room without overwriting the shared sidebar preference.
  const narrow = $derived(windowWidth < (showConflicts ? 1320 : NARROW));
  let conflictSideHidden = $state<boolean | null>(null);
  const sideHidden = $derived(showConflicts ? conflictSideHidden ?? savedSideHidden : savedSideHidden);
  const compactFiles = $derived(windowWidth <= 1160);
  let filesDocked = $state(true);
  let filesDrawer = $state(false);
  let filesToggle = $state<HTMLButtonElement>();
  const filesVisible = $derived(compactFiles ? filesDrawer : filesDocked);
  $effect(() => {
    if (!showConflicts) {
      filesDocked = true;
      filesDrawer = false;
      conflictSideHidden = null;
      return;
    }
    // Resizing dismisses overlays without changing either docked panel's visibility.
    if (!compactFiles) filesDrawer = false;
  });
  function closeFilesDrawer() {
    filesDrawer = false;
    filesToggle?.focus({ preventScroll: true });
  }
  function toggleConflictFiles() {
    if (compactFiles) filesDrawer = !filesDrawer;
    else filesDocked = !filesDocked;
  }
  $effect(() => {
    if (!narrow) sideShown = false;
  });
  /** Whether the sidebar is out now: docked in a wide window, slid in over a narrow one. */
  const sideOut = $derived(narrow ? sideShown : !sideHidden);
  /** The sidebar is sliding in or out of a wide window. */
  let sliding = $state(false);
  let slideTimer: ReturnType<typeof setTimeout> | undefined;
  /** The sidebar button, always next to the traffic lights as in Mail: a narrow window slides the
   *  sidebar in over the content, a wide one docks or hides it and remembers that. */
  function toggleSidebar() {
    if (narrow) {
      sideShown = !sideShown;
      return;
    }
    if (showConflicts) conflictSideHidden = !sideHidden;
    else {
      savedSideHidden = !savedSideHidden;
      api.setSetting(settings.sidebarHidden, savedSideHidden).catch(() => {});
    }
    // The details panel grows or shrinks in step with the sidebar sliding, so the graph doesn't jump.
    sliding = true;
    clearTimeout(slideTimer);
    slideTimer = setTimeout(() => (sliding = false), 300);
  }
  /** A sidebar action that also slides the sidebar of a narrow window out of the way. */
  function aside<A extends unknown[]>(act: (...args: A) => void): (...args: A) => void {
    return (...args) => {
      sideShown = false;
      act(...args);
    };
  }
  let mainMenu = $state<MainMenu>();
  let welcome = $state<Welcome>();
  /** The «…» menu of a narrow Mac window, open under its button. */
  let moreMenu = $state<{ x: number; y: number } | null>(null);
  /** The details panel can take any width that leaves the graph 360 px. */
  const PANEL_MIN = DETAILS_PANEL_MIN;
  const panelMaxWidth = `max(${PANEL_MIN}px, calc(100% - ${GRAPH_MIN}px))`;
  const SIDEBAR = 280;
  // Keep the repository picker and search usable when they share the toolbar.
  const TOOLBAR_MIN = NARROW - SIDEBAR;
  const sidebarLimit = $derived(narrow || tabStrip ? SIDEBAR_MAX : Math.min(SIDEBAR_MAX, windowWidth - TOOLBAR_MIN));
  const sidebarWidth = $derived(Math.min(detailsChrome.sidebarWidth ?? SIDEBAR, sidebarLimit));

  function startSidebarResize(event: PointerEvent) {
    const start = sidebarWidth;
    resizeSidebar(event, (delta) => clampSidebarWidth(Math.min(start + delta, sidebarLimit)), dockedSplit);
  }

  const updateInMore = $derived(narrow && !tabStrip ? updates.actionLabel : null);
  const openUpdates = () => api.openSettings("updates").catch((error) => confirm.fail(error));
  let compareButton = $state<HTMLButtonElement>();
  let moreButton = $state<HTMLButtonElement>();
  let buildingComparison = $state(false);
  const comparisonAnchor = $derived(narrow ? mac ? moreButton : mainMenu?.trigger() : compareButton);
  $effect(() => {
    if (buildingComparison && (!comparisonAnchor || !scope.isActive())) buildingComparison = false;
  });
  const recents = new RecentComparisons(api);
  const comparisonPath = $derived(repo?.canonicalPath);
  $effect(() => recents.open(comparisonPath));
  function closeBuilder() {
    buildingComparison = false;
    void tick().then(() => comparisonAnchor?.focus({ preventScroll: true }));
  }

  /** New Branch, Custom Comparison, Console and Settings, which a narrow window's toolbar has no room for. */
  function moreEntries(): MenuEntry[] {
    const entries: MenuEntry[] = [];
    const icon = (name: LucideName) => mac ? name : undefined;
    if (updateInMore) entries.push({ kind: "item", label: `${updateInMore}…`, detail: updates.notice.title, icon: icon("settings"), run: openUpdates });
    if ((view !== "file" && view !== "browse") || showConflicts) entries.push({ kind: "item", label: history?.head.branch ? "New Branch…" : "Create a Branch at HEAD…", icon: icon(menuIcons.newBranch), run: newBranch });
    if (showBranchPicker) entries.push({ kind: "item", label: "Custom Comparison…", icon: icon(menuIcons.compare), run: () => { buildingComparison = true; } });
    if (compactSync && history?.head.branch && history.head.commit && !history.remotes.length) {
      entries.push({ kind: "item", label: "Publish to GitHub…", icon: icon(menuIcons.push), run: publishToGitHub });
      if (labSignedIn) entries.push({ kind: "item", label: "Publish to GitLab…", icon: icon(menuIcons.push), run: publishToGitLab });
    }
    const custom: MenuEntry[] = [{ kind: "item", label: mac ? "Custom Commands…" : "Manage Commands…", icon: icon(menuIcons.terminal), run: manageCommands }];
    for (const command of commandsFor(prefs.get("oxbow.commands"), repo?.path ?? "")) {
      custom.push({ kind: "item", label: command.name, icon: icon(menuIcons.terminal), run: () => void runCustom(command) });
    }
    if (mac) entries.push(...custom);
    else entries.push({ kind: "sub", label: "Custom Commands", menu: () => custom });
    entries.push({ kind: "item", label: "Console", icon: icon(menuIcons.terminal), keys: shortcut("console") || undefined, run: () => api.openConsole() });
    entries.push({ kind: "item", label: "Settings…", icon: icon("settings"), keys: shortcut("settings") || undefined, run: () => api.openSettings() });
    return entries;
  }
  /** The diff uses the whole width when the graph is out. Both History views share that choice. */
  const expanded = $derived(!detailsChrome.detailsHidden && detailsChrome.changesExpanded);
  const diffLabel = $derived(detailsChrome.detailsHidden ? "Show Diff" : "Hide Diff");
  function setChangesExpanded(on: boolean) {
    if (detailsChrome.changesExpanded === on) return;
    noteDetailsChromeEdit();
    detailsChrome.changesExpanded = on;
    api.setSetting(settings.changesExpanded, on).catch(() => {});
  }
  function toggleDetails() {
    setChangesExpanded(false);
    noteDetailsChromeEdit();
    detailsChrome.detailsHidden = !detailsChrome.detailsHidden;
    api.setSetting(settings.detailsHidden, detailsChrome.detailsHidden).catch(() => {});
    // Back from the whole width, the list keeps the selected commit in view.
    if (selected) requestAnimationFrame(() => list?.reveal(selected!));
  }
  async function toggleHistoryDiff(event: MouseEvent) {
    const focused = document.activeElement === event.currentTarget;
    toggleDetails();
    if (focused) {
      await tick();
      const pane = view === "stashes" ? ".stashes-screen" : detailsChrome.detailsHidden ? ".history" : "aside.panel";
      repoWindow?.querySelector<HTMLButtonElement>(`${pane} [data-history-diff-toggle]`)?.focus({ preventScroll: true });
    }
  }
  function showDetails() {
    if (!detailsChrome.detailsHidden) return;
    noteDetailsChromeEdit();
    detailsChrome.detailsHidden = false;
    api.setSetting(settings.detailsHidden, false).catch(() => {});
  }
  function toggleExpanded() {
    const hideGraph = !expanded;
    if (hideGraph) showDetails();
    setChangesExpanded(hideGraph);
    if (!hideGraph && selected) requestAnimationFrame(() => list?.reveal(selected!));
  }
  /** Changes from the sidebar or the status line: the panel of the row above HEAD, shown even if put away. */
  function showChanges() {
    showDetails();
    pick(WORKTREE_ID);
  }
  const contentWidth = $derived(windowWidth - (narrow || sideHidden ? 0 : sidebarWidth));
  const panelMax = $derived(Math.max(PANEL_MIN, contentWidth - GRAPH_MIN));
  /** A hidden sidebar's room goes to the details panel, as in Mail: the graph keeps its width and only moves to the edge. */
  const panelBonus = $derived(!narrow && sideHidden ? sidebarWidth : 0);
  const shownPanelWidth = $derived.by(() =>
    detailsChrome.panelWidth === null ? panelMax : Math.min(Math.max(detailsChrome.panelWidth + panelBonus, PANEL_MIN), panelMax),
  );
  const dockedSplit = $derived(narrow || sideHidden ? null : { sidebarWidth, contentWidth, panelWidth: shownPanelWidth });
  /** The screen next to the sidebar. */
  let view = $state<Screen>("history");
  $effect(() => {
    const current = loader.refsCurrent && reads?.tracking.phase === "ready";
    const snapshot = history;
    untrack(() => favorites.history(snapshot, current, loader.rowsById));
  });
  $effect(() => confirm.showRelinkWarning(scope.isActive() && !overviewShown));
  const graphLabel = $derived(view === "stashes" ? (expanded ? "Show Stash List" : "Hide Stash List") : expanded ? "Show Graph" : "Hide Graph");
  // Without tabs the repository picker shares this row with the extra menu button.
  const compactHistoryToolbar = $derived(view === "history" && !showConflicts &&
    (windowWidth < 700 || (!tabStrip && (narrow || (!mac && contentWidth < 1000)))));
  const recoveryFiles = $derived(oplog.screen.tab === "deep" && oplog.screen.deep.category === "files");
  const logToolbar = $derived(view === "oplog" && !showConflicts);
  const compactSync = $derived(compactHistoryToolbar || logToolbar || (narrow && windowWidth < 700));
  const showBranchPicker = $derived(!logToolbar && ((view !== "file" && view !== "browse") || showConflicts));
  /** The branch whose stack Edit Stack shows; the checked-out one when null. */
  let stackBranch = $state<string | null>(null);

  function openStack(branch: string | null) {
    stackBranch = branch;
    view = "stack";
    resolving = false;
  }
  /** The branch the Pull Request screen shows. */
  let pullBranch = $state<string | null>(null);
  /** The pull request shown, when it is picked by its number: one of another account or a fork. */
  let pullNumber = $state<number | null>(null);
  /** `gitlab`: the screen shows the branch's merge request on GitLab. */
  let pullForge = $state<ForgeKind>("github");

  function openPull(branch: string, number: number | null = null, forge: ForgeKind = "github") {
    pullBranch = branch;
    pullNumber = number;
    pullForge = forge;
    view = "pull";
    resolving = false;
    if (repo) github.load(repo.path, true);
  }
  function openReviews() {
    view = "reviews";
    resolving = false;
    if (repo) github.load(repo.path, true);
  }
  // Discovery only reads the trusted repository and saved accounts. Network work starts after
  // a single project has been identified, or after the user picks one in the CI view.
  let windowHidden = $state(document.hidden);
  const ciAvailable = $derived(!!repo && !repo.untrusted && !repo.restricted.length && !!history?.remotes.length);
  const ciRemotes = $derived(JSON.stringify(history?.remotes));
  $effect(() => {
    const available = ciAvailable;
    void repo?.canonicalPath;
    void ciRemotes;
    void version;
    untrack(() => {
      if (available) void ci.discover();
      else ci.clear();
    });
  });
  $effect(() => {
    const context = { active: scope.isActive() && !overviewShown, hidden: windowHidden, ci: view === "ci" && !showConflicts };
    untrack(() => ci.context(context));
  });

  async function openCiRun(key: RunKey) {
    if (!scope.isActive() || !sameTarget(ci.target, key.target)) return;
    view = "ci";
    resolving = false;
    await ci.openRun(key);
  }

  const sameReviewProject = $derived(ci.target?.provider === "gitlab"
    ? github.mrProject?.host === ci.target.host && github.mrProject?.path === ci.target.path
    : !!ci.target && !!github.repo && `${github.repo.owner}/${github.repo.name}`.toLowerCase() === ci.target.path.toLowerCase());

  let ciFallback = $state<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  $effect(() => {
    void ci.target;
    void view;
    ciFallback = null;
  });

  function offerCiLink(reason: string, page: string) {
    const target = ci.target;
    if (!target) return;
    const lab = target.provider === "gitlab";
    const project = lab ? github.gitlab.find(p => p.host === target.host && p.path === target.path)?.webUrl
      : `https://github.com/${target.path}`;
    if (!project) return confirm.say(reason, "warn");
    const link = project + (lab ? "/-/" : "/") + page;
    const anchor = document.activeElement?.getBoundingClientRect();
    ciFallback = {
      x: anchor?.left || windowWidth / 2, y: anchor?.bottom || 120,
      entries: [{ kind: "note", label: reason }, {
        kind: "item", label: lab ? "Open on GitLab" : "Open on GitHub", run: () => {
          if (ci.target !== target || !scope.isActive()) return;
          (lab ? api.openGitLab(link) : api.openGitHub(link)).catch(error => confirm.fail(error));
        },
      }],
    };
  }

  function openCiReview(number: string) {
    const row = ci.detail?.summary ?? ci.selected;
    const n = Number(number);
    if (!row?.reviews.includes(number) || !Number.isSafeInteger(n) || n < 1 || !ci.target) return;
    const forge = ci.target.provider;
    if (!sameReviewProject) {
      offerCiLink("Reviews uses another project.", forge === "gitlab" ? `merge_requests/${n}` : `pull/${n}`);
      return;
    }
    openPull(github.byNumber(n, forge)?.head ?? row.refName, n, forge);
  }

  let ciNavigation = 0;
  async function openCiHistory(sha: string) {
    if (!/^[a-f0-9]{7,64}$/i.test(sha)) return;
    const request = ++ciNavigation;
    const run = ci.detail?.summary.key.id;
    const target = ci.target;
    const revision = navigation.revision;
    const id = fullSha(sha) ? sha.toLowerCase() : await api.resolveCommit(sha).catch(() => null);
    const current = () => alive && scope.isActive() && ci.target === target && view === "ci" && navigation.revision === revision &&
      request === ciNavigation && ci.detail?.summary.key.id === run;
    if (!current()) return;
    const found = id && (rowsById.has(id) || await ensureLoaded(id).catch(() => false));
    if (!current()) return;
    if (!id) return confirm.say("This short SHA couldn’t be resolved locally.", "warn");
    if (!found) return offerCiLink("This commit is missing from local history.", `commit/${id}`);
    view = "history";
    resolving = false;
    jump(id);
  }

  async function openCiSource(path: string, line: number, sha: string) {
    const request = ++ciNavigation;
    const run = ci.detail?.summary.key.id;
    const location = sourceLocation(path, line, sha);
    if (!location) return confirm.say("This path or revision can’t be opened.", "warn");
    const target = ci.target;
    const revision = navigation.revision;
    const dir = location.path.split("/").slice(0, -1).join("/");
    const files = await api.treeAt(sha, dir).catch(() => []);
    if (request !== ciNavigation || ci.detail?.summary.key.id !== run) return;
    if (!alive || !scope.isActive() || ci.target !== target || view !== "ci" || navigation.revision !== revision) return;
    if (!files.some(file => file.path === location.path && file.kind !== "folder")) {
      const encoded = location.path.split("/").map(encodeURIComponent).join("/");
      return offerCiLink("This file is unavailable locally.", `blob/${sha}/${encoded}#L${line}`);
    }
    browsing = location;
    view = "browse";
    resolving = false;
  }

  /** Someone else's pull request, opened from Reviews: the sidebar shows Reviews picked. */
  const reviewing = $derived(view === "pull" && pullNumber !== null && (!history?.head.branch || github.pullOf(history.head.branch, pullForge)?.number !== pullNumber));
  const shownPull = $derived(view === "pull" && pullBranch ? (pullNumber ? github.byNumber(pullNumber, pullForge) : github.pullOf(pullBranch, pullForge)) : null);

  // A diff's File History button opens the screen.
  $effect(() => {
    if (!nav.file) return;
    untrack(() => {
      // Coming from another screen starts without a find.
      if (view !== "file") nav.find = { ...nav.find, text: "" };
      view = "file";
      resolving = false;
    });
  });
  /** What Browse Files shows: the commit, the branch or tag it was opened from, the file picked. */
  let browsing = $state<BrowseLocation | null>(null);
  // Browse Files at This Commit, from a menu anywhere, opens the screen.
  $effect(() => {
    const ask = nav.browse;
    if (!ask) return;
    untrack(() => {
      browsing = { rev: ask.rev, label: ask.label, path: ask.path, snapshot: ask.snapshot, origin: ask.origin };
      view = "browse";
      resolving = false;
    });
  });
  // After Quick Open, typing goes straight into Find in file.
  $effect(() => {
    if (!nav.focusFind || view !== "file" || !findField) return;
    nav.focusFind = false;
    requestAnimationFrame(() => findField?.focus());
  });
  /** What Compare Series shows, and the screen the sidebar marks while it is open. */
  let seriesQuery = $state<SeriesQuery | null>(null);
  let seriesBack = $state<"history" | "oplog" | "pull" | "stack">("history");

  function openSeries(query: SeriesQuery) {
    if (view !== "series") seriesBack = view === "oplog" || view === "pull" || view === "stack" ? view : "history";
    seriesQuery = query;
    view = "series";
    resolving = false;
  }

  /** Compare Series for a step of the Operation Log that rewrote branches. */
  function seriesOfStep(entry: OpEntry) {
    const query = stepQuery(entry, `${entry.title} · ${relativeTime(entry.time)}`);
    if (query) openSeries(query);
  }

  /** Compare Series for the newest step, right after Edit Stack rewrote the stack. */
  async function seriesOfLastStep() {
    await oplog.load();
    const entry = oplog.entries.find((e) => e.rewrites?.length);
    if (entry) seriesOfStep(entry);
  }

  // --- Back and Forward ---

  const navigation = $state(newNavigationTrail());
  const trail = $derived(navigation.trail);
  let returnToHistory: HistoryPosition | null = null;
  // Reopening a project can mount this tab in the background before the first render.
  let moveRequest = 0;
  let wasActive = true;
  let refreshOnReturn = 0;
  $effect.pre(() => {
    if (scope.id === null) return;
    const active = scope.isActive();
    const graph = list;
    untrack(() => {
      const becameActive = active && !wasActive;
      if (!active && wasActive) {
        moveRequest++;
        returnToHistory = navigation.scroll;
        cancelAnimationFrame(refreshOnReturn);
      }
      wasActive = active;
      if (becameActive) {
        void favorites.reload();
        // Show the existing History before a quiet refresh starts reading Git.
        refreshOnReturn = requestAnimationFrame(() => {
          refreshOnReturn = requestAnimationFrame(() => {
            if (alive && scope.isActive()) loader.cameBack();
          });
        });
      }
      if (!active || !graph || !returnToHistory) return;
      const position = returnToHistory;
      const revision = navigation.revision;
      const ticket = session.tickets.take();
      returnToHistory = null;
      void (async () => {
        await tick();
        const found = rowsById.has(position.id) || position.id !== WORKTREE_ID && await ensureLoaded(position.id);
        if (alive && scope.isActive() && list === graph && navigation.revision === revision && session.tickets.current(ticket)) {
          graph.restorePosition(found ? position : null, selected);
        }
      })();
    });
  });
  /** The list of places behind or ahead, from a right-click on Back or Forward. */
  let placesMenu = $state<{ x: number; y: number; entries: MenuEntry[] } | null>(null);

  /** How File History is now, once it has brought back what `nav.file` asked for. */
  const fileLive = $derived(nav.file && nav.fileHere?.path === nav.file.path && nav.fileHere.seq === nav.file.seq ? nav.fileHere : null);

  /** Where you are now, as Back would bring you back to it. */
  const here = $derived.by((): Place | null => {
    if (!repo || !history) return null;
    switch (view) {
      case "history":
        return { view, commit: selected === WORKTREE_ID && commitOnClean && !rowsById.has(WORKTREE_ID) ? lastCommit ?? history.head.commit : selected, scroll: null, file: historyFile?.id === selected ? historyFile.selection : null };
      case "file": {
        if (!nav.file) return null;
        // While File History is still bringing a place back (a followed line loads its history
        // first), the place is the one asked for, not how the file was before.
        const { path, commit, at, line } = fileLive ?? { ...nav.file, at: nav.file.at ?? null, line: nav.file.line ?? null };
        return { view, path, base: nav.file.base, commit, mode: nav.fileMode, at, line };
      }
      case "favorites":
        return { view, position: favoritePosition };
      case "stashes":
        return { view, stash: stashSel };
      case "oplog":
      case "local":
        return { view };
      case "compare":
        return { view, ...comparing };
      case "series":
        return seriesQuery ? { view, query: seriesQuery } : null;
      case "pull":
        return pullBranch ? { view, branch: pullBranch, number: pullNumber, forge: pullForge } : null;
      case "ci":
        return { view, label: ci.label, position: ci.position() };
      case "reviews":
        return { view };
      case "stack":
        return { view, branch: stackBranch };
      case "browse":
        return browsing ? { view, ...browsing } : null;
    }
  });

  $effect(() => {
    const place = here;
    if (!place) return;
    untrack(() => recordPlace(navigation, place));
  });

  /** Select a commit by a leap: History keeps the commit you leave as a place to come back to. */
  function jump(id: string) {
    if (id !== selected && view === "history" && !showConflicts) navigation.jumping = list?.position() ?? navigation.scroll;
    select(id);
  }

  /** What a place is called, and the grey line under it in the list of places (backStack.ts). */
  const placeName = (p: Place) => nameOfPlace(p, (branch, forge) => github.pullOf(branch, forge));
  const placeDetail = (p: Place) => detailOfPlace(p, (id) => rowsById.get(id), history?.head.branch ?? null);

  const placeIcons: Record<Place["view"], LucideName> = {
    history: menuIcons.history,
    favorites: "star",
    file: menuIcons.history,
    stashes: menuIcons.stash,
    oplog: "scroll-text",
    local: menuIcons.localHistory,
    compare: menuIcons.compare,
    series: menuIcons.compare,
    pull: menuIcons.pullRequest,
    stack: menuIcons.rebase,
    ci: "square-play",
    reviews: "message-square-text",
    browse: menuIcons.folder,
  };

  const stepBack = $derived(canBack(trail) ? placeName(trail.places[trail.at - 1]) : null);
  const stepForward = $derived(canForward(trail) ? placeName(trail.places[trail.at + 1]) : null);
  /** The places that led here, for the header. History is home: it shows its own status instead. */
  const trailPath = $derived(view === "history" ? [] : crumbs(trail, placeName, 2));

  /** Go to a place on the trail, as it was left. */
  function goTo(index: number) {
    if (view === "favorites") moveRequest++;
    const ticket = session.tickets.take();
    const from = here && placeKey(here);
    const fromView = view;
    const fromResolving = resolving;
    moveToPlace(navigation, index, {
      load: (id) => rowsById.has(id) || ensureLoaded(id),
      current: () => session.tickets.current(ticket) && view === fromView && resolving === fromResolving && !!here && placeKey(here) === from,
      missing: (id) => confirm.say(notInHistory(id), "warn"),
      show: showPlace,
    });
  }

  function showPlace(p: Place, current: () => boolean) {
    resolving = false;
    switch (p.view) {
      case "history": {
        view = "history";
        graphPick = null;
        commitOnClean = false;
        submoduleSel = null;
        oplog.compare = null;
        oplog.lost = null;
        if (p.commit) unhide(p.commit);
        selected = p.commit;
        historyRestore = p.commit ? { id: p.commit, selection: p.file ?? null } : null;
        requestAnimationFrame(() => {
          if (current() && view === "history" && selected === p.commit) {
            if (scope.isActive()) list?.restorePosition(p.scroll, p.commit);
            else returnToHistory = p.scroll;
          }
        });
        break;
      }
      case "file":
        nav.fileMode = p.mode;
        nav.file = { path: p.path, base: p.base, commit: p.commit, at: p.at, line: p.line, seq: nav.nextFile() };
        break;
      case "favorites":
        favoritePosition = p.position;
        view = "favorites";
        break;
      case "stashes":
        goToStash(p.stash);
        view = "stashes";
        break;
      case "oplog":
        view = "oplog";
        break;
      case "local":
        view = "local";
        break;
      case "compare":
        pendingComparison = null;
        comparing = { base: p.base, target: p.target, mode: p.mode, custom: p.custom };
        view = "compare";
        break;
      case "series":
        seriesQuery = p.query;
        view = "series";
        break;
      case "pull":
        openPull(p.branch, p.number ?? null, p.forge ?? "github");
        break;
      case "ci":
        ci.restore(p.position);
        view = "ci";
        break;
      case "reviews":
        openReviews();
        break;
      case "stack":
        openStack(p.branch);
        break;
      case "browse":
        browsing = { rev: p.rev, label: p.label, path: p.path, line: p.line, snapshot: p.snapshot, origin: p.origin };
        view = "browse";
        break;
    }
  }

  async function showFavorite(id: string, oid: string, destination?: Destination) {
    const entry = favorites.entry(id);
    if (!entry || !history || !favorites.validOid(oid) || !favorites.refsReady || view !== "favorites") return;
    const request = ++moveRequest;
    const ticket = session.tickets.take();
    const version = favorites.git.selectionVersion;
    const head = history.head.commit;
    const boundary = history.shallowStamp;
    const origin = favorites.session;
    const result = await showFavoriteCommit(oid, {
      load: ensureLoaded,
      current: () => {
        const saved = favorites.entry(id);
        return alive && scope.isActive() && session.tickets.current(ticket) && request === moveRequest &&
          view === "favorites" && !showConflicts && !overviewShown &&
          favorites.session === origin && favorites.status === "ready" && favoritePosition.id === id &&
          !!saved && keyOf(saved.key) === keyOf(entry.key) && history?.head.commit === head &&
          history.shallowStamp === boundary && version === favorites.git.selectionVersion;
      },
      present: target => {
        const row = rowsById.get(target);
        return loader.refsCurrent && favorites.refsReady && favoritesView?.target(id, destination, target) === target &&
          !!row && !row.worktree && row.id !== WORKTREE_ID;
      },
      pick: target => {
        setChangesExpanded(false);
        pick(target);
      },
    });
    if (result === "failed") {
      favorites.git.retry();
      confirm.say("Couldn’t show this commit in History. Try again.", "warn");
    }
  }

  const goBack = () => goTo(trail.at - 1);
  const goForward = () => goTo(trail.at + 1);

  /** Right-click on Back or Forward: the places that way, nearest first, as in Safari. */
  function showPlaces(event: MouseEvent, ahead: boolean) {
    event.preventDefault();
    const indexes = ahead ? trail.places.map((_, i) => i).slice(trail.at + 1) : trail.places.map((_, i) => i).slice(0, trail.at).reverse();
    if (!indexes.length) return;
    const entries: MenuEntry[] = indexes.slice(0, 15).map((i) => {
      const p = trail.places[i];
      return { kind: "item", label: placeName(p), detail: placeDetail(p), icon: placeIcons[p.view], run: () => goTo(i) };
    });
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    placesMenu = { x: box.left, y: box.bottom + 4, entries };
  }

  /** Another repository starts a trail of its own, and what its screens kept is let go. */
  function forgetPlaces() {
    buildingComparison = false;
    lastComparison = null;
    pendingComparison = null;
    resetNavigationTrail(navigation);
    openFiles.clear();
    graphPick = null;
    placesMenu = null;
    kept.clear();
  }

  /** What Compare shows: `target` against `base`. */
  let comparing = $state.raw<CompareLocation>({ base: "", target: "", mode: "tips" });
  let lastComparison = $state.raw<ComparisonQuery | null>(null);
  let pendingComparison: ComparisonQuery | null = null;
  let compareRequest = $state(0);

  function submitComparison(query: ComparisonQuery) {
    closeBuilder();
    const next = locationOf(query);
    openCompare(next.base, next.target, next.mode, query);
    pendingComparison = query;
    compareRequest++;
  }

  function changeComparison(next: CompareLocation, selected?: { id: string; text: string }) {
    const previous = comparing.custom;
    if (!previous) {
      comparing = next;
      return;
    }
    const revision = (value: string): Revision => {
      if (value.startsWith("refs/")) return { kind: "reference", ref: value };
      return { kind: "commit", id: value, summary: selected?.id === value ? selected.text : rowsById.get(value)?.summary ?? commitSubject(previous, value) ?? "" };
    };
    pendingComparison = { base: revision(next.base), mode: next.mode,
      target: typeof next.target === "string" ? revision(next.target) : next.target };
    comparing = locationOf(pendingComparison);
    compareRequest++;
  }

  // Only an explicit successful launch updates history. Back and refresh keep its order.
  function comparisonReady(mode: CompareMode) {
    if (!pendingComparison) return;
    lastComparison = { ...pendingComparison, mode };
    pendingComparison = null;
    void recents.remember(lastComparison);
  }

  let compareLayout = $state<"both" | "diff" | "list">("both");
  function toggleComparePane(pane: "details" | "expand") {
    const hide = pane === "details" ? "list" : "diff";
    compareLayout = compareLayout === "both" ? hide : "both";
  }

  function openCompare(base: string, target: CompareLocation["target"], mode: CompareMode = "tips", custom?: ComparisonQuery) {
    pendingComparison = null;
    submoduleSel = null;
    oplog.compare = null;
    oplog.lost = null;
    compareLayout = "both";
    comparing = { base, target, mode, custom };
    view = "compare";
    resolving = false;
  }

  function escapeCompare() {
    if (compareScreen?.escape()) return;
    // Swap and ref changes add places to Back. Keep the graph pick separate from the open diff.
    returnToHistory = navigation.scroll;
    historyRestore = historyFile?.id === selected ? historyFile : null;
    view = "history";
    void tick().then(() => {
      if (scope.isActive() && view === "history" && windowCommandsFree()) list?.focus();
    });
  }

  /** The stash picked on the Stashes screen. */
  let stashSel = $state<string | null>(null);
  let stashJump = $state(0);
  let stashJumpIndex = $state<number>();
  function goToStash(id: string | null, index?: number) {
    stashJumpIndex = index;
    stashSel = id;
    stashJump++;
    showDetails();
  }
  async function openStash(id: string, compare = false, index?: number) {
    if (!history?.stashes.some((stash) => stash.id === id && (index === undefined || index === stash.index))) return;
    resolving = false;
    view = "stashes";
    goToStash(id, index);
    if (compare) {
      await tick();
      if (scope.isActive() && view === "stashes" && stashSel === id) stashesView?.compareStash(id);
    }
  }

  /** Fix a Mistake's list, open, with what it planned from. */
  let fixing = $state<FixContext | null>(null);
  /** Split Commit's sheet, open on a commit, with the file it was opened on picked. */
  let splitting = $state<{ row: HistoryRow; path: string | null } | null>(null);

  /** Split Commit on a commit of the checked-out branch's own: the picks, then the dry run's sheet. */
  function openSplit(row: HistoryRow, path: string | null = null) {
    if (!branchCtx || confirm.request || !headStack.has(row.id) || row.parents.length !== 1) return;
    splitting = { row, path };
  }

  const branchCount = $derived(history ? history.refs.filter((r) => r.kind === "local").length : 0);

  /** What the window's title tells about the screen shown. */
  function titleOf(repo: RepoSummary, history: History): Title {
    const line = fileLive ? fileLive.line : (nav.file?.line ?? null);
    return windowTitle({
      screen: view,
      repo: repo.name,
      steps: trailPath.length > 0,
      conflicts: showConflicts && operation ? { kind: operation.kind, noun: describe(operation).noun, conflicted: operation.conflicted } : null,
      file: nav.file ? { path: nav.file.path, line } : null,
      ci: { label: ci.label, project: ci.target?.path ?? null },
      github: { place: github.repo ? `${github.repo.owner}/${github.repo.name}` : (github.mrProject?.path ?? null), open: github.listOf(github.forge).filter((p) => p.state === "open").length },
      pull: pullBranch ? { branch: pullBranch, pr: shownPull?.number ?? null, byNumber: !!pullNumber, gitlab: pullForge === "gitlab" } : null,
      series: seriesQuery,
      compare: comparing,
      browse: browsing ? { ...browsing, summary: rowsById.get(browsing.rev)?.summary ?? null } : null,
      head: history.head.branch,
      running: activity.running ? { title: activity.running.title, percent: activity.percent } : null,
      failed: activity.problem?.failure ? failureShort(activity.problem.failure) : null,
      branches: branchCount,
      bisect: history.bisect,
      detached: !history.head.branch && !operation?.branch,
    });
  }
  const rowsById = $derived(loader.rowsById);
  $effect(() => {
    if (!history) return;
    for (const id of openFiles) {
      // A commit can return when an older page loads. The worktree only has one possible row.
      if (!rowsById.has(id) && (id === WORKTREE_ID || !history.truncated)) openFiles.delete(id);
    }
  });
  /** What the graph shows: the whole history, or Current Branch Only once its rows are in. */
  const graphHistory = $derived(history && focusOnly ? focusedView(history) : history);
  /** The commits Current Branch Only shows; null while it is off. */
  const focusIds = $derived(focusOnly && history?.focus ? new Set(history.focus.rows.map((i) => history!.rows[i].id)) : null);
  const selectedRow = $derived(selected ? (rowsById.get(selected) ?? null) : null);
  /** The path of the submodule picked in the sidebar, shown in place of the commit's details. */
  let submoduleSel = $state<string | null>(null);
  const pickedSubmodule = $derived(submoduleSel ? (history?.submodules.find((s) => s.path === submoduleSel) ?? null) : null);
  /** The details panel shows the working copy. */
  const onChanges = $derived(view === "history" && !showConflicts && (!!selectedRow?.worktree || selected === WORKTREE_ID && commitOnClean) && !pickedSubmodule && !oplog.compare && !oplog.lost);
  $effect.pre(() => {
    void view;
    void overviewShown;
    void showConflicts;
    void onChanges;
    void scope.isActive();
    untrack(() => favoriteActions.leave());
  });
  /** Only panels without their own toolbar need a separate bar. */
  const panelLabel = $derived(
    pickedSubmodule
      ? "Submodule"
      : oplog.compare
        ? "Compared with a step"
        : oplog.lost
          ? "Lost commit"
          : selectedRow || onChanges
            ? null
            : "Details",
  );

  const headRow = $derived(history?.head.commit ? (rowsById.get(history.head.commit) ?? null) : null);
  /** The commit picked last, which History in the sidebar goes back to from Changes. */
  let lastCommit: string | null = null;
  $effect(() => {
    if (selectedRow && !selectedRow.worktree) lastCommit = selectedRow.id;
  });
  // The line the next commit goes on: the uncommitted row's, or HEAD's.
  const headColor = $derived(history?.rows.find((r) => r.worktree)?.graph.color ?? headRow?.graph.color ?? 0);
  // Children of every commit, newest first (rows are already newest first).
  const childrenOf = $derived.by(() => {
    const map = new Map<string, string[]>();
    for (const r of history?.rows ?? []) {
      if (r.worktree) continue;
      for (const parent of r.parents) {
        const list = map.get(parent);
        if (list) list.push(r.id);
        else map.set(parent, [r.id]);
      }
    }
    return map;
  });

  // Searching the history: the search runs again when the query, its filters or the commits change.
  const searching = $derived(!!history && view === "history" && !showConflicts && search.active);
  const changesPhase = $derived(loader.changesPhase);
  const checkouts = new SvelteSet<{ repo: RepoSummary }>();
  // Keep the clean status in the layout while refreshing so a wrapped header doesn't move the graph.
  const cleanWorktree = $derived(view === "history" && changesPhase !== "failed" && !!history && confirmedClean(history, reads));
  const showCleanWorktree = $derived(changesPhase === "ready" || loader.keepingWorktreeStatus ||
    [...checkouts].some((checkout) => checkout.repo === repo));
  const showStatusLine = $derived(view === "history" && !showConflicts && !searching && !operation && !history?.bisect && !!history?.head.branch);
  const hitMap = $derived(new Map(search.result?.hits.map((h) => [h.id, h.files]) ?? []));
  /** Matching commits further down than the loaded history, newest first. */
  const olderMatches = $derived(
    searching && search.result && history?.truncated ? search.result.hits.filter((h) => !rowsById.has(h.id) && !loader.unreachable.has(h.id)).map((h) => h.id) : [],
  );
  /** Matching commits: the loaded ones in graph order, then the older ones. */
  const matches = $derived(
    searching && search.result ? [...(history?.rows.filter((r) => hitMap.has(r.id)).map((r) => r.id) ?? []), ...olderMatches] : [],
  );
  const found = $derived<Found | null>(
    searching && search.result ? { hits: hitMap, mode: search.parsed.mode, text: search.parsed.text, only: search.only } : null,
  );
  const showInlineFiles = $derived(view === "history");
  const outsideMatch = $derived(found?.only && selectedRow && !found.hits.has(selectedRow.id) ? selectedRow : null);
  const outsideMatchId = $derived(outsideMatch?.id);
  $effect(() => {
    if (outsideMatchId) openFiles.add(outsideMatchId);
  });
  const activeCommit = $derived(selectedRow && !selectedRow.worktree && !pickedSubmodule && !oplog.compare && !oplog.lost ? selectedRow : null);
  const commitPanels = $derived.by(() => {
    const panels = [...openFiles].flatMap((id) => {
      const row = rowsById.get(id);
      return row && !row.worktree ? [row] : [];
    });
    if (activeCommit && !openFiles.has(activeCommit.id)) panels.push(activeCommit);
    return panels;
  });

  /** A search is on and the commit in the details panel is not one it found: it stays from
   *  before, which the panel says, so it isn't taken for a match. */
  const offSearch = $derived(
    searching && !!search.result && !outsideMatch && !search.busy && !search.error && !!selectedRow && !selectedRow.worktree && !hitMap.has(selectedRow.id) &&
      !pickedSubmodule && !oplog.compare && !oplog.lost,
  );
  // Cheap to compare, so a reload that changed nothing doesn't search again.
  const historyKey = $derived(history ? `${history.rows.length}:${history.rows[0]?.id}:${history.head.commit}:${history.refs.map((r) => r.target).join()}` : "");
  const searchKey = $derived(search.key);
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    historyKey;
    searchKey;
    clearTimeout(searchTimer);
    if (!search.active) {
      untrack(() => search.run([]));
      return;
    }
    searchTimer = setTimeout(() => search.run(untrack(() => history?.rows ?? []), untrack(() => !!history?.truncated)), 220);
    return () => clearTimeout(searchTimer);
  });
  // A new search selects its first match; a reload with the same search keeps the selection.
  let selectedFor = "";
  $effect(() => {
    const first = matches[0];
    const key = search.resultKey;
    const only = search.only;
    if (!first) return;
    untrack(() => {
      const stale = !!selected && !matches.includes(selected);
      if (key === selectedFor && !(only && stale)) return;
      selectedFor = key;
      if (stale || !selected) select(first);
      else requestAnimationFrame(() => selected && list?.reveal(selected));
    });
  });

  const shownPath = (path: string) => tilde(path, start.info?.home ?? "");
  const goneShown = $derived(session.gone && goneScreen(session.gone, { message: messageOf(savedMessage(session.gone.path)), conflicts: session.gone.conflictDraft }, shownPath, mac));

  const targetOf = $derived(new Map(history?.refs.map((r) => [r.kind === "tag" ? `tag:${r.name}` : r.name, r.target]) ?? []));
  /** Lane color of a branch's latest commit; a name that doesn't exist yet gets HEAD's. */
  function colorOf(name: string): number {
    const target = targetOf.get(name);
    const row = target ? rowsById.get(target) : undefined;
    return row ? row.graph.color : headColor;
  }

  // Branch names and SHAs in the terminal blocks open their commit and light it up in History.
  $effect(() => {
    const h = history;
    lens.know(h && { refs: h.refs, rows: h.rows, row: (id) => rowsById.get(id), colorOf });
  });
  $effect(() => {
    const id = lens.pointed;
    if (id && view === "history") untrack(() => list?.reveal(id));
  });

  const branchCtx = $derived<BranchContext | null>(
    history && { history, colorOf, uncommitted: history.rows.find((r) => r.worktree)?.worktree?.files ?? 0 },
  );

  /** Confirm and run a change to the repository, then reload. After a checkout the new HEAD's
   *  latest commit is selected, as in the design. */
  /** Confirm and run an action, then reload. True when it ran and succeeded. */
  async function run(pending: Request | Promise<Request>): Promise<boolean> {
    const comparisonBefore = oplog.compare;
    let request: Request;
    try {
      request = await pending;
    } catch (err) {
      session.error = String(err);
      return false;
    }
    const before = history?.head;
    const opBefore = history?.operation ?? null;
    if (!alive) return false;
    const kind = request.action?.kind;
    const checkout = repo && (kind === "switch" || kind === "track" || kind === "detach") ? { repo } : null;
    if (checkout) checkouts.add(checkout);
    let ok: boolean;
    try {
      ok = await confirm.run(request);
      if (!alive) return ok;
      // The confirmed status stays until checkout's refresh, even if it is waiting for a page.
      await (checkout ? loader.refreshForSync() : refresh());
    } finally {
      if (checkout) checkouts.delete(checkout);
    }
    if (!alive) return ok;
    if (ok && request.action?.kind === "fetchTags") checkRemoteTags();
    // A stash made or put back is the newest, and the Stashes screen shows it.
    if (ok && (request.action?.kind === "stashPush" || request.action?.kind === "stashHunk" || request.action?.kind === "stashStore")) stashSel = history?.stashes[0]?.id ?? null;
    const after = history?.head;
    const newComparison = kind === "restore" && oplog.compare && oplog.compare !== comparisonBefore;
    if (!newComparison && after?.commit && (after.branch !== before?.branch || after.commit !== before?.commit)) {
      (after.branch !== before?.branch ? jump : select)(after.commit);
    }
    openConflicts(opBefore);
    return ok;
  }
  confirm.runner = (request) => void run(request);
  confirm.onRan = (ran) => activity.ran(ran);

  // A setting changed here that settings.json didn't take is back to how it was, and settings.json
  // that can't be read leaves every setting at its default (said once). The Welcome window has no
  // toasts: it shows the note itself, and the toast follows once a repository is open.
  let settingsNote = $state<{ text: string; tone: "warn" | "error" } | null>(null);
  let toldUnreadable = false;
  $effect(() => {
    const failure = prefs.failure;
    if (!failure || !scope.isActive() || (failure.key === "oxbow.operationLog.layout" && view === "oplog")) return;
    settingsNote = { text: `Couldn’t save the setting, so it is back to how it was. ${failure.error}`, tone: "error" };
    prefs.failure = null;
  });
  $effect(() => {
    if (!prefs.unreadable || toldUnreadable) return;
    toldUnreadable = true;
    settingsNote = { text: `Oxbow is using the default settings. ${prefs.unreadable} Fix it in Settings › Edit in settings.json.`, tone: "warn" };
  });
  $effect(() => {
    if (!settingsNote || !repo || !history) return;
    confirm.say(settingsNote.text, settingsNote.tone);
    settingsNote = null;
  });

  /** ⌘Z: back to before the newest step of the Operation Log. */
  async function undoLatest() {
    if (logToolbar && operationScreen) return operationScreen.undoLatest(false);
    oplog.open = false;
    const latest = await oplog.newest();
    if (latest instanceof Error) confirm.say(`${latest.message} Nothing was undone.`, "error");
    else if (latest && cannotRestore(latest, false)) confirm.say(cannotRestore(latest, false)!, "warn");
    else if (latest) run(undoRequest(latest));
    else confirm.say("Nothing to undo yet.");
  }

  /** ⇧⌘Z: redo, when the newest step of the Operation Log is an undo. */
  async function redoLatest() {
    if (logToolbar && operationScreen) return operationScreen.undoLatest(true);
    oplog.open = false;
    const latest = await oplog.newest();
    if (latest instanceof Error) confirm.say(`${latest.message} Nothing was redone.`, "error");
    else if (latest && isRedo(latest) && cannotRestore(latest, false)) confirm.say(cannotRestore(latest, false)!, "warn");
    else if (latest && isRedo(latest)) run(undoRequest(latest));
    else confirm.say("Nothing to redo: the newest step isn’t an undo.");
  }

  /** The Command Palette, the list of recent repositories (⌃R), or Go to Branch… (⌘T) with
   *  the type it shows first, over the window. */
  let picker = $state<{ kind: "commands"; initial: string } | { kind: "recent"; repos: RecentRepo[]; pick?: (path: string) => void } | { kind: "objects"; first: ObjectKind; query: string } | null>(null);
  /** What Quick Open starts with when the palette's ">" was taken away. */
  let quickInitial = $state("");
  let sidebar = $state<Sidebar>();
  let branchPicker = $state<BranchPicker>();
  let toolbarEl = $state<HTMLElement>();
  let toolbarLeadEl = $state<HTMLDivElement>();
  let toolbarCenterEl = $state<HTMLDivElement>();
  let toolbarTrailEl = $state<HTMLDivElement>();
  let editorButton = $state<HTMLButtonElement>();
  let fetchButton = $state<HTMLButtonElement>();
  let searchBalance = $state(0);

  $effect(() => {
    const lead = toolbarLeadEl;
    const trail = toolbarTrailEl;
    if (view !== "history" || showConflicts || !lead || !trail) return;
    const editor = editorButton;
    const fetch = fetchButton;
    // The compact layout can change the gap without changing the controls.
    void compactHistoryToolbar;
    const measure = () => {
      const left = editor?.getBoundingClientRect();
      const right = fetch?.getBoundingClientRect();
      // Only the distance from each group's start to its anchor affects the balance.
      const leftInset = left ? left.left + left.width / 2 - lead.getBoundingClientRect().left : 0;
      const rightInset = right ? right.left + right.width / 2 - trail.getBoundingClientRect().left : 0;
      searchBalance = leftInset + rightInset;
    };
    let balanceFrame = 0;
    const schedule = () => {
      balanceFrame ||= requestAnimationFrame(() => { balanceFrame = 0; measure(); });
    };
    const resized = new ResizeObserver(schedule);
    const observeControls = () => {
      resized.disconnect();
      for (const element of [lead, ...lead.children, trail, ...trail.children]) resized.observe(element);
      schedule();
    };
    const changed = new MutationObserver(observeControls);
    changed.observe(lead, { childList: true });
    changed.observe(trail, { childList: true });
    observeControls();
    return () => {
      cancelAnimationFrame(balanceFrame);
      changed.disconnect();
      resized.disconnect();
    };
  });

  /** Your own keys come with Settings › Keyboard Shortcuts, through prefs. */
  const keymap = new Keymap();
  let themePicker: ThemePicker;
  /** The toast saying a chord waits for its second key. */
  let chordNote: string | null = null;
  // The app menu's Settings… answers to the key Open Settings has now.
  $effect(() => {
    api.setSettingsKey(accelerator(combo("settings"))).catch(() => {});
  });

  /** What the menu bar shows of this window last, so only changes go to it. */
  let menuShown = "";
  let menuRevision = 0;
  const menuAvailability = $derived.by((): Available => new Map(paletteCommands().map((c) => [c.id, c.title])));
  /** Track file lists as they mount. The native menu reads the final tab order after tick. */
  function menuForScreen() {
    const available = new Map(menuAvailability);
    available.set("palette", undefined);
    if (available.has("find")) {
      available.set("find", menuFindTitle);
      if (canStepFind) for (const id of ["findNext", "findPrevious"]) available.set(id, undefined);
    }
    const inline = selected !== null && openFiles.has(selected);
    const keys = prefs.get("oxbow.keyboard.shortcuts");
    // Reading the set's iterator tracks lists that mount after their asynchronous file load.
    if (view === "stashes") stashesView?.navigationFiles();
    const hasFileSteppers = !scope.fileSteppers.values().next().done;
    return () => {
      if (available.has("find")) {
        const files = navigationFiles(inline);
        if (files && stepperOf(files)) {
          if (hasFileSteppers && scope.fileSteppers.has(files)) {
            available.set("nextTab", "Next File");
            available.set("previousTab", "Previous File");
          }
        } else if (detailTabs().length > 1) {
          available.set("nextTab", undefined);
          available.set("previousTab", undefined);
        }
      }
      return menuBar(available, (id) => commandOf(id).title, (id) => bindingsOf(id, keys));
    };
  }

  /** The menu bar shows the commands of the window in front (appMenu.ts). */
  function showMenu() {
    if (!mac) return;
    const revision = ++menuRevision;
    if (!scope.isActive()) {
      menuShown = "";
      return;
    }
    const build = menuForScreen();
    void tick().then(() => {
      if (revision !== menuRevision || !scope.isActive() || !document.hasFocus()) return;
      const menus = build();
      const text = JSON.stringify(menus);
      if (text === menuShown) return;
      menuShown = text;
      api.setMenu(menus).catch(() => {});
    });
  }
  $effect(showMenu);

  /** A command picked in the menu bar runs as its key would in the field that has the focus. */
  export function fromMenu(id: ShortcutId) {
    if (!scope.isActive()) return;
    const event = { target: document.activeElement, altKey: false } as unknown as KeyboardEvent;
    if (keymap.menuChord("colorTheme", menuKey(bindingsOf(id)))) {
      if (chordNote && confirm.toast?.text === chordNote) confirm.dismiss();
      chordNote = null;
      id = "colorTheme";
    }
    shortcutKey(id, event);
  }

  function windowShortcut(event: KeyboardEvent): boolean {
    const hit = keymap.match(event);
    // The chord's note goes once its second key came.
    if (hit && chordNote && confirm.toast?.text === chordNote) confirm.dismiss();
    if (hit) chordNote = null;
    if (hit && "chord" in hit) {
      // As VS Code says it in its status bar.
      event.preventDefault();
      chordNote = `(${keys(hit.chord)}) was pressed. Waiting for the second key of the chord…`;
      confirm.say(chordNote);
    } else if (hit && "missed" in hit) {
      event.preventDefault();
      confirm.say(`The key combination (${keys(hit.missed).replace(" ", ", ")}) is not a command.`);
    } else if (hit && "id" in hit && shortcutKey(hit.id, event)) {
      event.preventDefault();
    } else return false;
    return true;
  }

  function openThemePicker() {
    if (themePicker.visible()) return void themePicker.open();
    closePickers();
    // Let the previous picker's modal restore its opener before capturing it again.
    void tick().then(() => requestAnimationFrame(() => {
      if (scope.isActive() && windowCommandsFree()) void themePicker?.open();
    }));
  }

  /** A repository's name to head the History: "oxbow" as "Oxbow". A name with capitals of its
   *  own, such as "iOS-app", keeps them. */

  function openPalette() {
    nav.quickOpen = false;
    picker = picker?.kind === "commands" ? null : { kind: "commands", initial: "" };
  }

  function closePickers() {
    picker = null;
    nav.quickOpen = false;
  }

  /** Go to Branch… and the like: the picker of branches, tags, stashes, worktrees and
   *  submodules, at `first`; its key again closes it. */
  function openObjects(first: ObjectKind, query = "") {
    nav.quickOpen = false;
    picker = picker?.kind === "objects" ? null : { kind: "objects", first, query };
  }

  /** Branches, tags and the like named like History's search, offered beside its matches. */
  const searchObjectsEnabled = $derived.by(() => {
    if (!searching) return false;
    const { mode, text } = search.parsed;
    return mode !== "code" && mode !== "sha" && text.trim().length >= 2;
  });
  const searchObjects = $derived(searchObjectsEnabled && history ? objectsOf(history, { rows: rowsById }) : null);
  const named = $derived(searchObjects ? namedLike(searchObjects, search.parsed.text) : null);
  $effect(() => {
    // Keep observing when History unmounts the search bar so both cached values are cleared.
    named;
  });

  /** What was picked in Go to Branch…: shown in History, its window opened, or checked out. */
  async function actOn(item: ObjectItem, action: ObjectAction) {
    if (!history || !branchCtx) return;
    const ctx = branchCtx;
    const fail = (err: unknown) => confirm.fail(err);
    switch (action.id) {
      case "show":
        if (item.kind === "stashes" && view === "stashes") goToStash(item.commit);
        else if (item.commit) {
          pick(item.commit, notInHistory(item.commit, item.worktree));
        }
        return;
      case "stashes":
        view = "stashes";
        resolving = false;
        goToStash(item.commit);
        return;
      case "details":
        showSubmodule(item.submodule!.path);
        return;
      case "open": {
        const path = item.worktree?.path ?? item.submodule?.path ?? history.worktrees.find((t) => !t.current && t.branch === item.name)?.path;
        if (path) api.openWindow(path).catch(fail);
        return;
      }
      case "checkout": {
        const ref = item.ref!;
        if (ref.kind === "local") return run(switchRequest(ctx, ref.name));
        if (ref.kind === "remote") return run(trackRequest(ctx, ref, rowsById.get(ref.target)?.authorName ?? ""));
        // A tag: its commit may be further down than History has loaded.
        if (!(await ensureLoaded(ref.target))) return confirm.say(notInHistory(ref.target), "warn");
        const row = rowsById.get(ref.target);
        if (row) run(detachRequest(ctx, row, ref.name));
        return;
      }
    }
  }

  async function openRecent(pick?: (path: string) => void) {
    nav.quickOpen = false;
    const repos = await api.recentRepos().catch(() => []);
    picker = { kind: "recent", repos: repos.filter((r) => !r.missing && (pick || r.path !== repo?.path)), pick };
  }

  // Keep the panel available for the dialog without selecting or expanding the working copy.
  let creatingChangelist = $state(false);
  async function createChangelist() {
    if (creatingChangelist) return;
    creatingChangelist = true;
    try {
      await tick();
      await changesPanel?.openNewChangelist();
    } finally {
      creatingChangelist = false;
    }
  }

  function newChangelist() {
    view = "history";
    resolving = false;
    showChanges();
    void createChangelist();
  }

  async function commitChangelist() {
    view = "history";
    resolving = false;
    showChanges();
    await tick();
    await changesPanel?.openCommitChangelist();
  }

  /** Changes, with the cursor in the commit's summary, as VS Code's Source Control view has it. */
  async function commitChanges() {
    view = "history";
    resolving = false;
    commitOnClean = !rowsById.has(WORKTREE_ID);
    if (selected === WORKTREE_ID && !commitOnClean) {
      showDetails();
      select(WORKTREE_ID);
    } else if (graphSelection === WORKTREE_ID && !commitOnClean) {
      showDetails();
      pick(WORKTREE_ID, undefined, false);
    } else {
      showChanges();
    }
    await tick();
    changesPanel?.openCommit();
  }

  function navigationFiles(inline = selected !== null && openFiles.has(selected)) {
    if (showConflicts) return null;
    if (view === "stashes") return stashesView?.navigationFiles() ?? null;
    return view === "compare" || view === "series"
      ? repoWindow?.querySelector("[data-comparison-files]:not([inert] *)")
      : content?.querySelector("aside.panel [data-comparison-files]") ?? (inline ? content?.querySelector(".history .inline-files[data-displayed] [data-steps]") : null)
        ?? content?.querySelector("aside.panel [data-steps]");
  }

  function detailTabs() {
    return showConflicts ? [] : Array.from(content?.querySelectorAll<HTMLElement>('aside.panel [role="tablist"] [role="tab"]') ?? []);
  }

  /** The next or the previous file or detail tab, as ⌥⌘→ steps through VS Code's editors. */
  function stepTab(by: 1 | -1): boolean {
    const steps = stepperOf(navigationFiles());
    if (steps) return steps(by, true);
    const tabs = detailTabs();
    if (!tabs.length) return false;
    const focused = document.activeElement && tabs.includes(document.activeElement as HTMLElement);
    // File tabs go by their whole list: of thousands of files only some tabs are drawn.
    const list = tabs[0].closest('[role="tablist"]');
    const step = stepperOf(list);
    if (step) {
      step(by, true);
      if (focused) focusOpenTab(list!);
      return true;
    }
    const at = tabs.findIndex((tab) => tab.getAttribute("aria-selected") === "true");
    const next = tabs[(at + by + tabs.length) % tabs.length];
    next.click();
    if (focused) keyFocus(next);
    return true;
  }

  /** Once a stepped tab list has drawn its new tab, the focus goes to it. */
  function focusOpenTab(list: Element) {
    tick().then(() => {
      const open = list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (open) keyFocus(open);
    });
  }

  /** The window's zoom as VS Code counts it: each step is 20% more or less. Kept in settings.json. */
  let zoomLevel = 0;
  function zoom(level: number, save = true) {
    zoomLevel = Math.max(-3, Math.min(5, Math.round(level)));
    getCurrentWebview()
      .setZoom(1.2 ** zoomLevel)
      .catch(() => {});
    if (save) api.setSetting(settings.zoomLevel, zoomLevel).catch(() => {});
  }

  /** History's search on, in the given mode: ⌘F for messages and the rest, ⇧⌘F for changed code. */
  function findInHistory(mode?: "code") {
    view = "history";
    resolving = false;
    if (mode) search.pick(mode);
    requestAnimationFrame(() => searchField?.focus());
  }

  function findInStashes() {
    view = "stashes";
    resolving = false;
    requestAnimationFrame(() => stashesView?.focusFilter());
  }

  const searchTarget = $derived(showConflicts ? "conflicts"
    : view === "favorites" ? "favorites"
    : view === "file" ? "file"
    : view === "browse" ? "browse"
    : logToolbar ? "oplog"
    : view === "stashes" && history?.stashes.length ? "stashes" : "history");
  const menuFindTitle = $derived(searchTarget === "conflicts" ? "Find in Conflict File"
    : searchTarget === "favorites" ? "Find in Favorites"
    : searchTarget === "file" ? "Find in File"
    : searchTarget === "browse" ? browseView?.findTitle() ?? "Find File"
    : searchTarget === "oplog" ? "Find in Operation Log"
    : searchTarget === "stashes" ? "Find in Stashes" : "Find in History");

  function searchLog(text: string, typing = false) {
    const screen = oplog.screen;
    if (screen.tab === "reflog") screen.updateReflog({ text }, typing);
    else if (screen.tab === "deep") screen.filterDeep({ text });
    else screen.steps.filters = { ...screen.steps.filters, text };
  }

  function findHere() {
    if (showConflicts) return conflictView?.focusFind();
    if (view === "ci") {
      const panel = Array.from(document.querySelectorAll<HTMLElement>(".ci-view")).find(el => el.getClientRects().length);
      const find = panel?.querySelector<HTMLButtonElement>('button[aria-label="Find in log"]');
      if (find?.getAttribute("aria-pressed") === "true") panel?.querySelector<HTMLInputElement>(".logpane .find input")?.focus();
      else if (find && !find.disabled) find.click();
      else panel?.querySelector<HTMLInputElement>(".search-control input")?.focus();
      return;
    }
    if (searchTarget === "favorites") favoritesView?.focusFind();
    else if (searchTarget === "file") findField?.focus();
    else if (searchTarget === "browse") browseView?.focusFind();
    else if (searchTarget === "oplog") {
      if (recoveryFiles) return operationScreen?.focusFileFilter();
      operationSearch?.focus();
      operationSearch?.select();
    }
    else if (searchTarget === "stashes") stashesView?.focusFilter();
    else findInHistory();
  }

  const canStepFind = $derived.by(() => {
    if (showConflicts) return conflictView?.canStepFind() ?? false;
    if (searchTarget === "file") return !!findField && (nav.found.count > 0 || !!nav.find.text);
    if (searchTarget === "browse") return browseView?.canStepFind() ?? false;
    return view === "history" && !showConflicts && matches.length > 0;
  });

  /** Activity, under Fetch: what runs in the background, what failed, and Reload. */
  function showActivity() {
    view = view === "file" || view === "browse" ? "history" : view;
    resolving = false;
    activity.open = true;
  }

  let commandRunning = $state(false);
  function manageCommands() {
    if (!commandRunning) void api.openSettings("commands");
  }
  async function runCustom(command: UserCommand) {
    if (!repo || commandRunning) return;
    const path = repo.path;
    const row = selectedRow && !selectedRow.worktree ? selectedRow : headRow;
    const branch = row?.labels.find((l) => l.kind === "local")?.name ?? history?.head.branch ?? "";
    const commit = row && !row.worktree ? row.id : "";
    commandRunning = true;
    try {
      await api.runUserCommand(command.id, path, branch, commit);
    } catch (err) {
      confirm.fail(err);
    } finally {
      commandRunning = false;
    }
  }

  /** Every command there is here and now, for the Command Palette. */
  function paletteCommands(): PaletteItem[] {
    const out: PaletteItem[] = [];
    // Each command as the registry names it, unless its title says what it does now ("Hide
    // Sidebar"), with its own key, or another's.
    const add = (id: ShortcutId, run: () => void, title?: string, keys: ShortcutId = id) => out.push({ id, category: commandOf(id).category, title: title ?? commandOf(id).title, run, keys });
    add("userCommands", manageCommands);
    add("settings", () => api.openSettings());
    add("colorTheme", openThemePicker);
    add("console", () => api.openConsole());
    add("open", chooseRepo);
    add("openRecent", () => void openRecent());
    add("repositories", showRepositories);
    add("clone", () => start.clone());
    add("newRepo", () => start.newRepo());
    add("zoomIn", () => zoom(zoomLevel + 1));
    add("zoomOut", () => zoom(zoomLevel - 1));
    add("zoomReset", () => zoom(0));
    if (stepRepoTab) {
      add("nextRepoTab", () => void stepRepoTab?.(1));
      add("previousRepoTab", () => void stepRepoTab?.(-1));
    }
    if (overviewShown || !repo || !history || !branchCtx) return out;
    const stashFiles = view === "stashes" && stashesView?.navigationFiles();
    if (stashFiles && scope.fileSteppers.has(stashFiles)) {
      add("nextTab", () => stepTab(1), "Next File");
      add("previousTab", () => stepTab(-1), "Previous File");
    }
    if (!commandRunning) for (const command of commandsFor(prefs.get("oxbow.commands"), repo.path)) {
      add(commandId(command.id), () => void runCustom(command));
    }
    const h = history;
    const t = h.tracking;
    const busy = !!h.operation || !!h.bisect;
    add("closeRepo", closeRepo, tabStrip ? "Close Repository Tab" : undefined);
    add("reload", () => void reload());
    add("openInFileManager", () => void api.openInFileManager().catch((err) => confirm.fail(err)), openInFileManagerLabel());
    add("openInTerminal", () => void api.openInTerminal().catch((err) => confirm.fail(err)));
    add("quickOpen", () => (nav.quickOpen = true));
    add("goToBranch", () => openObjects("branches"));
    if (h.refs.some((r) => r.kind === "tag")) add("goToTag", () => openObjects("tags"));
    if (h.stashes.length) add("goToStash", () => openObjects("stashes"));
    // The commit picked in History, or the one HEAD is on.
    const browseRow = selectedRow && !selectedRow.worktree ? selectedRow : headRow;
    if (browseRow && !browseRow.worktree) add("browseFiles", () => nav.openBrowse(browseRow.id, browseCommitLabel(browseRow)));
    if (h.worktrees.length > 1) add("openWorktree", () => openObjects("worktrees"));
    if (h.submodules.length) add("openSubmodule", () => openObjects("submodules"));
    if (showConflicts || searchTarget === "oplog" || searchTarget === "favorites") add("find", findHere, menuFindTitle);
    else add("find", view === "browse" ? () => browseView?.focusFind() : () => findInHistory(),
      view === "browse" ? "Find in File" : undefined);
    add("findCode", () => findInHistory("code"));
    if (h.stashes.length) add("findStashes", findInStashes, undefined, view === "stashes" ? "find" : undefined);
    add("sidebar", toggleSidebar, sideOut ? "Hide Sidebar" : "Show Sidebar");
    add("diffLayout", () => void prefs.set("oxbow.diff.layout", prefs.get("oxbow.diff.layout") === "split" ? "unified" : "split"), prefs.get("oxbow.diff.layout") === "split" ? "Show Diffs Unified" : "Show Diffs Side by Side");
    add("wrap", () => void prefs.set("oxbow.diff.wrap", !prefs.get("oxbow.diff.wrap")));
    add("whitespace", () => tabFilters.toggle(ignoreSpaces), tabFilters.ignoring ? "Show Whitespace Changes" : "Ignore Whitespace Changes");
    if (canBack(trail)) add("back", goBack, `Go Back to ${placeName(trail.places[trail.at - 1])}`);
    if (canForward(trail)) add("forward", goForward, `Go Forward to ${placeName(trail.places[trail.at + 1])}`);
    add("nextChange", () => void stepAnyChange(1));
    add("previousChange", () => void stepAnyChange(-1));
    add("history", () => ((view = "history"), (resolving = false)));
    add("stashes", () => ((view = "stashes"), (resolving = false)));
    add("oplog", () => ((view = "oplog"), (resolving = false)));
    add("localHistory", () => ((view = "local"), (resolving = false)));
    if (view === "compare" && !showConflicts) {
      add("details", () => toggleComparePane("details"), compareLayout === "list" ? "Show Diff" : "Hide Diff");
      add("expand", () => toggleComparePane("expand"), compareLayout === "diff" ? "Show List" : "Hide List");
    }
    if ((view === "history" || (view === "stashes" && stashesView?.hasTarget())) && !showConflicts) {
      add("details", toggleDetails, diffLabel);
      add("expand", toggleExpanded, graphLabel);
      if (view === "history") add("focusOnly", () => void setFocusOnly(!focusOnly), focusOnly ? "Show All Branches" : "Show Current Branch Only");
    }
    add("commit", () => void commitChanges());
    if (h.rows[0]?.worktree) {
      add("changes", () => ((view = "history"), (resolving = false), showChanges()));
      add("newChangelist", newChangelist);
      add("commitChangelist", commitChangelist);
      if (!busy) add("stash", () => void run(stashRequest(branchCtx!)));
      if (!busy && h.rows[0]?.worktree?.staged) add("stashStaged", () => void run(stashRequest(branchCtx!, "", false, true)));
    }
    if (h.head.commit && repo) {
      const path = repo.path;
      add("newWorktree", () => void run(newWorktreeRequest(branchCtx!, path)));
    }
    if (h.remotes.length && remoteCtx) {
      add("fetch", () => void sync("fetch"));
      add("activity", showActivity);
      if (t) {
        add("pull", () => void sync("pull"));
        if (!pullBlock) {
          add("pullRebase", () => void sync("pull", "rebase"));
          add("pullMerge", () => void sync("pull", "merge"));
        }
        add("push", () => void sync("push"));
      } else if (h.head.branch) {
        add("publish", () => void sync("push"));
      }
    } else if (h.head.branch && h.head.commit) {
      add("publishGitHub", () => void publishToGitHub());
      if (labSignedIn) add("publishGitLab", () => void publishToGitLab());
    }
    if (!busy) {
      add("checkout", () => {
        view = view === "file" || view === "browse" || view === "oplog" ? "history" : view;
        resolving = false;
        requestAnimationFrame(() => branchPicker?.show());
      });
    }
    add("branch", newBranch, h.head.branch ? "Create Branch…" : "Create Branch at HEAD…");
    if (h.head.branch && !busy) add("editStack", () => openStack(null));
    if (selectedRow && !busy && !operation && headStack.has(selectedRow.id) && selectedRow.parents.length === 1) {
      const row = selectedRow;
      add("splitCommit", () => openSplit(row));
    }
    const saving = selectedPatchTarget;
    if (saving) add("savePatches", () => void run(savePatchesRequest(saving)), "Save as Patch…");
    if (!busy) add("applyPatches", () => void applyPatches());
    if (operation?.conflicted) add("resolve", () => (resolving = true));
    if (showConflicts && conflictView) add("applyNonConflicting", () => void conflictView?.applyAll());
    add("undo", () => void undoLatest());
    add("redo", () => void redoLatest());
    add("fixMistake", () => void openFixes());
    return out;
  }

  /** A sheet keeps the window's commands until it closes, apart from opening other windows or zooming. */
  function windowCommandsFree(): boolean {
    return !confirm.request && !start.sheet && !document.querySelector('[aria-modal="true"]:not([inert] *)');
  }

  function commitShortcutBlocked(): boolean {
    return !!picker || nav.quickOpen || !windowCommandsFree() || !!document.querySelector('[role="menu"]:not([inert] *)');
  }

  /** Run a window-wide shortcut. False when it can't run here and now, so the key does what it
   *  would do anyway, e.g. ⌘Z in a text field. */
  function shortcutKey(id: ShortcutId, event: KeyboardEvent): boolean {
    const free = windowCommandsFree();
    const inRepo = !!history && free && !overviewShown;
    switch (id) {
      case "mainMenu":
        if (!free || !mainMenu || picker || nav.quickOpen) return false;
        if (!event.repeat) mainMenu.toggle();
        return true;
      case "repositories":
        if (!free || loading) return false;
        showRepositories();
        return true;
      case "userCommands":
        if (!free) return false;
        manageCommands();
        return true;
      case "settings":
        api.openSettings();
        return true;
      case "console":
        api.openConsole();
        return true;
      case "colorTheme":
        if (!free && !themePicker.visible()) return false;
        openThemePicker();
        return true;
      case "palette":
        if (!free) return false;
        openPalette();
        return true;
      case "commit":
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return false;
        if (commitShortcutBlocked()) return true;
        if (!inRepo || !repo || !branchCtx) return false;
        void commitChanges();
        return true;
      case "openRecent":
        if (!free || loading) return false;
        if (picker?.kind === "recent") picker = null;
        else void openRecent();
        return true;
      case "nextRepoTab":
      case "previousRepoTab":
        if (!free || !stepRepoTab) return false;
        void stepRepoTab(id === "nextRepoTab" ? 1 : -1);
        return true;
      // These take the window over: the palette or Quick Open closes first, as when the command
      // is picked in the palette, so only one layer has the keyboard.
      case "open":
        if (!free || loading) return false;
        closePickers();
        chooseRepo();
        return true;
      case "clone":
        if (!free || loading) return false;
        closePickers();
        start.clone();
        return true;
      case "newRepo":
        if (!free || loading) return false;
        closePickers();
        start.newRepo();
        return true;
      case "zoomIn":
      case "zoomOut":
      case "zoomReset":
        zoom(id === "zoomReset" ? 0 : zoomLevel + (id === "zoomIn" ? 1 : -1));
        return true;
    }
    if (!history || !free || overviewShown) return false;
    // The palette and Quick Open keep the keyboard too: what's typed stays in them. Only Quick
    // Open's own key passes, to switch over from the palette or close it.
    if ((picker || nav.quickOpen) && id !== "quickOpen" && id !== "goToBranch") return false;
    switch (id) {
      case "quickOpen":
        picker = null;
        nav.quickOpen = !nav.quickOpen;
        return true;
      case "goToBranch":
        // From History's search, with what is typed there.
        if (named && typing(event)) openObjects(named.kind, search.parsed.text);
        else openObjects("branches");
        return true;
      case "find":
        findHere();
        return true;
      case "findCode":
        findInHistory("code");
        return true;
      case "findNext":
      case "findPrevious": {
        const by = id === "findNext" ? 1 : -1;
        if (showConflicts) conflictView?.stepFind(by);
        else if (view === "file") nav.findStep(by);
        else if (view === "browse") browseView?.stepFind(by);
        else if (view === "history") searchField?.step(by);
        else return false;
        return true;
      }
      case "nextChange":
      case "previousChange":
        return stepAnyChange(id === "nextChange" ? 1 : -1);
      case "reload":
        reload();
        return true;
      case "wrap":
        // ⌥Z types a letter in a text field.
        if (typing(event)) return false;
        void prefs.set("oxbow.diff.wrap", !prefs.get("oxbow.diff.wrap"));
        return true;
    }
    if (!inRepo) return false;
    switch (id) {
      case "fixMistake":
        if (fixing) return false;
        openFixes();
        return true;
      case "undo":
      case "redo":
        // In a text field ⌘Z stays the field's own.
        if (typing(event)) return false;
        if (id === "undo") undoLatest();
        else redoLatest();
        return true;
      case "sidebar":
        toggleSidebar();
        return true;
      case "back":
      case "forward":
        // ⌥← and ⌥→ move by a word in a text field off the Mac.
        if (typing(event) && event.altKey) return false;
        if (id === "back" ? !canBack(trail) : !canForward(trail)) return false;
        if (id === "back") goBack();
        else goForward();
        return true;
      case "details":
      case "expand":
        if (view === "compare" && !showConflicts) {
          toggleComparePane(id);
          return true;
        }
        if ((view !== "history" && !(view === "stashes" && stashesView?.hasTarget())) || showConflicts) return false;
        if (id === "details") toggleDetails();
        else toggleExpanded();
        return true;
      case "changes":
        view = "history";
        resolving = false;
        if (history.rows[0]?.worktree) showChanges();
        else if (changesPhase === "ready" && history.changes) confirm.say("No uncommitted changes.");
        else if (changesPhase === "loading") confirm.say("Reading uncommitted changes…");
        else confirm.say("Uncommitted changes aren’t known.", "warn");
        return true;
      case "closeRepo":
        closeRepo();
        return true;
      case "nextTab":
      case "previousTab":
        return stepTab(id === "nextTab" ? 1 : -1);
    }
    // The remaining commands run when the palette would list them, as VS Code's when-clauses have it.
    const command = paletteCommands().find((c) => c.id === id);
    if (!command) return false;
    command.run();
    return true;
  }

  /** The next change of a diff, or on the Conflicts screen its next conflict. */
  function stepAnyChange(by: 1 | -1): boolean {
    if (showConflicts) return conflictView?.stepConflict(by) ?? false;
    return stepChange(by);
  }

  /** The answer a key gives for the commit under test while bisecting, G, B or S by default. */
  function bisectPressed(event: KeyboardEvent): "good" | "bad" | "skip" | null {
    return pressed("bisectGood", event) ? "good" : pressed("bisectBad", event) ? "bad" : pressed("bisectSkip", event) ? "skip" : null;
  }

  /** The key went to a text field, where ⌘Z undoes typing. */
  function typing(event: KeyboardEvent): boolean {
    const target = event.target as HTMLElement | null;
    return !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
  }

  /** After an action stopped on conflicts, or a rebase stopped again on its next commit, the
   *  Conflicts screen opens on its own. */
  function openConflicts(before: Operation | null) {
    const op = history?.operation;
    if (!op) resolving = false;
    else if (op.conflicted && (!before || before.kind !== op.kind || before.commit?.id !== op.commit?.id)) resolving = true;
  }

  /** Where "Back to" goes from a detached HEAD: the branch checked out before, else the trunk. */
  const backTo = $derived.by(() => {
    if (!history || history.head.branch) return null;
    const local = (name: string | null) => (name && history!.refs.some((r) => r.kind === "local" && r.name === name) ? name : null);
    return local(history.previousBranch) ?? local(history.trunk);
  });

  /** The new branch button: while HEAD is detached, it keeps HEAD's commits on a branch. */
  function newBranch() {
    if (!branchCtx) return;
    run(history?.head.branch || !history?.head.commit ? newBranchRequest(branchCtx) : keepRequest(branchCtx));
  }

  /** Commits of the checked-out branch that are not on the trunk, in a straight line: the part of
   *  its stack the commit menu can rewrite. Empty with a merge among them. A protected branch's
   *  pushed commits are left out: they stay as they are. */
  const headStack = $derived.by(() => {
    const out = new Set<string>();
    if (!history?.head.branch || !history.head.commit || history.head.branch === history.trunk) return out;
    const trunkTip = history.trunk ? targetOf.get(history.trunk) : undefined;
    const onTrunk = ancestors(history, trunkTip ?? null);
    for (const id of ancestors(history, history.head.commit)) {
      if (onTrunk.has(id)) continue;
      const row = rowsById.get(id);
      if (row && lockedCommit(history, row)) continue;
      if ((rowsById.get(id)?.parents.length ?? 0) > 1) return new Set<string>();
      out.add(id);
    }
    return out;
  });

  /** Open Fix a Mistake, from the repository as it is now; `commit` is a commit it was opened on. */
  async function openFixes(commit: string | null = null) {
    if (!branchCtx || confirm.request) return;
    try {
      fixing = await fixContext(commit);
    } catch (err) {
      confirm.fail(err);
    }
  }

  async function fixContext(commit: string | null): Promise<FixContext> {
    // The sheet's words come from History, its steps from the core: both from the repository as
    // it is now, e.g. after a push that turned a move into a revert.
    await refresh();
    const state = await loadFixState();
    const fc: FixContext = {
      ctx: branchCtx!,
      state,
      commit,
      back: () => void openFixes(commit),
      reopen: async (id) => fixRequest(await fixContext(commit), id),
    };
    return fc;
  }

  function recoverDeletedStash() {
    oplog.screen.tab = "deep";
    oplog.screen.filterDeep({ text: "" }, "stashes");
    view = "oplog";
    resolving = false;
  }

  function pickFix(fc: FixContext, id: FixChoice["id"]) {
    fixing = null;
    switch (id) {
      case "deletedStash": return recoverDeletedStash();
      case "lostFiles": view = "local"; break;
      case "deletedBranch":
        oplog.screen.tab = "steps";
        view = "oplog";
        break;
      case "lostCommits":
      case "remoteRewrite":
        oplog.screen.filter(id === "remoteRewrite" ? "remote" : "", "", "", id === "remoteRewrite");
        oplog.screen.tab = "reflog";
        view = "oplog";
        break;
      default: void run(fixRequest(fc, id)); return;
    }
    resolving = false;
  }

  /** Why no fix can run now: something git is in the middle of comes first. */
  const fixBusy = $derived(operation ? `Finish or abort the ${describe(operation).noun.toLowerCase()} in progress first.` : history?.bisect ? "Finish the bisect first." : null);

  function patchTarget(row: HistoryRow): PatchTarget {
    return { to: row.id, since: null, count: 1, name: row.summary, what: ["Commit ", { code: row.id.slice(0, 7) }, " ", { quote: row.summary }] };
  }
  const selectedPatchTarget = $derived(
    selectedRow && !selectedRow.worktree && !history?.stashes.some((s) => s.id === selectedRow.id) ? patchTarget(selectedRow) : null,
  );

  /** Apply Patches: pick the files, then the sheet shows what they bring. */
  async function applyPatches() {
    const ctx = branchCtx;
    if (!ctx) return;
    const paths = await choosePatchFiles().catch((err) => (confirm.fail(err), null));
    if (paths && branchCtx === ctx) await run(applyPatchesRequest(ctx, paths));
  }

  /** Use the graph's highlighted row even when another commit is open in the diff. */
  function commitMenu(row: HistoryRow, picked: HistoryRow | null): MenuEntry[] {
    return commitMenuOf(row, {
      favorites: favoriteMenu(scope, historyTarget(favorites, row), revealFavorite),
      history, ctx: branchCtx, selectedRow: picked, rowsById, headStack, run, copyText, copyMessage,
      openStack, openSplit, openFixes, openCompare, openChanges: showHistoryChanges, openStash, newChangelist,
      chooseBase: () => list?.chooseBase(row, base => openCompare(base, row.id)),
      openBrowse: (rev, label) => nav.openBrowse(rev, label), patchTarget, applyPatches, openPull,
    });
  }

  /** G, B or S while bisecting: the answer for the commit under test. */
  function bisectKey(mark: BisectMark) {
    if (!branchCtx || !history?.bisect || history.bisect.found || !history.bisect.testing) return;
    if (mark === "skip" && !(history.bisect.good.length && history.bisect.bad.length)) return;
    run(bisectMarkRequest(branchCtx, mark));
  }

  function copyText(text: string, done: string) {
    navigator.clipboard.writeText(text).then(
      () => confirm.say(done, "done"),
      () => confirm.say("Couldn’t copy to the clipboard.", "error"),
    );
  }

  async function copyMessage(id: string) {
    try {
      const detail = await api.commitDetail(id);
      copyText([detail.summary, detail.body.trim()].filter(Boolean).join("\n\n"), "Copied the message.");
    } catch (err) {
      session.error = String(err);
    }
  }

  const publishedHead = $derived(history ? amendPublished(history, headRow) : false);
  const unpushed = $derived(history?.rows.filter((r) => r.unpushed && !r.worktree && r.graph.branch === history!.head.branch) ?? []);
  const remoteCtx = $derived<RemoteContext | null>(
    history && {
      branch: history.head.branch,
      color: headColor,
      tracking: history.tracking,
      remote: history.tracking?.remote ?? history.defaultRemote,
      remotes: history.remotes,
      unpushed,
      operation: history.operation,
      bisect: history.bisect,
      protected: history.protected,
      unread: reads?.tracking.phase === "ready" ? null : reads?.tracking.error || "Waiting for the upstream to be read.",
    },
  );
  const pullBlock = $derived(remoteCtx && syncBlock(remoteCtx, "pull"));
  const pushBlock = $derived(remoteCtx && syncBlock(remoteCtx, "push"));
  /** The grey Pull or Push button clicked last: its reason shows under it (SyncButtons). */
  let why = $state<"pull" | "push" | null>(null);

  /** The way out a reason offers, e.g. Publish… when the branch has no upstream to pull from. */
  function fixSync(fix: SyncFix) {
    why = null;
    const op = history?.operation;
    if (fix === "publish") void sync("push");
    else if (fix === "newBranch") newBranch();
    else if (fix === "finishBisect" && history?.bisect && branchCtx) run(bisectResetRequest(branchCtx, history.bisect));
    else if (fix === "resolve" && op) resolving = true;
    else if (fix === "continue" && op && branchCtx) run(resumeOperation(scope, branchCtx, op));
    else if (fix === "abort" && op && branchCtx) run(abortRequest(branchCtx, op));
    else if (fix === "retry") void retryRead("tracking");
  }

  /** A repository with no remote: make one on GitHub and push there. */
  async function publishToGitHub() {
    if (!repo || !history?.head.branch) return;
    if (!(await api.githubAccount().catch(() => null))) {
      confirm.say("Sign in to GitHub in Settings › Accounts first.", "warn");
      api.openSettings("accounts");
      return;
    }
    await run(startPublish(repo.path, repo.name, history.head.branch, headColor));
  }

  /** Signed in to a GitLab server: a repository with no remote can be published there too. */
  let labSignedIn = $state(false);
  $effect(() => {
    const none = !!repo && !!history && !history.remotes.length;
    if (!none) return;
    untrack(() => api.gitlabAccounts().then((a) => (labSignedIn = a.length > 0), () => (labSignedIn = false)));
  });

  /** A repository with no remote: make a project on GitLab and push there. */
  async function publishToGitLab() {
    if (!repo || !history?.head.branch) return;
    const request = await startPublishGitLab(repo.path, repo.name, history.head.branch, headColor);
    if (!request) {
      confirm.say("Sign in to GitLab in Settings › Accounts first, or check that its server answers.", "warn");
      api.openSettings("accounts");
      return;
    }
    await run(request);
  }

  function fetchRemote(remote: string) {
    if (!scope.isActive() || !remoteCtx?.remotes.includes(remote)) return;
    const opened = repo;
    const request = fetchRequest({ ...remoteCtx, remote, remotes: [remote] });
    void confirm.run({ ...request, background: () => {
      if (repo === opened && remoteCtx?.remotes.includes(remote)) void backgroundFetch(false, remote);
    } });
  }

  /** Never queue the second step of Commit & Push on another checkout. */
  async function pushAfterCommit(path: string, branch: string, previous: string | null) {
    if (repo?.path !== path) return;
    if (!scope.isActive() || activity.hasFetch || activity.queued.length || remoteCtx?.branch !== branch) {
      await refresh();
      if (repo?.path === path) confirm.say("Committed locally. Review the current branch before pushing.");
      return;
    }
    await sync("push", undefined, undefined, branch, { previous });
  }

  /** `mode` picks merge or rebase for this one pull, over Settings › Git. */
  async function sync(kind: "fetch" | "pull" | "push", mode?: "merge" | "rebase", queuedId?: number, expectedBranch?: string, afterCommit?: { previous: string | null }) {
    // A branch menu must not follow HEAD across a checkout or queue work for a different tab.
    const stillCurrent = () => expectedBranch === undefined || (scope.isActive() && remoteCtx?.branch === expectedBranch && (!!afterCommit || !!remoteCtx.tracking && !remoteCtx.tracking.gone));
    const interrupted = () => {
      if (afterCommit) confirm.say("Committed locally. Review the current branch before pushing.");
    };
    if (!stillCurrent()) return interrupted();
    if (expectedBranch && (activity.hasFetch || activity.queued.length)) {
      activity.open = true;
      return interrupted();
    }
    // While a fetch runs, Fetch shows its progress, and Pull or Push waits for it in line.
    if (kind === "fetch" && (activity.running || activity.problem)) {
      activity.open = !activity.open;
      return;
    }
    if (kind !== "fetch" && queuedId === undefined) {
      if (activity.hasFetch) {
        const branch = history?.head.branch ?? "HEAD";
        activity.queue(kind, kind === "push" ? `Push ${branch}` : `Pull into ${branch}`, mode);
        return;
      }
      if (activity.queued.length) {
        activity.open = true;
        return;
      }
    }
    // Read the latest remote context. Pull and Push also need a fresh working copy for their sheets.
    const opened = repo;
    await (kind === "fetch" ? refreshQuietly() : loader.refreshForSync(kind === "pull"));
    if (queuedId !== undefined && !activity.queuedReady(queuedId)) return;
    if (!opened || repo !== opened || !remoteCtx || !stillCurrent()) {
      if (queuedId !== undefined) activity.unqueue(queuedId);
      return interrupted();
    }
    // Pull or Push that can't run says why under its button, as the grey button does.
    if (kind !== "fetch" && syncBlock(remoteCtx, kind)) {
      if (queuedId !== undefined) activity.unqueue(queuedId);
      if (afterCommit) return interrupted();
      why = kind;
      return;
    }
    if (kind === "fetch") {
      // The sheet closes on Fetch: the fetch runs in the background, with its progress on the button.
      await confirm.run({ ...fetchRequest(remoteCtx), background: () => {
        if (repo === opened) void backgroundFetch(false);
      } });
      return;
    }
    const setup =
      kind === "pull"
        ? {
            ...(await api.pullSetup().catch(() => ({ mode: "rebase" as const, autostash: true }))),
            ...(mode ? { mode } : {}),
            fetchFirst: prefs.get("oxbow.pull.fetchFirst"),
            // Not only when there are submodules now: the pull may bring the first one.
            submodules: prefs.get("oxbow.pull.submodules"),
            hasSubmodules: !!history?.submodules.length,
          }
        : undefined;
    // Submodule commits nobody else has would leave the pushed commits pointing at nothing.
    let unpushedSubs: Awaited<ReturnType<typeof api.unpushedSubmodules>> = [];
    if (kind === "push") {
      try {
        unpushedSubs = await api.unpushedSubmodules();
      } catch (error) {
        if (queuedId !== undefined && activity.queuedReady(queuedId)) activity.unqueue(queuedId);
        if (repo === opened && scope.isActive()) {
          if (afterCommit) confirm.say(`Committed locally. Push stopped. ${String(error)}`);
          else confirm.fail(error);
        }
        return;
      }
    }
    if (queuedId !== undefined) {
      if (!activity.queuedReady(queuedId)) return;
      activity.unqueue(queuedId);
      if (repo === opened && remoteCtx && syncBlock(remoteCtx, kind)) {
        why = kind;
        return;
      }
    }
    if (repo !== opened || !remoteCtx || !stillCurrent()) return interrupted();
    if (afterCommit && (!headRow || headRow.id === afterCommit.previous || (headRow.parents[0] ?? null) !== afterCommit.previous ||
        activity.hasFetch || activity.queued.length || syncBlock(remoteCtx, "push"))) {
      return interrupted();
    }
    const request = kind === "pull" ? pullRequest(remoteCtx, setup)
      : pushRequest(afterCommit ? { ...remoteCtx, expectedHead: headRow!.id } : remoteCtx, unpushedSubs);
    const opBefore = history?.operation ?? null;
    let started = false;
    await confirm.run(afterCommit ? { ...request, always: true } : request, () => { started = true; });
    if (repo !== opened || kind === "pull" && !started) return;
    // Even a failed pull or push may have fetched, so the counts are worth reloading either way.
    await (kind === "pull" ? loader.refreshForSync(true) : refresh());
    if (repo !== opened) return;
    checkRemoteTags();
    openConflicts(opBefore);
  }
  activity.queueBlocked = () => !repoWorkOnFocus(scope.isActive()) || overviewShown || !canSwitch() || !!fixing || !!splitting;
  activity.startQueued = async (item) => {
    if (item.kind === "pull" || item.kind === "push") await sync(item.kind, item.mode, item.id);
  };
  $effect(() => {
    if (activity.canStartQueued) untrack(() => void activity.runQueued());
  });

  /** What Fetch fetches: the one remote, or all of them, as its sheet says. */
  function fetchTarget(): { remote: string | null; label: string } | null {
    if (!history?.remotes.length) return null;
    const remote = remoteCtx?.remote ?? history.remotes[0];
    return history.remotes.length > 1 ? { remote: null, label: "all remotes" } : { remote, label: remote };
  }

  /** Fetch in the background; one someone asked for says how it went. */
  async function backgroundFetch(auto: boolean, only?: string, expectedTarget?: string) {
    const target = auto ? null : only ? { remote: only, label: only } : fetchTarget();
    if (!auto && !target) return;
    const opened = repo;
    const result = await activity.fetch(target?.remote ?? null, auto, expectedTarget);
    if (typeof result !== "boolean") return result.retryAfterMs;
    if (!result || repo !== opened) return;
    // The tag comparison contacts the default remote, which may be a different server.
    if (!only || only === history?.defaultRemote) await api.refreshRemoteTags(auto).catch(() => false);
    if (repo !== opened) return;
    await refreshQuietly();
    if (target && repo === opened) confirm.say(activity.recent[0]?.sub === "Nothing new" ? `Fetched ${target.label}. Nothing new.` : `Fetched ${target.label}.`, "done");
  }

  /** Fix… of a failed fetch in Activity: the sheet with the way out, e.g. Add Key to Agent. */
  async function fixFetch(item: ActivityItem) {
    activity.open = false;
    const remote = item.pausedRemote;
    const target = remote ? { remote, label: remote } : fetchTarget();
    if (!remoteCtx || !item.failure || !target) return;
    const ctx = remote ? { ...remoteCtx, remote, remotes: [remote] } : remoteCtx;
    const ok = await confirm.show(fetchRequest(ctx), item.failure, item.lines);
    const ran = confirm.ran;
    await refresh();
    if (!ok) return;
    if (ran?.kind === "fetch") {
      activity.fixed(target.label);
      checkRemoteTags();
    } else if (ran?.kind === "setRemoteUrl") {
      // A new address: see whether it works.
      backgroundFetch(false);
    }
  }

  /** Ask the remote which tags it has, so the ones it lacks show as local; quiet when offline. */
  async function checkRemoteTags() {
    if (!history?.remotes.length) return;
    if (await api.refreshRemoteTags().catch(() => true)) await refreshQuietly();
  }

  // Background fetch, from Settings › Git › Fetch: keeps ahead/behind counts current. It skips a
  // turn while a sheet is open or the window is hidden; a failure only puts the amber dot on
  // Fetch, and Activity says what is wrong.
  const hasRemotes = $derived(!!history?.remotes.length);
  $effect(() => {
    if (!autoFetchScheduled(scope.isActive(), !overviewShown && !!repo && hasRemotes, prefs.get("oxbow.fetch.auto"))) return;
    const interval = prefs.get("oxbow.fetch.interval") * 60_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fetchNow = () => {
      const next = setTimeout(fetchNow, interval);
      timer = next;
      if (!repoWorkOnFocus(scope.isActive()) || confirm.request || document.hidden || loading || activity.hasFetch) return;
      void backgroundFetch(true).then((retryAfterMs) => {
        if (timer !== next || retryAfterMs == null) return;
        clearTimeout(timer);
        timer = setTimeout(fetchNow, retryAfterMs);
      });
    };
    timer = setTimeout(fetchNow, 5000);
    return () => {
      clearTimeout(timer);
      timer = undefined;
    };
  });

  async function chooseRepo(pick?: (path: string) => void) {
    const path = await open({ directory: true, multiple: false, title: "Open Repository" });
    if (typeof path === "string") {
      if (pick) pick(path);
      else await load(path);
    }
  }

  /** A clone or a new repository is ready: open it. */
  function started(path: string) {
    start.sheet = null;
    load(path);
  }

  /** Current Branch Only on or off. Off shows the whole history at once; on loads its rows. */
  async function setFocusOnly(on: boolean) {
    loader.focusOnly = on;
    if (on && !history?.focus) await loader.refreshQuietly();
    // The selected commit stays in view, or gives way to HEAD when the filter hides it.
    if (focusIds && selected && !focusIds.has(selected)) selected = history?.head.commit ?? selected;
    const keep = selected;
    requestAnimationFrame(() => keep && keep === selected && list?.reveal(keep));
  }

  /** A commit Current Branch Only hides turns it off, so the graph shows what is selected. */
  function unhide(id: string) {
    if (focusIds && !focusIds.has(id)) loader.focusOnly = false;
  }

  function select(id: string, reveal = true) {
    moveRequest++;
    commitOnClean = false;
    graphPick = null;
    unhide(id);
    if (id !== selected) {
      historyFile = null;
      historyRestore = reveal ? { id, selection: id === WORKTREE_ID ? { overview: true } : null } : null;
    }
    selected = id;
    submoduleSel = null;
    oplog.compare = null;
    oplog.lost = null;
    if (rowsById.has(id)) {
      if (reveal) void tick().then(() => { if (selected === id) list?.reveal(id); });
      return;
    }
    ensureLoaded(id).then((ok) => ok && selected === id && requestAnimationFrame(() => list?.reveal(id)));
  }

  /** A commit from git's reflog: selected in History when it is there, otherwise shown on its
   *  own in the details panel. */
  async function showMove(entry: ReflogEntry) {
    const request = ++moveRequest;
    const ticket = session.tickets.take();
    const previous = selected, lost = oplog.lost;
    const leap = view === "history" && !showConflicts;
    oplog.compare = null;
    view = "history";
    resolving = false;
    showDetails();
    const found = await ensureLoaded(entry.id);
    if (!alive || !scope.isActive() || !session.tickets.current(ticket) || request !== moveRequest ||
      view !== "history" || showConflicts || selected !== previous || oplog.lost !== lost || oplog.compare) return;
    if (found) {
      oplog.lost = null;
      if (leap && entry.id !== selected) navigation.jumping = list?.position() ?? navigation.scroll;
      selected = entry.id;
      requestAnimationFrame(() => { if (selected === entry.id && request === moveRequest) list?.reveal(entry.id); });
    } else {
      oplog.lost = entry;
    }
  }

  /** The repository now beside how it was at a step of the Operation Log, in History's details. */
  function compareStep(entry: OpEntry, after: boolean) {
    oplog.lost = null;
    oplog.compare = { entry, after };
    view = "history";
    resolving = false;
    showDetails();
  }

  /** From the lost commit's panel: a parent History has, or another lost commit. */
  function selectFromLost(id: string) {
    const other = oplog.reflog.find((e) => e.id === id) ?? oplog.recovery?.commits.find((e) => e.id === id);
    if (rowsById.has(id) || !other) jump(id);
    else oplog.lost = other;
  }

  /** A commit from the reflog takes the color of the branch whose reflog has it, else HEAD's. */
  function moveColor(entry: ReflogEntry): number {
    const branch = history?.refs.some((r) => r.kind === "local" && r.name === entry.source);
    return branch ? colorOf(entry.source) : headColor;
  }

  async function recoverStash(entry: ReflogEntry) {
    const current = repo;
    const scan = oplog.recovery;
    const request = restoreStashRequest({ id: entry.id, message: entry.summary, title: entry.summary }, true);
    request.always = true;
    request.title = "Restore stash?";
    request.button = "Restore Stash";
    request.note = "Your working files stay unchanged. Review the stash before applying it.";
    // Leaving Deep Recovery would also stop a newer scan started during the refresh.
    if (await run(request) && current === repo && scan && scan === oplog.recovery) {
      oplog.recovery = { ...scan, stashes: scan.stashes.filter((s) => s.id !== entry.id) };
      goToStash(entry.id);
      oplog.lost = null;
      view = "stashes";
      resolving = false;
    }
  }

  /** New Branch at a commit from the reflog, staying where you are. */
  async function branchAtMove(entry: ReflogEntry) {
    if (!branchCtx) return;
    const scan = oplog.recovery;
    const kept = await run(newBranchRequest(branchCtx, undefined, entry.id, false));
    // The branch sheet allows changing the base. Only dismiss the original result
    // when a local branch actually keeps that commit.
    if (!kept || !history?.refs.some((ref) => ref.kind === "local" && ref.target === entry.id)) return;
    if (scan && scan === oplog.recovery) {
      oplog.recovery = { ...scan, commits: scan.commits.filter((commit) => commit.id !== entry.id) };
    }
  }

  // Once a branch keeps the lost commit shown, History has it: select it there.
  $effect(() => {
    const lost = oplog.lost;
    if (lost && rowsById.has(lost.id)) {
      oplog.lost = null;
      selected = lost.id;
      requestAnimationFrame(() => list?.reveal(lost.id));
    }
  });

  /** Picking a commit from the sidebar goes back to History, which mounts the graph again.
   *  `missing` says why History can't show it, when no branch or tag reaches it. */
  function pick(id: string, missing?: string, openFileList = true) {
    moveRequest++;
    graphPick = null;
    const before = selected;
    if (id !== WORKTREE_ID) commitOnClean = false;
    const clean = id === WORKTREE_ID && commitOnClean;
    if (!clean && id !== selected && view === "history" && !showConflicts) navigation.jumping = list?.position() ?? navigation.scroll;
    if (!clean) unhide(id);
    if (id !== selected) historyRestore = { id, selection: id === WORKTREE_ID ? { overview: true } : null };
    if (!clean && openFileList) openFiles.add(id);
    selected = id;
    submoduleSel = null;
    oplog.compare = null;
    oplog.lost = null;
    if (!clean && !rowsById.has(id))
      ensureLoaded(id).then((ok) => {
        if (selected !== id) return;
        if (ok) requestAnimationFrame(() => list?.reveal(id));
        else if (missing) {
          // The selection stays where it was: an empty details panel would say nothing.
          selected = before;
          confirm.say(missing, "warn");
        }
      });
    if (view === "history" && !showConflicts) {
      void tick().then(() => { if (selected === id) list?.reveal(id); });
      return;
    }
    view = "history";
    resolving = false;
    requestAnimationFrame(() => list?.reveal(id));
  }

  /** A submodule from the sidebar: its card in the details panel, next to History. */
  function showSubmodule(path: string) {
    showDetails();
    submoduleSel = path;
    oplog.compare = null;
    oplog.lost = null;
    if (view !== "history" || showConflicts) {
      view = "history";
      resolving = false;
      if (selected) requestAnimationFrame(() => list?.reveal(selected!));
    }
  }

  // Welcome is a compact window; a repository gets the repository window's size back.
  $effect(() => {
    const welcome = overviewShown || !repo || !history;
    if (scope.isActive() && launched && !(welcome && (loading || openingPath))) fitWindow(welcome);
  });

  let repoWindow = $state<HTMLDivElement>();
  let content = $state<HTMLDivElement>();
  // The commit list has the keyboard when History opens and nothing else asked for it, so ↑ ↓
  // work at once and the selection shows in its branch color.
  $effect(() => {
    if (!scope.isActive() || view !== "history" || !list || showConflicts) return;
    requestAnimationFrame(() => {
      if (scope.isActive() && canSwitch() && (document.activeElement === document.body || document.activeElement === null)) list?.focus();
    });
  });

  /** Tab enters the details at the file controls or the open panel tab. Shift+Tab from
   *  the entry returns to the graph; controls inside the panel keep their usual Tab order. */
  function paneKeys(event: KeyboardEvent) {
    const target = event.target as HTMLElement;
    const panel = content?.querySelector<HTMLElement>("aside.panel:not(.details-hidden)");
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const tab = target.closest<HTMLElement>('[role="tab"]');
    // Shift+Tab comes as ISO_Left_Tab on Linux, which names no key; its code is still Tab.
    const isTab = event.key === "Tab" || event.code === "Tab";
    if (isTab) {
      if (event.defaultPrevented) return;
      const inline = content?.querySelector(".inline-files.active");
      const trigger = inline && list?.filterButton(inline.id);
      const inlineEntry = trigger ?? inline?.querySelector<HTMLElement>('input[aria-label="Filter files"]') ??
        inline?.querySelector<HTMLElement>("button.folder-name, button.diff-list-file");
      const fromGraph = target.matches('.history [role="tree"][aria-label="Commits"], .history .open-changes');
      if (!event.shiftKey && fromGraph && inlineEntry) {
        event.preventDefault();
        keyFocus(inlineEntry);
        return;
      }
      if (event.shiftKey && target === inlineEntry) {
        event.preventDefault();
        list?.focus();
        return;
      }
      if (!panel) return;
      const files = panel.querySelector<HTMLElement>('[data-comparison-files] input[aria-label="Filter files"]');
      const open = files ?? panel.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? panel.querySelector<HTMLElement>("button:not([tabindex='-1']), input, textarea, [tabindex='0']");
      if (!open) return;
      if (!event.shiftKey && target.closest(".history") && !target.closest(".inline-files")) {
        event.preventDefault();
        keyFocus(open);
      } else if (event.shiftKey && (target === open || (!files && tab && panel?.contains(tab)))) {
        event.preventDefault();
        list?.focus();
      }
    } else if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && tab && panel?.contains(tab)) {
      const list = tab.closest('[role="tablist"]');
      const step = stepperOf(list);
      if (step) {
        event.preventDefault();
        if (step(event.key === "ArrowRight" ? 1 : -1, false)) focusOpenTab(list!);
        return;
      }
      const tabs = [...(list?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
      const next = tabs[tabs.indexOf(tab) + (event.key === "ArrowRight" ? 1 : -1)];
      if (!next) return;
      event.preventDefault();
      next.click();
      keyFocus(next);
    }
  }

  function startResize(event: PointerEvent) {
    // From the width it shows, which a narrow window may have cut down from the one saved.
    const startWidth = shownPanelWidth;
    // Saved without the hidden sidebar's room, so the graph keeps its width when the sidebar comes back.
    resizeDetailsChrome(event, (delta) => resizedPanel(startWidth - delta));
  }

  function resizedPanel(width: number) {
    return Math.max(Math.min(Math.max(width, PANEL_MIN), panelMax) - panelBonus, PANEL_MIN);
  }

  $effect(() => {
    api.getSetting<number>(settings.zoomLevel).then((level) => {
      if (!openedTab && typeof level === "number" && level !== 0) zoom(level, false);
    });
  });

  untrack(() => { if (openedTab) session.attach(openedTab.repo, openedTab.history); });
  onMount(() => {
    const scoped = !!openPath;
    return () => {
      alive = false;
      forgetFavorites();
      ci.clear();
      clearTimeout(slideTimer);
      if (scoped) { confirm.dispose(); session.dispose(); }
    };
  });
</script>

<svelte:document onvisibilitychange={() => {
  windowHidden = document.hidden;
  if (repoWorkOnFocus(scope.isActive()) && document.visibilityState === "visible" && loader.unseen) loader.showsAgain();
}} />

<svelte:window
  bind:innerWidth={windowWidth}
  onfocus={() => { if (repoWorkOnFocus(scope.isActive())) { loader.cameBack(); if (ciAvailable && !document.hidden) void ci.refresh(); } }}
  onkeydowncapture={(event) => {
    if (!scope.isActive() || favorites.form && !confirm.request || event.isComposing || event.keyCode === 229 || !pressed("commit", event) || !commitShortcutBlocked()) return;
    // A dialog or menu can act on Enter before the window's shortcut handler runs.
    event.preventDefault();
    event.stopPropagation();
  }}
  onmouseup={(event) => {
    if (!scope.isActive()) return;
    // A mouse's own Back and Forward buttons.
    if ((event.button !== 3 && event.button !== 4) || !history || overviewShown || favorites.form || confirm.request || start.sheet) return;
    event.preventDefault();
    if (event.button === 3) goBack();
    else goForward();
  }}
  onkeydown={(event) => {
    if (!scope.isActive()) return;
    // ⌘1–⌘9 (Ctrl+1–Ctrl+9 elsewhere) always belong to the repository tabs.
    if (!event.isComposing) {
      const digit = repoTabDigit(event);
      if (digit) {
        keymap.match(event);
        keymap.endChord();
        event.preventDefault();
        if (!event.repeat && jumpRepoTab && windowCommandsFree()) jumpRepoTab(digit);
        return;
      }
    }
    if (favorites.form || confirm.request && isImeEscape(event)) return;
    // Menu handles Escape on the same window; its listener may run after this one.
    if (event.key === "Escape" && document.querySelector('[role="menu"]:not([inert] *)')) return;
    if (windowShortcut(event)) return;
    if (overviewShown) {
      if (event.key === "Escape" && !event.defaultPrevented && !confirm.request && !start.sheet && !picker && !document.querySelector('[role="menu"]:not([inert] *)')) {
        event.preventDefault();
        overviewShown = false;
      }
    } else if (history?.bisect && bisectPressed(event) && view === "history" && !showConflicts && !confirm.request && !start.sheet && !nav.quickOpen && !picker && !typing(event)) {
      // Bisecting: G, B and S answer for the commit under test, as the banner's tooltips say.
      event.preventDefault();
      bisectKey(bisectPressed(event)!);
    } else if (event.key === "Escape" && sideShown && !confirm.request && !event.defaultPrevented) {
      sideShown = false;
    } else if (view === "compare" && !showConflicts && event.key === "Escape" && !event.defaultPrevented
      && !event.repeat && !isImeEscape(event) && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
      && (!typing(event) || (event.target as HTMLElement).closest(".compare"))
      && !picker && !nav.quickOpen && windowCommandsFree()) {
      event.preventDefault();
      escapeCompare();
    } else if (logToolbar && event.key === "Escape" && !event.defaultPrevented && !isImeEscape(event)
      && !picker && !nav.quickOpen && windowCommandsFree() && operationScreen?.escape(event, operationSearch)) {
      event.preventDefault();
    } else if (event.key === "Escape" && submoduleSel && view === "history" && !confirm.request && !event.defaultPrevented) {
      submoduleSel = null;
    } else if (event.key === "Escape" && (oplog.compare || oplog.lost) && view === "history" && !confirm.request && !event.defaultPrevented) {
      oplog.compare = null;
      oplog.lost = null;
    } else if (event.key === "Escape" && expanded && view === "history" && !confirm.request && !event.defaultPrevented) {
      toggleExpanded();
    }
  }}
/>

{#snippet updateButton()}
  <button class="button small primary update-cta" data-tooltip={updates.notice.title}
    aria-label={`${updates.actionLabel}: ${updates.notice.title}. Open Updates settings`}
    onclick={openUpdates}>{updates.actionLabel}</button>
{/snippet}

{#snippet settingsButton()}
  <button class="toolbar-control" onclick={() => api.openSettings()} aria-label="Settings" data-tooltip={withKeys("Settings", combo("settings"))}>
    <LucideIcon name="settings" />
  </button>
{/snippet}

{#snippet mainMenuButton(compact: boolean)}
  <MainMenu bind:this={mainMenu} parts={() => menuForScreen()()} run={fromMenu} recent={recentFromMenu}
    cleared={() => welcome?.refresh()} extra={compact ? moreEntries : undefined}
    update={compact && updateInMore ? updates.notice.title : undefined} />
{/snippet}

{#snippet panelActions()}
  <div class="history-view-actions" role="group" aria-label={view === "stashes" ? "Stashes view" : "History view"}>
    <button class="bar-button" aria-label={graphLabel} aria-expanded={!expanded} disabled={detailsChrome.detailsHidden}
      data-tooltip={withKeys(graphLabel, combo("expand"))} onclick={toggleExpanded}>
      <LucideIcon name="panel-left" size={15} paneFilled={!expanded} />
    </button>
    <button class="bar-button" aria-label={diffLabel} aria-expanded={!detailsChrome.detailsHidden} disabled={expanded}
      data-tooltip={withKeys(diffLabel, combo("details"))} data-history-diff-toggle onclick={toggleHistoryDiff}>
      <LucideIcon name="panel-right" size={15} paneFilled={!detailsChrome.detailsHidden} />
    </button>
  </div>
{/snippet}

{#if overviewShown || !repo || !history}
  {#if tabStrip || !mac}
    <div class={["welcome-host", { mac }]}>
      {#if tabStrip}
        <div class="repo-tabs">
          {@render tabStrip(
            undefined,
            (pick) => { if (windowCommandsFree()) void openRecent(pick); },
            (path) => copyText(path, "Copied the repository path."),
            updates.actionLabel ? updateButton : undefined,
          )}
        </div>
      {/if}
      {#if !mac}
        <div class="home-actions" data-tauri-drag-region>
          {#if !tabStrip && updates.actionLabel}{@render updateButton()}{/if}
          {@render settingsButton()}
          {@render mainMenuButton(false)}
        </div>
      {/if}
      <div class="welcome-body">
        {@render welcomeScreen()}
      </div>
    </div>
  {:else}
    {@render welcomeScreen()}
  {/if}
  {#snippet welcomeScreen()}
    <Welcome bind:this={welcome} ready={launched && scope.isActive()} currentPath={repo?.path ?? null} onBack={repo && history ? () => (overviewShown = false) : undefined}
      loading={loading || openingPath} error={session.gone ? null : (error ?? settingsNote?.text ?? null)} onOpen={chooseRepo} onOpenPath={load}
      update={mac && !tabStrip && updates.actionLabel ? updateButton : undefined}
      onLocate={(path) => { void session.findFolder(path, load, () => { if (!openPath) overviewShown = false; }); }} gone={session.gone ? goneAside : undefined} />
  {/snippet}
  {#snippet goneAside()}
    {#if session.gone && goneShown}
      <FolderGone
        gone={session.gone}
        screen={goneShown}
        shown={shownPath}
        busy={loading || session.reconnecting}
        note={session.goneNote}
        onMain={() => session.goneMain(load)}
        onFind={() => session.gone && findFolder(session.gone.path)}
        onRetry={() => session.gone && load(session.gone.path)}
        onClose={() => closeTab ? closeTab() : session.goneClose()}
      />
    {/if}
  {/snippet}
{:else if !cold || view !== "history" || onChanges || showConflicts || fixing || splitting || searching || !canSwitch() || activity.running}
  <!-- Release idle history DOM while keeping navigation, reads and the tab session alive. -->
  <div class={["window", {
    narrow,
    mac,
    "side-shown": sideShown,
    "side-hidden": sideHidden && !narrow,
    sliding,
    "with-repo-tabs": !!tabStrip,
  }]} inert={buildingComparison && !!comparisonAnchor} bind:this={repoWindow}
    style:--sidebar-width={`${sidebarWidth}px`}>
    <button class="toolbar-control side-toggle" onclick={toggleSidebar} aria-label={sideOut ? "Hide sidebar" : "Show sidebar"} aria-expanded={sideOut} data-tooltip={withKeys(sideOut ? "Hide Sidebar" : "Show Sidebar", combo("sidebar"))}>
      <LucideIcon name="panel-left" size={16} />
    </button>
    {#if !showConflicts}
      <!-- Right-click Back or Forward to list places in that direction. -->
      <div class="joined steps" role="group" aria-label="Back and Forward">
        <button class="toolbar-control" onclick={goBack} oncontextmenu={(event) => showPlaces(event, false)} disabled={!stepBack} aria-label={stepBack ? `Back to ${stepBack}` : "Back"} data-tooltip={withKeys(stepBack ? `Back to ${stepBack}` : "Back", combo("back"))}>
          <LucideIcon name="chevron-left" size={16} />
        </button>
        <button class="toolbar-control" onclick={goForward} oncontextmenu={(event) => showPlaces(event, true)} disabled={!stepForward} aria-label={stepForward ? `Forward to ${stepForward}` : "Forward"} data-tooltip={withKeys(stepForward ? `Forward to ${stepForward}` : "Forward", combo("forward"))}>
          <LucideIcon name="chevron-right" size={16} />
        </button>
      </div>
    {/if}
    {#if narrow && sideShown}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div class="side-catcher" onclick={() => (sideShown = false)}></div>
    {/if}
    <Sidebar {revealFavorite} bind:this={sidebar} {repo} {history} {reads} {changesPhase} onRetry={retryRead} {selectedRow} showingChanges={onChanges} ctx={branchCtx!} onOpen={chooseRepo} onOpenPath={load} onWelcome={showRepositories}
      onPick={(id, missing, { keepSidebarOpen, openFileList } = {}) => {
        if (!keepSidebarOpen) sideShown = false;
        pick(id, missing, openFileList);
        if (!expanded && (!narrow || !keepSidebarOpen)) requestAnimationFrame(() => list?.focus());
      }}
      {run}
      view={view === "series" ? seriesBack : reviewing ? "reviews" : view}
      onCi={aside((status) => {
        ci.clearFilters(status);
        view = "ci";
        resolving = false;
      })}
      onView={(v) => {
        sideShown = false;
        if (v === "reviews") return openReviews();
        view = v;
        resolving = false;
        // History is the graph, also from Changes: with the commit picked before, else HEAD.
        if (v === "history" && selected === WORKTREE_ID) {
          setChangesExpanded(false);
          commitOnClean = false;
          const back = lastCommit && rowsById.has(lastCommit) ? lastCommit : headRow?.id;
          if (back) pick(back);
          else selected = null;
        }
        if (v === "history" && selected) requestAnimationFrame(() => list?.reveal(selected!));
      }}
      onChanges={aside(showChanges)}
      onPickStash={aside(openStash)}
      {editorButtonOff} {pullBlock} {pushBlock}
      onSync={(branch, kind) => sync(kind, undefined, undefined, branch)}
      onFetchRemote={fetchRemote}
      onCompare={aside(openCompare)}
      onEditStack={aside(openStack)}
      onPullRequest={aside(openPull)}
      submodule={pickedSubmodule?.path ?? null}
      onSubmodule={aside(showSubmodule)}
      onReload={reload}
      onActivity={history.remotes.length && remoteCtx ? showActivity : null}
    />
    {#if sideOut && !sliding}
      <button class="vertical-splitter sidebar-grip" data-tooltip="Drag to resize"
        onkeydown={event => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          event.stopPropagation();
          const next = sidebarWidth + (event.key === "ArrowLeft" ? -16 : 16);
          setSidebarWidth(clampSidebarWidth(Math.min(next, sidebarLimit)), dockedSplit);
        }}
        onpointerdown={startSidebarResize} aria-label="Resize sidebar"></button>
    {/if}
    {#if tabStrip}
      <div class="repo-tabs">
        {@render tabStrip(
          (event, extra) => { if (windowCommandsFree()) void sidebar?.repoMenu(event, true, extra); },
          (pick) => { if (windowCommandsFree()) void openRecent(pick); },
          (path) => copyText(path, "Copied the repository path."),
          updates.actionLabel ? updateButton : undefined,
        )}
      </div>
    {/if}
    <div class="main">
      <header bind:this={toolbarEl} class={{
        "has-search": (view === "history" || view === "file" || logToolbar) && !showConflicts,
        "log-toolbar": logToolbar,
        "history-search": view === "history" && !showConflicts,
        tight: contentWidth < (tabStrip ? TOOLBAR_MIN : NARROW),
        "has-update": !tabStrip && !narrow && !!updates.actionLabel,
      }} style:--search-balance={`${searchBalance}px`} data-tauri-drag-region>
        <div class="lead" bind:this={toolbarLeadEl} data-tauri-drag-region>
          {#if logToolbar}
            <div class="log-title" data-tauri-drag-region>
              <LucideIcon name="scroll-text" />
              <span>Operation Log</span>
            </div>
          {:else if view !== "history" || showConflicts}
            {#if showConflicts}
              <button class="button small files-toggle" bind:this={filesToggle} aria-expanded={filesVisible}
                data-tooltip={filesVisible ? "Hide files" : "Show files"} onclick={toggleConflictFiles}>
                <LucideIcon name="list" size={16}/>Files
              </button>
            {/if}
            <WindowTitle title={titleOf(repo, history)} steps={trailPath} onStep={goTo} />
          {/if}
          {#if !tabStrip}
            <button class="toolbar-control toolbar-picker repo-picker" onclick={(event) => sidebar?.repoMenu(event)} oncontextmenu={(event) => { event.preventDefault(); void sidebar?.repoMenu(event); }} aria-label={`Repository ${repo.name}`} aria-haspopup="menu" data-tooltip={`${repo.path}\n${branchCount} ${branchCount === 1 ? "branch" : "branches"}`}>
              <LucideIcon name="folder" color={history.trunk ? lane(0) : undefined} />
              <span>{repo.name}</span>
              <LucideIcon name="chevron-down" size={12} />
            </button>
          {/if}
          {#if repo.restricted.length}
            <RestrictedBadge findings={repo.restricted} onTrust={() => session.trust()} />
          {/if}
          <!-- File History and Browse Files hide the branch picker. The editor shortcut still opens the checkout. -->
          {#if showBranchPicker || showEditorButton}
            <div class="joined branch" role="group" aria-label={showEditorButton ? "Repository tools" : "Branch"} data-tauri-drag-region>
              {#if showEditorButton}
                <button class="toolbar-control open-editor" bind:this={editorButton}
                  onclick={() => !editorButtonOff && api.openRepositoryInEditor().catch((err) => confirm.fail(err))}
                  aria-disabled={editorButtonOff}
                  aria-label="Open Repository in Editor"
                  data-tooltip={folderEditorName ? `Open in ${folderEditorName}`
                    : editorButtonOff ? "No installed editor can open repository folders"
                    : "Open Repository in Editor"}>
                  <LucideIcon name="code-xml" />
                </button>
              {/if}
              {#if showBranchPicker}
                <BranchPicker bind:this={branchPicker} {history} {colorOf} onPick={(name) => branchCtx && run(switchRequest(branchCtx, name))} />
                {#if !narrow}
                  <button class="toolbar-control" onclick={newBranch} aria-label="New branch" data-tooltip={history.head.branch ? "New Branch…" : "Create a branch at HEAD…"}>
                    <LucideIcon name="git-branch-plus" />
                  </button>
                  <button class="toolbar-control" bind:this={compareButton} aria-label="Custom Comparison"
                    aria-haspopup="dialog" aria-expanded={buildingComparison} data-tooltip="Custom Comparison…"
                    onclick={() => buildingComparison = true}>
                    <LucideIcon name="git-compare-arrows" />
                  </button>
                {/if}
              {/if}
            </div>
          {/if}
          {#if view === "file" && !showConflicts}
            <div class="segmented" role="radiogroup" aria-label="File history mode">
              <button role="radio" aria-checked={nav.fileMode === "changes"} class={{ on: nav.fileMode === "changes" }} onclick={() => (nav.fileMode = "changes")}>Changes</button>
              <button role="radio" aria-checked={nav.fileMode === "blame"} class={{ on: nav.fileMode === "blame" }} onclick={() => (nav.fileMode = "blame")}>Blame</button>
            </div>
          {/if}
          {#if showConflicts}
            <button class="toolbar-control" onclick={() => (resolving = false)} data-tooltip={view === "stashes" ? "Back to Stashes" : "Back to the commit graph"}>
              <LucideIcon name="chevron-left" />{view === "stashes" ? "Stashes" : "History"}
            </button>
          {/if}
        </div>
        <div class="center" bind:this={toolbarCenterEl} data-tauri-drag-region>
          {#if logToolbar && !recoveryFiles}
            {const reflog = $derived(oplog.screen.tab === "reflog")}
            {const deep = $derived(oplog.screen.tab === "deep")}
            {const filters = $derived(oplog.screen[oplog.screen.tab].filters)}
            {const placeholder = $derived(deep ? "Search SHA or description"
              : reflog ? "Search SHA, author or message" : "Search operations, branches or SHA")}
            <div class="search-control log-search">
              <LucideIcon name="search" size={13} />
              <input bind:this={operationSearch} value={filters.text} aria-label={deep ? placeholder : reflog ? "Search reflog" : "Search operations"} data-tooltip={withKeys("Find in Operation Log", combo("find"))}
                {placeholder} spellcheck="false" autocomplete="off"
                oninput={e => searchLog(e.currentTarget.value, true)}
                onkeydown={e => {
                  if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229 && !e.metaKey && !e.ctrlKey && !e.altKey) {
                    e.preventDefault();
                    operationScreen?.focusRow();
                  }
                }} />
              {#if filters.text}
                <button class="clear" aria-label="Clear search" onclick={() => {
                  searchLog("");
                  operationSearch?.focus();
                }}><LucideIcon name="x" size={14} /></button>
              {/if}
            </div>
          {:else if view === "file" && !showConflicts}
            <FindField bind:this={findField} />
          {/if}
          {#if view === "history" && !showConflicts}
            <SearchField bind:this={searchField} onLeave={() => list?.focus()} rows={history.rows} {matches} {selected} onGo={jump} />
          {/if}
        </div>
        <div class="trail" bind:this={toolbarTrailEl} data-tauri-drag-region>
          {#if !showConflicts && (view === "history" || view === "file") && trail.places[trail.at - 1]?.view === "favorites"}
            <button class="toolbar-control" onclick={goBack} data-tooltip="Back to Favorites">
              <LucideIcon name="arrow-left" size={14} />Favorites
            </button>
          {/if}
          {#if error && !updateInMore}<span class="error" role="alert">{error}</span>{/if}
          {#if showStatusLine}
            <StatusLine
              {history}
              compact={narrow || compactHistoryToolbar || (!tabStrip && !!updates.actionLabel)}
              showFileCount={!compactHistoryToolbar}
              {changesPhase}
              counts={worktreeCounts?.reading === history.snapshot ? worktreeCounts.counts : null}
              {reads}
              onRetry={retryRead}
              color={headColor}
              onChanges={showChanges}
              onPush={() => sync("push")}
              onPull={(mode) => sync("pull", mode)}
              onFetch={() => sync("fetch")}
              onTheirs={(upstream) => openCompare(compareRef("local", history!.head.branch!), compareRef("remote", upstream), "split")}
              onPublish={publishToGitHub}
              onPublishGitLab={labSignedIn ? publishToGitLab : null}
            />
          {/if}
          {#if history.remotes.length && remoteCtx}
            <SyncButtons
              {history}
              bind:fetchButton
              compact={compactSync}
              color={headColor}
              remote={remoteCtx}
              {pullBlock}
              {pushBlock}
              bind:why
              onSync={(kind) => sync(kind)}
              onFixFetch={fixFetch}
              onRetryFetch={(item) => backgroundFetch(false, item.pausedRemote, item.pausedTarget)}
              onReload={reload}
              onFix={fixSync}
            />
          {:else if logToolbar}
            <button class="toolbar-control" aria-label="Reload" data-tooltip={withKeys("Reload", combo("reload"))} onclick={() => reload()}>
              <LucideIcon name="refresh-cw" />
            </button>
          {:else if history.head.branch && history.head.commit && !compactSync}
            <button class="toolbar-control" onclick={publishToGitHub} data-tooltip="Make a repository on GitHub and push {history.head.branch} there">
              <LucideIcon name="upload" />
              Publish to GitHub
            </button>
            {#if labSignedIn}
              <button class="toolbar-control" onclick={publishToGitLab} data-tooltip="Make a project on GitLab and push {history.head.branch} there">
                <LucideIcon name="upload" />
                Publish to GitLab
              </button>
            {/if}
          {/if}
          {#if view === "pull" && shownPull && !showConflicts}
            {const lab = $derived(pullForge === "gitlab")}
            <button
              class="toolbar-control"
              onclick={() => void (lab ? api.openGitLab(shownPull!.htmlUrl) : api.openGitHub(shownPull!.htmlUrl)).catch(() => {})}
              data-tooltip={lab ? "Open the merge request on GitLab" : "Open the pull request on GitHub"}
            >
              <LucideIcon name="external-link" />
              Open on {lab ? "GitLab" : "GitHub"}
            </button>
          {/if}
          {#if logToolbar || (history.remotes.length && remoteCtx) || (history.head.branch && history.head.commit && !compactSync) || (view === "pull" && shownPull && !showConflicts)}
            <span class="divider"></span>
          {/if}
          <!-- Undo and Fix a Mistake: the two ways back, side by side. -->
          <div class="joined" role="group" aria-label="Undo">
            <OperationLog
              copy={copyText}
              {version}
              repo={repo.name}
              run={(request) => void run(request)}
              onShow={showMove}
              onBranch={branchAtMove} onRestore={recoverStash}
              onCompare={compareStep}
              onSeries={seriesOfStep}
            />
            <button class="toolbar-control" onclick={() => openFixes()} aria-label="Fix a mistake" data-tooltip={withKeys("Fix a Mistake…", combo("fixMistake"))}>
              <LucideIcon name="life-buoy" />
            </button>
          </div>
          <span class="divider"></span>
          {#if narrow && mac}
            <button
              class={["toolbar-control", { "update-available": !!updateInMore }]}
              bind:this={moreButton}
              onclick={(event) => {
                const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
                moreMenu = moreMenu ? null : { x: box.left, y: box.bottom + 6 };
              }}
              aria-label={updateInMore ? `More: ${updates.notice.title}` : "More"}
              aria-haspopup="menu"
              aria-expanded={!!moreMenu}
              data-tooltip={updateInMore ? updates.notice.title
                : showBranchPicker ? "New Branch, Custom Comparison, Console, Settings" : logToolbar ? "New Branch, Console, Settings" : "Console, Settings"}
            >
              <LucideIcon name="ellipsis" />
            </button>
          {:else if !narrow}
            <div class="joined" role="group" aria-label="Console and commands">
              <button class="toolbar-control" onclick={() => api.openConsole()} aria-label="Console" data-tooltip={withKeys("Console", combo("console"))}>
                <LucideIcon name="square-terminal" />
              </button>
              <button class="toolbar-control" onclick={() => { nav.quickOpen = false; picker = { kind: "commands", initial: "Custom:" }; }} aria-label="Run Command" data-tooltip="Run or manage custom commands">
                <LucideIcon name="terminal" />
              </button>
            </div>
            <span class="divider"></span>
            {#if mac}
              {@render settingsButton()}
            {:else}
              {#if !tabStrip && updates.actionLabel}{@render updateButton()}{/if}
              <div class="joined">
                {@render settingsButton()}
                {@render mainMenuButton(false)}
              </div>
            {/if}
          {:else}
            {@render mainMenuButton(true)}
          {/if}
          {#if mac && !tabStrip && !narrow && updates.actionLabel}{@render updateButton()}{/if}
        </div>
      </header>
      {#if error && updateInMore}<div class="toolbar-error" role="alert">{error}</div>{/if}
      {#if searching}
        <SearchBar
          {history}
          count={matches.length}
          older={olderMatches.length}
          loading={!!paging}
          onLoadOlder={() => olderMatches.length && loadOlder(olderMatches[olderMatches.length - 1])}
          copy={(text) => copyText(text, "Copied the command.")}
          {named}
          onObject={(item) => void actOn(item, { id: "show", label: "Show in History" })}
          onObjects={() => named && openObjects(named.kind, search.parsed.text)}
        />
      {/if}
      {#if showStatusLine}
        {const t = $derived(history.tracking)}
        {const tip = $derived(([t && t.behind > 0 && "fetchedOnly", t && t.ahead > 0 && !t.rewritten && "localCommits"] as const).find((id) => id && tips.shows(id)))}
        {#if tip}<TipCard id={tip} wide />{/if}
      {/if}
      {#if operation && branchCtx}
        {const op = $derived(operation)}
        <OperationBanner
          {op}
          color={op.branch ? colorOf(op.branch) : headColor}
          resolving={showConflicts}
          onResolve={() => (resolving = true)}
          onAbort={() => run(abortRequest(branchCtx!, op))}
          onSkip={() => run(skipRequest(branchCtx!, op))}
          onContinue={() => run(resumeOperation(scope, branchCtx!, op))}
        />
      {:else if !history.bisect && !history.head.branch && history.head.commit && branchCtx}
        <DetachedBanner {history} back={backTo} onBack={() => backTo && run(switchRequest(branchCtx!, backTo))} onKeep={newBranch} />
        <TipCard id="detached" wide />
      {/if}
      {#if history.bisect && branchCtx}
        {const bisect = $derived(history.bisect)}
        <BisectBanner.component
          {bisect}
          lookup={(id) => rowsById.get(id)}
          onStop={() => run(bisectResetRequest(branchCtx!, bisect))}
          onFinish={() => run(bisectResetRequest(branchCtx!, bisect))}
          onSkip={() => bisectKey("skip")}
          onGood={() => bisectKey("good")}
          onBad={() => bisectKey("bad")}
          onShow={pick}
          copy={(text, said) => copyText(text, said)}
        />
      {/if}
      {#if lfs.missing && !lfs.dismissed}
        <LfsBanner repoName={repo.name} run={(request) => void run(request)} />
      {/if}
      {#if showConflicts && operation}
        {#key repo.path}
          <ConflictsView.component bind:this={conflictView} {filesVisible} drawer={filesDrawer} closeDrawer={closeFilesDrawer}
            folder={repo.path} {history} op={operation} {colorOf} {version} {run} {refresh} />
        {/key}
      {:else if view === "favorites"}
        {#key repo.path}
          <FavoritesView.component bind:this={favoritesView} bind:position={favoritePosition}
            width={contentWidth} {history} repo={repo.name} {reload} onHistory={showFavorite} copy={copyText}
            actions={{ ctx: branchCtx!, version, run, lookup: id => rowsById.get(id),
              compare: (base, target) => openCompare(base, target, "tips"),
              canSplit: id => !operation && headStack.has(id) && rowsById.get(id)?.parents.length === 1,
              split: (row, path) => { if (!operation) openSplit(row, path); },
              unshallow: history.shallow && history.defaultRemote ? () => run(unshallowRequest(history!.defaultRemote!)) : null }} />
        {/key}
      {:else if view === "file" && nav.file}
        {#key JSON.stringify([repo.path, nav.file.path, nav.file.base])}
          <FileHistoryView.component {history} path={nav.file.path} base={nav.file.base} start={nav.file.commit} lookup={(id) => rowsById.get(id)} copy={(text) => copyText(text, `Copied ${text.length > 40 ? "the command" : text}.`)} {version} />
        {/key}
      {:else if view === "browse" && browsing}
        {#key repo.path}
          <BrowseView.component
            bind:this={browseView}
            rev={browsing.rev}
            snapshot={browsing.snapshot}
            origin={browsing.origin}
            label={browsing.label}
            path={browsing.path}
            line={browsing.line}
            lookup={(id) => rowsById.get(id)}
            copy={copyText}
            onPath={(path) => browsing && (browsing = { ...browsing, path, line: undefined })}
            {version}
            panelWidth={shownPanelWidth}
            {panelMaxWidth}
            onGrip={startResize}
          />
        {/key}
      {:else if view === "compare"}
        {#key repo.path}
          <CompareView.component
            bind:this={compareScreen}
            {history}
            base={comparing.base}
            target={comparing.target}
            mode={comparing.mode}
            bind:layout={compareLayout}
            onResize={(delta) => setPanelWidth(resizedPanel(shownPanelWidth - delta))}
            {version}
            {colorOf}
            lookup={(id) => rowsById.get(id)}
            canSplit={(id) => !operation && headStack.has(id) && rowsById.get(id)?.parents.length === 1}
            onSplit={(row, path) => openSplit(row, path)}
            request={compareRequest} onReady={comparisonReady} onFailed={() => pendingComparison = null}
            workingVersion={typeof comparing.target === "string" ? 0 : loader.comparisonRevision(comparing.target.scope)}
            custom={comparing.custom} onChange={changeComparison}
            copy={(text) => copyText(text, "Copied the command.")}
            panelWidth={shownPanelWidth}
            onGrip={startResize}
          />
        {/key}
      {:else if view === "series" && seriesQuery}
        {#key repo.path}
          <SeriesView.component
            query={seriesQuery}
            {version}
            {colorOf}
            trunk={history?.trunk ?? null}
            lookup={(id) => rowsById.get(id)}
            onBranch={(name) => {
              const b = seriesQuery?.branches.find((x) => x.branch === name);
              if (seriesQuery && b) seriesQuery = { ...seriesQuery, ...b };
            }}
            copy={(text) => copyText(text, "Copied the command.")}
          />
        {/key}
      {:else if view === "ci"}
        {#key ci.target}
          <CiView.component {ci} branch={history.head.branch} openHistory={openCiHistory} openReview={openCiReview} openSource={openCiSource} />
        {/key}
      {:else if view === "reviews" && branchCtx}
        {#key repo.path}
          <ReviewsView.component ctx={branchCtx} {colorOf} {run} onOpen={(pull, forge) => openPull(pull.head, pull.number, forge)} />
        {/key}
      {:else if view === "pull" && pullBranch && branchCtx}
        {#key repo.path}
          <PullRequestView.component
            branch={pullBranch}
            number={pullNumber}
            forge={pullForge}
            {history}
            ctx={branchCtx}
            {colorOf}
            {version}
            {reviewRefresh}
            {run}
            onBranch={(name) => ((pullBranch = name), (pullNumber = null))}
            copy={(text) => copyText(text, `Copied ${text.length > 40 ? "it" : text}.`)}
            onSeries={openSeries}
          >
            {#snippet ciLink(number, sha)}
              {#if sameReviewProject && pullForge === ci.target?.provider}
                <CiRunLink {ci} {sha} review={number} rows={reviewRuns(ci.runs, pullForge, number)} open={openCiRun} />
              {/if}
            {/snippet}
          </PullRequestView.component>
        {/key}
      {:else if view === "stack" && branchCtx}
        {#key repo.path}
          <EditStackView.component workdir={repo.path} branch={stackBranch} ctx={branchCtx} {colorOf} {version} {run} onClose={() => (view = "history")} onSeries={seriesOfLastStep} />
        {/key}
      {:else if view === "local"}
        {#key repo.path}
          <LocalHistoryView.component color={headColor} {version} />
        {/key}
      {:else if view === "oplog"}
        {#key repo.path}
          <OperationLogScreen bind:this={operationScreen} {version} {colorOf} {moveColor} branchName={history.head.branch} lookup={id => rowsById.get(id)} repo={repo.name} {run}
            onShow={showMove} onBranch={branchAtMove} onRestore={recoverStash} onCompare={compareStep} onSeries={seriesOfStep}
            copy={copyText} onCommit={id => pick(id, notInHistory(id))}
            onBranchAt={id => { if (branchCtx) void run(newBranchRequest(branchCtx, undefined, id, false)); }} />
        {/key}
      {:else if view === "stashes" && branchCtx}
        {#key repo.path}
          <StashesView jump={stashJump} jumpIndex={stashJumpIndex} {panelActions} {expanded} hidden={detailsChrome.detailsHidden} {showDetails}
            showList={() => setChangesExpanded(false)} onHistory={(id) => { setChangesExpanded(false); pick(id, notInHistory(id)); }}
            onRecover={recoverDeletedStash} bind:this={stashesView} {history} ctx={branchCtx} {colorOf} bind:selected={stashSel} {version} {run} copy={(text) => copyText(text, `Copied ${text.length > 40 ? "it" : text}.`)} panelWidth={shownPanelWidth} onGrip={startResize} />
        {/key}
      {:else}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class={["content", { expanded }]} bind:this={content} onkeydown={paneKeys}>
        <section class="history" aria-label="Commit history" aria-hidden={expanded}>
          {#snippet graphContext()}
            {#if found?.only}
              <span class="graph-context">Matching commits · graph hidden</span>
            {:else if focusOnly && history?.focus}
              {const hidden = $derived(history.rows.length - history.focus.rows.length)}
              <span class="graph-context">{history.head.branch ?? "HEAD"}{history.trunk && history.head.branch !== history.trunk ? ` with ${history.trunk}` : ""}&nbsp;· {hidden.toLocaleString()} {hidden === 1 ? "commit" : "commits"} hidden</span>
            {/if}
          {/snippet}
          <div class="graph-header" style:--graph-left={`${GRAPH_FIRST_LANE_X}px`}>
            <div class="graph-top">
              {#if cleanWorktree}
                <div class="history-clean" style:visibility={showCleanWorktree ? undefined : "hidden"}
                  aria-busy={changesPhase === "loading"}>
                  <LucideIcon name="check" size={13} />
                  <span>No uncommitted changes</span>
                </div>
              {:else}
                {@render graphContext()}
              {/if}
              <div class="graph-actions">
                {#if !found?.only}
                  <button
                    class={["focus-toggle", { on: focusOnly }]}
                    aria-pressed={focusOnly}
                    onclick={() => setFocusOnly(!focusOnly)}
                    data-tooltip={focusOnly ? "Show All Branches" : `Show only ${history.head.branch ?? "HEAD"}, its upstream and ${history.trunk ?? "its base"}`}
                  >
                    <LucideIcon name="git-branch" size={13} />
                    <span>Current Branch Only</span>
                  </button>
                {/if}
                <div class="graph-tools">
                  {#if !found?.only}<GraphLegend {history} shown={graphHistory!} onShow={jump} />{/if}
                  {#if showInlineFiles}
                    <CollapseFilesButton label="Collapse All File Lists" disabled={!list?.hasOpenFiles()} onclick={() => openFiles.clear()} />
                    <FileListMode />
                  {/if}
                </div>
                {#if detailsChrome.detailsHidden}{@render panelActions()}{/if}
              </div>
            </div>
            {#if cleanWorktree}{@render graphContext()}{/if}
            {#if history.truncated && !found?.only}<span class="graph-note" data-tooltip="Latest {history.loaded.toLocaleString()} commits · older ones load as you scroll">Latest {history.loaded.toLocaleString()} commits · scroll for older</span>{/if}
          </div>
          {#snippet inlineFiles(row: HistoryRow, viewport: HistoryFilesViewport, title: HistoryFileTitle)}
            {#if row.worktree}
              {@render worktreeFiles?.(viewport, title)}
            {:else}
              {@render commitFiles.get(row.id)?.(viewport, title)}
            {/if}
          {/snippet}
          {#key repo.path}
            <HistoryList
              bind:this={list}
              history={graphHistory!}
              {selected}
              {graphSelection}
              onSelect={select}
              onToggle={toggleHistoryFiles}
              onOpenChanges={showHistoryChanges}
              onCommit={commitFromHistory}
              onNewChangelist={createChangelist}
              expandedIds={openFiles}
              {filterTriggers}
              files={showInlineFiles ? inlineFiles : undefined}
              onScroll={(position) => { if (scope.isActive()) navigation.scroll = position; }}
              menuFor={commitMenu}
              linkFor={(id) => api.commitLink(repo.path, id)}
              copyLink={(url) => copyText(url, "Copied the commit link.")}
              {found}
              {outsideMatch}
              {paging}
              onMore={() => loadOlder()}
              onUnshallow={history.defaultRemote ? () => run(unshallowRequest(history!.defaultRemote!)) : null}
              onClearSearch={() => search.clear()}
              pointed={lens.pointed}
            >
              {#snippet favorite(row)}
                {const target = $derived(historyTarget(favorites, row))}
                {#if target}<FavoriteStar {target} placement="graph"/>{/if}
              {/snippet}
            </HistoryList>
          {/key}
        </section>
        {#if !detailsChrome.detailsHidden || showInlineFiles}
        <aside class={["panel", { "details-hidden": detailsChrome.detailsHidden }]}
          style:width={expanded ? null : `${shownPanelWidth}px`}
          style:max-width={expanded ? null : panelMaxWidth}
          aria-label="Commit details">
          {#if !expanded}
            <button class="vertical-splitter" data-tooltip="Drag to resize" tabindex="-1" onpointerdown={startResize} aria-label="Resize commit details"></button>
          {/if}
          {#snippet searchNote()}
            {#if offSearch}
              <div class="off-search" role="status">
                <LucideIcon name="search" size={14} />
                <span class="grow">{matches.length ? "This commit doesn't match the search." : "No commit matches the search."} It stays here from before.</span>
                <button class="button small" onclick={() => search.clear()}>Clear Search</button>
              </div>
            {/if}
          {/snippet}
          {#if panelLabel}
            <!-- In line with the graph's column bar: what the panel shows, and the room it takes. -->
            <div class="columns panel-bar">
              <span class="what">{panelLabel}</span>
              {@render panelActions()}
            </div>
            {@render searchNote()}
          {/if}
          <div class="panel-body">
          <!-- A new repository starts the panels from scratch. -->
          {#key repo.path}
            {#if pickedSubmodule}
              <SubmodulePanel.component
                sub={pickedSubmodule}
                subs={history.submodules}
                repoPath={repo.path}
                {version}
                run={(request) => void run(request)}
                onClose={() => (submoduleSel = null)}
                onRetry={() => retryRead("submodules")}
              />
            {:else if oplog.compare}
              <SnapshotPanel.component
                entry={oplog.compare.entry}
                after={oplog.compare.after}
                color={headColor}
                {version}
                copy={(text) => copyText(text, "Copied the command.")}
                run={(request) => void run(request)}
                onClose={() => (oplog.compare = null)}
              />
            {:else if oplog.lost}
              <!-- Keep the entry stable while a refresh removes the lost panel. -->
              {#each oplog.lost ? [oplog.lost] : [] as lost (lost.id)}
                <LostCommitPanel.component
                  entry={lost}
                  color={moveColor(lost)}
                  lookup={(id) => rowsById.get(id)}
                  onSelect={selectFromLost}
                  onBranch={branchAtMove} onRestore={recoverStash}
                  onCompare={history.head.commit ? () => openCompare(history!.head.commit!, lost.id, "tips") : undefined}
                  onPick={branchCtx && !operation && !history.bisect ? () => run({ ...cherryPickRequest(branchCtx!, lostRow(lost, moveColor(lost))), always: true }) : undefined}
                  onClose={() => (oplog.lost = null)}
                />
              {/each}
            {/if}
            {#if onChanges || openFiles.has(WORKTREE_ID) || creatingChangelist}
              <ChangesPanel
                bind:this={changesPanel}
                repo={repo.path}
                row={rowsById.get(WORKTREE_ID) ?? null}
                branch={history.head.branch}
                head={headRow}
                onSelect={chainJump}
                historyOpen={openFiles.has(WORKTREE_ID)}
                graphHidden={expanded}
                showDetails={onChanges}
                onActivate={() => activateHistoryFile(WORKTREE_ID)}
                bind:filesInHistory={worktreeFiles}
                bind:filterTrigger={() => filterTriggers.get(WORKTREE_ID), (trigger) => setFilterTrigger(WORKTREE_ID, trigger)}
                restoreFile={onChanges && historyRestore?.id === WORKTREE_ID ? historyRestore : null}
                onFileSelection={(selection) => { historyFile = { id: WORKTREE_ID, selection }; }}
                pushed={publishedHead}
                pushBlocked={pushBlock?.title ?? null}
                onPush={pushAfterCommit}
                locked={headRow && lockedCommit(history, headRow) ? history.head.branch : null}
                changes={history.changes}
                snapshot={history.snapshot}
                changesRevision={loader.changesRevision}
                showSummary={!showStatusLine}
                onCounts={(reading, counts) => (worktreeCounts = { reading, counts })}
                searchNote={panelLabel ? undefined : searchNote}
                panelActions={panelLabel ? undefined : panelActions}
                onChanged={(read) => read === "index" ? loader.refreshQuietly() : read === "sync" ? loader.refreshForSync() : refresh()}
                onIndexChanged={() => loader.refreshIndex()}
                operationInProgress={!!operation}
                onResolve={operation ? () => (resolving = true) : undefined}
              />
            {/if}
            {#each commitPanels as row (row.id)}
              <CommitPanel {revealFavorite} alignReplacements fullWidthOneSided {row} childIds={childrenOf.get(row.id) ?? []} lookup={(id) => rowsById.get(id)} onSelect={chainJump} trunk={history.trunk} remotes={history.remotes} localTags={history.localTags} {version}
                panelActions={panelLabel ? undefined : panelActions}
                searchNote={panelLabel ? undefined : searchNote}
                inHistory={showInlineFiles && (!focusIds || focusIds.has(row.id) || outsideMatchId === row.id)}
                showDetails={activeCommit?.id === row.id}
                onActivate={() => activateHistoryFile(row.id)}
                bind:filterTrigger={() => filterTriggers.get(row.id), (trigger) => setFilterTrigger(row.id, trigger)}
                bind:filesInHistory={() => commitFiles.get(row.id), (files) => {
                  if (files) commitFiles.set(row.id, files);
                  else commitFiles.delete(row.id);
                }}
                restoreFile={historyRestore?.id === row.id ? historyRestore : null}
                onFileSelection={(id, selection) => { if (selected === id) historyFile = { id, selection }; }}
                inHead={(id) => ancestors(history!, history!.head.commit).has(id)}
                onSplit={!operation && headStack.has(row.id) && row.parents.length === 1 ? (path) => openSplit(row, path) : null}
                onUnshallow={history.shallow && history.defaultRemote ? () => run(unshallowRequest(history!.defaultRemote!)) : null}
                find={found?.mode === "code" ? found.text : null}
                foundFiles={found?.hits.get(row.id) ?? []}
                foundText={found?.text ?? null}
              >
                {#snippet ciLink()}
                  <CiRunLink {ci} sha={row.id} rows={historyRuns(ci.runs, row.id)} open={openCiRun} />
                {/snippet}
              </CommitPanel>
            {/each}
          {/key}
          </div>
        </aside>
        {/if}
      </div>
      {/if}
    </div>
  </div>
  {#if buildingComparison && comparisonAnchor}
    <CustomComparison anchor={comparisonAnchor} {history} name={repo.name} last={lastComparison} recent={recents}
      onCompare={submitComparison} onClose={closeBuilder} />
  {/if}
  {#if moreMenu && narrow}
    <Menu x={moreMenu.x} y={moreMenu.y} label="More" entries={moreEntries()} onClose={() => (moreMenu = null)} />
  {/if}
  {#if ciFallback && ci.target && view === "ci"}
    <Menu {...ciFallback} label="Open on provider" onClose={() => (ciFallback = null)} />
  {/if}
  {#if placesMenu}
    <Menu x={placesMenu.x} y={placesMenu.y} label="Places" entries={placesMenu.entries} onClose={() => (placesMenu = null)} />
  {/if}
  {#if nav.quickOpen}
    <QuickOpen
      commit={selectedRow && !selectedRow.worktree ? { id: selectedRow.id, summary: selectedRow.summary } : null}
      initial={quickInitial}
      onClose={() => ((nav.quickOpen = false), (quickInitial = ""))}
      onCommands={(query) => {
        nav.quickOpen = false;
        quickInitial = "";
        picker = { kind: "commands", initial: query };
      }}
    />
  {/if}
  {#if splitting}
    {const { row, path } = $derived(splitting)}
    <SplitSheet.component
      commit={{ id: row.id, summary: row.summary }}
      color={headColor}
      picks={path ? new Map([[path, { whole: true }]]) : undefined}
      button="Split…"
      onDone={(split, files) => {
        // Read before closing the sheet, while the derived row still has its source.
        const commit = row;
        splitting = null;
        if (branchCtx) void run(splitRequest(branchCtx, commit, split, files));
      }}
      onClose={() => (splitting = null)}
    />
  {/if}
  {#if fixing}
    {const fc = $derived(fixing)}
    <FixSheet.component
      choices={fixChoices(fc, fixBusy)}
      summary={fixStateLine(fc)}
      onPick={(id) => pickFix(fc, id)}
      onClose={() => (fixing = null)}
    />
  {/if}
{/if}
{#if favorites.form && repo}
  {#key favorites.form}
    <AddFavoriteSheet form={favorites.form} repo={repo.name} {history} {reload} reveal={revealFavorite} hidden={hiddenFavorite}/>
  {/key}
{/if}
<ConfirmSheet
  repo={repo?.name ?? ""}
  branch={history?.head.branch ?? operation?.branch ?? null}
  color={headColor}
  toastBottom={showConflicts ? Math.max(72, (conflictView?.footerHeight() ?? 0) + 16) : 16}
  toastTop={tabStrip ? 92 : mac ? 48 : 52}
  toastInsetLeft={repo && history && !overviewShown && !narrow && !sideHidden ? sidebarWidth : 0}
  toastHeader={toolbarEl ?? null}
  toastAnchor={toolbarCenterEl ?? null}
/>
{#if session.trustAsk}
  <TrustSheet name={session.trustAsk.name} findings={session.trustAsk.findings} opening={session.trustAsk.opening} home={start.info?.home ?? ""} onAnswer={session.trustAsk.answer} />
{/if}
<ThemePicker bind:this={themePicker} {windowShortcut} />
{#if picker?.kind === "commands"}
  <CommandPalette
    items={paletteCommands()}
    initial={picker.initial}
    placeholder="Type the name of a command to run"
    empty={() => "No matching commands"}
    onClose={() => (picker = null)}
    onFiles={repo && history
      ? (query) => {
          picker = null;
          quickInitial = query;
          nav.quickOpen = true;
        }
      : undefined}
  />
{:else if picker?.kind === "objects" && history}
  <ObjectPicker {history} tilde={shownPath} first={picker.first} initial={picker.query} {colorOf} onAct={(item, action) => void actOn(item, action)} onClose={() => (picker = null)} />
{:else if picker?.kind === "recent"}
  {const pick = $derived(picker.pick)}
  <CommandPalette
    commands={false}
    items={[
      ...(pick ? [{ id: "browse", title: "Open Local Repository…", run: () => void chooseRepo(pick) }] : []),
      ...picker.repos.map((r) => ({ id: r.path, title: r.name, detail: r.path, run: () => pick ? pick(r.path) : void load(r.path) })),
    ]}
    placeholder="Open a recent repository"
    empty={(query) => (query.trim() ? `No recent repository matches “${query.trim()}”.` : "No other repositories opened lately.")}
    onClose={() => (picker = null)}
  />
{/if}
{#if start.sheet?.kind === "clone"}
  <CloneSheet.component url={start.sheet.url} onDone={started} onClose={() => (start.sheet = null)} />
{:else if start.sheet?.kind === "new"}
  <NewRepoSheet.component folder={start.sheet.folder} onDone={started} onClose={() => (start.sheet = null)} />
{/if}


<style>
  .window {
    --toolbar-height: 44px;
    --window-controls-height: var(--toolbar-height);
    --toolbar-control-height: 28px;
    position: relative;
    height: 100%;
    color: var(--text);
  }
  .window,
  .welcome-host {
    --repo-tabs-height: 46px;
  }
  .window.mac,
  .window.with-repo-tabs {
    --window-controls-height: var(--repo-tabs-height);
  }
  .main {
    position: absolute;
    left: var(--sidebar-width);
    top: 0;
    right: 0;
    bottom: 0;
    display: flex;
    flex-direction: column;
  }
  /* Only the window chrome needs this width. Keep each drag frame out of the
     inherited styles of the diff, graph and branch list. */
  .main > :global(*),
  .window > :global(nav > *) {
    --sidebar-width: initial;
  }
  /* Keep the window controls centered on their row while the sidebar moves. */
  .window :is(.side-toggle, .steps) {
    position: absolute;
    z-index: 22;
    top: calc((var(--window-controls-height) - var(--toolbar-control-height)) / 2);
  }
  .window .side-toggle {
    left: 14px;
    width: var(--toolbar-control-height);
    padding: 0;
  }
  .window.mac .side-toggle {
    left: 90px;
  }
  .side-toggle :global(svg) {
    transform: scaleY(0.875);
  }
  .window .steps {
    left: 56px;
    gap: 5px;
  }
  .window.mac .steps {
    left: 132px;
  }
  .window:not(.narrow, .side-hidden) .steps {
    /* Two 32px buttons, a 5px gap and 6px before the sidebar divider. */
    left: calc(var(--sidebar-width) - 75px);
  }
  .sidebar-grip {
    left: calc(var(--sidebar-width) - 4px);
  }
  .window.narrow .sidebar-grip {
    z-index: 23;
  }
  .window.sliding > :global(nav),
  .window.sliding .steps,
  .window.sliding .main,
  .window.sliding header {
    transition:
      transform 0.22s ease,
      left 0.22s ease,
      padding-left 0.22s ease;
  }
  .window.sliding .repo-tabs {
    transition: margin-left 0.22s ease;
  }
  .window.sliding .repo-tabs > :global(.strip) {
    transition: padding-left 0.22s ease;
  }
  .sidebar-grip:global([data-resizing]) ~ .main {
    transition: none;
  }
  .window.sliding :global(aside.panel) {
    transition: width 0.22s ease;
  }
  /* A hidden sidebar, or a narrow window, gives the content the whole width. */
  .window.narrow .main,
  .window.side-hidden .main {
    left: 0;
  }
  /* A narrow window opens its drawer without the wide layout's sliding class. */
  .window.narrow > :global(nav) {
    z-index: 21;
    background: linear-gradient(var(--side), var(--side)), var(--win);
    transition: transform 0.22s ease;
  }
  :global(:root[data-background="on"]:not([data-transparency="reduce"], [data-contrast="more"])) .window.narrow > :global(nav) {
    background: color-mix(in srgb, var(--theme-sidebar, var(--side-base)) var(--sidebar-glass-narrow-fill, 62%), transparent);
    -webkit-backdrop-filter: var(--sidebar-glass-backdrop, blur(24px) saturate(175%));
    backdrop-filter: var(--sidebar-glass-backdrop, blur(24px) saturate(175%));
  }
  .window.narrow:not(.side-shown) > :global(nav),
  .window.side-hidden > :global(nav) {
    transform: translateX(-100%);
    visibility: hidden;
    transition:
      transform 0.22s ease,
      visibility 0s linear 0.22s;
  }
  .window.narrow.side-shown > :global(nav) {
    box-shadow: var(--overlay-shadow);
  }
  @media (prefers-reduced-motion: reduce) {
    .window.sliding > :global(nav),
    .window.narrow > :global(nav),
    .window.narrow:not(.side-shown) > :global(nav),
    .window.side-hidden > :global(nav),
    .window.sliding :global(aside.panel),
    .window.sliding .repo-tabs,
    .window.sliding .repo-tabs > :global(.strip),
    .window.sliding .steps,
    .window.sliding .main,
    .window.sliding header {
      transition: none;
    }
  }
  .side-catcher {
    position: absolute;
    inset: 0;
    z-index: 21;
  }
  /* The search gives way down to 200 px, and the buttons on the right keep their size. */
  .window.narrow .lead {
    flex: 0 1 auto;
  }
  .window.narrow .center {
    flex: 1 1 200px;
    min-width: 200px;
    justify-content: center;
  }
  /* Screens without a search field can give that space to the More menu. */
  .window.narrow .center:not(:has(> *)) {
    min-width: 0;
    flex-basis: 0;
  }
  .window.narrow .trail {
    flex: 0 0 auto;
  }
  /* The traffic lights, the sidebar button and Back and Forward sit on the sidebar; without it,
     the toolbar makes room for them. */
  .window.narrow header,
  .window.side-hidden header {
    padding-left: 136px;
  }
  .window.narrow.mac header,
  .window.side-hidden.mac header {
    padding-left: 218px;
  }
  .welcome-host {
    height: 100%;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .home-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    flex-shrink: 0;
    height: 44px;
    padding: 0 var(--space-3);
    background: var(--surface-toolbar);
    border-bottom: 1px solid var(--sep);
  }
  .welcome-body {
    flex: 1;
    min-height: 0;
  }
  /* Welcome has no sidebar, so the strip leaves the same room for the window controls. */
  .welcome-host .repo-tabs {
    --repo-tabs-leading: 136px;
  }
  .welcome-host.mac .repo-tabs {
    --repo-tabs-leading: 218px;
  }
  .repo-tabs {
    flex-shrink: 0;
  }
  .window.with-repo-tabs .main,
  .window.narrow.with-repo-tabs > :global(nav),
  .window.narrow.with-repo-tabs .sidebar-grip,
  .window.with-repo-tabs .side-catcher {
    top: var(--repo-tabs-height);
  }
  .window.narrow.with-repo-tabs > :global(nav > .lights) {
    display: none;
  }
  .window .repo-tabs {
    --repo-tabs-leading: var(--space-4);
    position: relative;
  }
  .window:not(.narrow, .side-hidden) .repo-tabs {
    margin-left: var(--sidebar-width);
  }
  .window.with-repo-tabs:is(.narrow, .side-hidden) header {
    padding-left: 14px;
  }
  .window:is(.narrow, .side-hidden) .repo-tabs {
    --repo-tabs-leading: 136px;
  }
  .window.mac:is(.narrow, .side-hidden) .repo-tabs {
    --repo-tabs-leading: 218px;
  }
  /* Three zones: the two sides share the room equally, so the search sits in the middle of the
     toolbar. In a narrow window the buttons on the right keep their size, and the title and then
     the search give way, rather than anything covering a button. */
  header {
    position: relative;
    background: var(--surface-main);
    height: var(--toolbar-height);
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 12px 0 14px;
    flex-shrink: 0;
  }
  .window.mac:not(.with-repo-tabs) header {
    height: var(--window-controls-height);
  }
  .lead,
  .trail {
    flex: 1 1 0;
    display: flex;
    align-items: center;
    gap: 10px;
    align-self: stretch;
  }
  .repo-picker {
    min-width: max-content;
  }
  .repo-picker span {
    color: var(--text);
    white-space: nowrap;
  }
  .log-title {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-heading);
    font-weight: 600;
    min-width: 0;
  }
  .log-title span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  header :global(.search-control > .clear) {
    display: grid;
    place-items: center;
  }
  .log-search {
    --search-focus-shadow: inset 0 0 0 0.5px var(--glass-border), var(--glass-shadow);
    width: 100%;
    max-width: 350px;
  }
  .log-search input { font-size: var(--text-body); }
  header.log-toolbar .repo-picker,
  header.tight.history-search .repo-picker,
  .window.narrow .repo-picker,
  header.has-update .repo-picker {
    display: inline-grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    flex-shrink: 1;
    min-width: min-content;
  }
  header.log-toolbar .repo-picker span,
  header.tight.history-search .repo-picker span,
  .window.narrow .repo-picker span,
  header.has-update .repo-picker span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  header.has-update .joined.branch {
    min-width: 44px;
  }
  .files-toggle { gap: 6px; flex: none; }
  .files-toggle[aria-expanded="true"] { background: var(--field); }
  header:has(.files-toggle) .lead { flex: 1 1 auto; }
  .window header:has(.files-toggle) .center { min-width: 0; flex: 0 1 auto; }
  .lead {
    min-width: 0;
  }
  .trail {
    min-width: max-content;
    justify-content: flex-end;
    gap: var(--space-2);
  }
  .center {
    flex: 0 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    align-self: stretch;
  }
  header .center :global(.search-control) {
    --search-height: 30px;
  }
  /* File History centers its search between the available groups of controls. */
  header.has-search .lead {
    flex: 0 1 auto;
  }
  header.has-search .center {
    flex: 1 1 200px;
    min-width: 200px;
    justify-content: center;
  }
  header.has-search .trail {
    flex: 0 0 auto;
  }
  header.history-search {
    column-gap: 0;
  }
  .window header.history-search .lead {
    flex: 1 1 var(--search-balance);
  }
  header.history-search .joined.branch {
    flex: 1 1 0;
  }
  .window header.history-search .center {
    flex: 0 1 300px;
    margin-inline: 10px;
  }
  /* Share the free space; the leading basis shifts the midpoint to the editor and Fetch. */
  header.history-search::after {
    content: "";
    flex: 1 1 0;
  }
  header.history-search .trail {
    order: 1;
  }
  @media (max-width: 699px) {
    .window.narrow header.history-search .center,
    .window.narrow header.history-search .center > :global(.field) {
      min-width: 0;
    }
  }
  /* Without tabs, the window controls and repository picker share the narrow toolbar. */
  .window.narrow:not(.with-repo-tabs) header.history-search .lead {
    gap: var(--space-1);
  }
  .window.narrow:not(.with-repo-tabs) header.history-search .center {
    margin-inline: var(--space-1);
  }
  .window header.tight.history-search .repo-picker {
    min-width: 58px;
  }
  /* Keep the usual 32px button width with 18px icons when space is tight. */
  header.tight .trail :global(.toolbar-control) {
    padding-inline: 7px;
  }
  .window:not(.mac) header.history-search .lead,
  .window:not(.mac) header.history-search .joined.branch,
  .window header.tight.history-search .lead,
  .window header.tight.history-search .joined.branch {
    min-width: min-content;
  }
  .window:not(.mac) header.history-search .branch :global(.picker),
  .window header.tight.history-search .branch :global(.picker) {
    /* Width reserves space in the group's min-content size. Size the picker itself
       to its label so New Branch stays beside it and extra space follows both. */
    width: 90px;
    flex-basis: max-content;
  }
  .window header.tight.history-search .branch :global(.picker) {
    width: 60px;
  }
  .joined.steps > button {
    min-width: 32px;
    padding: 0 7px;
  }
  .joined.steps > button:disabled {
    opacity: 0.4;
  }
  .joined {
    flex-shrink: 0;
    display: flex;
    align-items: center;
  }
  .joined.branch {
    flex-shrink: 1;
    min-width: 0;
  }
  .toolbar-control.update-available {
    background-color: var(--accent-quiet);
    color: var(--accent);
  }
  .toolbar-error {
    padding: 0 var(--space-3) var(--space-2);
    color: var(--red);
    font-size: var(--text-small);
    overflow-wrap: anywhere;
  }
  .joined.branch > button {
    margin-left: var(--space-1);
  }
  .joined.branch > .open-editor {
    margin: 0 var(--space-1) 0 0;
    padding-inline: 0;
  }
  .open-editor[aria-disabled="true"] {
    opacity: 0.45;
  }
  .divider {
    flex-shrink: 0;
    width: 1px;
    height: 14px;
    background: var(--sep);
  }
  :global(:root:not([data-contrast="more"])) .divider {
    opacity: 0.7;
  }
  .segmented button {
    height: calc(var(--toolbar-control-height) - 4px);
    padding: 0 var(--space-3);
  }
  .error {
    color: var(--red);
    font-size: var(--text-small);
    max-width: 360px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .content {
    flex-grow: 1;
    display: flex;
    min-height: 0;
  }
  /* The graph, the details and the status line have no frames of their own: hairlines part them. */
  .history {
    --changes-action-bg: transparent;
    flex-grow: 1;
    min-width: 0;
    border-top: 1px solid var(--sep);
    overflow: hidden;
    background: var(--surface-graph);
    display: flex;
    flex-direction: column;
  }
  .graph-header {
    --graph-status-icon: 13px;
    --graph-status-gap: 5px;
    container: graph-header / inline-size;
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex-shrink: 0;
    padding: 0 8px 0 var(--graph-left);
    border-bottom: 1px solid var(--sep);
    color: var(--text2);
    font-size: var(--text-caption);
    font-weight: 600;
    line-height: 1.35;
    overflow-wrap: anywhere;
  }
  .graph-header:has(> .graph-context, > .graph-note) {
    padding-bottom: 4px;
  }
  .graph-top {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    height: 32px;
  }
  .graph-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
    margin-inline-start: auto;
  }
  .history-clean {
    display: flex;
    align-items: center;
    gap: var(--graph-status-gap);
    min-width: 0;
    font-size: var(--text-small);
    font-weight: 500;
    color: var(--text2);
    line-height: 1.2;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .history-clean :global(.icon) {
    color: var(--green);
    flex-shrink: 0;
  }
  .graph-context,
  .graph-note {
    min-width: 0;
    margin-inline-start: calc(var(--graph-status-icon) + var(--graph-status-gap));
  }
  .graph-note {
    font-weight: 400;
  }
  .columns {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    height: 28px;
    flex-shrink: 0;
    padding: 0 10px 0 40px;
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
  }
  .columns .what {
    flex-grow: 1;
    flex-basis: 0;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* Current Branch Only: a soft chip, Steel while on. */
  .focus-toggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-width: 24px;
    height: 24px;
    padding: 0 9px 0 7px;
    border-radius: 6px;
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
    line-height: 1;
    white-space: nowrap;
    flex-shrink: 0;
    transition: background var(--ease), color var(--ease), box-shadow var(--ease);
  }
  .focus-toggle:hover {
    background: var(--field);
    color: var(--text);
  }
  .focus-toggle.on {
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    color: var(--accent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 34%, transparent);
  }
  @container graph-header (width < 360px) {
    .focus-toggle {
      padding: 0;
      width: 24px;
    }
    .focus-toggle span {
      display: none;
    }
  }
  .panel.details-hidden { display: none; }

  /* The details over the whole content: the graph steps aside, kept as it was. */
  .content.expanded .history {
    display: none;
  }
  .content.expanded .panel {
    flex-grow: 1;
    min-width: 0;
    border-left: none;
  }
  .panel-body {
    position: relative;
    flex-grow: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  /* Over the details, while a search is on and they show a commit it didn't find. */
  .off-search {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: 8px;
    margin: var(--space-2) var(--space-3) 0;
    padding: 6px 6px 6px 10px;
    border-radius: var(--radius-m);
    background: var(--field);
    font-size: var(--text-small);
    color: var(--text2);
  }
  .off-search .grow {
    flex-grow: 1;
    min-width: 0;
  }
  /* The details panel's bar, level with the graph's. */
  .panel-bar {
    height: 33px;
    padding: 0 8px 0 16px;
    gap: 2px;
    border-bottom: 1px solid var(--sep);
  }
  .graph-tools,
  .history-view-actions {
    display: flex;
    align-items: center;
    flex-shrink: 0;
    gap: 2px;
  }
  .graph-tools :global(.bar-button) {
    width: 24px;
    height: 24px;
    border-radius: 6px;
  }
  /* The width limit follows the actual content width while the sidebar slides. */
  .panel {
    position: relative;
    flex-shrink: 0;
    border-top: 1px solid var(--sep);
    border-left: 1px solid var(--sep);
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
</style>
