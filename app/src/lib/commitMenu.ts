import type { RepoScope } from "./repoScope";
// The right-click menu of a commit in the graph: what can be done with it, from where the
// repository is now. While bisecting it answers about the commit instead.

import type { CompareMode, History, HistoryRow } from "./types";
import type { BisectMark } from "./types";
import type { Request } from "./confirm.svelte";
import { menuIcons, type MenuEntry, type SubEntry } from "./Menu.svelte";
import type { LucideName } from "./LucideIcon.svelte";
import { detachRequest, keepRequest, newBranchRequest, switchRequest, type BranchContext } from "./branches";
import { mergeRequest } from "./merge";
import { savePatchesRequest, type PatchTarget } from "./patches";
import { stashMenu, stashRequest } from "./stash";
import { ancestors, cherryPickRequest, editMessageRequest, resetModes, resetRequest, revertRequest, undoCommitRequest } from "./commits";
import { deleteTagRequest, isLocalTag, newTagRequest, pushTagsRequest } from "./tags";
import { addToCommitRequest, dropCommitRequest, rewordRequest, squashRequest } from "./stack";
import { bisectMarkRequest, bisectResetRequest, bisectStartRequest } from "./bisect";
import { compareRef } from "./compareRefs";
import { patchRange } from "./historyAncestry";
import { keys } from "./keys";
import { branchMergeRequest, gitlabOf, signedInTo } from "./mergeRequest";
import { dropsPushed, lockedCommit, lockedNote, protectedHead } from "./protect";

/** What the menu needs from the window: the repository as shown, and what its items do. */
export interface CommitMenuApp {
  history: History | null;
  ctx: BranchContext | null;
  selectedRow: HistoryRow | null;
  rowsById: ReadonlyMap<string, HistoryRow>;
  openChanges: (id: string) => void;
  /** The checked-out branch's own commits, above the trunk, which can be rewritten in place. */
  headStack: Set<string>;
  run: (request: Request | Promise<Request>) => unknown;
  copyText: (text: string, done: string) => void;
  copyMessage: (id: string) => void;
  openStack: (branch: string | null) => void;
  /** Split Commit's sheet on a commit of `headStack`. */
  openSplit: (row: HistoryRow) => void;
  openFixes: (commit: string) => void;
  openCompare: (base: string, target: string, mode: CompareMode) => void;
  chooseBase: () => void;
  /** Browse Files at This Commit; `label` is the branch or tag naming the commit. */
  openBrowse: (rev: string, label: string | null) => void;
  /** The commits Save as Patches writes for a row. */
  patchTarget: (row: HistoryRow) => PatchTarget;
  applyPatches: () => void;
  /** The Pull Request screen of a branch: its pull request, or the form for a new one. */
  /** The Pull Request screen of `branch`; `forge` "gitlab": its merge request. */
  openPull: (branch: string, number?: number | null, forge?: "github" | "gitlab") => void;
}

/** The right-click menu of a commit in the graph. */
export function commitMenu(scope: RepoScope, row: HistoryRow, app: CommitMenuApp): MenuEntry[] {
  const entries = commitActions(scope, row, app);
  const viewing: MenuEntry[] = [{ kind: "item", label: "Open Changes", icon: "file-diff", run: () => app.openChanges(row.id) }];
  const { history } = app;
  if (!row.worktree && history) {
    viewing.push({ kind: "sub", label: "Compare with…", icon: menuIcons.compare, menu: () => comparisonMenu(history, row, app) });
  }
  if (!entries.length) return viewing;
  entries.splice(entries[0].kind === "header" ? 1 : 0, 0, ...viewing, { kind: "sep" });
  return entries;
}

