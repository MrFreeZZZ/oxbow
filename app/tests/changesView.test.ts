import { commitFilePaths, commitFilePreview, commitFileTooltip, commitStageOffer, countedFile, commitFooterText, firstShown, keepShown, lineCounts, nextAfter, pickRange, postStageTransition, stepShown, worktreeCountParts, type Lists, type PostStageContext, type Shown } from "../src/lib/changesView.ts";
import type { FileChange } from "../src/lib/types.ts";
import assert from "node:assert/strict";

const file = (path: string, status: FileChange["status"] = "modified") => ({ path, status, additions: 1, deletions: 0 }) as FileChange;
const lists = (unstaged: FileChange[], staged: FileChange[] = [], conflicted: FileChange[] = []): Lists => ({ unstaged, staged, conflicted });

const edit = file("edit");
const other = file("other");
const added = file("new", "untracked");
assert.deepEqual(commitStageOffer([edit], [added], [], [], true), { group: "unstaged", files: [edit], label: "Stage Shown" });
assert.deepEqual(commitStageOffer([edit], [added], [], [added], false), { group: "untracked", files: [added], label: "Stage Selected" });
assert.deepEqual(commitStageOffer([edit, other], [added], [other], [added], true), { group: "unstaged", files: [other, added], label: "Stage Selected" });
const selection = { group: "cl:work" as const, files: [other] };
assert.deepEqual(commitStageOffer([edit], [], [], [], false, [selection]), { ...selection, label: "Stage Selected" });
assert.equal(commitStageOffer([edit], [], [edit], [], false, [selection]), "multiple");
assert.equal(commitStageOffer([], [], [], [], true), null);
assert.deepEqual(commitStageOffer([edit], [], [], [], false), { group: "unstaged", files: [edit], label: "Stage 1 File" });

const text = (counts: Parameters<typeof worktreeCountParts>[0]) => worktreeCountParts(counts).map((part) => part.text);
assert.deepEqual(text({ files: 2, staged: 0, unstaged: 2, untracked: 0, conflicted: 0 }), ["2 files", "0 staged", "2 unstaged"]);
assert.deepEqual(text({ files: 1, staged: 1, unstaged: 1, untracked: 0, conflicted: 0 }), ["1 file", "1 staged", "1 unstaged"]);
assert.deepEqual(
  worktreeCountParts({ files: 3, staged: 0, unstaged: 0, untracked: 1, conflicted: 1, listed: 1, lists: 1 }),
  [
    { text: "3 files" },
    { text: "1 conflicted", warn: true },
    { text: "0 staged" },
    { text: "0 unstaged" },
    { text: "1 in a changelist" },
    { text: "1 untracked" },
  ],
);
assert.deepEqual(text({ files: 4, staged: 1, unstaged: 1, untracked: 0, conflicted: 0, listed: 2, lists: 2 }),
  ["4 files", "1 staged", "1 unstaged", "2 in 2 changelists"]);
assert.deepEqual(text({ files: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }), ["No changes"]);

assert.equal(commitFooterText({ staged: 0, amend: false, amendedCount: 0, changelist: null }), "Nothing staged yet");
assert.equal(commitFooterText({ staged: 1, amend: false, amendedCount: 0, changelist: null }), "1 staged file");
assert.equal(commitFooterText({ staged: 3, amend: false, amendedCount: 0, changelist: null }), "3 staged files");
assert.equal(commitFooterText({ staged: 0, amend: true, amendedCount: 2, changelist: null }), "Amending · Message only");
assert.equal(commitFooterText({ staged: 1, amend: true, amendedCount: 3, changelist: null }), "Amending · 3 files");
assert.equal(commitFooterText({ staged: 0, amend: true, amendedCount: 2, changelist: { name: "WIP", files: 2 } }), "Amending · WIP (2 files)");
assert.equal(commitFooterText({ staged: 0, amend: false, amendedCount: 0, changelist: { name: "WIP", files: 1 } }), "WIP · 1 file");
assert.equal(commitFooterText({ staged: 2, amend: false, amendedCount: 0, changelist: { name: "Empty", files: 0 } }), "“Empty” has no changes");
const emptyCommit = { staged: 2, amend: false, amendedCount: 0, changelist: null, empty: true };
assert.equal(commitFooterText(emptyCommit), "No files will be committed");
assert.equal(commitFooterText({ ...emptyCommit, conflicted: 1, summary: "Draft" }), "1 file has conflicts");
assert.equal(commitFooterText({ ...emptyCommit, conflicted: 2 }), "2 files have conflicts");
assert.equal(commitFooterText({ ...emptyCommit, empty: false, summary: "  Fix diff folding  " }), "2 staged files · “Fix diff folding”");
assert.equal(commitFooterText({ ...emptyCommit, summary: "   " }), "No files will be committed");

