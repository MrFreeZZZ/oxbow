import assert from "node:assert/strict";
import fs from "node:fs";
import { mock, test } from "node:test";
import ts from "typescript";
import type { CommitMenuApp } from "../src/lib/commitMenu.ts";
import type { Request } from "../src/lib/confirm.svelte.ts";
import type { PatchTarget } from "../src/lib/patches.ts";
import type { History, HistoryRow } from "../src/lib/types.ts";
import type { MenuEntry } from "../src/lib/Menu.svelte";
import { compareRef } from "../src/lib/compareRefs.ts";
import { ancestors, patchRange } from "../src/lib/historyAncestry.ts";
import { dropsPushed, lockedCommit, lockedNote, protectedHead } from "../src/lib/protect.ts";

// Load the menu without its Tauri/Svelte imports, keeping the actual menu construction.
const source = fs.readFileSync(new URL("../src/lib/commitMenu.ts", import.meta.url), "utf8")
  .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
const saveRequest = Promise.resolve<Request>({ title: "Save patches", body: [], icon: "patch", button: "Save Patches" });
const savePatchesRequest = mock.fn((_scope: typeof scope, _target: PatchTarget) => saveRequest);
const globals = {
  menuIcons: { compare: "git-compare-arrows", commit: "git-commit-horizontal" }, ancestors, patchRange, dropsPushed, lockedCommit, lockedNote, protectedHead,
  resetModes: [], compareRef, savePatchesRequest,
  keys: (key: string) => key,
  github: { gitlab: [{ remote: "origin" }], mergeRequestOf: () => null },
  gitlabOf: (h: History, projects: { remote: string }[]) => projects.find((p) => p.remote === h.defaultRemote),
};
const scope = { github: globals.github };
const menu = Function(...Object.keys(globals), `${ts.transpile(source)}; return commitMenu;`)(...Object.values(globals)) as (scope: typeof scope, row: HistoryRow, app: CommitMenuApp) => MenuEntry[];
const row = { id: "abc1234", summary: "Commit", parents: [], labels: [], graph: { color: 1, branch: "topic" }, worktree: null, unpushed: false } as unknown as HistoryRow;
const history = {
  head: { branch: "topic", commit: row.id }, trunk: "main", trunkRef: null, comparisonBase: null,
  operation: null, bisect: null, stashes: [], refs: [], defaultRemote: null,
  rows: [row], protected: [], remotes: [],
} as unknown as History;
const merging = { ...history, operation: { kind: "merge" } } as History;
let applied = 0;
const applyPatches = () => { applied++; };
function entries(graph = row.graph, h = history, overrides: Partial<CommitMenuApp> = {}, target = row) {
  return menu(scope, { ...target, graph }, {
    history: h, ctx: { history: h }, selectedRow: null, rowsById: new Map(h.rows.map(r => [r.id, r])), headStack: new Set(), applyPatches,
    patchTarget: (r: HistoryRow): PatchTarget => ({ to: r.id, count: 1, since: null, name: r.summary, what: [] }),
    ...overrides,
  } as unknown as CommitMenuApp);
}
function labels(items: MenuEntry[]) {
  return items.map((entry) => entry.kind === "sep" ? null : entry.label);
}
function comparisons(items: MenuEntry[]) {
  const sub = items.find(entry => entry.kind === "sub" && entry.label === "Compare with…");
  assert.ok(sub?.kind === "sub" && sub.menu);
  assert.equal(sub.icon, "git-compare-arrows");
  return sub.menu();
}
function unavailable(items: MenuEntry[], label: string, detail: string) {
  const entry = comparisons(items).find(item => item.kind === "item" && item.label === label);
  assert.ok(entry?.kind === "item", label);
  assert.equal(entry.off, true, label);
  assert.equal(entry.detail, detail, label);
  assert.equal(entry.keys, undefined, label);
  return entry;
}
function patches(items = entries()) {
  const submenu = items.find((e) => e.kind === "sub" && e.label === "Patches");
  assert.ok(submenu?.kind === "sub");
  return submenu.entries;
}
function apply(graph = row.graph, h = history) {
  return patches(entries(graph, h))[1];
}