function comparisonMenu(history: History, row: HistoryRow, app: CommitMenuApp): MenuEntry[] {
  const { selectedRow } = app;
  const items: MenuEntry[] = [];
  const icons = { "Selected Commit": menuIcons.commit, Remote: "cloud", "Merge Base": "git-branch" } as const;
  type Shortcut = keyof typeof icons;
  const compare = (label: Shortcut, base: string, keys: string, mode: CompareMode = "tips") => items.push({
    kind: "item", label, icon: icons[label], keys, tooltip: keys,
    run: () => app.openCompare(base, row.id, mode),
  });
  const unavailable = (label: Shortcut, reason: string, short?: string) => {
    // Keep the reason visible when a long branch name would fill the menu's single detail line.
    const detail = short && reason.length > 40 ? short : reason;
    items.push({
      kind: "item", label, icon: icons[label], off: true, detail,
      tooltip: detail === reason ? undefined : reason, run: () => {},
    });
  };
  if (selectedRow && !selectedRow.worktree && selectedRow.id !== row.id) {
    compare("Selected Commit", selectedRow.id, selectedRow.id.slice(0, 7));
  } else {
    unavailable("Selected Commit", "Select a different commit first.");
  }
  // Both shortcuts describe the current checkout. The target is always the clicked snapshot.
  const { branch } = history.head;
  const tracking = history.refs.find(r => r.kind === "local" && r.name === branch)?.tracking;
  const remote = tracking && !tracking.gone && tracking.remote !== "."
    ? history.refs.find(r => r.kind === "remote" && r.name === tracking.remote + "/" + tracking.branch) : undefined;
  const remoteLabel = "Remote";
  if (!branch) unavailable(remoteLabel, "HEAD is detached.");
  else if (!tracking) unavailable(remoteLabel, `No upstream configured for ${branch}.`, "No upstream configured for this branch.");
  else if (tracking.remote === ".") unavailable(remoteLabel, "The upstream is a local branch.");
  else if (!remote) unavailable(remoteLabel, "Upstream branch not found.");
  else if (remote.target === row.id) unavailable(remoteLabel, `${remote.name} points to this commit.`, "The upstream points to this commit.");
  else compare(remoteLabel, compareRef("remote", remote.name), remote.name);

  const base = branch && history.comparisonBase && history.refs.find(r =>
    r.kind === "remote" && compareRef("remote", r.name) === history.comparisonBase);
  const baseLabel = "Merge Base";
  if (!branch) unavailable(baseLabel, "HEAD is detached.");
  else if (!base) unavailable(baseLabel, "No base branch found.");
  else if (base.target === row.id) unavailable(baseLabel, `${base.name} points to this commit.`, "The base points to this commit.");
  else if (base === remote) unavailable(baseLabel, "The base branch is also the upstream.");
  else compare(baseLabel, compareRef("remote", base.name), base.name, "split");
  items.push({ kind: "item", label: "Branch, Tag or Commit…", icon: "search", run: app.chooseBase });
  return items;
}

