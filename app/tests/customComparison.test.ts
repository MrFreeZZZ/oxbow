import { newestRefFirst } from "../src/lib/compareRefs.ts";
import { shownSidebarRefs } from "../src/lib/sidebarLists.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { canCompare, defaultComparison, revisionId, comparisonTitle, workingChange, tracksBranch, comparisonTip, type ComparisonDraft } from "../src/lib/customComparison.ts";
import type { History } from "../src/lib/types.ts";

const main = "refs/heads/main";
const repo = {
  head: { branch: "topic", commit: "ddddddd" }, trunkRef: main, rows: [],
  refs: [
    { kind: "local", name: "main", target: "aaaaaaa" },
    { kind: "local", name: "topic", target: "ddddddd" },
    { kind: "tag", name: "main", target: "ddddddd" },
    { kind: "remote", name: "origin/topic", target: "ddddddd" },
  ],
} as unknown as History;

test("Compare tracks a branch on either side, including HEAD and remote refs", () => {
  const remote = "refs/remotes/origin/topic";
  assert.ok(tracksBranch(main, remote));
  assert.ok(tracksBranch(main, "ddddddd"));
  assert.ok(tracksBranch("aaaaaaa", remote));
  assert.ok(tracksBranch("HEAD", "aaaaaaa"));
  assert.equal(tracksBranch("aaaaaaa", "ddddddd"), false);
  assert.equal(tracksBranch("refs/tags/main", "ddddddd"), false);
  assert.equal(comparisonTip(main, repo), "aaaaaaa");
  assert.equal(comparisonTip(remote, repo), "ddddddd");
  assert.equal(comparisonTip("HEAD", repo), "ddddddd");
  assert.equal(comparisonTip("refs/tags/main", repo), "ddddddd");
  assert.equal(comparisonTip("refs/heads/gone", repo), null);
  assert.equal(comparisonTip("aaaa", repo), undefined);
});

test("Custom Comparison defaults follow checkout, trunk and detached HEAD", () => {
  const draft = defaultComparison(repo);
  assert.deepEqual(draft.base, { kind: "reference", ref: main });
  assert.deepEqual(draft.target, { kind: "reference", ref: "refs/heads/topic" });
  assert.ok(canCompare(draft, repo));
  for (const trunkRef of [null, "refs/heads/topic"]) {
    const empty = defaultComparison({ ...repo, trunkRef });
    assert.equal(empty.base, null);
    assert.ok(!canCompare(empty, repo));
  }
  const detached = defaultComparison({ ...repo, head: { branch: null, commit: "ddddddd" } });
  assert.equal(detached.target?.kind, "commit");
  assert.equal(revisionId(detached.target, repo), "ddddddd");
});

test("Aliases of the same commit, incomplete choices and missing refs block Compare", () => {
  const draft: ComparisonDraft = defaultComparison(repo);
  for (const ref of ["refs/tags/main", "refs/remotes/origin/topic", "refs/heads/gone"]) {
    assert.ok(!canCompare({ ...draft, base: { kind: "reference", ref } }, repo));
  }
  assert.ok(!canCompare({ ...draft, target: null }, repo));
  assert.ok(canCompare({ ...draft, target: { kind: "workingCopy", scope: "stagedOnly" } }, repo));
});

test("Working Copy labels never show a temporary tree and disk edits only invalidate All Changes", () => {
  const scope = { kind: "workingCopy", scope: "stagedOnly" } as const;
  assert.equal(comparisonTitle(main, scope), "Working Copy · Staged Only with main");
  assert.equal(comparisonTitle(main, "refs/tags/v1"), "v1 with main");
  assert.ok(workingChange("allChanges", { git: false, files: true }));
  assert.ok(!workingChange("stagedOnly", { git: false, files: true }));
  for (const scope of ["allChanges", "stagedOnly"] as const) {
    assert.ok(workingChange(scope, { git: true, files: false }));
    assert.ok(!workingChange(scope, { git: true, files: false, refsOnly: true }));
  }
});

test("Comparison lists sort all matching tips before paging and keep an older selection visible", () => {
  for (const kind of ["local", "remote", "tag"] as const) {
    const refs = Array.from({ length: 14 }, (_, i) => ({
      name: String.fromCharCode(97 + i), kind, tipTime: i, target: String(i), remote: null, tracking: null,
    }));
    refs[12].tipTime = refs[13].tipTime;
    const items = refs.sort(newestRefFirst).map(ref => ({ ref }));
    const first = shownSidebarRefs(items, 10, { kind, name: "a" });
    assert.deepEqual(first.map(i => i.ref.name), ["m", "n", "l", "k", "j", "i", "h", "g", "f", "e", "a"]);
  }
});