test("Browse Files uses the graph branch before a tag on a historical commit", () => {
  const tag = { name: "preview-759aa54", kind: "tag", color: 0, head: false } as const;
  const local = { name: "topic", kind: "local", color: 1, head: false } as const;
  const openBrowse = mock.fn<CommitMenuApp["openBrowse"]>();
  const older = { ...row, id: "759aa54" };
  for (const [branch, refs, expected] of [
    ["preview", [tag], "preview"],
    [null, [tag], tag.name],
    ["preview", [tag, local], local.name],
    [null, [], null],
  ] as const) {
    const items = entries({ ...row.graph, branch }, history, { openBrowse }, { ...older, labels: [...refs] });
    const browse = items.find((item) => item.kind === "item" && item.label === "Browse Files at This Commit");
    assert.ok(browse?.kind === "item");
    browse.run();
    assert.deepEqual(openBrowse.mock.calls.at(-1)?.arguments, [older.id, expected]);
  }
});

test("the ordinary branch tip puts Open Changes first and Drop last among edits", () => {
  const tip = {
    ...row, parents: ["parent"], labels: [{ name: "topic", kind: "local", color: 1, head: true }],
  } satisfies HistoryRow;
  const h: History = {
    ...history, trunkRef: "refs/heads/main", defaultRemote: "origin", remotes: ["origin"], rows: [tip],
    refs: [{ name: "topic", kind: "local", target: tip.id, remote: null, tracking: null }],
  };
  const items = entries(tip.graph, h, { headStack: new Set([tip.id]) }, tip);
  assert.deepEqual(labels(items.slice(1)), [
    "Open Changes", "Compare with…", null,
    "Undo Commit", "Edit Message…", "Split Commit…", "Edit Stack…", "Drop Commit…",
    null,
    "Revert Commit…", "Fix a Mistake…", "Find What Broke This…",
    null,
    "Create Merge Request for topic…", "New Branch from Here…", "New Tag Here…",
    null,
    "Browse Files at This Commit", "Patches", "Copy",
  ]);
  assert.deepEqual(items.slice(-2).map((entry) => entry.kind), ["sub", "sub"]);
});

test("Checkout, Merge and Rebase share the optional top group and respect branch protection", () => {
  const older = {
    ...row, id: "parent", labels: [{ name: "other", kind: "local", color: 2, head: false }],
  } satisfies HistoryRow;
  const h = { ...history, rows: [{ ...row, parents: [older.id] }, older], remotes: ["origin"] };
  const items = entries(older.graph, h, {}, older);
  assert.deepEqual(labels(items.slice(4, 9)), [
    "Check Out other", "Check Out This Commit…", "Merge other into topic…", "Rebase topic onto other…", null,
  ]);
  assert.ok(items.some((entry) => entry.kind === "sub" && entry.label === "Reset topic to Here"));

  const protectedItems = entries(older.graph, { ...h, protected: ["topic"] }, {}, older);
  assert.deepEqual(labels(protectedItems.slice(4, 8)), [
    "Check Out other", "Check Out This Commit…", "Merge other into topic…", null,
  ]);
  assert.ok(!labels(protectedItems).some((label) => label?.startsWith("Reset ") || label?.startsWith("Rebase ")));
  const protectionNote = protectedItems.findIndex((entry) => entry.kind === "note" && entry.label ===
    "topic is protected: its pushed commits can be reverted, not rewritten.");
  assert.ok(protectionNote >= 4);
  assert.deepEqual(labels(protectedItems.slice(protectionNote - 4, protectionNote)), [
    null, "Revert Commit…", "Fix a Mistake…", "Find What Broke This…",
  ]);
  assert.equal(protectedItems[protectionNote + 1]?.kind, "sep");
  assert.ok(labels(protectedItems).includes("New Branch from Here…"));

  const busy = labels(entries(older.graph, { ...h, operation: merging.operation }, {}, older));
  assert.deepEqual(busy.slice(4, 7), ["Check Out other", "Check Out This Commit…", null]);
  assert.ok(busy.includes("New Branch from Here…"));
  const detached = { ...history, head: { ...history.head, branch: null } };
  assert.ok(labels(entries(row.graph, detached)).includes("Create Branch…"));
});