function commitActions(scope: RepoScope, row: HistoryRow, app: CommitMenuApp): MenuEntry[] {
  const { history, ctx, headStack, run, copyText, copyMessage } = app;
  if (!ctx || !history) return [];
  if (row.worktree) {
    return [
      { kind: "header", label: row.summary },
      { kind: "item", label: "Stash Changes…", icon: menuIcons.stash, run: () => run(stashRequest(ctx)) },
    ];
  }
  const stash = history.stashes.find((s) => s.id === row.id);
  if (stash) return stashMenu(scope, ctx, stash, run, (text) => copyText(text, `Copied ${text.length > 40 ? "it" : text}.`));
  const item = (label: string, icon: LucideName, act: () => void, danger = false): MenuEntry => ({ kind: "item", label, icon, run: act, danger });
  if (history.bisect) return bisectMenu(scope, row, ctx, item, history, app);
  const isHead = row.id === history.head.commit;
  const here = history.head.branch ?? "HEAD";
  const entries: MenuEntry[] = [{ kind: "header", label: `${row.id.slice(0, 7)} · ${row.summary}` }];
  const group = (items: MenuEntry[]) => {
    if (items.length) entries.push(...(entries.length > 1 ? [{ kind: "sep" } as MenuEntry] : []), ...items);
  };
  // A commit many branches point at lists the first few; the rest are in the branch list.
  const others = row.labels.filter((l) => l.kind === "local" && l.name !== history!.head.branch);
  const switching: MenuEntry[] = others.slice(0, 3).map((label) => item(`Check Out ${label.name}`, menuIcons.checkout, () => run(switchRequest(scope, ctx, label.name))));
  if (others.length > 3) switching.push({ kind: "note", label: `${others.length - 3} more branches here, in the branch list.` });
  if (!isHead) switching.push(item("Check Out This Commit…", menuIcons.checkout, () => run(detachRequest(ctx, row))));

  // Branches at this commit can be merged or rebased onto right here, as from the branch list;
  // the commit itself can be copied, undone or made the branch's tip. None of it while a merge
  // or rebase waits to be finished.
  if (!history.operation) {
    const locals = new Set(row.labels.filter((l) => l.kind === "local").map((l) => l.name));
    const mergeable = row.labels
      .filter((l) => (l.kind === "local" || (l.kind === "remote" && !locals.has(l.name.slice(l.name.indexOf("/") + 1)))) && l.name !== here)
      .slice(0, 2);
    // A protected branch isn't rebased, reset or edited where that would rewrite pushed commits.
    const inHead = ancestors(history, history.head.commit).has(row.id);
    const locked = inHead && lockedCommit(history, row);
    const dropping = dropsPushed(history, row.id);
    for (const label of mergeable) {
      switching.push(item(`Merge ${label.name} into ${here}…`, menuIcons.merge, () => run(mergeRequest(scope, ctx, label))));
      if (history.head.branch && !dropping) switching.push(item(`Rebase ${here} onto ${label.name}…`, menuIcons.rebase, () => run(mergeRequest(scope, ctx, label, "rebase"))));
    }
    group(switching);
    const editing: MenuEntry[] = [];
    if (isHead && row.parents.length === 1 && !locked) editing.push(item("Undo Commit", menuIcons.undo, () => run(undoCommitRequest(ctx, row))));
    if (isHead && !locked) editing.push(item("Edit Message…", menuIcons.edit, () => run(editMessageRequest(scope, ctx, row))));
    // The checked-out branch's own commits, above the trunk, can be rewritten in place.
    const own = headStack.has(row.id);
    if (own && !isHead) {
      editing.push(item("Edit Message…", menuIcons.edit, () => run(rewordRequest(scope, ctx, row))));
      const staged = history.rows[0]?.worktree?.staged ?? 0;
      if (staged) editing.push(item("Add Staged Changes to This Commit…", menuIcons.stage, () => run(addToCommitRequest(ctx, row))));
    }
    if (own && row.parents.length === 1) editing.push(item("Split Commit…", menuIcons.split, () => app.openSplit(row)));
    if (own && headStack.has(row.parents[0] ?? "")) editing.push(item("Squash into Previous…", menuIcons.merge, () => run(squashRequest(scope, ctx, row))));
    if (own) editing.push(item("Edit Stack…", menuIcons.rebase, () => app.openStack(null)));
    if (own) editing.push(item("Drop Commit…", menuIcons.drop, () => run(dropCommitRequest(scope, ctx, row)), true));
    group(editing);

    const branchActions: MenuEntry[] = [];
    if (!inHead && history.head.commit) branchActions.push(item(`Cherry-Pick onto ${here}`, menuIcons.cherry, () => run(cherryPickRequest(ctx, row))));
    if (inHead) branchActions.push(item("Revert Commit…", menuIcons.revert, () => run(revertRequest(ctx, row))));
    if (!isHead && history.head.commit && !dropping) {
      branchActions.push({
        kind: "sub",
        label: `Reset ${here} to Here`,
        icon: menuIcons.reset,
        entries: resetModes.map((m) => ({ label: m.label, hint: m.keeps, danger: m.mode === "hard", run: () => run(resetRequest(ctx, row, m.mode)) })),
      });
    }
    if (inHead && history.head.branch) branchActions.push(item("Fix a Mistake…", menuIcons.fix, () => app.openFixes(row.id)));

    // Bisect: from a branch tip (or HEAD) back to a tag, or from an older commit up to HEAD.
    if (isHead || row.labels.some((l) => l.kind === "local")) branchActions.push(item("Find What Broke This…", menuIcons.bisect, () => run(bisectStartRequest(ctx, { bad: row }))));
    else if (inHead) branchActions.push(item("Find First Bad Commit After This…", menuIcons.bisect, () => run(bisectStartRequest(ctx, { good: row }))));
    const branch = protectedHead(history);
    if (branch && (locked || dropping)) branchActions.push({ kind: "note", label: lockedNote(branch) });
    group(branchActions);
  } else {
    group(switching);
  }

  // Pull and merge requests of the branches that end here, as from the branch list.
  const reviewing: MenuEntry[] = [];
  for (const ref of history.refs.filter((r) => r.kind === "local" && r.target === row.id && r.name !== history!.trunk).slice(0, 2)) {
    if (scope.github.repo) {
      const pull = scope.github.pullOf(ref.name);
      reviewing.push(item(pull ? `Pull Request #${pull.number} of ${ref.name}` : `Create Pull Request for ${ref.name}…`, menuIcons.pullRequest, () => app.openPull(ref.name)));
    }
    const project = gitlabOf(history, scope.github.gitlab, ref);
    const mr = project ? scope.github.mergeRequestOf(ref.name) : null;
    if (mr) reviewing.push(item(`Merge Request !${mr.number} of ${ref.name}`, menuIcons.pullRequest, () => app.openPull(ref.name, null, "gitlab")));
    else if (project) reviewing.push(item(`Create Merge Request for ${ref.name}…`, menuIcons.pullRequest, () => (signedInTo(scope, project) ? app.openPull(ref.name, null, "gitlab") : run(branchMergeRequest(scope, ctx, ref, project)))));
  }
  // A branch only a GitLab remote has, e.g. a teammate's: its New merge request page.
  const locals = new Set(history.refs.filter((r) => r.kind === "local").map((r) => r.name));
  for (const ref of history.refs.filter((r) => r.kind === "remote" && r.target === row.id).slice(0, 2)) {
    const project = scope.github.gitlab.find((p) => ref.name.startsWith(`${p.remote}/`));
    const name = project ? ref.name.slice(project.remote.length + 1) : "";
    if (!project || name === "HEAD" || name === history.trunk || locals.has(name)) continue;
    const mr = scope.github.mergeRequestOf(name);
    if (mr) reviewing.push(item(`Merge Request !${mr.number} of ${ref.name}`, menuIcons.pullRequest, () => app.openPull(name, null, "gitlab")));
    else reviewing.push(item(`Create Merge Request for ${ref.name}…`, menuIcons.pullRequest, () => run(branchMergeRequest(scope, ctx, ref, project))));
  }
  reviewing.push(isHead && !history.head.branch ? item("Create Branch…", menuIcons.newBranch, () => run(keepRequest(scope, ctx))) : item("New Branch from Here…", menuIcons.newBranch, () => run(newBranchRequest(scope, ctx, undefined, row))));
  // Tags: a new one here, and pushing or deleting the ones on this commit.
  // Push Tag and Delete Tag list the commit's tags in submenus, like Reset and Copy.
  reviewing.push(item("New Tag Here…", menuIcons.tag, () => run(newTagRequest(scope, ctx, row))));
  const tagsHere = row.labels.filter((l) => l.kind === "tag").map((l) => l.name);
  const unpushed = history.defaultRemote ? tagsHere.filter((name) => isLocalTag(ctx, name)) : [];
  if (unpushed.length) {
    reviewing.push({
      kind: "sub",
      label: `Push Tag to ${history.defaultRemote}`,
      icon: menuIcons.push,
      entries: [
        ...unpushed.map((name) => ({ label: name, run: () => run(pushTagsRequest(scope, ctx, [name])) })),
        ...(unpushed.length > 1 ? [{ label: `All ${unpushed.length}`, run: () => run(pushTagsRequest(scope, ctx, unpushed)) }] : []),
      ],
    });
  }
  if (tagsHere.length) {
    reviewing.push({
      kind: "sub",
      label: "Delete Tag",
      icon: menuIcons.drop,
      entries: tagsHere.map((name) => ({ label: `${name}…`, danger: true, run: () => run(deleteTagRequest(scope, ctx, name)) })),
    });
  }
  group(reviewing);
  const looking: MenuEntry[] = [browseItem(row, item, app)];
  const rowBranch = row.graph.branch ?? (row.graph.color === 0 ? history.trunk : null);
  const onBranch = !!history.head.branch && !!rowBranch && rowBranch === history.head.branch;
  const applyBlocked = !onBranch
    ? "Switch to this branch to apply patches."
    : history.operation ? "Finish or abort what git is in the middle of first." : undefined;
  looking.push(
    patchesMenu(scope, row, app, applyBlocked),
    {
      kind: "sub",
      label: "Copy",
      icon: menuIcons.copy,
      entries: [
        { label: "SHA", hint: row.id.slice(0, 7) + "…", run: () => copyText(row.id, `Copied ${row.id.slice(0, 7)}.`) },
        { label: "Short SHA", hint: row.id.slice(0, 7), run: () => copyText(row.id.slice(0, 7), `Copied ${row.id.slice(0, 7)}.`) },
        { label: "Message", run: () => copyMessage(row.id) },
        { label: "Commit Link", off: true, run: () => {} },
      ],
    },
  );
  group(looking);
  return entries;
}

