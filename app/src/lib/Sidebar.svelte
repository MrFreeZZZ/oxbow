<script lang="ts">
  import FavoriteStar from "./favorites/FavoriteStar.svelte";
  import { branchTarget, favoriteMenu } from "./favorites/menu";
  import { openMenuWithKey } from "./changesMenu";
  import { tick } from "svelte";
  import LucideIcon, { type LucideName } from "./LucideIcon.svelte";
  import Spinner from "./Spinner.svelte";
  import { badge, runListHint } from "./ci/summary";
  import SidebarSection from "./SidebarSection.svelte";
  import { SIDEBAR_INITIAL_LIMIT, nextSidebarLimit, sameSidebarRef, shownSidebarRefs, sidebarRemoteBranches, type RemoteBranchRow } from "./sidebarLists";
  import { useRepoScope } from "./repoScope";
  import { compareHead, compareRef } from "./compareRefs";
  import { shortcut } from "./keys";
  import { openInFileManagerLabel } from "./openFile";
  import type { History, HistoryRow, RefInfo, RepoSummary } from "./types";
  import type { ForgeKind } from "./forge";
  import { lane, NO_BRANCH_COLOR, shortTime, tint } from "./format";
  import { refNamePart, sharedLeads } from "./refNames";
  import { branchAccessibleName, branchTracking } from "./branchAccessibility";
  import BranchTrackingCounts from "./BranchTrackingCounts.svelte";
  import type { Request } from "./confirm.svelte";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import {
    deleteRemoteRequest as deleteRemoteRequestInRepo,
    deleteRequest as deleteRequestInRepo,
    detachRequest,
    keepRequest as keepRequestInRepo,
    newBranchRequest as newBranchRequestInRepo,
    renameRequest as renameRequestInRepo,
    switchRequest as switchRequestInRepo,
    remoteCheckoutRequest,
    upstreamOf,
    type BranchContext,
  } from "./branches";
  import { pushRequest as pushRequestInRepo, type SyncBlock } from "./remote";
  import { setUrlRequest } from "./repoSettings";
  import { mergeRequest as mergeRequestInRepo } from "./merge";
  import { dropsPushed, isProtected, lockedNote } from "./protect";
  import { branchMergeRequest as branchMergeRequestInRepo, gitlabOf, signedInTo as signedInToInRepo } from "./mergeRequest";
  import { savePatchesRequest as savePatchesRequestInRepo } from "./patches";
  import { stashMenu as stashMenuInRepo, stashRequest } from "./stash";
  import { deleteTagRequest as deleteTagRequestInRepo, fetchTagsRequest as fetchTagsRequestInRepo, isLocalTag, newTagRequest as newTagRequestInRepo, pushTagsRequest as pushTagsRequestInRepo, useRemoteTagRequest } from "./tags";
  import { downloadRequest as downloadRequestInRepo, installRequest, patternNote, pruneRequest, lfsTrackRequest, untrackRequest } from "./lfs.svelte";
  import { bytes } from "./unusual";
  import type { LfsPattern, ReadPart, RecentRepo, RemoteInfo, Submodule, Worktree } from "./types";
  import { PART_NAMES, age, errorLine, type ReadPhase, type ReadStates } from "./reads";
  import { checking, stale } from "./folders";
  import { addSubmoduleRequest as addSubmoduleRequestInRepo, openSubmoduleWindow as openSubmoduleWindowInRepo, submoduleMenu as submoduleEntriesInRepo, submoduleNote, submoduleWhere, syncRequest, updateRequest as updateRequestInRepo } from "./submodules";
  import { notInHistory } from "./objects";
  import { locateRequest, lockRequest, newWorktreeRequest as newWorktreeRequestInRepo, pruneWorktreesRequest, removeWorktreeRequest, tilde, unlockRequest, worktreeOf } from "./worktrees";

  const scope = useRepoScope();
  const deleteRemoteRequest = deleteRemoteRequestInRepo.bind(null, scope);
  const deleteRequest = deleteRequestInRepo.bind(null, scope);
  const keepRequest = keepRequestInRepo.bind(null, scope);
  const newBranchRequest = newBranchRequestInRepo.bind(null, scope);
  const renameRequest = renameRequestInRepo.bind(null, scope);
  const switchRequest = switchRequestInRepo.bind(null, scope);
  const deleteTagRequest = deleteTagRequestInRepo.bind(null, scope);
  const fetchTagsRequest = fetchTagsRequestInRepo.bind(null, scope);
  const newTagRequest = newTagRequestInRepo.bind(null, scope);
  const pushTagsRequest = pushTagsRequestInRepo.bind(null, scope);
  const { lens, oplog, confirm, api, start, github, ci, lfs, nav } = scope;
  const pushRequest = pushRequestInRepo.bind(null, scope);
  const mergeRequest = mergeRequestInRepo.bind(null, scope);
  const branchMergeRequest = branchMergeRequestInRepo.bind(null, scope);
  const signedInTo = signedInToInRepo.bind(null, scope);
  const savePatchesRequest = savePatchesRequestInRepo.bind(null, scope);
  const stashMenu = stashMenuInRepo.bind(null, scope);
  const downloadRequest = downloadRequestInRepo.bind(null, scope);
  const addSubmoduleRequest = addSubmoduleRequestInRepo.bind(null, scope);
  const openSubmoduleWindow = openSubmoduleWindowInRepo.bind(null, scope);
  const submoduleEntries = submoduleEntriesInRepo.bind(null, scope);
  const updateRequest = updateRequestInRepo.bind(null, scope);
  const newWorktreeRequest = newWorktreeRequestInRepo.bind(null, scope);

  let {
    repo,
    history,
    reads,
    changesPhase,
    onRetry,
    selectedRow,
    showingChanges,
    ctx,
    onOpen,
    onOpenPath,
    onWelcome,
    onPick,
    run,
    view,
    onView,
    revealFavorite,
    onCi,
    onChanges,
    onPickStash,
    onCompare,
    onEditStack,
    onPullRequest,
    submodule = null,
    onSubmodule,
    onReload,
    onActivity,
    editorButtonOff,
    onSync,
    pullBlock,
    pushBlock,
    onFetchRemote,
  }: {
    repo: RepoSummary;
    history: History;
    /** How well the worktrees and submodules were read; null before the first read. */
    reads: ReadStates | null;
    changesPhase: ReadPhase;
    /** Read a part again after it failed. */
    onRetry: (part: ReadPart) => void;
    selectedRow: HistoryRow | null;
    showingChanges: boolean;
    ctx: BranchContext;
    onOpen: () => void;
    onOpenPath: (path: string) => void;
    /** Show Welcome while keeping the current repository session. */
    onWelcome: () => void;
    /** Select a commit in History, loading older commits down to it; `missing` says why it
     *  can't be shown when no branch or tag reaches it. */
    onPick: (commit: string, missing?: string, options?: { keepSidebarOpen?: boolean; openFileList?: boolean }) => void;
    /** Confirm and run a change to the repository. */
    run: (request: Request | Promise<Request>) => void;
    /** The screen shown next to the sidebar. */
    view: "history" | "favorites" | "stashes" | "oplog" | "local" | "compare" | "file" | "stack" | "pull" | "reviews" | "ci" | "browse";
    onCi: (status: "" | "running" | "latest") => void;
    revealFavorite?: (id: string) => void;
    onView: (view: "history" | "favorites" | "stashes" | "oplog" | "local" | "reviews") => void;
    /** Open the uncommitted changes in the details panel, next to History. */
    onChanges: () => void;
    /** On the Stashes screen a stash in the list is picked there instead of in History. */
    onPickStash: (id: string, compare?: boolean, index?: number) => void;
    /** Open Compare: what `target` has against `base`. */
    onCompare: (base: string, target: string) => void;
    /** Open Edit Stack for the stack `branch` is in. */
    onEditStack: (branch: string) => void;
    /** Open the Pull Request screen of `branch`. */
    /** The Pull Request screen of `branch`; `forge` "gitlab": its merge request. */
    onPullRequest: (branch: string, number?: number | null, forge?: ForgeKind) => void;
    /** The path of the submodule shown next to the sidebar, if one is. */
    submodule?: string | null;
    /** Show a submodule's card in place of the commit's. */
    onSubmodule: (path: string) => void;
    /** Read the repository again, for changes the app hasn't noticed yet. */
    onReload: () => void;
    /** Open Activity, under Fetch; null with no remote to fetch from. */
    onActivity: (() => void) | null;
    editorButtonOff: boolean;
    onSync: (branch: string, kind: "pull" | "push") => void;
    pullBlock: SyncBlock | null;
    pushBlock: SyncBlock | null;
    onFetchRemote: (remote: string) => void;
  } = $props();

  /** The uncommitted changes, counted on their row above HEAD; null when there are none. */
  const changes = $derived(history.rows.find((r) => r.worktree)?.worktree ?? null);
  const noChangesTitle = $derived(changesPhase === "loading" ? "Reading changes…" :
    changesPhase === "ready" && history.changes ? "No uncommitted changes" : "Uncommitted changes aren’t known");

  /** The checked-out branch's pull request, for the Workspace item. */
  const headPull = $derived(history.head.branch ? github.pullOf(history.head.branch) : null);
  const headMr = $derived(history.head.branch && github.mrProject ? github.mergeRequestOf(history.head.branch) : null);

  const headName = $derived(history.head.branch ?? "HEAD");
  const compareItem = (kind: "local" | "remote" | "tag", name: string): MenuEntry => ({ kind: "item", label: `Compare with ${headName}`, icon: menuIcons.compare, run: () => onCompare(compareHead(history.head.branch), compareRef(kind, name)) });
  /** Browse Files at the commit a branch or tag points to, named by it. */
  const browseItem = (ref: RefInfo): MenuEntry => ({ kind: "item", label: "Browse Files", icon: menuIcons.folder, run: () => nav.openBrowse(ref.target, ref.name, null, { origin: "ref" }) });

  /** The open right-click menu and the ref it belongs to. */
  let menu = $state<{ x: number; y: number; label: string; ref: string; entries: MenuEntry[]; belowAnchor?: boolean } | null>(null);
  let collapsedRemotes = $state<Record<string, boolean>>({});
  let expandedTracked = $state<Record<string, boolean>>({});

  // The ref clicked last, while its commit is still the selected one.
  let clicked = $state<RefInfo | null>(null);
  let limits = $state<Record<string, number>>({});
  let list = $state<HTMLDivElement>();

  // Keep the highlighted item in view when the selection moves to another branch.
  $effect(() => {
    const ref = focused;
    if (!ref || !list) return;
    const item = [...list.querySelectorAll<HTMLElement>("[data-ref]")].find((el) =>
      el.dataset.ref === ref.name && el.dataset.refKind === ref.kind);
    item?.scrollIntoView({ block: "nearest" });
  });

  const detachedRef = { name: "HEAD", kind: "head" } as const;
  /** The branch or tag highlighted in the sidebar follows the selected commit. */
  const focused = $derived.by(() => {
    if (clicked && clicked.target === selectedRow?.id) return clicked;
    const branch = selectedRow?.graph.branch;
    if (branch) return { name: branch, kind: "local" } as const;
    if (selectedRow?.noBranch) return detachedRef;
    return selectedRow?.labels.find((label) => label.kind === "stash") ?? null;
  });

  const rowOf = $derived(new Map(history.rows.map((row) => [row.id, row])));
  /** While HEAD is detached, its commit. */
  const detached = $derived(!history.head.branch && history.head.commit && history.operation?.kind !== "rebase" ? (rowOf.get(history.head.commit) ?? null) : null);
  /** The branch a merge, rebase, cherry-pick or revert is changing, and the word for it. */
  const busy = $derived.by(() => {
    const op = history.operation;
    if (!op?.branch) return null;
    const word = { merge: "MERGING", squash: "SQUASHING", rebase: "REBASING", cherryPick: "PICKING", revert: "REVERTING", stashApply: "APPLYING", am: "PATCHING" }[op.kind];
    return { branch: op.branch, word };
  });

  /** Local branches: the checked-out one first, the rest by latest commit, newest first. */
  const branches = $derived(
    history.refs
      .filter((r) => r.kind === "local")
      .map((r) => ({ ref: r, time: rowOf.get(r.target)?.time ?? 0, color: rowOf.get(r.target)?.graph.color ?? 0 }))
      .sort((a, b) => {
        const ha = a.ref.name === history.head.branch ? 1 : 0;
        const hb = b.ref.name === history.head.branch ? 1 : 0;
        return hb - ha || b.time - a.time || a.ref.name.localeCompare(b.ref.name);
      }),
  );
  /** How much of each local branch's name is a start it shares with another, to give way first. */
  const branchLeads = $derived(sharedLeads(branches.map((b) => b.ref.name)));
  const tags = $derived(
    history.refs
      .filter((r) => r.kind === "tag")
      .map((r) => ({ ref: r, time: rowOf.get(r.target)?.time ?? 0 }))
      .sort((a, b) => b.time - a.time || b.ref.name.localeCompare(a.ref.name)),
  );
  const differentTags = $derived(new Set(history.tagComparison?.differences.map(({ name }) => name)));
  const localTags = $derived(new Set(history.localTags));
  const unknownTags = $derived(new Set(history.tagComparison?.unknown));

  /** Stashes, newest first. */
  const stashes = $derived(
    history.stashes.map((s) => ({
      ref: { name: `stash@{${s.index}}`, kind: "stash" as const, target: s.id, remote: null, tracking: null },
      title: s.title,
      branch: s.branch,
      info: s,
    })),
  );

  const remoteBranches = $derived(
    new Map(history.remotes.map(remote => [remote, sidebarRemoteBranches(remote, history.refs, rowOf)])),
  );

  const firstName = (name: string) => name.split(/\s+/)[0] ?? name;

  function copy(text: string, done = `Copied ${text}.`) {
    navigator.clipboard.writeText(text).then(
      () => confirm.say(done, "done"),
      () => confirm.say("Couldn’t copy to the clipboard.", "error"),
    );
  }

  function open(event: MouseEvent, label: string, ref: string, entries: MenuEntry[]) {
    event.preventDefault();
    menu = { x: event.clientX, y: event.clientY, label, ref, entries };
  }

  /** Repository details and actions first, then Home and recent repositories. */
  let remoteDetails: RemoteInfo[] | null = null;
  let remoteDetailsFailed = false;
  let repoMenuRequest = 0;
  let repoMenuAnchor: HTMLElement | null = null;
  $effect(() => {
    if (!scope.isActive()) {
      menu = null;
      repoMenuAnchor = null;
    }
  });
  let repoMenuExtra: MenuEntry[] = [];
  export async function repoMenu(event: MouseEvent, belowAnchor = false, extra: MenuEntry[] = []) {
    const anchor = event.currentTarget as HTMLElement;
    const box = anchor.getBoundingClientRect();
    repoMenuAnchor = anchor;
    repoMenuExtra = extra;
    const path = repo.path;
    const request = ++repoMenuRequest;
    remoteDetails = null;
    remoteDetailsFailed = false;
    let recent: RecentRepo[] = [];
    menu = { x: box.left, y: box.bottom + 4, label: `Repository ${repo.name}`, ref: path, entries: repoEntries(recent), belowAnchor };
    const refresh = (detailsOnly = false) => {
      if (request === repoMenuRequest && repo.path === path && menu?.ref === path) {
        const entries = repoEntries(recent);
        menu = { ...menu, entries: detailsOnly ? [entries[0], ...menu.entries.slice(1)] : entries };
      }
    };
    await Promise.all([
      api.recentRepos().catch(() => []).then((repos) => { recent = repos.filter((r) => r.path !== path && !r.missing); refresh(); }),
      api.repositoryRemotes().then((result) => {
        if (request !== repoMenuRequest || repo.path !== path) return;
        remoteDetails = result?.[0] === path ? result[1] : null;
        remoteDetailsFailed = remoteDetails === null;
        refresh(true);
      }).catch(() => {
        if (request !== repoMenuRequest || repo.path !== path) return;
        remoteDetailsFailed = true;
        refresh(true);
      }),
    ]);
  }

  function closeMenu() {
    if (menu?.ref === repo.path && document.hasFocus() && document.activeElement?.closest('[role="menu"]')) {
      repoMenuAnchor?.focus();
    }
    repoMenuAnchor = null;
    menu = null;
  }

  /** How many recent repositories the repository menu lists. */
  const RECENT_IN_MENU = 8;

  function repoEntries(recent: RecentRepo[]): MenuEntry[] {
    const count = history.refs.filter((ref) => ref.kind === "local").length;
    const remoteCount = history.refs.filter((ref) => ref.kind === "remote").length;
    const entries: MenuEntry[] = [
      { kind: "details", label: repo.name, path: repo.path,
        color: history.trunk ? ctx.colorOf(history.trunk) : 0,
        branches: `${count} local · ${remoteCount} remote`,
        remotes: remoteDetails ? (remoteDetails.length ? remoteDetails.map((remote) => ({
          label: `Remote · ${remote.name}`,
          lines: [remote.fetchUrl, ...(remote.pushUrl !== remote.fetchUrl ? [`Push: ${remote.pushUrl}`] : [])],
        })) : [{ label: "Remotes", lines: ["No remotes"] }]) : [{
          label: history.remotes.length ? `Remote · ${history.remotes.join(", ")}` : "Remotes",
          lines: [history.remotes.length ? (remoteDetailsFailed ? "Remote addresses unavailable" : "Loading remote addresses…") : "No remotes"],
        }],
      },
    ];
    entries.push(
      { kind: "item", label: "Copy Repository Path", icon: menuIcons.copy, run: () => copy(repo.path, "Copied the repository path.") },
      { kind: "item", label: openInFileManagerLabel(), icon: menuIcons.reveal, run: () => api.openInFileManager().catch((err) => confirm.fail(err)) },
      ...(!editorButtonOff ? [{ kind: "item" as const, label: "Open Repository in Editor", icon: "code-xml" as const, run: () => api.openRepositoryInEditor().catch((err) => confirm.fail(err)) }] : []),
      { kind: "item", label: "Open in Terminal", icon: menuIcons.terminal, run: () => api.openInTerminal().catch((err) => confirm.fail(err)) },
      { kind: "sep" },
      { kind: "item", label: "Reload", icon: "rotate-cw", keys: shortcut("reload"), run: onReload },
      ...(onActivity ? [{ kind: "item" as const, label: "Activity", icon: "activity" as const, run: onActivity }] : []),
      { kind: "sep" },
      { kind: "item", label: "Open Local Repository…", icon: menuIcons.folder, keys: shortcut("open"), run: onOpen },
      { kind: "item", label: "Clone Repository…", icon: menuIcons.download, keys: shortcut("clone"), run: () => start.clone() },
      { kind: "item", label: "New Repository…", icon: "folder-plus", keys: shortcut("newRepo"), run: () => start.newRepo() },
    );
    if (history.head.commit) entries.push({ kind: "sep" }, { kind: "item", label: "Add Submodule…", icon: "box", run: () => run(addSubmoduleRequest(submodules, repo.path)) });
    entries.push(
      { kind: "sep" },
      { kind: "item", label: "Oxbow Home", icon: menuIcons.home, run: onWelcome },
      ...repoMenuExtra,
    );
    if (recent.length) {
      entries.push({ kind: "sep" }, { kind: "header", label: "Recent", keys: shortcut("openRecent") });
      for (const r of recent.slice(0, RECENT_IN_MENU)) {
        entries.push({
          kind: "item", label: r.name, detail: tilde(r.path), icon: menuIcons.folder,
          run: () => onOpenPath(r.path),
          remove: { label: "Remove from Recent", run: () => forgetRecent(recent, r.path) },
        });
      }
      entries.push({ kind: "item", label: "Clear Recent", icon: "list-x", run: clearRecent });
    }
    return entries;
  }

  /** × on a recent repository: off the list, the menu stays open and the next one moves up. */
  function forgetRecent(recent: RecentRepo[], path: string) {
    api.forgetRepo(path).catch((err) => confirm.fail(err));
    if (menu) menu = { ...menu, entries: repoEntries(recent.filter((r) => r.path !== path)) };
  }

  /** Clear Recent: every repository but the one open now. */
  async function clearRecent() {
    try {
      await api.clearRecent([repo.path]);
      confirm.say("Cleared Recent Repositories.", "done");
    } catch (err) {
      confirm.fail(err);
    }
  }

  function branchFavorites(entries: MenuEntry[], ref: RefInfo) {
    if (!revealFavorite) return;
    const items = favoriteMenu(scope, branchTarget(scope.favorites, ref), revealFavorite);
    if (items.length) entries.push({ kind: "sep" }, ...items);
  }

  /** The right-click menu of a local branch. */
  function branchMenu(event: MouseEvent, ref: RefInfo) {
    const isHead = ref.name === history.head.branch;
    const isTrunk = ref.name === history.trunk;
    const t = ref.tracking;
    const status = isHead
      ? "checked out"
      : t?.gone
        ? "deleted on the remote"
        : !t
          ? "not on a remote yet"
          : t.ahead
            ? `${t.ahead} to push`
            : `on ${t.remote}`;
    const item = (label: string, icon: LucideName, act: () => void, danger = false): MenuEntry => ({ kind: "item", label, icon, run: act, danger });
    const elsewhere = worktreeOf(history, ref.name);
    const entries: MenuEntry[] = [{ kind: "header", label: `${ref.name} · ${elsewhere ? `in ${elsewhere.name}` : status}` }];
    const remove = () => run(api.deletionCheck(ref.name).then((check) => deleteRequest(ctx, ref, check)));
    if (elsewhere && !elsewhere.missing) entries.push(item(`Open ${elsewhere.name}`, menuIcons.open, () => openWorktree(elsewhere)));
    else if (!isHead && !elsewhere) entries.push(item("Check Out", menuIcons.checkout, () => run(switchRequest(ctx, ref.name))));
    if (!isHead) entries.push(compareItem("local", ref.name));
    entries.push(item("Copy Name", menuIcons.copy, () => copy(ref.name)), browseItem(ref));

    branchFavorites(entries, ref);
    const sharing = isHead ? [] : mergeItems(ref);
    if (isHead && upstreamOf(ref)) {
      sharing.push(
        { kind: "item", label: "Pull", icon: menuIcons.down, off: !!pullBlock, detail: pullBlock?.title, run: () => onSync(ref.name, "pull") },
        { kind: "item", label: "Push", icon: menuIcons.push, off: !!pushBlock, detail: pushBlock?.title, run: () => onSync(ref.name, "push") },
      );
    } else if (!upstreamOf(ref) && history.defaultRemote) {
      const unpushed = history.rows.filter((r) => r.unpushed && !r.worktree && r.graph.branch === ref.name);
      sharing.push(
        item(`Publish to ${history.defaultRemote}`, menuIcons.push, () =>
          run(
            pushRequest({
              branch: ref.name,
              color: ctx.colorOf(ref.name),
              tracking: null,
              remote: history.defaultRemote,
              remotes: history.remotes,
              unpushed,
            }),
          ),
        ),
      );
    }
    if (!isTrunk && github.repo) {
      const pull = github.pullOf(ref.name);
      sharing.push(item(pull ? `Pull Request #${pull.number}` : "Create Pull Request…", menuIcons.pullRequest, () => onPullRequest(ref.name)));
    }
    const project = !isTrunk ? gitlabOf(history, github.gitlab, ref) : null;
    const mr = project ? github.mergeRequestOf(ref.name) : null;
    if (mr) sharing.push(item(`Merge Request !${mr.number}`, menuIcons.pullRequest, () => onPullRequest(ref.name, null, "gitlab")));
    else if (project) sharing.push(item("Create Merge Request…", menuIcons.pullRequest, () => (ref.kind === "local" && signedInTo(project) ? onPullRequest(ref.name, null, "gitlab") : run(branchMergeRequest(ctx, ref, project)))));
    if (sharing.length) entries.push({ kind: "sep" }, ...sharing);
    entries.push({ kind: "sep" });
    entries.push(item(`New Branch from ${ref.name}…`, menuIcons.newBranch, () => run(newBranchRequest(ctx, ref.name))));
    if (!isHead && !elsewhere) entries.push(item("Open in New Worktree…", menuIcons.worktree, () => run(newWorktreeRequest(ctx, repo.path, ref.name))));
    if (!isTrunk) entries.push(item("Rename…", menuIcons.edit, () => run(renameRequest(ctx, ref))));
    // The branch's own commits, the ones the default branch doesn't have.
    const trunk = history.trunk;
    const trunkRef = history.trunkRef;
    if (!isTrunk && trunk && trunkRef) {
      const what = ["The commits of ", { branch: ref.name, color: ctx.colorOf(ref.name) }, " that ", { branch: trunk, color: ctx.colorOf(trunk) }, " doesn’t have"];
      entries.push(item("Save as Patches…", menuIcons.patch, () => run(savePatchesRequest({ to: compareRef("local", ref.name), since: trunkRef, count: 0, name: ref.name, what }))));
    }
    // A protected branch on a remote has pushed commits Edit Stack would rewrite.
    const locked = isProtected(history.protected, ref.name) && !!t && !t.gone;
    if (!isTrunk && !history.operation) {
      entries.push({ kind: "sep" });
      if (locked) entries.push({ kind: "note", label: lockedNote(ref.name) });
      else entries.push(item("Edit Stack…", menuIcons.rebase, () => onEditStack(ref.name)));
    }
    if (!isHead && !isTrunk && !elsewhere) {
      entries.push({ kind: "sep" }, item("Delete…", menuIcons.drop, remove, true));
      if (t?.gone) entries.push({ kind: "note", label: "Its branch on the remote is gone, usually after its pull request was merged." });
    }
    if (elsewhere) entries.push({ kind: "note", label: elsewhere.missing ? `Checked out in ${elsewhere.name}, whose folder is gone. Prune it under Worktrees to free the branch.` : `Checked out in ${elsewhere.name}. Git keeps a branch in one folder at a time.` });
    else if (isTrunk) entries.push({ kind: "note", label: "Default branch: rename and delete are turned off." });
    else if (isHead) entries.push({ kind: "note", label: "Checked out. Switch to another branch to delete it." });
    open(event, "Branch menu", ref.name, entries);
  }

  /** Merge and Rebase items for a branch other than the checked-out one. */
  function mergeItems(ref: RefInfo): MenuEntry[] {
    const here = history.head.branch ?? "HEAD";
    // A merge in progress has to be finished first; the banner says so.
    if (history.operation) return [];
    // Not a rebase that would rewrite pushed commits of a protected branch.
    return [
      { kind: "item", label: `Merge into ${here}…`, icon: menuIcons.merge, run: () => run(mergeRequest(ctx, ref)) },
      ...(history.head.branch && !dropsPushed(history, ref.target) ? [{ kind: "item", label: `Rebase ${here} onto ${ref.name}…`, icon: menuIcons.rebase, run: () => run(mergeRequest(ctx, ref, "rebase")) } as MenuEntry] : []),
    ];
  }

  function serverMenu(event: MouseEvent, name: string) {
    const path = repo.path;
    async function withRemote(action: (remote: RemoteInfo) => void) {
      try {
        const result = await api.repositoryRemotes();
        if (!scope.isActive() || repo.path !== path) return;
        const remote = result?.[0] === path && result[1].find((r) => r.name === name);
        if (!remote) return confirm.say(`Couldn’t read the address of ${name}.`, "warn");
        action(remote);
      } catch (error) {
        confirm.fail(error);
      }
    }
    open(event, "Remote menu", `remote:${name}`, [
      { kind: "item", label: `Fetch from ${name}`, icon: menuIcons.fetch, run: () => onFetchRemote(name) },
      { kind: "item", label: "Copy Address", icon: menuIcons.copy, run: () => withRemote((r) => copy(r.fetchUrl, "Copied the remote address.")) },
      { kind: "sep" },
      { kind: "item", label: "Edit Remote…", icon: menuIcons.edit, run: () => withRemote((r) => run(setUrlRequest(r))) },
    ]);
  }

  function checkoutRemote(row: RemoteBranchRow, local?: RefInfo) {
    if (local?.name === history.head.branch) return;
    if (reads && reads.tracking.phase !== "ready") {
      confirm.say("Branch tracking information is unavailable. Refresh and try again.", "warn");
      return;
    }
    run(remoteCheckoutRequest(scope, ctx, row.ref, row.author, local));
  }

  function checkoutItems(row: RemoteBranchRow): MenuEntry[] {
    if (!row.locals.length) {
      return [{ kind: "item", label: "Check Out as Local Branch", icon: menuIcons.checkout, run: () => checkoutRemote(row) }];
    }
    return row.locals.map(local => ({
      kind: "item", label: `Check Out ${local.name}`, icon: menuIcons.checkout,
      off: local.name === history.head.branch, run: () => checkoutRemote(row, local),
    }));
  }

  function doubleClickRemote(event: MouseEvent, row: RemoteBranchRow) {
    if (row.locals.length > 1) open(event, "Check out local branch", row.ref.name, checkoutItems(row));
    else checkoutRemote(row, row.locals[0]);
  }

  function remoteMenu(event: MouseEvent, row: RemoteBranchRow) {
    const { ref, short, author } = row;
    const entries: MenuEntry[] = [{ kind: "header", label: `${ref.name}${author ? ` · ${author}` : ""}` }, ...checkoutItems(row)];
    entries.push(compareItem("remote", ref.name));
    entries.push({ kind: "item", label: "Copy Name", icon: menuIcons.copy, run: () => copy(ref.name) }, browseItem(ref));
    branchFavorites(entries, ref);
    const sharing = mergeItems(ref);
    const project = github.gitlab.find((p) => p.remote === ref.remote);
    if (project && !row.locals.length && short !== "HEAD" && short !== history.trunk) {
      const mr = github.mergeRequestOf(short);
      sharing.push(mr
        ? { kind: "item", label: `Merge Request !${mr.number}`, icon: menuIcons.pullRequest, run: () => onPullRequest(short, null, "gitlab") }
        : { kind: "item", label: "Create Merge Request…", icon: menuIcons.pullRequest, run: () => run(branchMergeRequest(ctx, ref, project)) });
    }
    if (sharing.length) entries.push({ kind: "sep" }, ...sharing);
    if (!row.tracked) {
      entries.push({ kind: "sep" });
      entries.push({ kind: "item", label: `Delete on ${ref.remote}…`, icon: menuIcons.drop, danger: true, run: () => run(api.remoteDeletionCheck(ref.name).then((lost) => deleteRemoteRequest(ctx, ref, author, lost))) });
    }
    open(event, "Remote branch menu", ref.name, entries);
  }

  /** The right-click menu of the detached HEAD row. */
  function detachedMenu(event: MouseEvent, row: HistoryRow) {
    const sha = row.id.slice(0, 7);
    open(event, "Detached HEAD menu", "HEAD", [
      { kind: "header", label: `HEAD · ${sha} · not on a branch` },
      { kind: "item", label: "Create Branch…", icon: menuIcons.newBranch, run: () => run(keepRequest(ctx)) },
      { kind: "item", label: "Browse Files", icon: menuIcons.folder, run: () => nav.openBrowse(row.id) },
      { kind: "item", label: "Copy SHA", icon: menuIcons.copy, run: () => copy(row.id) },
    ]);
  }

  /** The right-click menu of a tag. */
  function tagMenu(event: MouseEvent, ref: RefInfo) {
    const row = rowOf.get(ref.target);
    const comparison = history.tagComparison;
    const difference = comparison?.differences.find((tag) => tag.name === ref.name);
    const entries: MenuEntry[] = [{ kind: "header", label: difference ? `${ref.name} · differs from ${comparison!.remote}` : ref.name }];
    entries.push(compareItem("tag", ref.name));
    entries.push({ kind: "item", label: "Copy Name", icon: menuIcons.copy, run: () => copy(ref.name) });
    entries.push(browseItem(ref));
    if (row) entries.push({ kind: "sep" });
    if (row) entries.push({ kind: "item", label: `New Branch from ${ref.name}…`, icon: menuIcons.newBranch, run: () => run(newBranchRequest(ctx, undefined, row)) });
    if (row && row.id !== history.head.commit) {
      entries.push({ kind: "item", label: "Check Out", icon: menuIcons.checkout, run: () => run(detachRequest(ctx, row, ref.name)) });
      entries.push({ kind: "note", label: "HEAD goes to the tagged commit, on no branch." });
    }
    const remote = history.defaultRemote;
    const canPush = remote && isLocalTag(ctx, ref.name);
    if (difference || canPush) entries.push({ kind: "sep" });
    if (difference && comparison) {
      if (comparison.stale) {
        entries.push({ kind: "note", label: "Last comparison. Fetch to confirm the remote tag again." });
        entries.push({ kind: "note", label: `Local ${difference.localId}\nRemote ${difference.remoteId}` });
      } else {
        entries.push({ kind: "item", label: "Use Remote Tag…", icon: menuIcons.download, run: () => {
          const request = useRemoteTagRequest(scope, history, ref.name);
          if (request) run(request);
        } });
      }
    }
    if (canPush) {
      entries.push({ kind: "item", label: `Push to ${remote}`, icon: menuIcons.push, run: () => run(pushTagsRequest(ctx, [ref.name])) });
    }
    entries.push({ kind: "sep" });
    entries.push({ kind: "item", label: "Delete Tag…", icon: menuIcons.drop, danger: true, run: () => run(deleteTagRequest(ctx, ref.name)) });
    open(event, "Tag menu", ref.name, entries);
  }

  function stashesMenu(event: MouseEvent) {
    const off = !changes || !!history.operation || !!history.bisect;
    open(event, "Stashes menu", "stashes-heading", [
      { kind: "item", label: "Stash Changes…", icon: menuIcons.stash, off, run: () => run(stashRequest(ctx)) },
    ]);
  }

  /** The menu of the Tags heading: tags as a whole. */
  function tagsMenu(event: MouseEvent) {
    const remote = history.defaultRemote;
    const local = history.localTags;
    const entries: MenuEntry[] = [{ kind: "item", label: "New Tag…", icon: menuIcons.tag, run: () => run(newTagRequest(ctx)) }];
    if (remote) {
      entries.push({ kind: "sep" });
      if (local.length) entries.push({ kind: "item", label: `Push ${local.length} Local ${local.length === 1 ? "Tag" : "Tags"} to ${remote}`, icon: menuIcons.push, run: () => run(pushTagsRequest(ctx, local)) });
      entries.push({ kind: "item", label: `Fetch Tags from ${remote}`, icon: menuIcons.fetch, run: () => run(fetchTagsRequest(ctx)) });
    }
    open(event, "Tags menu", "tags-heading", entries);
  }

  /** What to do when an LFS action needs git-lfs and it isn't ready: install it or turn it on. */
  function needsLfs(): MenuEntry[] {
    const request = installRequest(repo.name);
    if (request) return [{ kind: "item", label: `${request.button} Git LFS…`, icon: menuIcons.lfs, run: () => run(request) }];
    return [
      { kind: "item", label: "Download Git LFS…", icon: menuIcons.open, run: () => api.openLfsDownload().catch((err) => confirm.fail(err)) },
      { kind: "note", label: "git-lfs isn’t installed, and Oxbow didn’t find Homebrew to install it with." },
    ];
  }

  /** LFS files that are only pointers here, and how big they are once downloaded. */
  const lfsMissing = $derived(lfs.patterns.reduce((n, p) => n + p.missing, 0));
  const lfsMissingSize = $derived((lfs.status?.missingFiles ?? []).reduce((n, f) => n + f.size, 0));

  /** The menu of the Git LFS heading: LFS as a whole. */
  function lfsMenu(event: MouseEvent) {
    const missing = lfs.patterns.reduce((n, p) => n + p.missing, 0);
    const entries: MenuEntry[] = [];
    if (!lfs.ready) entries.push(...needsLfs(), { kind: "sep" });
    else {
      entries.push({ kind: "item", label: "Track Files…", icon: menuIcons.lfs, run: () => run(lfsTrackRequest(null, null)) });
      entries.push({ kind: "sep" });
      entries.push({ kind: "item", label: missing ? `Download ${missing} ${missing === 1 ? "File" : "Files"}` : "Download All Files", icon: menuIcons.download, run: () => run(downloadRequest(null)) });
      entries.push({ kind: "item", label: "Free Up Space…", icon: menuIcons.drop, run: () => run(api.lfsPrunePreview().catch(() => null).then(pruneRequest)) });
    }
    open(event, "Git LFS menu", "lfs-heading", entries);
  }

  /** The menu of one LFS pattern. */
  function patternMenu(event: MouseEvent, p: LfsPattern) {
    const entries: MenuEntry[] = [{ kind: "header", label: `${p.pattern} · ${p.files} ${p.files === 1 ? "file" : "files"}` }];
    entries.push({
      kind: "item",
      label: "Show Matching Files",
      icon: "folder-search",
      run: () => {
        nav.quickPattern = p.pattern;
        nav.quickOpen = true;
      },
    });
    entries.push({ kind: "item", label: "Copy Pattern", icon: menuIcons.copy, run: () => copy(p.pattern) });
    if (!lfs.ready || p.missing) entries.push({ kind: "sep" });
    if (!lfs.ready) entries.push(...needsLfs());
    else if (p.missing) entries.push({ kind: "item", label: `Download ${p.missing} ${p.missing === 1 ? "File" : "Files"}`, icon: menuIcons.download, run: () => run(downloadRequest(p)) });
    if (lfs.ready) {
      entries.push({ kind: "sep" });
      entries.push({ kind: "item", label: "Stop Tracking…", icon: menuIcons.ignore, run: () => run(untrackRequest(p.pattern)) });
    }
    open(event, "Git LFS pattern menu", `lfs:${p.pattern}`, entries);
  }

  /** Working folders of the repository, the main one first, as git lists them. */
  const worktrees = $derived(history.worktrees);

  /** A worktree in its own window, or the window that already has it. */
  function openWorktree(wt: Worktree) {
    api.openWindow(wt.path).catch((err) => confirm.fail(err));
  }

  /** The commit a worktree has checked out, selected in History, older commits loaded down to it. */
  function showWorktree(wt: Worktree) {
    if (!wt.head) return;
    clicked = wt.branch ? (history.refs.find((r) => r.kind === "local" && r.name === wt.branch) ?? null) : null;
    onPick(wt.head, notInHistory(wt.head, wt));
  }

  /** What the note on a worktree's row says. */
  function worktreeNote(wt: Worktree): { text: string; count?: true; tone?: "accent" | "warn" } | null {
    if (wt.current) return { text: "this window", tone: "accent" };
    if (wt.missing) return { text: "missing", tone: "warn" };
    if (checking(wt)) return { text: "checking…" };
    if (wt.changed === null) return { text: "status unknown", tone: "warn" };
    if (stale(wt)) return { text: "may be stale", tone: "warn" };
    if (wt.changed) return { text: `${wt.changed} changed`, count: true };
    return null;
  }

  /** How far a worktree's branch is ahead of and behind its upstream, when it has one. */
  function worktreeTracking(wt: Worktree) {
    if (!wt.branch) return null;
    const ref = history.refs.find((r) => r.kind === "local" && r.name === wt.branch);
    return ref ? branchTracking(history, ref) : null;
  }

  /** What locking does, for the row's tooltip and the menu. */
  const LOCK_WHY = "Git won’t prune or remove a locked worktree, so it stays known while its folder is away, e.g. on a drive that isn’t connected.";

  /** The tooltip of a worktree's row. */
  function worktreeTitle(wt: Worktree, tracking: ReturnType<typeof worktreeTracking>): string {
    const lines = [wt.missing ? `Folder not found at ${tilde(wt.path)}` : wt.current ? tilde(wt.path) : `${tilde(wt.path)} · double-click to open its window`];
    if (checking(wt)) lines.push("Counting its uncommitted changes…");
    else if (wt.changed === null) lines.push(`Couldn’t count its uncommitted changes: ${errorLine(wt.statusError)}`);
    else if (stale(wt))
      lines.push(`The last count found ${wt.changed ? `${wt.changed} ${wt.changed === 1 ? "file" : "files"} with uncommitted changes` : "no uncommitted changes"}; counting again failed: ${errorLine(wt.statusError)}`);
    else if (wt.changed) lines.push(`${wt.changed} ${wt.changed === 1 ? "file" : "files"} with uncommitted changes there`);
    if (tracking && (tracking.ahead || tracking.behind)) lines.push(tracking.title);
    const pull = wt.branch && github.repo ? github.pullOf(wt.branch) : null;
    if (pull) lines.push(`Pull request #${pull.number} (${pull.draft && pull.state === "open" ? "draft" : pull.state}): ${pull.title}`);
    if (wt.locked !== null) lines.push(`Locked${wt.locked ? `: ${wt.locked}` : ""}. ${LOCK_WHY}`);
    return lines.join("\n");
  }

  /** The menu of a worktree. */
  function worktreeMenu(event: MouseEvent, wt: Worktree) {
    const where = wt.branch ?? (wt.head ? `detached at ${wt.head.slice(0, 7)}` : "no commits");
    const entries: MenuEntry[] = [{ kind: "header", label: `${wt.name} · ${where}` }];
    const lock: MenuEntry[] = wt.main
      ? []
      : wt.locked !== null
        ? [{ kind: "item", label: "Unlock…", icon: "lock-open", run: () => run(unlockRequest(wt)) }]
        : [{ kind: "item", label: "Lock…", icon: "lock", run: () => run(lockRequest(wt)) }];
    if (wt.missing) {
      entries.push({ kind: "note", label: `Folder not found at ${tilde(wt.path)}.` });
      entries.push({ kind: "item", label: "Locate Folder…", icon: "folder-search", run: () => locateRequest(ctx, wt).then((request) => request && run(request)) });
      entries.push({ kind: "item", label: "Copy Path", icon: menuIcons.copy, run: () => copy(wt.path) });
      if (lock.length) entries.push({ kind: "sep" }, ...lock);
      if (wt.locked === null) entries.push({ kind: "sep" }, { kind: "item", label: "Prune…", icon: menuIcons.drop, danger: true, run: () => run(pruneWorktreesRequest(ctx)) });
      if (wt.locked !== null) entries.push({ kind: "note", label: "Locked, so Prune leaves it. Unlock it to let Prune forget it." });
      open(event, "Worktree menu", `worktree:${wt.path}`, entries);
      return;
    }
    if (!wt.current) entries.push({ kind: "item", label: "Open in New Window", icon: menuIcons.open, run: () => openWorktree(wt) });
    if (wt.head) entries.push({ kind: "item", label: wt.branch ? `Show ${wt.branch} in History` : "Show in History", icon: menuIcons.history, run: () => showWorktree(wt) });
    entries.push(
      { kind: "item", label: "Show in Finder", icon: menuIcons.reveal, run: () => api.revealWorktree(wt.path).catch((err) => confirm.fail(err)) },
      { kind: "item", label: "Open in Terminal", icon: menuIcons.terminal, run: () => api.openInTerminal(wt.path).catch((err) => confirm.fail(err)) },
      { kind: "item", label: "Copy Path", icon: menuIcons.copy, run: () => copy(wt.path) },
    );
    const removable = !wt.main && !wt.current;
    if (lock.length) entries.push({ kind: "sep" });
    entries.push(...lock);
    if (wt.locked !== null) entries.push({ kind: "note", label: `Locked${wt.locked ? `: ${wt.locked}` : ""}. Prune leaves it, and Remove unlocks it first.` });
    else if (!wt.main) entries.push({ kind: "note", label: "Lock keeps Prune from forgetting it while its folder is away, e.g. on a drive that isn’t connected." });
    if (removable) entries.push({ kind: "sep" }, { kind: "item", label: "Remove Worktree…", icon: menuIcons.drop, danger: true, run: () => run(removeWorktreeRequest(ctx, wt)) });
    if (wt.main) entries.push({ kind: "note", label: "The main folder: it holds the repository, so it can’t be removed." });
    else if (wt.current) entries.push({ kind: "note", label: "Open in this window. To remove it, use the main folder’s window." });
    open(event, "Worktree menu", `worktree:${wt.path}`, entries);
  }

  /** Submodules: other repositories in folders here, at commits this one records. */
  const submodules = $derived(history.submodules);

  /** The menu of a submodule, the same as on its card. */
  function submoduleMenu(event: MouseEvent, sub: Submodule) {
    open(event, "Submodule menu", `submodule:${sub.path}`, submoduleEntries(sub, submodules, repo.path, run, () => onSubmodule(sub.path)));
  }

  /** The menu of the Submodules heading: all of them at once. */
  function submodulesMenu(event: MouseEvent) {
    const entries: MenuEntry[] = [{ kind: "item", label: "Add Submodule…", icon: "box", run: () => run(addSubmoduleRequest(submodules, repo.path)) }];
    if (submodules.length) {
      entries.push(
        { kind: "sep" },
        { kind: "item", label: "Update All", icon: "box", run: () => run(updateRequest(submodules, null, repo.path)) },
        { kind: "item", label: "Sync All URLs", icon: menuIcons.fetch, run: () => run(syncRequest(null)) },
      );
    }
    open(event, "Submodules menu", "submodules-heading", entries);
  }

  /** Select the ref's latest commit. Keep branch rows in place for a possible second click. */
  function focus(r: RefInfo) {
    clicked = r;
    const branch = r.kind === "local" || r.kind === "remote";
    onPick(r.target, undefined, {
      keepSidebarOpen: branch,
      openFileList: !branch || (r.kind === "local" && r.name === history.head.branch),
    });
  }

  function shown<T extends { ref: RefInfo }>(key: string, items: T[]): T[] {
    return shownSidebarRefs(items, limits[key] ?? SIDEBAR_INITIAL_LIMIT, focused);
  }

  async function changeLimit(event: MouseEvent & { currentTarget: HTMLButtonElement }, key: string, limit: number, firstNew?: string) {
    const footer = event.currentTarget.parentElement;
    const keyboard = event.detail === 0;
    const scroll = list;
    const top = scroll?.scrollTop ?? 0;
    limits = { ...limits, [key]: limit };
    await tick();
    if (!scroll || !footer?.isConnected) return;
    if (limit === SIDEBAR_INITIAL_LIMIT) {
      footer.scrollIntoView({ block: "nearest" });
      if (keyboard) footer.querySelector("button")?.focus({ preventScroll: true });
    } else {
      scroll.scrollTop = top;
      if (keyboard && firstNew && footer.parentElement) {
        const row = [...footer.parentElement.querySelectorAll<HTMLButtonElement>("[data-ref]")].find((item) => item.dataset.ref === firstNew);
        row?.focus({ preventScroll: true });
      }
    }
  }