// Changes opens on the edits, else the next commit, else the first new file.
assert.deepEqual(firstShown(lists([file("a")], [file("b")])), { kind: "all", side: "unstaged" });
assert.deepEqual(firstShown(lists([], [], [file("c", "conflicted")])), { kind: "all", side: "unstaged" });
assert.deepEqual(firstShown(lists([file("new", "untracked")], [file("b")])), { kind: "all", side: "staged" });
assert.deepEqual(firstShown(lists([file("new", "untracked")])), { kind: "file", path: "new", side: "unstaged" });
assert.equal(firstShown(lists([])), null);

// A file staged whole is shown in Staged; staged in part, it stays where it was.
const open: Shown = { kind: "file", path: "a", side: "unstaged" };
assert.deepEqual(keepShown(open, lists([], [file("a")])), { kind: "file", path: "a", side: "staged" });
assert.deepEqual(keepShown(open, lists([file("a")], [file("a")])), open);
// Committed or discarded, it gives way to what Changes opens on.
assert.deepEqual(keepShown(open, lists([file("b")])), { kind: "all", side: "unstaged" });
// Selected files stay while on their side; one left is shown alone, none gives its list.
const two: Shown = { kind: "files", paths: ["a", "b"], side: "unstaged" };
assert.equal(keepShown(two, lists([file("a"), file("b")])), two);
assert.deepEqual(keepShown(two, lists([file("b")], [file("a")])), { kind: "file", path: "b", side: "unstaged" });
assert.deepEqual(keepShown({ kind: "files", paths: ["a", "b"], side: "unstaged", untracked: true }, lists([], [file("a"), file("b")])), { kind: "all", side: "unstaged", untracked: true });
// Every file of a side stays, even with none left.
assert.deepEqual(keepShown({ kind: "all", side: "unstaged" }, lists([], [file("a")])), { kind: "all", side: "unstaged" });

// Stepping goes by the list and round, or stops at the ends.
const seq: Shown[] = [{ kind: "all", side: "unstaged" }, { kind: "file", path: "a", side: "unstaged" }, { kind: "all", side: "staged" }];
assert.deepEqual(stepShown(seq, seq[0], 1, false), seq[1]);
assert.deepEqual(stepShown(seq, seq[2], 1, true), seq[0]);
assert.equal(stepShown(seq, seq[2], 1, false), undefined);
assert.equal(stepShown(seq, seq[0], -1, false), undefined);
assert.deepEqual(stepShown(seq, { kind: "file", path: "gone", side: "staged" }, -1, false), seq[2]);
assert.equal(stepShown([], null, 1, true), undefined);
// All the new files are a step of their own, apart from the unstaged edits.
const fresh: Shown[] = [{ kind: "all", side: "unstaged" }, { kind: "all", side: "unstaged", untracked: true }, { kind: "all", side: "staged" }];
assert.deepEqual(stepShown(fresh, { kind: "all", side: "unstaged", untracked: true }, 1, false), fresh[2]);
assert.deepEqual(stepShown(fresh, { kind: "all", side: "unstaged" }, 1, false), fresh[1]);