/** The commit menu while bisecting: answers about the commit, Stop or Finish, and the
 *  things that don't move HEAD. */
function bisectMenu(scope: RepoScope,
  row: HistoryRow,
  ctx: BranchContext,
  item: (label: string, icon: LucideName, act: () => void, danger?: boolean) => MenuEntry,
  history: History,
  app: CommitMenuApp,
): MenuEntry[] {
  const { run, copyText, copyMessage } = app;
  const bisect = history.bisect!;
  const entries: MenuEntry[] = [{ kind: "header", label: `${row.id.slice(0, 7)} · ${row.summary}` }];
  if (!bisect.found) {
    const testing = row.id === history.head.commit;
    const mark = (label: string, icon: LucideName, kind: BisectMark, key: string): MenuEntry => ({ ...item(label, icon, () => run(bisectMarkRequest(ctx, kind, row))), ...(testing ? { keys: keys(key) } : {}) });
    entries.push(mark("Mark as Good", menuIcons.good, "good", "G"), mark("Mark as Bad", menuIcons.bad, "bad", "B"), mark("Skip This Commit", menuIcons.skip, "skip", "S"), { kind: "sep" });
  }
  entries.push(item(bisect.found ? "Finish Bisect…" : "Stop Bisect…", menuIcons.bisect, () => run(bisectResetRequest(ctx, bisect))), { kind: "sep" });
  entries.push(item("New Branch from Here…", menuIcons.newBranch, () => run(newBranchRequest(scope, ctx, undefined, row))), item("New Tag Here…", menuIcons.tag, () => run(newTagRequest(scope, ctx, row))));
  entries.push({ kind: "sep" }, browseItem(row, item, app));
  entries.push(patchesMenu(scope, row, app, "Finish the bisect first."));
  entries.push({
    kind: "sub",
    label: "Copy",
    icon: menuIcons.copy,
    entries: [
      { label: "SHA", hint: row.id.slice(0, 7) + "…", run: () => copyText(row.id, `Copied ${row.id.slice(0, 7)}.`) },
      { label: "Short SHA", hint: row.id.slice(0, 7), run: () => copyText(row.id.slice(0, 7), `Copied ${row.id.slice(0, 7)}.`) },
      { label: "Message", run: () => copyMessage(row.id) },
      { label: "Commit Link", off: true, run: () => {} },
    ],
  });
  return entries;
}