</script>

<!-- A branch's name: a start it shares with others in the list gives way first, so what tells
     it apart stays in sight; the whole name is in the row's tooltip. -->
{#snippet namePart(name: string, start: number, end: number, lead: boolean)}
  {const { prefix, text } = $derived(refNamePart(name, start, end))}
  <span class={{ lead, rest: !lead, prefix: !text }}>{#if prefix}<span class="prefix">{prefix}</span>{/if}{text}</span>
{/snippet}

{#snippet refName(name: string, lead: number, bold = false)}
  <span class={["grow ref-name", { bold }]}>{#if lead}{@render namePart(name, 0, lead, true)}{/if}{@render namePart(name, lead, name.length, false)}</span>
{/snippet}

{#snippet more(key: string, items: { ref: RefInfo }[])}
  {#if items.length > SIDEBAR_INITIAL_LIMIT}
    {const limit = $derived(limits[key] ?? SIDEBAR_INITIAL_LIMIT)}
    {const next = $derived(nextSidebarLimit(limit, items.length))}
    <div class="more-actions">
      {#if limit < items.length}
        <button class="more" onclick={(e) => changeLimit(e, key, next, items[limit].ref.name)}>
          <LucideIcon name="chevron-down" size={14} />
          Show {next - limit} more
        </button>
        <button class="more" onclick={(e) => changeLimit(e, key, Infinity, items[limit].ref.name)}>Show all {items.length}</button>
      {:else}
        <button class="more" onclick={(e) => changeLimit(e, key, SIDEBAR_INITIAL_LIMIT)}>
          <LucideIcon name="chevron-up" size={14} />
          Show less
        </button>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet remoteRows(key: string, rows: RemoteBranchRow[])}
  {const leads = $derived(sharedLeads(rows.map(rb => rb.short)))}
  {#each shown(key, rows) as rb (rb.ref.name)}
    {const target = $derived(revealFavorite && branchTarget(scope.favorites, rb.ref))}
    <div class={["branch-row", { stars: !!revealFavorite }]}>
    <button
      class={["item nested", { "menu-open": menu?.ref === rb.ref.name || lens.pointedRef === rb.ref.name }]}
      data-ref={rb.ref.name}
      data-ref-kind={rb.ref.kind}
      style:--ring={lane(rb.color)}
      style:background={sameSidebarRef(rb.ref, focused) || lens.pointedRef === rb.ref.name ? tint(rb.color, "head") : undefined}
      data-tooltip="{rb.ref.name}{rb.locals.length ? ` · Local: ${rb.locals.map(l => l.name).join(", ")}` : ''}{rb.author ? ` · ${rb.author}` : ''}{rb.time ? ` · ${shortTime(rb.time)}` : ''}"
      onclick={() => focus(rb.ref)}
      ondblclick={(e) => doubleClickRemote(e, rb)}
      onkeydown={e => openMenuWithKey(e)}
      oncontextmenu={(e) => remoteMenu(e, rb)}
    >
      <LucideIcon name="git-branch" size={14} />
      {@render refName(rb.short, leads.get(rb.short) ?? 0)}
      <!-- The name matters more than who moved it: only the time stays, and the row's
           tooltip has the author. -->
      <span class="meta when">{rb.time ? shortTime(rb.time) : firstName(rb.author)}</span>
    </button>
    {#if target}
      <FavoriteStar {target} placement="sidebar" oncontextmenu={event => remoteMenu(event, rb)}/>
    {/if}
    </div>
  {/each}
  {@render more(key, rows)}
{/snippet}

<nav aria-label="Sidebar">
  <div class="lights" data-tauri-drag-region></div>

  <div class="scroll thin-scroll" bind:this={list}>
    <SidebarSection label="Workspace" setting="oxbow.sidebar.workspaceCollapsed">
      <button class={["item", { current: view === "history" && !showingChanges }]} onclick={() => onView("history")}>
        <LucideIcon name="history" />
        <span class="grow">History</span>
      </button>
      <button class={["item", { current: view === "favorites" }]} onclick={() => onView("favorites")}>
        <LucideIcon name="star" />
        <span class="grow">Favorites</span>
        {#if scope.favorites.count}<span class="sidebar-count">{scope.favorites.count}</span>{/if}
      </button>
      <!-- Always here, as in the design: the same panel as the row of uncommitted changes above HEAD. -->
      <button
        class={["item", { current: showingChanges }]}
        disabled={!changes && !showingChanges}
        onclick={onChanges}
        data-tooltip={!changes ? noChangesTitle : changes.unknown ? `Couldn’t read the uncommitted changes: ${errorLine(reads?.changes.error ?? null)}` : changes.conflicted ? `${changes.conflicted} conflicted` : `${changes.staged} staged · ${changes.unstaged} not staged`}
      >
        <LucideIcon name="file-diff" color={changes?.conflicted ? "var(--orange)" : undefined} />
        <span class="grow">Changes</span>
        {#if changes?.unknown}<span class="sidebar-count warn">?</span>{:else if changes}<span class="sidebar-count">{changes.files}</span>{/if}
      </button>
      <button class={["item", { current: view === "stashes" }]} onclick={() => onView("stashes")}>
        <LucideIcon name="archive" />
        <span class="grow">Stashes</span>
        {#if history.stashes.length}<span class="sidebar-count">{history.stashes.length}</span>{/if}
      </button>
      {#if github.repo && history.head.branch && history.head.branch !== history.trunk}
        {const branch = $derived(history.head.branch)}
        <button class={["item", { current: view === "pull" }]} onclick={() => onPullRequest(branch)} data-tooltip={headPull ? `Pull request #${headPull.number} of ${branch}` : `Open a pull request for ${branch}`}>
          <LucideIcon name="git-pull-request" />
          <span class="grow">Pull Request</span>
          {#if headPull}<span class="meta">#{headPull.number}</span>{/if}
        </button>
      {/if}
      {#if github.mrProject && history.head.branch && history.head.branch !== history.trunk}
        {const branch = $derived(history.head.branch)}
        <button class={["item", { current: view === "pull" }]} onclick={() => onPullRequest(branch, null, "gitlab")} data-tooltip={headMr ? `Merge request !${headMr.number} of ${branch}` : `Open a merge request for ${branch}`}>
          <LucideIcon name="git-pull-request" />
          <span class="grow">Merge Request</span>
          {#if headMr}<span class="meta">!{headMr.number}</span>{/if}
        </button>
      {/if}
      {#if github.repo || github.mrProject}
        {const waiting = $derived(github.waiting.length)}
        {const noun = $derived(github.repo ? "pull request" : "merge request")}
        <button class={["item", { current: view === "reviews" }]} onclick={() => onView("reviews")} data-tooltip={waiting ? `${waiting} ${noun}${waiting === 1 ? " asks" : "s ask"} for your review` : `Open ${noun}s, yours and others’`}>
          <LucideIcon name="message-square-text" />
          <span class="grow">Reviews</span>
          {#if waiting}<span class="sidebar-count">{waiting}</span>{/if}
        </button>
      {/if}
      {#if ci.targets.length}
        {const counts = $derived(badge(ci.summary, ci.failures.length))}
        {const stale = $derived(!!ci.error || ci.summary?.fresh === false)}
        {const updated = $derived(ci.updatedAt === null ? ci.error : (stale ? "Stale · " : "") + "Updated " + age({ at: ci.updatedAt, phase: "ready", error: null }, Date.now()))}
        {const failures = $derived([`${counts.failures} latest failures in loaded history`, runListHint(ci.failures), updated].join("\n"))}
        <div class={["item ci", { current: view === "ci", stale }]} data-tooltip={updated}>
          <button class="ci-name" onclick={() => onCi("")}>
            <LucideIcon name={ci.target?.provider === "gitlab" ? "git-graph" : "square-play"} />
            <span class="grow">{ci.label}</span>
          </button>
          {#if counts.running}
            <button class="sidebar-count" onclick={() => onCi("running")} aria-label="Show {counts.running} running"
              data-tooltip={[`${counts.running} running`, runListHint(ci.runs.filter(r => r.status === "running")), updated].join("\n")}>
              <Spinner size={12} color="var(--accent-text)" />{counts.running}
            </button>
          {:else if counts.running === null && (ci.summary || ci.error)}
            <span class="sidebar-count warn" data-tooltip={updated || "Running count unavailable"}>?</span>
          {/if}
          {#if counts.failures}
            <button class="sidebar-count failure" onclick={() => onCi("latest")} data-tooltip={failures}
              aria-label="Show {counts.failures} latest failures in loaded history">
              {#if counts.running === 0}{counts.failures}{:else}<span class="dot"></span>{/if}
            </button>
          {/if}
        </div>
      {/if}
      <button class={["item", { current: view === "oplog" }]} onclick={() => onView("oplog")} data-tooltip="Every step Oxbow ran here, to undo or restore">
        <LucideIcon name="scroll-text" />
        <span class="grow">Operation Log</span>
        {#if oplog.entries.length}<span class="sidebar-count">{oplog.entries.length}</span>{/if}
      </button>
      <button class={["item", { current: view === "local" }]} onclick={() => onView("local")} data-tooltip="Every version of a file saved lately, by any editor, to compare or restore">
        <LucideIcon name="file-clock" />
        <span class="grow">Local History</span>
      </button>
    </SidebarSection>

    <SidebarSection label="Branches" setting="oxbow.sidebar.branchesCollapsed"
      oncontextmenu={(e) => open(e, "Branches menu", "branches-heading", [{ kind: "item", label: "New Branch…", icon: menuIcons.newBranch, run: () => run(newBranchRequest(ctx)) }])}>
      {#snippet actions()}
        <button class="add" onclick={() => run(newBranchRequest(ctx))} aria-label="New branch" data-tooltip="New Branch…">
          <LucideIcon name="plus" size={15} />
        </button>
      {/snippet}
      {#if detached}
        <!-- Gray, the color of what belongs to no branch. -->
        {const color = $derived(NO_BRANCH_COLOR)}
        <button
          class={["item", { "branch-selected": sameSidebarRef(detachedRef, focused), "menu-open": menu?.ref === "HEAD" }]}
          data-ref={detachedRef.name}
          data-ref-kind={detachedRef.kind}
          style:--ring={lane(color)}
          style:background={sameSidebarRef(detachedRef, focused) ? tint(color, "head") : undefined}
          onclick={() => onPick(detached.id)}
          oncontextmenu={(e) => detachedMenu(e, detached)}
        >
          <LucideIcon name="git-commit-horizontal" color={lane(color)} />
          <span class="grow ellipsis bold">Detached HEAD</span>
          <span class="head">HEAD</span>
        </button>
      {/if}
      {#each shown("branches", branches) as b (b.ref.name)}
        {const head = $derived(b.ref.name === history.head.branch || busy?.branch === b.ref.name)}
        {const tracking = $derived(branchTracking(history, b.ref))}
        {const selected = $derived(sameSidebarRef(b.ref, focused))}
        {const target = $derived(revealFavorite && branchTarget(scope.favorites, b.ref))}
        <div class={["branch-row", { stars: !!revealFavorite }]}>
        <button
          class={["item local-branch", {
            "branch-selected": selected,
            "menu-open": menu?.ref === b.ref.name || lens.pointedRef === b.ref.name,
          }]}
          data-ref={b.ref.name}
          data-ref-kind={b.ref.kind}
          style:--ring={lane(b.color)}
          style:background={selected || lens.pointedRef === b.ref.name ? tint(b.color, "head") : undefined}
          data-tooltip={tracking.title}
          aria-label={branchAccessibleName({
            name: b.ref.name,
            current: b.ref.name === history.head.branch,
            tracking,
            worktree: worktreeOf(history, b.ref.name),
            pullNumber: !head ? github.openPullOf(b.ref.name)?.number : null,
            mergeNumber: github.openMergeRequestOf(b.ref.name)?.number,
            operation: busy?.branch === b.ref.name ? busy.word : null,
          })}
          onclick={(event) => { if (event.detail <= 1) focus(b.ref); }}
          ondblclick={() => b.ref.name !== history.head.branch && run(switchRequest(ctx, b.ref.name))}
          onkeydown={e => openMenuWithKey(e)}
          oncontextmenu={(e) => branchMenu(e, b.ref)}
        >
          <span class="dot" style:background={lane(b.color)}></span>
          <span class="grow branch-title">
            {@render refName(b.ref.name, branchLeads.get(b.ref.name) ?? 0, head)}
            {#if head && busy?.branch !== b.ref.name}<span class="head">HEAD</span>{/if}
          </span>
          {#if tracking.gone}<span class="badge">gone</span>{/if}
          {#if worktreeOf(history, b.ref.name)}
            {const wt = $derived(worktreeOf(history, b.ref.name)!)}
            <LucideIcon name="folder" size={12} color={wt.missing ? "var(--orange)" : "var(--text2)"} />
          {/if}
          {#if github.openPullOf(b.ref.name) && !head}<span class="meta" data-tooltip="Pull request #{github.openPullOf(b.ref.name)?.number}">#{github.openPullOf(b.ref.name)?.number}</span>{/if}
          {#if github.openMergeRequestOf(b.ref.name)}<span class="meta" data-tooltip="Merge request !{github.openMergeRequestOf(b.ref.name)?.number}">!{github.openMergeRequestOf(b.ref.name)?.number}</span>{/if}
          {#if busy?.branch === b.ref.name}<span class="head busy">{busy.word}</span>{/if}
          {#if tracking.ahead || tracking.behind}
            <span class="sidebar-count"><BranchTrackingCounts ahead={tracking.ahead} behind={tracking.behind} /></span>
          {/if}
        </button>
        {#if target}
          <FavoriteStar {target} placement="sidebar" oncontextmenu={event => branchMenu(event, b.ref)}/>
        {/if}
        </div>
      {/each}
      {@render more("branches", branches)}
    </SidebarSection>

    {#if stashes.length}
      <SidebarSection label="Stashes" setting="oxbow.sidebar.stashesCollapsed" oncontextmenu={stashesMenu}>
        {#each shown("stashes", stashes) as s (s.ref.name)}
          <button
            class="item"
            data-ref={s.ref.name}
            data-ref-kind={s.ref.kind}
            style:background={view === "history" && sameSidebarRef(s.ref, focused) ? "var(--side-sel)" : undefined}
            onclick={() => (view === "stashes" ? onPickStash(s.ref.target, false, s.info.index) : focus(s.ref))}
            oncontextmenu={(e) => open(e, "Stash menu", s.ref.name, stashMenu(ctx, s.info, run, copy, onPickStash))}
            data-tooltip="{s.ref.name}{s.branch ? ` on ${s.branch}` : ''}: {s.title}"
          >
            <LucideIcon name="layers" />
            <span class="grow ellipsis">{s.title}</span>
            <span class="meta">{s.ref.name}</span>
          </button>
        {/each}
        {@render more("stashes", stashes)}
      </SidebarSection>
    {/if}

    {#if lfs.patterns.length}
      <SidebarSection label="Git LFS" setting="oxbow.sidebar.lfsCollapsed" oncontextmenu={lfsMenu} note={lfs.ready ? undefined : lfs.status?.version ? "turned off" : "not installed"}>
        {#snippet actions()}
          <button class="add" onclick={lfsMenu} aria-label="Git LFS actions">
            <LucideIcon name="ellipsis" size={15} />
          </button>
          {#if lfs.ready}
            <button class="add" onclick={() => run(lfsTrackRequest(null, null))} aria-label="Track files with Git LFS" data-tooltip="Track Files…">
              <LucideIcon name="plus" size={15} />
            </button>
          {/if}
        {/snippet}
        {#if lfs.ready && lfsMissing}
          <button class="item lfs" style:--ring="var(--sep)" onclick={() => run(downloadRequest(null, undefined, true))} data-tooltip="List the files that are only pointers here, and download them">
            <LucideIcon name="download" />
            <span class="grow lfs-text">
              <span class="ellipsis pattern">Not downloaded</span>
              <span class="ellipsis sub">{bytes(lfsMissingSize)}</span>
            </span>
            <span class="meta">Download…</span>
            <span class="sidebar-count">{lfsMissing} {lfsMissing === 1 ? "file" : "files"}</span>
          </button>
        {/if}
        {#each lfs.patterns as p (p.pattern)}
          {const pointers = $derived(!lfs.ready && p.missing > 0)}
          {const files = $derived(pointers ? p.missing : p.files)}
          <button
            class={["item lfs", { "menu-open": menu?.ref === `lfs:${p.pattern}` }]}
            style:--ring="var(--sep)"
            onclick={(e) => patternMenu(e, p)}
            oncontextmenu={(e) => patternMenu(e, p)}
          >
            <LucideIcon name="hard-drive" color={lfs.ready ? undefined : "var(--orange)"} />
            <span class="grow lfs-text">
              <span class="ellipsis mono pattern">{p.pattern}</span>
              <span class="ellipsis sub">{patternNote(p, pointers)}</span>
            </span>
            {#if p.new && !(lfs.ready && p.missing)}<span class="meta">new</span>{/if}
            {#if files}
              <span class="count-stack">
                <span class="sidebar-count">{files} {pointers ? (files === 1 ? "pointer" : "pointers") : (files === 1 ? "file" : "files")}</span>
                {#if lfs.ready && p.missing}<span class="sidebar-count">{p.missing} to download</span>{/if}
              </span>
            {/if}
          </button>
        {/each}
      </SidebarSection>
    {/if}

    {#snippet readNote(part: ReadPart)}
      {const state = $derived(reads?.[part])}
      {#if state && (state.phase === "failed" || state.phase === "stale" || (state.phase === "loading" && state.error))}
        <div class="read-note" data-tooltip={state.at === null ? errorLine(state.error) : `Couldn’t read the ${PART_NAMES[part]} again, so this is the list from ${age(state, Date.now())}: ${errorLine(state.error)}`}>
          <LucideIcon name="triangle-alert" size={13} />
          <span class="grow ellipsis">{state.at === null ? "Couldn’t read the list" : `Stale · from ${age(state, Date.now())}`}</span>
          <button class="retry" disabled={state.phase === "loading"} onclick={() => onRetry(part)}>{state.phase === "loading" ? "Reading…" : "Retry"}</button>
        </div>
      {/if}
    {/snippet}

    {#if history.head.commit && (worktrees.length || reads?.worktrees.error)}
      <SidebarSection label="Worktrees" setting="oxbow.sidebar.worktreesCollapsed"
        oncontextmenu={(e) => open(e, "Worktrees menu", "worktrees-heading", [{ kind: "item", label: "New Worktree…", icon: menuIcons.worktree, run: () => run(newWorktreeRequest(ctx, repo.path)) }])}>
        {#snippet actions()}
          <button class="add" onclick={() => run(newWorktreeRequest(ctx, repo.path))} aria-label="New worktree" data-tooltip="New Worktree…">
            <LucideIcon name="plus" size={15} />
          </button>
        {/snippet}
        {@render readNote("worktrees")}
        {#each worktrees as wt (wt.path)}
          {const color = $derived(wt.branch ? ctx.colorOf(wt.branch) : NO_BRANCH_COLOR)}
          {const note = $derived(worktreeNote(wt))}
          {const tracking = $derived(worktreeTracking(wt))}
          {const pull = $derived(wt.branch && github.repo ? github.pullOf(wt.branch) : null)}
          <button
            class={["item two", { "menu-open": menu?.ref === `worktree:${wt.path}` }]}
            style:--ring={lane(color)}
            onclick={() => (wt.missing ? undefined : showWorktree(wt))}
            ondblclick={() => !wt.current && !wt.missing && openWorktree(wt)}
            oncontextmenu={(e) => worktreeMenu(e, wt)}
            data-tooltip={worktreeTitle(wt, tracking)}
          >
            {#if wt.missing}
              <LucideIcon name="triangle-alert" color="var(--orange)" />
            {:else}
              <LucideIcon name="folder" />
            {/if}
            <span class="grow two-text">
              <span class="wt-line">
                <span class={["ellipsis", { bold: wt.current }]}>{wt.name}</span>
                {#if wt.locked !== null}<LucideIcon name="lock" size={12} color="var(--text2)" label="Locked" />{/if}
              </span>
              <span class="wt-line sub">
                <span class="ellipsis"><span class="mini-dot" style:background={lane(color)}></span>{wt.branch ?? (wt.head ? `detached at ${wt.head.slice(0, 7)}` : "no commits")}</span>
                {#if pull}<span class={["nowrap pr", { closed: pull.state !== "open" }]}>#{pull.number}</span>{/if}
              </span>
            </span>
            {#if note || (tracking && (tracking.ahead || tracking.behind))}
              <span class="count-stack">
                {#if tracking && (tracking.ahead || tracking.behind)}
                  <span class="sidebar-count">
                    <BranchTrackingCounts ahead={tracking.ahead} behind={tracking.behind} label={tracking.label.join(", ")} />
                  </span>
                {/if}
                {#if note}<span class={[note.count ? "sidebar-count" : "meta nowrap", { accent: note.tone === "accent", warn: note.tone === "warn" }]}>{note.text}</span>{/if}
              </span>
            {/if}
          </button>
        {/each}
      </SidebarSection>
    {/if}

    {#if history.head.commit && (submodules.length || reads?.submodules.error)}
      <SidebarSection label="Submodules" setting="oxbow.sidebar.submodulesCollapsed" oncontextmenu={submodulesMenu}>
        {#snippet actions()}
          <button class="add" onclick={submodulesMenu} aria-label="Submodule actions">
            <LucideIcon name="ellipsis" size={15} />
          </button>
          <button class="add" onclick={() => run(addSubmoduleRequest(submodules, repo.path))} aria-label="Add submodule" data-tooltip="Add Submodule…">
            <LucideIcon name="plus" size={15} />
          </button>
        {/snippet}
        {@render readNote("submodules")}
        {#each submodules as sub (sub.path)}
          {const note = $derived(submoduleNote(sub))}
          <button
            class={["item two", { "menu-open": menu?.ref === `submodule:${sub.path}` }]}
            style:--ring="var(--accent)"
            style:background={submodule === sub.path ? "var(--side-sel)" : undefined}
            onclick={() => onSubmodule(sub.path)}
            ondblclick={() => sub.cloned && openSubmoduleWindow(sub)}
            oncontextmenu={(e) => submoduleMenu(e, sub)}
            data-tooltip={sub.cloned ? `${sub.path} · double-click to open its window` : `${sub.path} · not cloned yet`}
          >
            <LucideIcon name="box" color={sub.cloned ? undefined : "var(--text2)"} />
            <span class="grow two-text">
              <span class="ellipsis">{sub.title}</span>
              <span class="ellipsis sub">{submoduleWhere(sub)}</span>
            </span>
            {#if note}<span class={[note.count ? "sidebar-count" : "meta nowrap", { warn: note.warn }]}>{note.text}</span>{/if}
          </button>
        {/each}
      </SidebarSection>
    {/if}

    {#if history.remotes.length}
      <SidebarSection label="Remotes" setting="oxbow.sidebar.remotesCollapsed">
        {#each history.remotes as remote (remote)}
          {const lists = $derived(remoteBranches.get(remote)!)}
          {const count = $derived(lists.own.length + lists.tracked.length)}
          {const expandedRemote = $derived(!collapsedRemotes[remote])}
          <button class="item" oncontextmenu={(e) => serverMenu(e, remote)} onclick={() => (collapsedRemotes[remote] = expandedRemote)} aria-expanded={expandedRemote} data-tooltip="{expandedRemote ? 'Hide' : 'Show'} the branches on {remote}">
            <LucideIcon name="globe" />
            <span class="grow">{remote}</span>
            <LucideIcon name={expandedRemote ? "chevron-down" : "chevron-right"} size={12} color="var(--text2)" />
            <span class="sidebar-count">{count} {count === 1 ? "branch" : "branches"}</span>
          </button>
          {#if expandedRemote}
            {@render remoteRows(`remote:${remote}`, lists.own)}
            {#if lists.tracked.length}
              {const expanded = $derived(expandedTracked[remote] === true)}
              <button class="item nested tracked" aria-expanded={expanded}
                onclick={() => (expandedTracked = { ...expandedTracked, [remote]: !expanded })}>
                <LucideIcon name={expanded ? "chevron-down" : "chevron-right"} size={14} />
                <span class="grow">Tracked locally</span>
                <span class="sidebar-count">{lists.tracked.length}</span>
              </button>
              {#if expanded}
                {@render remoteRows(`tracked:${remote}`, lists.tracked)}
              {/if}
            {/if}
          {/if}
        {/each}
      </SidebarSection>
    {/if}

    {#if history.head.commit}
      <SidebarSection label="Tags" setting="oxbow.sidebar.tagsCollapsed" oncontextmenu={tagsMenu}>
        {#snippet actions()}
          <button class="add" onclick={tagsMenu} aria-label="Tag actions">
            <LucideIcon name="ellipsis" size={15} />
          </button>
          <button class="add" onclick={() => run(newTagRequest(ctx))} aria-label="New tag" data-tooltip="New Tag…">
            <LucideIcon name="plus" size={15} />
          </button>
        {/snippet}
        {#each shown("tags", tags) as t (t.ref.name)}
          {const comparison = $derived(history.tagComparison)}
          <button
            class={["item", { "menu-open": menu?.ref === t.ref.name }]}
            data-ref={t.ref.name}
            data-ref-kind={t.ref.kind}
            style:--ring="var(--tag-border)"
            style:background={sameSidebarRef(t.ref, focused) ? "var(--side-sel)" : undefined}
            onclick={() => focus(t.ref)}
            oncontextmenu={(e) => tagMenu(e, t.ref)}
          >
            <LucideIcon name="tag" />
            <span class="grow ellipsis">{t.ref.name}</span>
            {#if comparison && differentTags.has(t.ref.name)}
              <span class="meta warn" data-tooltip={comparison.stale ? `Last comparison with ${comparison.remote}` : `Differs from ${comparison.remote}`}>differs</span>
            {:else if localTags.has(t.ref.name)}
              <span class="meta" data-tooltip={comparison?.stale ? `Local at the last comparison with ${comparison.remote}` : `Not on ${history.defaultRemote} yet`}>local</span>
            {:else if unknownTags.has(t.ref.name)}
              <span class="meta" data-tooltip="Remote tag object not yet confirmed">unknown</span>
            {/if}
          </button>
        {/each}
        {@render more("tags", tags)}
      </SidebarSection>
    {/if}
  </div>
</nav>

{#if menu}
  <Menu x={menu.x} y={menu.y} label={menu.label} entries={menu.entries} belowAnchor={menu.belowAnchor} onClose={closeMenu} />
{/if}

<style>
  nav {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: var(--sidebar-width);
    background: var(--surface-side);
    border-right: 1px solid var(--sep);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  :global(:root:not([data-transparency="reduce"], [data-contrast="more"]) .window:not(.narrow)) nav {
    --sidebar-tone: color-mix(in srgb, var(--theme-sidebar, var(--side-base)) 96%, var(--text));
    background: color-mix(in srgb, var(--sidebar-tone) 88%, transparent);
    -webkit-backdrop-filter: saturate(125%) blur(20px);
    backdrop-filter: saturate(125%) blur(20px);
  }
  :global(:root[data-background="on"]:not([data-transparency="reduce"], [data-contrast="more"]) .window:not(.narrow)) nav {
    background: color-mix(in srgb, var(--sidebar-tone) var(--sidebar-glass-fill, 30%), transparent);
    -webkit-backdrop-filter: var(--sidebar-glass-backdrop, blur(24px) saturate(175%));
    backdrop-filter: var(--sidebar-glass-backdrop, blur(24px) saturate(175%));
    border-right-color: color-mix(in srgb, var(--text) 10%, transparent);
    box-shadow: inset -1px 0 0 color-mix(in srgb, #ffffff 42%, transparent);
  }
  :global(:root[data-theme="dark"][data-background="on"]:not([data-transparency="reduce"], [data-contrast="more"]) .window:not(.narrow)) nav {
    background: color-mix(in srgb, var(--sidebar-tone) var(--sidebar-glass-fill, 36%), transparent);
    border-right-color: color-mix(in srgb, #ffffff 10%, transparent);
    box-shadow: inset -1px 0 0 color-mix(in srgb, #ffffff 6%, transparent);
  }
  .lights {
    height: var(--window-controls-height);
    flex-shrink: 0;
  }
  .scroll {
    flex-grow: 1;
    overflow-y: auto;
    /* History starts level with the graph, below its 30px status line and border. */
    padding-top: 7px;
    padding-bottom: 10px;
  }
  .item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: calc(100% - 16px);
    height: 28px;
    margin: 0 8px;
    padding: 0 10px;
    border-radius: var(--radius-m);
    color: var(--icon);
  }
  .item .grow {
    color: var(--text);
  }
  :global(.section:first-child) .item {
    color: var(--accent-text);
  }
  .item.current {
    background: color-mix(in srgb, var(--accent-text) 7%, var(--side-sel));
    font-weight: 600;
  }
  .ci { gap: 0; }
  .ci-name {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1;
    height: 100%;
    color: inherit;
    text-align: left;
  }
  .ci .sidebar-count { gap: 4px; height: 100%; }
  .ci.stale .sidebar-count { color: var(--orange); }
  .ci .failure { color: var(--red); }
  .ci .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--red); }
  .item.branch-selected {
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ring) var(--tint-head-border), transparent);
  }
  /* A clean working tree: Changes stays in its place, greyed. */
  .item:disabled {
    opacity: 0.5;
  }
  .grow {
    flex-grow: 1;
    min-width: 0;
  }
  /* Small enough to keep whole: the name takes the room that is left. */
  .when {
    flex-shrink: 0;
    white-space: nowrap;
  }
  .ref-name {
    display: flex;
    overflow: hidden;
    white-space: nowrap;
  }
  /* The shared start gives way first, down to "…", so the part that tells the branch apart is
     the last thing to go. */
  .lead {
    flex: 0 1000 auto;
    min-width: 2ch;
    /* A hair of air, so the cut start doesn't run into the part that was kept. */
    margin-right: 1px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .prefix {
    color: var(--text2);
  }
  .rest {
    flex: 0 1 auto;
    min-width: 8ch;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .local-branch .rest {
    min-width: 0;
  }
  .ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .bold {
    font-weight: 600;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: var(--radius-pill);
    margin: 0 4px;
    flex-shrink: 0;
  }
  .head {
    font-size: var(--text-caption);
    font-weight: 700;
    color: var(--text2);
  }
  .head.busy {
    color: var(--orange);
  }
  .branch-title {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .branch-title .ref-name {
    flex-grow: 0;
  }
  .meta {
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .add {
    width: 20px;
    height: 20px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-s);
    color: var(--text2);
  }
  .add:hover {
    background: var(--side-sel);
    color: var(--text);
  }
  .item.menu-open {
    box-shadow: inset 0 0 0 1.5px var(--ring);
  }
  .item.lfs,
  .item.two {
    height: 38px;
  }
  .two-text {
    display: flex;
    flex-direction: column;
    line-height: 1.25;
    text-align: left;
  }
  .two-text .sub {
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .wt-line {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .wt-line .ellipsis {
    min-width: 0;
  }
  .pr.closed {
    opacity: 0.6;
  }
  .mini-dot {
    display: inline-block;
    width: 6px;
    height: 6px;
    border-radius: var(--radius-pill);
    margin-right: 5px;
    vertical-align: 1px;
  }
  .meta.accent {
    color: var(--text2);
    font-weight: 600;
  }
  .lfs-text {
    display: flex;
    flex-direction: column;
    line-height: 1.25;
    text-align: left;
  }
  .lfs-text .pattern {
    font-size: var(--text-small);
  }
  .lfs-text .sub {
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .sidebar-count {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: flex-end;
    min-width: 24px;
    height: 18px;
    padding-right: 6px;
    color: var(--text);
    font-size: var(--text-small);
    font-weight: 400;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .sidebar-count :global(.branch-counts) {
    color: inherit;
    font: inherit;
    font-variant-numeric: inherit;
  }
  .sidebar-count.warn {
    color: var(--orange);
  }
  .count-stack {
    display: flex;
    flex-shrink: 0;
    flex-direction: column;
    align-items: flex-end;
    gap: 1px;
  }
  .meta.warn {
    color: var(--orange);
    white-space: nowrap;
  }
  /* A list git couldn't read this time: shown from an earlier read, or not at all. */
  .read-note {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0 8px 2px;
    padding: 4px 6px 4px 10px;
    border-radius: var(--radius-m);
    background: color-mix(in srgb, var(--orange) 9%, transparent);
    color: var(--orange);
    font-size: var(--text-caption);
  }
  .retry {
    flex-shrink: 0;
    padding: 1px 6px;
    border-radius: var(--radius-s);
    color: var(--accent-text);
    font-size: var(--text-caption);
    font-weight: 600;
  }
  .retry:hover:not(:disabled) {
    background: var(--field);
  }
  .retry:disabled {
    color: var(--text2);
  }
  .branch-row { position: relative; }
  .branch-row.stars .item { padding-right: 32px; }
  .branch-row:not(:hover,:focus-within) :global(.favorite-star) { opacity: 0; }
  .branch-row:not(:hover,:focus-within) :global(.favorite-star.saved) { opacity: .7; }
  .item.nested {
    padding-left: 30px;
  }
  .nowrap {
    white-space: nowrap;
  }
  .badge {
    font-size: var(--text-caption);
    font-weight: 600;
    padding: 1px 6px;
    border-radius: var(--radius-s);
    background: var(--field);
    color: var(--text2);
  }
  .tracked .grow {
    color: var(--text2);
    font-size: var(--text-small);
  }
  .tracked:hover {
    background: var(--side-sel);
  }
  .more-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    margin: 2px 8px 0;
    overflow-anchor: none;
  }
  .more {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 26px;
    padding: 0 10px;
    border-radius: var(--radius-m);
    font-size: var(--text-small);
    color: var(--text2);
  }
  .more:hover {
    color: var(--text);
  }
</style>
