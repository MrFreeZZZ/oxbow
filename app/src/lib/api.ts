import type { ComparisonQuery, WorkingComparison, WorkingScope } from "./customComparison";
import type { CiTarget, CiSummary, CiPage, CiQuery, RunSummary, RunKey, RunDetail, CiWorkflow, CiJob, JobKey, Artifact, CiFileRef, LogCursor, LogChunk,
  CiRef, WorkflowInput, CiOutcome, CiIntent } from "./ci/types";

import type { PreviewChoice, PreviewSnapshot, ThemeSlot } from "./themePreview.svelte";
import type { CandidatePackage, ImportKind, ImportSummary, ThemeListing, ThemeChange } from "./themeImport";
import type { ThemeEntry, ThemeCatalog, ThemePayload } from "./themeCatalog";
import type { WorkingFileStatus } from "./openFile";
import type { TextOptions, TextRule } from "./textFilters";
import { Channel, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { expandHistory } from "./reads.ts";
import type { MenuPart } from "./appMenu";
import type { SettingsTarget } from "./settingsNavigation";
import type { RepositoryTabTagId, TabTagStyle } from "./repositoryTabTags";
import type {
  AllSettings,
  FavoriteCursor,
  FavoriteFact,
  FavoriteFileBranch,
  FavoriteKey,
  FavoritePage,
  FavoriteRequest,
  FavoriteSnapshot,
  SecretPatternProblem,
  ActionEvent,
  OutsideChange,
  OutputLine,
  UpdateInfo,
  UpdateStatus,
  SwitchCandidate,
  FileCheck,
  RepoFileKind,
  RepoFileSaved,
  RepoFileText,
  RepoFiles,
  SubmoduleMove,
  UnpushedSubmodule,
  Submodule,
  Worktree,
  FolderState,
  Blame,
  BlameOptions,
  Source,
  SourceLines,
  FileHistory,
  LocalHistoryProblem,
  LocalVersion,
  CompareMode,
  Comparison,
  Action,
  CommitBrief,
  CommitDetail,
  DiffPage,
  FileChange,
  ConfigScope,
  GitSettings,
  RepoSettings,
  RemoteInfo,
  CommitCheck,
  ConflictFile,
  ConflictSource,
  ConflictRevision,
  ConflictHistory,
  ConflictDiff,
  ConflictSide,
  Resolution,
  MergeTool,
  DeletionCheck,
  FileAt,
  FileDiff,
  Hunk,
  WireHistory,
  MergePreview,
  PatchPreview,
  Plan,
  RepoSummary,
  SearchQuery,
  SearchResult,
  CompareCandidate,
  CompareCandidatesPage,
  Side,
  StashCheck,
  WorkingTree,
  Changelists,
  ChangelistEdit,
  RecentRepo,
  ComparisonHistory,
  TrustedRepo,
  Gone,
  OverviewRow,
  WelcomeInfo,
  RemoteProbe,
  CloneOptions,
  NewRepoOptions,
  NewRepoPlan,
  GitCommand,
  OpEntry,
  Rewrite,
  Series,
  ReflogEntry,
  FixState,
  SnapshotComparison,
  OperationSource,
  Landing,
  Restack,
  RestackState,
  Stack,
  StackPlan,
  StackPreview,
  GitHubAccount,
  GitLabAccount,
  GitLabNamespace,
  GitLabPublish,
  GitLabSignInSetup,
  SignInSetup,
  DeviceCode,
  GitHubOwners,
  Publish,
  GitHubRepo,
  GitLabProject,
  GitLabCreateFacts,
  GitLabUser,
  PullCall,
  PullRequest,
  PullList,
  PullStatus,
  ReviewDraft,
  ReviewTarget,
  ReviewDraftState,
  ReviewFetch,
  Viewing,
  PullSummary,
  LfsStatus,
  SecretFinding,
  TreeItem,
  BrowseSearchCursor,
  BrowseSearchPage,
} from "./types";
import type { PullSetup } from "./remote";
import type { ConsoleEntry, ConsoleReference, ConsoleRepo, ConsoleRepos, ConsoleReveal } from "./console";

/** What a read answers when a newer one in its lane, or `stopReads`, stopped it. */
export const stopped = (err: unknown) => String(err) === "stopped";

export type RepoSessionId = number;

/** Increase sequence on a new search, keep it across pages and retries. */
export type ThemeSearchId = { sessionId: number; sequence: number };
export type ThemeSearchPage = {
  requestId: ThemeSearchId;
  offset: number;
  totalSize: number;
  packageCount: number;
  nextOffset: number | null;
  failed: number;
  packages: CandidatePackage[];
  rows: { key: string; variantId: string }[];
};

export interface CloneMatch {
  path: string;
  name: string;
  alreadyOpen: boolean;
}

export interface RepoProject {
  id: string;
  name: string;
  color: RepositoryTabTagId;
  paths: string[];
}

export type ProjectUpdate = { kind: "update"; projects: RepoProject[]; removed: string[] };
export type ProjectChange = ProjectUpdate | { kind: "save"; project: RepoProject } | { kind: "delete"; id: string };

export type RepoTabOpen =
  | { kind: "opened" | "existing"; session: RepoSessionId; repo: RepoSummary }
  | { kind: "otherWindow"; window: string }
  | { kind: "untrusted"; repo: RepoSummary };

interface RepoEventPayload {
  "action-event": ActionEvent;
  "clone-line": OutputLine;
  "fetch-event": { fetch: number | null; remote: string | null; event: ActionEvent };
  "outside-change": OutsideChange;
  "repo-touched": null;
  "favorites-relink-required": null;
  "menu-command": string;
  "open-file-error": string;
  "repo-activate-request": null;
  "repo-closed": null;
}

export type RepoNotice = {
  [E in keyof RepoEventPayload]: { session: RepoSessionId; event: E; payload: RepoEventPayload[E] };
}[keyof RepoEventPayload];

/** Capture the address once per tab. An unbound call uses the window's active repository. */
export const apiForSession = (repoSession: RepoSessionId) =>
  apiWithInvoke((command, args) => tauriInvoke(command, { ...args, repoSession }));

const apiWithInvoke = (invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>) => ({
  ciTargets: () => invoke<CiTarget[]>("ci_targets"),
  ciResolve: (target: CiTarget) => invoke<string>("ci_resolve", { target }),
  ciRelated: (target: CiTarget, sha: string, review?: string) => invoke<RunSummary[]>("ci_related", { target, sha, review }),
  ciSummary: (target: CiTarget) => invoke<CiSummary>("ci_summary", { target }),
  ciRuns: (target: CiTarget, query: CiQuery = {}, cursor?: string | null, etag?: string) => invoke<CiPage<RunSummary>>("ci_runs", { target, query, cursor, etag }),
  ciDetail: (key: RunKey, attempt?: number | null) => invoke<RunDetail>("ci_detail", { key, attempt }),
  ciPreviousJobs: (key: RunKey) => invoke<CiJob[]>("ci_previous_jobs", { key }),
  ciStageJobs: (key: RunKey) => invoke<CiJob[]>("ci_stage_jobs", { key }),
  ciWorkflows: (target: CiTarget) => invoke<CiWorkflow[]>("ci_workflows", { target }),
  ciRefs: (target: CiTarget) => invoke<CiRef[]>("ci_refs", { target }),
  ciWorkflowInputs: (target: CiTarget, workflow: string, reference: CiRef) => invoke<WorkflowInput[]>("ci_workflow_inputs", {target,workflow,reference}),
  ciExecute: (target: CiTarget, intent: CiIntent) => invoke<CiOutcome>("ci_execute", {target,intent}),
  ciArtifacts: (key: RunKey, attempt?: number | null) => invoke<Artifact[]>("ci_artifacts", { key, attempt }),
  saveCiFile: (source: CiFileRef) => invoke<boolean>("save_ci_file", { source }),
  ciLog: (key: JobKey, cursor?: LogCursor) => new Promise<LogChunk>((resolve, reject) => {
    const parts: string[] = [];
    type Delivery = Omit<LogChunk,"text"> & {chunks: number};
    let meta: Delivery | undefined;
    const finish = () => {
      if (meta && parts.length === meta.chunks) resolve({ ...meta, text: parts.join("") });
    };
    const onChunk = new Channel<string>(chunk => { parts.push(chunk); finish(); });
    invoke<Delivery>("ci_log", { key, cursor, onChunk }).then(value => { meta = value; finish(); }, reject);
  }),
  /** Only the custom image currently configured in settings.json; no arbitrary file access. */
  backgroundImageVersion: () => invoke<string>("background_image_version"),
  backgroundImage: () => invoke<ArrayBuffer | ArrayBufferView | number[]>("background_image").then((data) =>
    data instanceof ArrayBuffer ? new Uint8Array(data)
      : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : Uint8Array.from(data)),
  runUserCommand: (id: string, repository: string, branch: string, commit: string) => invoke<void>("run_user_command", { id, repository, branch, commit }),
  userCommandState: () => invoke<import("./console").CommandWindowState>("user_command_state"),

  /** Reduce Transparency and Increase Contrast from the system (always off outside macOS). */
  displayOptions: () => invoke<{ reduceTransparency: boolean; increaseContrast: boolean }>("display_options"),
  initialRepo: () => invoke<{ path: string | null; restoreTabs: boolean; explicit: boolean }>("initial_repo"),
  closeRepo: (provisional?: boolean) => invoke<void>("close_repo", { provisional }),
  closeRepoTabs: (closing: RepoSessionId[], active: RepoSessionId | null, previous: RepoSessionId | null, project?: ProjectChange) =>
    invoke<void>("close_repo_tabs", { closing, active, previous, project }),
  listRepoProjects: () => invoke<RepoProject[]>("list_repo_projects"),
  updateRepoProjects: (change: ProjectUpdate) => invoke<void>("update_repo_projects", { change }),
  claimRepoProject: (id: string, focus?: boolean, saved?: boolean) =>
    invoke<{ owned: boolean; project: RepoProject | null }>("claim_repo_project", { id, focus, saved }),
  releaseRepoProject: (id: string) => invoke<void>("release_repo_project", { id }),
  deleteRepoProject: (id: string) => invoke<void>("delete_repo_project", { id }),
  repoTabsEnabled: () => invoke<boolean>("repo_tabs_enabled"),
  repoTabsReady: (generation: number, problem: string | null) =>
    invoke<void>("repo_tabs_ready", { generation, problem }),
  openRepoTab: (path: string, answer?: "trust" | "restricted") => invoke<RepoTabOpen>("open_repo_tab", { path, answer }),
  findRepoTab: (path: string) => invoke<{ window: string; session: RepoSessionId | null } | null>("find_repo_tab", { path }),
  activateRepoTab: (background?: boolean) => invoke<void>("activate_repo_tab", { background }),
  /** Register once in the owner window before opening tabs. */
  repoEvents: (onNotice: (notice: RepoNotice) => void) =>
    invoke<void>("repo_events", { onNotice: new Channel(onNotice) }),
  /** A repository whose settings run programs comes back `untrusted`, unopened, unless it is
   *  trusted or Settings says not to ask; `answer` is the user's reply to that. */
  openRepo: (path: string, answer: "trust" | "restricted" | null = null) => invoke<RepoSummary>("open_repo", { path, answer }),
  /** Trust This Repository…: git runs its settings from now on, in every window. */
  trustRepo: (path: string) => invoke<void>("trust_repo", { path }),
  trustedRepos: () => invoke<TrustedRepo[]>("trusted_repos"),
  untrustRepo: (path: string) => invoke<void>("untrust_repo", { path }),
  repositoryOverview: (id: string) => invoke<OverviewRow[]>("repository_overview", { id }),
  cancelRepositoryOverview: (id: string) => invoke<void>("cancel_repository_overview", { id }),
  recentRepos: () => invoke<RecentRepo[]>("recent_repos"),
  favoriteFacts: (args: {
    keys: FavoriteKey[]; head: string | null; includeFileDates: boolean; selectedOid?: string; lane: string;
  }) => invoke<FavoriteFact[]>("favorite_facts", args),
  favoriteBranchCommits: (args: { tip: string; cursor: FavoriteCursor | null; limit: number; lane: string }) =>
    invoke<FavoritePage>("favorite_branch_commits", args),
  favoriteFileBranch: (args: { path: string; lane: string }) =>
    invoke<FavoriteFileBranch | null>("favorite_file_branch", args),
  favorites: () => invoke<FavoriteSnapshot>("favorites"),
  changeFavorite: (request: FavoriteRequest) => invoke<FavoriteSnapshot>("change_favorite", { request }),
  recentComparisons: (canonicalPath: string) => invoke<ComparisonHistory>("recent_comparisons", { canonicalPath }),
  rememberComparison: (canonicalPath: string, query: ComparisonQuery) =>
    invoke<ComparisonHistory>("remember_comparison", { canonicalPath, query }),
  removeRecentComparison: (canonicalPath: string, query: ComparisonQuery) =>
    invoke<ComparisonHistory>("remove_recent_comparison", { canonicalPath, query }),
  clearRecentComparisons: (canonicalPath: string) => invoke<ComparisonHistory>("clear_recent_comparisons", { canonicalPath }),
  /** With `to`, the repository moved there. */
  forgetRepo: (path: string, to: string | null = null) => invoke<void>("forget_repo", { path, to }),
  goneFolder: (path: string) => invoke<Gone | null>("gone_folder", { path }),
  reconnectFolder: (old: string, path: string) => invoke<{ path: string; conflictDraft: boolean }>("reconnect_folder", { old, new: path }),
  /** Empty Recent Repositories but for `keep`. */
  clearRecent: (keep: string[]) => invoke<void>("clear_recent", { keep }),
  welcomeInfo: () => invoke<WelcomeInfo>("welcome_info"),
  updateInfo: () => invoke<UpdateInfo>("update_info"),
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  checkUpdates: () => invoke<UpdateStatus>("check_updates"),
  prepareChannelSwitch: () => invoke<SwitchCandidate>("prepare_channel_switch"),
  confirmChannelSwitch: (id: number) => invoke<UpdateStatus>("confirm_channel_switch", { id }),
  cancelChannelSwitch: (id: number) => invoke<void>("cancel_channel_switch", { id }),
  downloadUpdate: () => invoke<UpdateStatus>("download_update"),
  cancelUpdateDownload: () => invoke<void>("cancel_update_download"),
  installUpdate: () => invoke<UpdateStatus>("install_update"),
  updateRestartReady: (generation: number, problem: string | null) => invoke<void>("update_restart_ready", { generation, problem }),
  openUpdateRelease: () => invoke<void>("open_update_release"),
  folderState: (path: string) => invoke<"missing" | "empty" | "files" | "file">("folder_state", { path }),
  probeRemote: (url: string) => invoke<RemoteProbe>("probe_remote", { url }),
  cloneMatchesForUrl: (url: string, id: string) => invoke<CloneMatch[]>("clone_matches_for_url", { url, id }),
  cancelCloneMatches: (id: string) => invoke<void>("cancel_clone_matches", { id }),
  revalidateCloneMatch: (path: string, url: string) => invoke<string | null>("revalidate_clone_match", { path, url }),
  cloneCommand: (options: CloneOptions) => invoke<GitCommand>("clone_command", { options }),
  /** Sends `clone-line` events while it runs; Stop is `stopAction`. */
  cloneRepo: (options: CloneOptions) => invoke<string>("clone_repo", { options }),
  planNewRepo: (options: NewRepoOptions) => invoke<NewRepoPlan>("plan_new_repo", { options }),
  createRepo: (options: NewRepoOptions) => invoke<{ path: string; secrets: SecretFinding[]; secretsTruncated: boolean; secretScanError: string | null }>("create_repo", { options }),
  /** The latest `limit` commits, or more to reach `until`. */
  /** With `known`, the key of the history on screen, rows that came out the same are left out. */
  /** With `focus`, also the history of Current Branch Only: `History.focus`. With `quiet`, a
   *  refresh for no action of the window's own: what the watch saw no change in isn't asked of
   *  git again, and `History.unchanged` says when nothing changed. */
  history: (limit: number, until: string | null = null, known: string | null = null, focus = false, quiet = false, knownSnapshot?: number, reuse?: "watch" | "page") =>
    invoke<WireHistory>("history", { limit, until, known, focus, quiet, knownSnapshot, reuse, lane: "history" }).then(expandHistory),
  /** What the folders of the worktrees and submodules the last history listed have, each passed
   *  to `onState` as soon as it is read. One read before `since` (ms) is read again even when
   *  it shows no change. A newer call stops this one. */
  folderStates: (since: number | null, onState: (state: FolderState) => void) => {
    const onStateChannel = new Channel<FolderState>();
    onStateChannel.onmessage = onState;
    return invoke<void>("folder_states", { since, lane: "folders", onState: onStateChannel });
  },
  /** Which of `ids`, loaded commits the history could not tell, are unpushed: the next load
   *  marks them. Whether it found out anything. */
  settleUnpushed: (ids: string[], lane: string | null = null) => invoke<boolean>("settle_unpushed", { ids, lane }),
  commitFileCounts: (ids: string[]) => invoke<(number | null)[]>("commit_file_counts", { ids }),
  /** `quick`: the files without their line counts, which needs no file read. A newer read in
   *  the same `lane` stops this one. */
  commitDetail: (id: string, quick = false, lane: string | null = null, countFrom = 0) => invoke<CommitDetail>("commit_detail", { id, quick, countFrom, lane }),
  /** `full`: past the line limit in Settings (Show Diff Anyway). */
  commitDiff: (id: string, path: string | null, wholeFile: boolean, full = false, lane: string | null = null, ignoreWhitespace = false) =>
    invoke<FileDiff[]>("commit_diff", { id, path, wholeFile, full, lane, ignoreWhitespace }),
  /** The diffs of the commit's files from the `from`th on, as many as fit `budget` lines. */
  commitDiffPage: (id: string, from: number, budget: number, wholeFile: boolean, lane: string | null = null, ignoreWhitespace = false) =>
    invoke<DiffPage>("commit_diff_page", { id, from, budget, wholeFile, lane, ignoreWhitespace }),
  /** Stop the reads running in these lanes: their answers are no longer wanted. */
  stopReads: (lanes: string[]) => invoke<void>("stop_reads", { lanes }),
  compare: (base: string, target: string, mode: CompareMode, lane?: string) => invoke<Comparison>("compare", { base, target, mode, lane }),
  /** A file of `commit` beside the file on disk. */
  compareWorkingTree: (base: string, scope: WorkingScope, lane: string) =>
    invoke<WorkingComparison>("compare_working_tree", { base, scope, lane }),
  compareWithWorkingCopy: (commit: string, path: string) => invoke<Comparison>("compare_with_working_copy", { commit, path }),
  compareStashWithWorkingCopy: (index: number, id: string, path: string | null, lane: string | null = null) =>
    invoke<Comparison>("compare_stash_with_working_copy", { index, id, path, lane }),
  compareDiff: (from: string, to: string, path: string | null, wholeFile: boolean, full = false, lane: string | null = null, ignoreWhitespace = false) =>
    invoke<FileDiff[]>("compare_diff", { from, to, path, wholeFile, full, lane, ignoreWhitespace }),
  /** A page of a comparison's diffs, from the `start`th file until about `budget` lines. */
  compareDiffPage: (from: string, to: string, start: number, budget: number, wholeFile: boolean, lane: string | null = null, ignoreWhitespace = false) =>
    invoke<DiffPage>("compare_diff_page", { from, to, start, budget, wholeFile, lane, ignoreWhitespace }),
  /** A comparison's files with their line counts from the `countFrom`th on. */
  compareCounts: (from: string, to: string, countFrom: number, lane: string | null = null) =>
    invoke<FileChange[]>("compare_counts", { from, to, countFrom, lane }),
  /** The full id of the commit a SHA prefix names, anywhere in the repository. */
  resolveCommit: (prefix: string) => invoke<string | null>("resolve_commit", { prefix }),
  fileHistory: (path: string, rev: string | null, lane: string | null = null) => invoke<FileHistory>("file_history", { path, rev, lane }),
  fileHistoryCompare: (left: { commit: string; path: string }, right: { commit: string; path: string }, wholeFile: boolean, full = false, lane: string | null = null) =>
    invoke<FileDiff>("file_history_compare", { left, right, wholeFile, full, lane }),
  blame: (path: string, rev: string, options: BlameOptions, lane: string | null = null) => invoke<Blame>("blame", { path, rev, options, lane }),
  lineHistory: (path: string, line: number, rev: string, lane: string | null = null) => invoke<string[]>("line_history", { path, line, rev, lane }),
  files: () => invoke<string[]>("files"),
  treeAt: (rev: string, dir: string) => invoke<TreeItem[]>("tree_at", { rev, dir }),
  filesAt: (rev: string) => invoke<string[]>("files_at", { rev }),
  searchTextAt: (rev: string, query: string, matchCase: boolean, after: BrowseSearchCursor | null) =>
    invoke<BrowseSearchPage>("search_text_at", { rev, query, matchCase, after }),
  fileAt: (rev: string, path: string) => invoke<FileAt>("file_at", { rev, path }),
  fileIsBinaryAt: (rev: string, path: string) => invoke<boolean>("file_is_binary_at", { rev, path }),
  saveFileAt: (rev: string, path: string, to: string) => invoke<void>("save_file_at", { rev, path, to }),
  saveFilePatch: (repository: string, commit: string, path: string, oldPath: string | null, to: string) =>
    invoke<void>("save_file_patch", { repository, commit, path, oldPath, to }),
  saveStashPatch: (repository: string, index: number, id: string, paths: string[] | null, to: string) =>
    invoke<void>("save_stash_patch", { repository, index, id, paths, to }),
  /** Local History of one file, newest first. */
  localHistory: (path: string) => invoke<LocalVersion[]>("local_history", { path }),
  /** Local History of every file, newest first. */
  localHistoryAll: () => invoke<LocalVersion[]>("local_history_all"),
  /** What Local History couldn't write lately, while some of it waits; null when all was written. */
  localHistoryProblem: () => invoke<LocalHistoryProblem | null>("local_history_problem"),
  /** What version `id` of `path` changed since `base`, or with `againstDisk` how the file on disk differs from it. */
  localVersionDiff: (path: string, id: string, base: string | null, againstDisk: boolean, wholeFile: boolean, full = false, lane: string | null = null, ignoreWhitespace = false) =>
    invoke<FileDiff[]>("local_version_diff", { path, id, base, againstDisk, wholeFile, full, lane, ignoreWhitespace }),
  saveLocalVersion: (id: string, to: string) => invoke<void>("save_local_version", { id, to }),
  filePickaxe: (path: string, text: string, matchCase: boolean, rev: string, lane: string | null = null) =>
    invoke<string[]>("file_pickaxe", { path, text, matchCase, rev, lane }),
  workingTree: () => invoke<WorkingTree>("working_tree"),
  workingSnapshot: () => invoke<{ snapshot: number; changes: WorkingTree; changesStamp: string }>("working_snapshot"),
  /** The files of reading `snapshot` with their changed lines counted; null once a newer reading
   *  came in. A newer request in the same `lane` stops this one. */
  workingCounts: (snapshot: number, lane: string | null = null) => invoke<Record<Side, Pick<FileChange, "additions" | "deletions" | "binary" | "newSize" | "lfs" | "uncounted">[]> | null>("working_counts", { snapshot, lane }),
  changelists: (snapshot: number | null) => invoke<Changelists>("changelists", { snapshot }),
  editChangelists: (edit: ChangelistEdit) => invoke<Changelists>("edit_changelists", { edit }),
  /** Your latest commit messages, newest first, for ↑ in the commit message box. */
  recentMessages: () => invoke<string[]>("recent_messages"),
  commitTemplate: () => invoke<string | null>("commit_template"),
  workingDiff: (path: string, side: Side, wholeFile: boolean, full = false) =>
    invoke<FileDiff>("working_diff", { path, side, wholeFile, full }),
  /** A page of the diffs of `paths` on one side, in that order, from the `from`th file with
   *  changes there until about `budget` lines; files without changes there are left out. A newer
   *  read in the same `lane` stops this one. */
  workingDiffPage: (paths: string[], side: Side, wholeFile: boolean, snapshot: number | null, from: number, budget: number, lane: string | null = null) =>
    invoke<DiffPage>("working_diff_page", { paths, side, wholeFile, snapshot, from, budget, lane }),
  /** The raw bytes arrive as an ArrayBuffer, or as a list of numbers when the IPC falls back to JSON. */
  sourceBytes: (source: Source, maxBytes?: number) =>
    invoke<ArrayBuffer | ArrayBufferView | number[]>("source_bytes", { source, maxBytes }).then((data) =>
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : Uint8Array.from(data),
    ),
  filteredDiff: (sources: Source[], filters: TextOptions, lane: string) => invoke<{ hunks: Hunk[]; total: number; unchanged: boolean }>("filtered_diff", { sources, filters, lane }),
  previewFilter: (rule: TextRule, sample: string | null) => invoke<[string, string]>("preview_filter", { rule, sample }),
  /** Lines `start` to `start + count - 1` (from 1) of one side of a file diff, and how many it has. */
  sourceLines: (source: Source, start: number, count: number) => invoke<SourceLines>("source_lines", { source, start, count }),
  sourceTotals: (sources: Source[]) => invoke<(number | null)[]>("source_totals", { sources }),
  /** `label` names the copy: `logo (old a3f9c21).png`. */
  openSource: (source: Source, path: string, label: string) => invoke<void>("open_source", { source, path, label }),
  deletionCheck: (branch: string) => invoke<DeletionCheck>("deletion_check", { branch }),
  remoteDeletionCheck: (branch: string) => invoke<CommitBrief[]>("remote_deletion_check", { branch }),
  mergePreview: (branch: string) => invoke<MergePreview>("merge_preview", { branch }),
  /** Patch files at full paths, before Apply Patches runs. */
  patchPreview: (paths: string[]) => invoke<PatchPreview>("patch_preview", { paths }),
  /** The commits Save as Patches writes, oldest first: those of `to` that `since` doesn't
   *  have, or the newest `count` up to `to`. */
  patchRange: (to: string, since: string | null, count: number) => invoke<CommitBrief[]>("patch_range", { to, since, count }),
  stagedConflictText: (path: string) => invoke<string | null>("staged_conflict_text", { path }),
  conflictFile: (path: string) => invoke<ConflictFile>("conflict_file", { path }),
  conflictRevisions: (path: string, stages: string) =>
    invoke<(ConflictRevision | null)[]>("conflict_revisions", { path, stages }),
  conflictReview: (path: string, stages: string, side: ConflictSide | null, picks: Resolution[], text: string | null) =>
    invoke<ConflictDiff>("conflict_review", { path, stages, side, picks, text }),
  conflictComparison: (path: string, stages: string, side: ConflictSide) =>
    invoke<ConflictDiff>("conflict_comparison", { path, stages, side }),
  conflictHistory: (path: string, rev: string, start: number, end: number, lane: string) =>
    invoke<ConflictHistory>("conflict_history", { path, rev, start, end, lane }),
  conflictSyntax: (path: string, stages: string, wanted: [boolean, boolean, boolean]) =>
    invoke<(ConflictSource | null)[]>("conflict_syntax", { path, stages, wanted }),
  mergeTool: () => invoke<MergeTool | null>("merge_tool"),
  /** Waits until the tool quits; true when git staged the file. */
  openMergeTool: (path: string, stages: string) => invoke<boolean>("open_merge_tool", { path, stages }),
  /** The Conflicts screen's draft saved for the working folder `workdir`, as lib/drafts.ts
   *  writes it. The folder is named, not taken from the window: a save can come after the
   *  window opened another repository. */
  conflictDraft: (workdir: string) => invoke<unknown>("conflict_draft", { workdir }),
  saveConflictDraft: (workdir: string, draft: unknown) => invoke<void>("save_conflict_draft", { workdir, draft }),
  dropConflictDraft: (workdir: string) => invoke<void>("drop_conflict_draft", { workdir }),
  /** A window stayed open when Quit closed it: Oxbow doesn't quit after all. */
  cancelQuit: () => invoke<void>("cancel_quit"),
  stashCheck: (index: number, id: string, lane: string | null = null) => invoke<StashCheck>("stash_check", { index, id, lane }),
  stack: (branch: string | null) => invoke<Stack>("stack", { branch }),
  landedOn: (merged: string, candidates: string[]) => invoke<Landing | null>("landed_on", { merged, candidates }),
  restack: () => invoke<RestackState | null>("restack"),
  saveRestack: (restack: Restack | null) => invoke<void>("save_restack", { restack }),
  async stackPreview(plan: StackPlan, scope?: { workdir: string; signal: AbortSignal }): Promise<StackPreview> {
    if (!scope) return invoke<StackPreview>("stack_preview", { plan });
    const { workdir, signal } = scope;
    const lane = "stack-preview";
    let stopping: Promise<void> | undefined;
    const stop = () => { stopping = invoke<void>("stop_reads", { lanes: [lane] }).catch(() => {}); };
    // A Stop sent before the native command registered its lane could miss the read.
    const onStart = new Channel<void>(() => {
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
    try {
      return await invoke<StackPreview>("stack_preview", { plan, scope: { workdir, lane, onStart } });
    } finally {
      onStart.onmessage = () => {};
      signal.removeEventListener("abort", stop);
      await stopping;
    }
  },
  splitFiles: (commit: string) => invoke<FileDiff[]>("split_files", { commit }),
  planAction: ({ backup, expectedLogTip: _tip, ...action }: Action) => invoke<Plan>("plan_action", { action, backup }),
  /** Rejects with a `Failure`. */
  /** `withoutUndo`: run even when the state before can't be saved for Undo, once that was chosen. */
  recheckSecrets: ({ backup, expectedLogTip: _tip, ...action }: Action) => invoke<string>("recheck_secrets", { action, backup }),
  performAction: ({ backup, expectedLogTip, ...action }: Action, withoutUndo = false) => invoke<string>("perform_action", { action, withoutUndo, backup, expectedLogTip }),
  dismissSecretApproval: (id: string) => invoke<void>("dismiss_secret_approval", { id }),
  stopAction: () => invoke<void>("stop_action"),
  getSetting: <T>(key: string) => invoke<T | null>("get_setting", { key }),
  themePreviewState: () => invoke<PreviewSnapshot>("theme_preview_state"),
  beginThemePreview: (slot: ThemeSlot) => invoke<PreviewSnapshot>("begin_theme_preview", { slot }),
  previewTheme: (sessionId: number, sequence: number, choice: PreviewChoice | null, pending = false) =>
    invoke<PreviewSnapshot>("preview_theme", { sessionId, sequence, choice, pending }),
  cancelThemePreview: (sessionId: number, sequence: number) =>
    invoke<PreviewSnapshot>("cancel_theme_preview", { sessionId, sequence }),
  acceptTheme: (sessionId: number, sequence: number) => invoke<void>("accept_theme", { sessionId, sequence }),
  searchThemePackages: (query: string, offset: number, requestId: ThemeSearchId) =>
    invoke<ThemeSearchPage>("search_theme_packages", { query, offset, requestId }),
  cancelThemeSearch: (requestId: ThemeSearchId) => invoke<void>("cancel_theme_search", { requestId }),
  refreshThemePackage: (requestId: ThemeSearchId, candidate: string) =>
    invoke<CandidatePackage>("refresh_theme_package", { requestId, candidate }),
  checkThemeUpdate: (requestId: ThemeSearchId, packageId: string, revision: string) =>
    invoke<CandidatePackage | null>("check_theme_update", { requestId, packageId, revision }),
  prepareThemePackage: (sessionId: number, sequence: number, candidate: string, variant: string) =>
    invoke<ImportSummary>("prepare_theme_package", { sessionId, sequence, candidate, variant }),
  discoverThemes: (sessionId: number, kind: ImportKind) =>
    invoke<ThemeListing | null>("discover_themes", { sessionId, kind }),
  prepareThemeImport: (sessionId: number, sequence: number, candidate: string, look?: string) =>
    invoke<ImportSummary>("prepare_theme_import", { sessionId, sequence, candidate, look }),
  themeImportPayload: (id: string, revision: string) =>
    invoke<[ThemeEntry, ThemePayload]>("theme_import_payload", { id, revision }),
  installTheme: (candidate: string, variant: string, sessionId: number, sequence: number) =>
    invoke<void>("install_theme", { candidate, variant, sessionId, sequence }),
  planThemeChange: (packageId: string, revision: string, candidate?: string) =>
    invoke<ThemeChange>("plan_theme_change", { packageId, revision, candidate }),
  applyThemeChange: (planId: string) =>
    invoke<{ conflict: ThemeChange | null; warning: string | null }>("apply_theme_change", { planId }),
  themeCatalog: () => invoke<ThemeCatalog>("theme_catalog"),
  themePayload: (id: string, revision: string) => invoke<ThemePayload | null>("theme_payload", { id, revision }),
  allSettings: () => invoke<AllSettings>("all_settings"),
  userCommandShell: () => invoke<string>("user_command_shell"),
  openSettings: (section?: SettingsTarget) => invoke<void>("open_settings", { section }),
  warmCodeTheme: (theme: string) => invoke<void>("warm_code_theme", { theme }),
  /** The key of the app menu's Settings…, "CmdOrCtrl+,", or null for none (macOS). */
  setSettingsKey: (accelerator: string | null) => invoke<void>("set_settings_key", { accelerator }),
  recentMenu: () => invoke<[[string, string][], boolean]>("recent_menu"),
  clearRecentMenu: () => invoke<void>("clear_recent_menu"),
  openAbout: () => invoke<void>("open_about"),
  openReleaseNotes: () => invoke<void>("open_release_notes"),
  quit: () => invoke<void>("quit"),
  setMenu: (menus: MenuPart[]) => invoke<void>("set_menu", { menus }),
  commitLink: (repository: string, id: string) => invoke<string | null>("commit_link", { repository, id }),
  openCommitSummary: (repository: string, summary: import("./commitSummary").CommitSummary) => invoke<void>("open_commit_summary", { repository, summary }),
  commitSummaryState: () => invoke<{ summary: import("./commitSummary").CommitSummary; context: import("./commitSummary").SummaryContext }>("commit_summary_state"),
  openSummaryCommitLink: () => invoke<void>("open_summary_commit_link"),
  openConsole: (target?: ConsoleReference) => invoke<void>("open_console", { target }),
  consoleReveal: () => invoke<ConsoleReveal | null>("console_take_reveal"),
  consoleRepos: () => invoke<ConsoleRepos>("console_repos"),
  /** The log of a repository (null: what ran outside any), oldest first. */
  consoleEntries: (path: string | null, log?: string) => invoke<ConsoleEntry[]>("console_entries", { path, log }),
  consoleClear: (targets: Pick<ConsoleRepo, "path" | "log">[]) => invoke<void>("console_clear", { targets }),
  /** Returns the change and rule revisions even if the event arrives later. */
  setSetting: (key: string, value: unknown, expectedPatterns?: import("./prefs.svelte").PatternSnapshot) =>
    invoke<import("./types").SecretStatus & { revision: number }>("set_setting", { key, value, expectedPatterns }),
  validateSecretPatterns: (patterns: unknown) => invoke<SecretPatternProblem | null>("validate_secret_patterns", { patterns: JSON.stringify(patterns) }),
  resetSettingsGroup: (keys: readonly string[]) => invoke<number>("reset_settings_group", { keys }),
  editTabTag: (setting: "styles" | "assignments", entry: string, value: string | TabTagStyle | null) =>
    invoke<{ key: string; value: unknown; revision: number }>("edit_tab_tag", { setting, entry, value }),
  gitSettings: () => invoke<GitSettings>("git_settings"),
  repoSettings: () => invoke<RepoSettings | null>("repo_settings"),
  repositoryRemotes: () => invoke<[string, RemoteInfo[]] | null>("repository_remotes"),
  worktreeCopyFiles: () => invoke<string[]>("worktree_copy_files"),
  /** `null` removes the value. */
  setGitConfig: (scope: ConfigScope, key: string, value: string | null) =>
    invoke<void>("set_git_config", { scope, values: [[key, value]], expectedRepo: null }),
  setGitConfigs: (scope: ConfigScope, values: [string, string | null][], expectedRepo: string | null) =>
    invoke<void>("set_git_config", { scope, values, expectedRepo }),
  /** The open repository's checks before commit, written whole in this order. */
  setCommitChecks: (checks: CommitCheck[], expectedRepo: string) => invoke<void>("set_commit_checks", { checks, expectedRepo }),
  repoFiles: () => invoke<RepoFiles>("repo_files"),
  repoFileText: (kind: RepoFileKind, gitlab: boolean) => invoke<RepoFileText>("repo_file_text", { kind, gitlab }),
  /** `fresh` reads the working copy and the history again. */
  /** The check of `text`. With `wait` false, the text alone while the working copy and the
   *  history are being read (`pending`); otherwise after they are read, stopped by a newer check
   *  in the same `lane`. */
  checkRepoFile: (kind: RepoFileKind, gitlab: boolean, text: string, fresh: boolean, wait = true, lane: string | null = null) =>
    invoke<FileCheck>("check_repo_file", { kind, gitlab, text, fresh, wait, lane }),
  /** Writes the file, unless it has errors or is no longer `over`, the text it was typed over
   *  (null for a new file); nothing is staged. */
  saveRepoFile: (kind: RepoFileKind, gitlab: boolean, text: string, over: string | null, expectedRepo: string) =>
    invoke<RepoFileSaved>("save_repo_file", { kind, gitlab, text, over, expectedRepo }),
  /** Sends `fetch-event`s marked with `fetch`, Activity's number for it, while it runs; rejects
   *  with a `Failure`. Without a number, Stop doesn't reach it. One of the timer (`auto`) stops
   *  for an action and comes back with `gaveWay`. A duplicate returns the time left until
   *  the next interval, or null while the other fetch is still running. */
  fetchInBackground: (remote: string | null, fetch: number | null = null, auto = false, expectedTarget?: string) =>
    invoke<{ updated: number; gaveWay: boolean; remote: string | null } | { retryAfterMs: number | null }>("fetch_in_background", { remote, fetch, auto, expectedTarget }),
  stopFetch: (fetch: number) => invoke<void>("stop_fetch", { fetch }),
  publicKey: (key: string) => invoke<string>("public_key", { key }),
  pullSetup: () => invoke<PullSetup>("pull_setup"),
  workingFileStatuses: (paths: string[]) => invoke<WorkingFileStatus[]>("working_file_statuses", { paths }),
  openWorkingFile: (path: string, line: number | null) => invoke<void>("open_working_file", { path, line }),
  folderEditorName: (preferred: string) => invoke<string | null>("folder_editor_name", { preferred }),
  openRepositoryInEditor: () => invoke<void>("open_repository_in_editor"),
  revealFile: (path: string) => invoke<void>("reveal_file", { path }),
  /** Quick Look on macOS, the default app elsewhere. */
  quickLook: (path: string) => invoke<void>("quick_look", { path }),
  lfsStatus: () => invoke<LfsStatus>("lfs_status"),
  /** e.g. "3 files would be pruned (1.4 GB)"; null when nothing would be. */
  lfsPrunePreview: () => invoke<string | null>("lfs_prune_preview"),
  openLfsDownload: () => invoke<void>("open_lfs_download"),
  openOxbowGitHub: () => invoke<void>("open_oxbow_github"),
  reportOxbowBug: () => invoke<void>("report_oxbow_bug"),
  /** Open the repository folder in Finder, Explorer, or the system file manager.
   *  With `path`, opens a restored tab's folder before its session exists. */
  openInFileManager: (path: string | null = null) => invoke<void>("open_in_file_manager", { path }),
  /** With `worktree`, that working folder of the repository instead. */
  openInTerminal: (worktree: string | null = null) => invoke<void>("open_in_terminal", { worktree }),
  revealWorktree: (path: string) => invoke<void>("reveal_worktree", { path }),
  /** A window of its own for the worktree at `path`, or the one it is already open in. */
  openWindow: (path: string) => invoke<void>("open_window", { path }),
  submoduleMove: (path: string, old: string | null, newId: string | null, changed: number | null = 0) => invoke<SubmoduleMove>("submodule_move", { path, old, new: newId, changed }),
  unpushedSubmodules: () => invoke<UnpushedSubmodule[]>("unpushed_submodules"),
  /** The submodules alone, for Retry after History couldn't read them. */
  submodules: () => invoke<Submodule[]>("submodules"),
  /** The worktrees alone, with their counts of changed files, for Retry. */
  worktrees: () => invoke<Worktree[]>("worktrees"),
  /** After removing the worktree at `path`, close the window that showed it. */
  monospaceFonts: () => invoke<string[]>("monospace_fonts"),
  refreshRemoteTags: (auto = false) => invoke<boolean>("refresh_remote_tags", { auto }),
  /** Newest first. */
  operationLog: () => invoke<OpEntry[]>("operation_log"),
  series: (old: string, next: string, rewritten: string[]) => invoke<Series>("series", { old, new: next, rewritten }),
  lastRewrite: (branch: string) => invoke<Rewrite | null>("last_rewrite", { branch }),
  recoveryScan: (progress: (stage: string) => void) => {
    const onProgress = new Channel<string>();
    onProgress.onmessage = progress;
    type Results = { commits: ReflogEntry[]; stashes: ReflogEntry[]; files: { id: string; size: number }[] };
    const results: Results = { commits: [], stashes: [], files: [] };
    // Channel delivery and the command reply can finish in either order.
    return new Promise<Results>((resolve, reject) => {
      let received = 0, expected = -1;
      const onResults = new Channel<Results>(chunk => {
        results.commits.push(...chunk.commits);
        results.stashes.push(...chunk.stashes);
        results.files.push(...chunk.files);
        if (++received === expected) resolve(results);
      });
      invoke<number>("recovery_scan", { onProgress, onResults }).then(count => {
        expected = count;
        if (received === expected) resolve(results);
      }, reject);
    });
  },
  lostFileText: (id: string, menu = false) => invoke<string | null>("lost_file_text", { id, menu }),
  saveLostFile: (id: string, to: string) => invoke<void>("save_lost_file", { id, to }),
  reflogEntries: (query: { source: string; kind: string; text: string; allMoves: boolean; limit: number; from?: number; until?: number }) =>
    invoke<{ entries: ReflogEntry[]; total: number; lostTotal: number; empty: boolean }>("reflog_entries", { query }),
  /** What Fix a Mistake plans from. */
  fixState: () => invoke<FixState>("fix_state"),
  compareSnapshot: (id: string, after: boolean) => invoke<SnapshotComparison>("compare_snapshot", { id, after }),
  operationChanges: (id: string, source: OperationSource) => invoke<Comparison>("operation_changes", { id, source }),
  compareCandidates: (query: string) => invoke<CompareCandidate[]>("compare_candidates", { query }),
  compareCandidatesPage: (request: {
    query: string; lane: string; limit: number; cursor?: string; selectedId?: string; offset?: number;
  }) => invoke<CompareCandidatesPage>("compare_candidates_page", request),
  compareCandidatesTotal: (lane: string, searchId: number) =>
    invoke<number>("compare_candidates_total", { lane, searchId }),
  /** A newer search in the same `lane` stops this one. */
  search: (query: SearchQuery, lane: string | null = null) => invoke<SearchResult>("search", { query, lane }),
  settingsText: () => invoke<string | null>("settings_text"),
  saveSettingsText: (base: string | null, text: string) => invoke<string>("save_settings_text", { base, text }),
  /** settings.json and the copy Restore Defaults keeps, as typed in a shell. */
  settingsLocation: () => invoke<{ file: string; backup: string; folder: string }>("settings_location"),
  restoreDefaultSettings: () => invoke<void>("restore_default_settings"),
  restoreSettingsBackup: () => invoke<void>("restore_settings_backup"),
  revealSettings: () => invoke<void>("reveal_settings"),
  githubAccount: () => invoke<GitHubAccount | null>("github_account"),
  githubSignInSetup: () => invoke<SignInSetup>("github_sign_in_setup"),
  githubDeviceStart: () => invoke<DeviceCode>("github_device_start"),
  /** Resolves once the code is approved in the browser; fails with "stopped" after Stop. */
  githubDeviceWait: (deviceCode: string, interval: number, expiresIn: number) => invoke<GitHubAccount>("github_device_wait", { deviceCode, interval, expiresIn }),
  githubDeviceStop: () => invoke<void>("github_device_stop"),
  githubSignInToken: (token: string) => invoke<GitHubAccount>("github_sign_in_token", { token }),
  githubSignOut: () => invoke<void>("github_sign_out"),
  /** Opens a github.com page in the browser. */
  openGitHub: (url: string) => invoke<void>("open_github", { url }),
  gitlabAccounts: () => invoke<GitLabAccount[]>("gitlab_accounts"),
  gitlabSignInSetup: (server: string) => invoke<GitLabSignInSetup>("gitlab_sign_in_setup", { server }),
  gitlabOpenNewToken: (server: string) => invoke<void>("gitlab_open_new_token", { server }),
  gitlabOpenProfile: (host: string) => invoke<void>("gitlab_open_profile", { host }),
  gitlabSignIn: (server: string, token: string) => invoke<GitLabAccount>("gitlab_sign_in", { server, token }),
  gitlabSignInStop: () => invoke<void>("gitlab_sign_in_stop"),
  gitlabSignOut: (host: string) => invoke<void>("gitlab_sign_out", { host }),
  githubOwners: () => invoke<GitHubOwners>("github_owners"),
  /** Sends `action-event`s while it runs; Stop is `stopAction`. Resolves to the repository's page. */
  /** `create: false`: the repository is on GitHub already, only origin and the push are left. */
  githubPublish: (path: string, publish: Publish, create = true) => invoke<string>("github_publish", { path, publish, create }),
  gitlabNamespaces: (host: string) => invoke<GitLabNamespace[]>("gitlab_namespaces", { host }),
  /** Makes the project on GitLab (unless `create` is false), adds origin and pushes. */
  gitlabPublish: (path: string, host: string, publish: GitLabPublish, create = true) => invoke<string>("gitlab_publish", { path, host, publish, create }),
  githubRepo: () => invoke<GitHubRepo | null>("github_repo"),
  /** The GitLab projects the remotes point at, the default remote's first. */
  gitlabProjects: () => invoke<GitLabProject[]>("gitlab_projects"),
  gitlabMergeRequests: () => invoke<{ project: GitLabProject; mergeRequests: PullList } | null>("gitlab_merge_requests"),
  /** Merge request `!number` in full, in the shape of a pull request. */
  gitlabMergeRequest: (number: number) => invoke<PullRequest>("gitlab_merge_request", { number }),
  /** The requests `calls` send to GitLab, as curl. */
  gitlabCallsPreview: (calls: PullCall[], target?: ReviewTarget) => invoke<string[]>("gitlab_calls_preview", { calls, target }),
  /** Sends them in order, each shown in the sheet; answers with the merge request as it is now. */
  gitlabRun: (calls: PullCall[], target?: ReviewTarget) => invoke<unknown>("gitlab_run", { calls, target }),
  /** Opens a merge request, pipeline or job page of one of them in the browser. */
  openGitLab: (url: string) => invoke<void>("open_gitlab", { url }),
  /** Labels, settings and templates (on `rev`) for the form that opens a merge request. */
  gitlabCreateFacts: (rev: string) => invoke<GitLabCreateFacts>("gitlab_create_facts", { rev }),
  /** Who GitLab's CODEOWNERS asks to review what `branch` changes against `base`. */
  gitlabCodeOwners: (base: string, branch: string) => invoke<GitLabUser[]>("gitlab_code_owners", { base, branch }),
  gitlabPeople: (search: string) => invoke<GitLabUser[]>("gitlab_people", { search }),
  /** Fetch merge request `!number` and its target here, into project-scoped review refs. */
  gitlabFetch: (number: number, base: string, target?: ReviewTarget, allowStale = false, filesFetchId?: number) =>
    invoke<ReviewFetch>("gitlab_fetch", { number, base, target, allowStale, filesFetchId }),
  gitlabStatuses: (numbers: number[]) => invoke<PullStatus[]>("gitlab_statuses", { numbers }),
  /** Open and recently closed, the latest updated first. */
  githubPulls: () => invoke<PullList>("github_pulls"),
  githubPull: (number: number) => invoke<PullRequest>("github_pull", { number }),
  /** The requests as curl, for the sheet. */
  githubCallsPreview: (calls: PullCall[], target?: ReviewTarget) => invoke<string[]>("github_calls_preview", { calls, target }),
  /** Sends `action-event`s while it runs; resolves to what the last call (or a create) answered. */
  githubRun: (calls: PullCall[], target?: ReviewTarget) => invoke<{ number?: number; html_url?: string; sha?: string } | null>("github_run", { calls, target }),
  codeOwners: (base: string, branch: string) => invoke<string[]>("code_owners", { base, branch }),
  githubPullStatuses: () => invoke<PullStatus[]>("github_pull_statuses"),
  /** Fetches the pull request's head and base into project-scoped review refs, quietly. */
  pullFetch: (number: number, base: string, target?: ReviewTarget, allowStale = false, filesFetchId?: number) =>
    invoke<ReviewFetch>("pull_fetch", { number, base, target, allowStale, filesFetchId }),
  githubViewing: (number: number, target?: ReviewTarget) => invoke<Viewing>("github_viewing", { number, target }),
  /** One small call, sent quietly: no sheet, no Activity. */
  githubSend: (call: PullCall, target?: ReviewTarget) => invoke<unknown>("github_send", { call, target }),
  reviewDraft: (target: ReviewTarget, number: number) => invoke<ReviewDraftState>("review_draft", { target, number }),
  reviewDrafts: (gitlab = false) => invoke<Record<string, ReviewDraft>>("review_drafts", { gitlab }),
  /** Keeps the draft; null puts it away, a copy kept for 30 days. */
  saveReviewDraft: (target: ReviewTarget, number: number, draft: ReviewDraft | null, expected: string) => invoke<string>("save_review_draft", { target, number, draft, expected }),
  gitlabViewing: (number: number, target: ReviewTarget) => invoke<Viewing>("gitlab_viewing", { number, target }),
  gitlabSetViewed: (number: number, path: string, viewed: boolean, target: ReviewTarget) => invoke<void>("gitlab_set_viewed", { number, path, viewed, target }),
});

export const api = apiWithInvoke(tauriInvoke);

/** Keys of `settings.json`. */
export const settings = {
  detailsWidth: "oxbow.history.detailsWidth",
  sidebarWidth: "oxbow.sidebar.width",
  sidebarHidden: "oxbow.sidebar.hidden",
  detailsHidden: "oxbow.history.detailsHidden",
  changesWidth: "oxbow.changes.width",
  changesExpanded: "oxbow.changes.expanded",
  zoomLevel: "oxbow.window.zoomLevel",
};