function patchesMenu(scope: RepoScope, row: HistoryRow, app: CommitMenuApp, applyBlocked: string | undefined): MenuEntry {
  const entries: SubEntry[] = [
    { label: "Save as Patch…", run: () => app.run(savePatchesRequest(scope, app.patchTarget(row))) },
  ];
  const selected = app.selectedRow;
  const rows = app.history?.rows;
  if (rows && selected && !selected.worktree && selected.id !== row.id) {
    // Comparison follows the selection order. A patch series always runs forward, including both endpoints.
    const [older, newer] = rows.findIndex(r => r.id === selected.id) > rows.findIndex(r => r.id === row.id)
      ? [selected, row] : [row, selected];
    const range = patchRange(app.rowsById, older, newer);
    if (range && range.count > 0) {
      const first = older.id.slice(0, 7);
      const last = newer.id.slice(0, 7);
      entries.push({
        label: range.count === 1 ? "Save 1 Commit as Patch…" : `Save ${range.count} Commits as Patches…`,
        hint: `${first} → ${last}`,
        run: () => app.run(savePatchesRequest(scope, {
          to: newer.id, ...range,
          name: newer.labels.find((l) => l.kind === "local")?.name ?? newer.summary,
          what: ["The commits from ", { code: first }, " ", { quote: older.summary }, " to ", { code: last }, " ", { quote: newer.summary }],
        })),
      });
    }
  }
  entries.push({ label: "Apply Patches…", off: !!applyBlocked, detail: applyBlocked, run: app.applyPatches });
  return { kind: "sub", label: "Patches", icon: menuIcons.patch, entries };
}

/** Keep the graph's branch name on historical commits, including commits with release tags. */
export function browseCommitLabel(row: HistoryRow): string | null {
  return row.labels.find((l) => l.kind === "local")?.name
    ?? row.graph.branch
    ?? row.labels.find((l) => l.kind === "tag")?.name
    ?? null;
}

function browseItem(row: HistoryRow, item: (label: string, icon: LucideName, act: () => void) => MenuEntry, app: CommitMenuApp): MenuEntry {
  return item("Browse Files at This Commit", menuIcons.folder, () => app.openBrowse(row.id, browseCommitLabel(row)));
}