// Shift-click adds the files between, in either direction, and keeps those picked before.
const order = ["a", "b", "c", "d"];
assert.deepEqual(pickRange(order, [], "b", "d"), ["b", "c", "d"]);
assert.deepEqual(pickRange(order, ["d"], "c", "a"), ["d", "a", "b", "c"]);
assert.deepEqual(pickRange(order, ["a"], null, "c"), ["a", "c"]);
assert.deepEqual(pickRange(order, [], "hidden", "c"), ["c"]);

// Stage & Next File opens the file below, else the one above.
assert.equal(nextAfter(order, "b"), "c");
assert.equal(nextAfter(order, "d"), "c");
assert.equal(nextAfter(["a"], "a"), null);
assert.equal(nextAfter(order, "gone"), "a");

// Listed before their lines are counted, files never look empty: "…" until the counts or their
// diff come, whose counts the row takes.
{
  const edited = { path: "a", status: "modified", additions: 0, deletions: 0 } as FileChange;
  const none = new Map<string, FileChange>();
  assert.equal(countedFile(edited, false, none, "unstaged"), null);
  assert.equal(lineCounts(countedFile(edited, false, none, "unstaged")), "…");
  const shown = new Map([["unstaged:a", { ...edited, additions: 3, deletions: 1 }]]);
  assert.equal(lineCounts(countedFile(edited, false, shown, "unstaged")), "+3 −1");
  // The diff of the other side is not this row's.
  assert.equal(lineCounts(countedFile(edited, false, shown, "staged")), "…");
  // Counted, a file with no changed lines says so; a conflicted file has nothing to wait for.
  assert.equal(lineCounts(countedFile(edited, true, none, "unstaged")), "no lines");
  assert.equal(countedFile({ ...edited, status: "conflicted" }, false, none, "unstaged")?.path, "a");
}

// Commit footer preview and tooltip.
assert.equal(commitFilePreview([]), "");
assert.equal(commitFilePreview(["AGENTS.md", "docs/CLAUDE.md"]), "AGENTS.md, CLAUDE.md");
assert.equal(commitFilePreview(["a.md", "b/c.md", "d.md", "e.md", "f.md"]), "a.md, c.md, d.md +2 more");
assert.equal(
  commitFileTooltip(["a.md", "b/c.md"], "Staged files for this commit:"),
  "Staged files for this commit:\na.md\nb/c.md\n\nClick to review in diff",
);
assert.match(
  commitFileTooltip(["f1", "f2", "f3", "f4"], "Files:", 2),
  /Files:\nf1\nf2\n…and 2 more\n\nClick to review in diff/,
);