assert.deepEqual(patches().map((entry) => entry.label), ["Save as Patch…", "Apply Patches…"]);
assert.equal(apply().off, false);
assert.equal(apply().detail, undefined);
assert.equal(apply().run, applyPatches, "use the window's existing patch flow");
apply().run();
assert.equal(applied, 1);
for (const [graph, h] of [
  [{ ...row.graph, branch: "other" }, history],
  [{ ...row.graph, branch: null }, history],
  [row.graph, { ...history, head: { ...history.head, branch: null } }],
  [{ ...row.graph, color: 0, branch: null }, { ...history, trunk: null }],
  [{ ...row.graph, branch: "other" }, merging],
] as const) {
  const entry = apply(graph, h);
  assert.equal(entry.off, true);
  assert.equal(entry.detail, "Switch to this branch to apply patches.");
}
const main = { ...history, head: { ...history.head, branch: "main" } };
assert.equal(apply({ ...row.graph, color: 0, branch: null }, main).off, false);
assert.equal(apply({ ...row.graph, color: 0, branch: "other" }, main).off, true);
const applyingDuringMerge = apply(row.graph, merging);
assert.equal(applyingDuringMerge.off, true);
assert.equal(applyingDuringMerge.detail, "Finish or abort what git is in the middle of first.");

test("Patches offers a single commit and a separate forward range in either selection order", () => {
  const older = { ...row, id: "1111111", parents: ["root"] };
  const middle = { ...row, id: "2222222", parents: [older.id] };
  const newer = { ...row, id: "3333333", parents: [middle.id] };
  const h = { ...history, rows: [newer, middle, older] };
  for (const [picked, clicked] of [[older, newer], [newer, older]]) {
    const run = mock.fn<CommitMenuApp["run"]>();
    const [single, range, apply] = patches(entries(row.graph, h, { selectedRow: { ...picked }, run }, clicked));
    assert.equal(single.label, "Save as Patch…");
    assert.equal(range.label, "Save 3 Commits as Patches…");
    assert.equal(range.hint, "1111111 → 3333333");
    assert.equal(apply.label, "Apply Patches…");
    single.run();
    range.run();
    const [one, many] = savePatchesRequest.mock.calls.slice(-2).map(c => c.arguments[1]);
    assert.deepEqual([one.to, one.since, one.count], [clicked.id, null, 1]);
    assert.deepEqual([many.to, many.since, many.count], [newer.id, "root", 3]);
    assert.deepEqual(run.mock.calls.map(c => c.arguments[0]), [saveRequest, saveRequest]);
  }
  const other = { ...row, id: "4444444", parents: ["root"] };
  const fork = { ...h, rows: [other, ...h.rows] };
  assert.deepEqual(patches(entries(row.graph, fork, { selectedRow: older }, other)).map(e => e.label),
    ["Save as Patch…", "Apply Patches…"]);
});

test("the patch range counts both sides of a merge without counting the merge or its base", () => {
  const root = { ...row, id: "root" };
  const older = { ...row, id: "older", parents: ["root"] };
  const side = { ...row, id: "side", parents: ["root"] };
  const merge = { ...row, id: "merge", parents: ["older", "side"] };
  const newer = { ...row, id: "newer", parents: ["merge"] };
  const loaded = new Map([root, older, side, merge, newer].map((r) => [r.id, r]));
  assert.deepEqual(patchRange(loaded, older, newer), { since: "root", count: 3 });
  assert.equal(patchRange(loaded, root, newer), null);
  assert.equal(patchRange(loaded, side, older), null);
  const partial = new Map([[root.id, root], [older.id, older], [newer.id, newer]]);
  assert.equal(patchRange(partial, older, newer), null);
  partial.set(merge.id, merge).set(side.id, side);
  assert.deepEqual(patchRange(partial, older, newer), { since: "root", count: 3 });
});