// Post-stage contextual transitions and folding.
{
  const base = (over: Partial<PostStageContext>): PostStageContext => ({
    kind: "stage",
    group: "unstaged",
    listId: null,
    stagedPaths: new Set(["a.ts"]),
    stillUnstaged: false,
    bulk: false,
    fromBanner: false,
    formOpen: false,
    overview: false,
    graphHidden: false,
    shown: { kind: "file", path: "a.ts", side: "unstaged" },
    nextUnstaged: { kind: "file", path: "b.ts", side: "unstaged" },
    remaining: { staged: 1, unstaged: [other], conflicted: 0, groupCount: 1 },
    ...over,
  });

  // Hunk stage stays on the file while unstaged edits remain.
  assert.deepEqual(
    postStageTransition(base({ kind: "stageHunk", stillUnstaged: true })),
    { action: "stay", foldAllStaged: false },
  );
  // Nothing staged leaves view as-is.
  assert.deepEqual(
    postStageTransition(base({ remaining: { staged: 0, unstaged: [other], conflicted: 0, groupCount: 1 } })),
    { action: "stay", foldAllStaged: false },
  );
  // Bulk stage switches to Staged and folds all staged files.
  assert.deepEqual(
    postStageTransition(base({ bulk: true })),
    { action: "show", next: { kind: "all", side: "staged" }, foldAllStaged: true },
  );
  // Last tracked file switches to Staged even with untracked files left.
  assert.deepEqual(
    postStageTransition(base({ remaining: { staged: 2, unstaged: [added], conflicted: 0, groupCount: 0 } })),
    { action: "show", next: { kind: "all", side: "staged" }, foldAllStaged: true },
  );
  // A file that only appears in a changelist still counts as a remaining edit.
  const nextListed: Shown = { kind: "file", side: "unstaged", path: "other", list: "work" };
  assert.deepEqual(
    postStageTransition(base({
      kind: "stageChangelist", group: "changelist", listId: "work",
      shown: { kind: "file", side: "unstaged", path: "a.ts", list: "work" }, nextUnstaged: nextListed,
    })),
    { action: "show", next: nextListed, foldAllStaged: false },
  );
  assert.deepEqual(
    postStageTransition(base({ nextUnstaged: nextListed, remaining: { staged: 1, unstaged: [other], conflicted: 0, groupCount: 0 } })),
    { action: "show", next: nextListed, foldAllStaged: false },
  );
  // Hide Graph overview keeps .all-diffs mounted while folding all staged files.
  assert.deepEqual(
    postStageTransition(base({ overview: true, graphHidden: true, bulk: true })),
    { action: "stay", foldAllStaged: true },
  );
  assert.deepEqual(
    postStageTransition(base({ overview: true, graphHidden: false, bulk: true })),
    { action: "show", next: { kind: "all", side: "staged" }, foldAllStaged: true },
  );
  // All Changes with remaining files stays on All Changes without collapsing manually opened staged files.
  assert.deepEqual(
    postStageTransition(base({ overview: true })),
    { action: "stay", foldAllStaged: false },
  );
  // Staging everything in overview keeps overview open and folds all staged files.
  assert.deepEqual(
    postStageTransition(base({ overview: true, remaining: { staged: 2, unstaged: [], conflicted: 0, groupCount: 0 } })),
    { action: "stay", foldAllStaged: true },
  );
  // Hover-staging another file from the left list keeps current diff.
  assert.deepEqual(
    postStageTransition(base({ shown: { kind: "file", path: "MEMORY.md", side: "unstaged" }, formOpen: true })),
    { action: "stay", foldAllStaged: false },
  );
  // Staging the currently open file with an open commit form switches to Staged.
  assert.deepEqual(
    postStageTransition(base({ formOpen: true })),
    { action: "show", next: { kind: "all", side: "staged" }, foldAllStaged: false },
  );
  // Staging from the out-of-commit banner switches to Staged.
  assert.deepEqual(
    postStageTransition(base({ fromBanner: true })),
    { action: "show", next: { kind: "all", side: "staged" }, foldAllStaged: false },
  );
  // Staging the currently open file with a closed commit form advances to the next file.
  assert.deepEqual(
    postStageTransition(base({ formOpen: false })),
    { action: "show", next: { kind: "file", path: "b.ts", side: "unstaged" }, foldAllStaged: false },
  );
  // Emptying the currently open group switches to Staged.
  assert.deepEqual(
    postStageTransition(base({
      group: "untracked",
      shown: { kind: "all", side: "unstaged", untracked: true },
      remaining: { staged: 3, unstaged: [other], conflicted: 0, groupCount: 0 },
    })),
    { action: "show", next: { kind: "all", side: "staged" }, foldAllStaged: false },
  );
}

const amended = commitFilePaths([file("dir/a"), file("b")], [file("b"), file("dir/c")]);
assert.deepEqual(amended, ["dir/a", "b", "dir/c"]);
assert.equal(commitFilePreview(amended), "a, b, c");
assert.equal(commitFileTooltip(amended, "3 files"), "3 files\ndir/a\nb\ndir/c\n\nClick to review in diff");