for (const found of [null, row.id]) {
  const action = found ? "Finish Bisect…" : "Stop Bisect…";
  test(`Patches stays before Copy in the ${action} menu`, () => {
    const h = {
      ...history, head: { ...history.head, branch: null },
      bisect: { found, start: "topic", startIsBranch: true },
    } as History;
    const items = entries(row.graph, h);
    assert.ok(labels(items).includes(action));
    assert.deepEqual(labels(items.slice(-3)), ["Browse Files at This Commit", "Patches", "Copy"]);
    const [save, apply] = patches(items);
    assert.equal(save.label, "Save as Patch…");
    assert.ok(!save.off);
    assert.equal(apply.label, "Apply Patches…");
    assert.equal(apply.off, true);
    assert.equal(apply.detail, "Finish the bisect first.");
  });
}

// Exercise the existing App flow: picker -> preview request -> run, with cancel/stale guards.
const appSource = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
assert.match(appSource, /commitMenuOf\(row, \{[^}]*patchTarget, applyPatches, openPull/);
assert.match(appSource, /commitMenuOf\(row, \{[^}]*selectedRow/);
const flow = appSource.match(/async function applyPatches\(\) \{[\s\S]*?\n  \}/)![0];
for (const mode of ["apply", "cancel", "stale"] as const) {
  const ctx = {};
  const paths = ["/tmp/example.patch"];
  const calls: unknown[] = [];
  const state = { ctx };
  const runFlow = Function("state", "choosePatchFiles", "applyPatchesRequest", "run", `${flow.replace(/branchCtx/g, "state.ctx")}; return applyPatches;`)(
    state,
    async () => { if (mode === "stale") state.ctx = {}; return mode === "cancel" ? null : paths; },
    (c: unknown, p: unknown) => { calls.push([c, p]); return "preview request"; },
    (request: unknown) => { calls.push(request); },
  );
  await runFlow();
  assert.deepEqual(calls, mode === "apply" ? [[ctx, paths], "preview request"] : []);
}

// Both normal and bisect Copy menus start unverified, after Message.
for (const h of [history, { ...history, bisect: { found: true, start: "topic", startIsBranch: false } } as History]) {
  const copy = entries(row.graph, h).find((entry) => entry.kind === "sub" && entry.label === "Copy");
  assert.ok(copy?.kind === "sub");
  assert.deepEqual(copy.entries.map((entry) => entry.label), ["SHA", "Short SHA", "Message", "Commit Link"]);
  assert.equal(copy.entries[3].off, true);
}

// Selection is the base, right-clicked commit the target, even with colliding ref names.
const base = { ...row, id: "1".repeat(40), labels: [{ kind: "tag", name: "feature" }] } as HistoryRow;
const target = { ...row, id: "2".repeat(40), labels: [{ kind: "local", name: "feature" }, { kind: "tag", name: "feature" }] } as HistoryRow;
for (const h of [
  history,
  { ...history, trunkRef: "refs/heads/main" },
  { ...history, bisect: { found: true, start: "topic", startIsBranch: false } },
  { ...history, trunkRef: "refs/heads/main", bisect: { found: true, start: "topic", startIsBranch: true } },
] as History[]) {
  const calls: string[][] = [];
  const overrides = { selectedRow: base, openCompare: (from: string, to: string) => { calls.push([from, to]); } };
  const items = entries(target.graph, h, overrides, target);
  const [selected] = comparisons(items);
  assert.ok(selected.kind === "item");
  assert.equal(selected.label, "Selected Commit");
  assert.equal(selected.keys, base.id.slice(0, 7));
  assert.ok(!selected.off);
  selected.run();
  assert.deepEqual(calls.pop(), [base.id, target.id]);
  assert.deepEqual(labels(items.slice(1, 4)), ["Open Changes", "Compare with…", null]);
  assert.ok(!labels(items).includes("Compare"));
  for (const selectedRow of [null, { ...base, worktree: { staged: 0, unstaged: 1 } }, { ...target }]) {
    const invalid = entries(target.graph, h, { selectedRow } as Partial<CommitMenuApp>, target);
    unavailable(invalid, "Selected Commit", "Select a different commit first.");
  }
}

test("the comparison group uses the checkout's upstream and remote base against the clicked SHA", () => {
  const tracking = { remote: "fork", branch: "upstream-name", gone: false, ahead: 1, behind: 0, rewritten: null, replay: null };
  const h: History = {
    ...history, trunkRef: "refs/heads/main", comparisonBase: "refs/remotes/origin/feature", refs: [
      { kind: "local", name: "topic", tracking, target: row.id, remote: null },
      { kind: "remote", name: "origin/feature", tracking: null, target: "5555555", remote: "origin" },
      { kind: "remote", name: "fork/upstream-name", tracking: null, target: "3333333", remote: "fork" },
      { kind: "local", name: "main", tracking: null, target: "4444444", remote: null },
      { kind: "tag", name: "main", tracking: null, target: target.id, remote: null },
    ],
  };
  const openCompare = mock.fn<CommitMenuApp["openCompare"]>();
  const chooseBase = mock.fn<CommitMenuApp["chooseBase"]>();
  const group = comparisons(entries(target.graph, h, { selectedRow: base, openCompare, chooseBase }, target));
  assert.deepEqual(labels(group), ["Selected Commit", "Remote", "Merge Base", "Branch, Tag or Commit…"]);
  assert.deepEqual(group.map(item => item.kind === "item" && item.icon), ["git-commit-horizontal", "cloud", "git-branch", "search"]);
  for (const item of group.slice(1)) {
    assert.ok(item.kind === "item");
    assert.ok(!item.off);
    item.run();
  }
  assert.deepEqual(openCompare.mock.calls.map(c => c.arguments), [
    ["refs/remotes/fork/upstream-name", target.id, "tips"], ["refs/remotes/origin/feature", target.id, "split"],
  ]);
  assert.equal(chooseBase.mock.callCount(), 1);
  const merge = "Merge Base", remote = "Remote";
  for (const comparisonBase of [null, "refs/heads/main", "refs/remotes/origin/gone"]) {
    unavailable(entries(row.graph, { ...h, comparisonBase }), merge, "No base branch found.");
  }
  unavailable(entries(row.graph, { ...h, comparisonBase: "refs/remotes/fork/upstream-name" }), merge, "The base branch is also the upstream.");
  const detached = entries(row.graph, { ...h, head: { branch: null, commit: row.id } });
  for (const label of [remote, merge]) unavailable(detached, label, "HEAD is detached.");
  unavailable(entries(row.graph, h, {}, { ...row, id: "5555555" }), merge, "origin/feature points to this commit.");
  const sameTip = unavailable(entries(row.graph, h, {}, { ...row, id: "3333333" }), remote, "The upstream points to this commit.");
  assert.equal(sameTip.tooltip, "fork/upstream-name points to this commit.");
  unavailable(entries(), remote, "No upstream configured for topic.");
  unavailable(entries(row.graph, { ...h, refs: h.refs.slice(0, 2) }), remote, "Upstream branch not found.");
  tracking.gone = true;
  unavailable(entries(row.graph, h), remote, "Upstream branch not found.");
  tracking.gone = false;
  tracking.remote = ".";
  unavailable(entries(row.graph, h), remote, "The upstream is a local branch.");
  const worktree = { ...row, worktree: { staged: 1 } } as HistoryRow;
  assert.ok(!labels(entries(row.graph, h, {}, worktree)).some(label => label?.startsWith("Compare")));
});

test("long branch names leave comparison reasons readable and remain available on hover", () => {
  const branch = "feature/retry-requests-after-failed-authentication";
  const items = entries(row.graph, {
    ...history, head: { ...history.head, branch }, comparisonBase: "refs/remotes/origin/" + branch,
    refs: [{ kind: "remote", name: "origin/" + branch, tracking: null, target: row.id, remote: "origin" }],
  });
  const remote = unavailable(items, "Remote", "No upstream configured for this branch.");
  const base = unavailable(items, "Merge Base", "The base points to this commit.");
  assert.equal(remote.tooltip, `No upstream configured for ${branch}.`);
  assert.equal(base.tooltip, `origin/${branch} points to this commit.`);
});
