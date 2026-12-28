import assert from "node:assert/strict";
import { branchAccessibleName, branchTracking } from "../src/lib/branchAccessibility.ts";
import type { History, Tracking } from "../src/lib/types.ts";

const tracking: Tracking = {
  remote: "origin", branch: "main", ahead: 1, behind: 35, gone: false, rewritten: null, replay: null,
};
const fetchTime = 1796300000;
const history: Pick<History, "head" | "tracking" | "problems" | "fetched"> = {
  head: { branch: "main", commit: null },
  tracking,
  problems: [],
  fetched: [{ remote: "mirror", time: fetchTime - 300 }, { remote: "origin", time: fetchTime }],
};

const diverged = branchTracking(history, { name: "main", tracking });
assert.equal(branchAccessibleName({ name: "main", current: true, tracking: diverged }),
  "main, current branch, 1 commit to push, 35 commits to pull");
assert.deepEqual([diverged.ahead, diverged.behind], [1, 35]);
assert.match(diverged.title, /Compared with the local copy of origin\/main\. Fetch updates that copy\./);
assert.ok(diverged.title.includes(`Last fetch from origin: ${new Date(fetchTime * 1000).toLocaleString()}`));

const rewrittenHistory = { ...history, tracking: { ...tracking, rewritten: "old-tip" } };
const rewritten = branchTracking(rewrittenHistory, { name: "main", tracking });
assert.deepEqual([rewritten.ahead, rewritten.behind], [1, 0]);
assert.equal(branchAccessibleName({ name: "main", current: true, tracking: rewritten }),
  "main, current branch, 1 commit to force push");
assert.equal(branchTracking(rewrittenHistory, { name: "other", tracking }).behind, 35);

const local = branchTracking(history, { name: "feature/auth", tracking: null });
assert.equal(branchAccessibleName({ name: "feature/auth", current: false, tracking: local,
  worktree: { name: "QA", missing: true }, mergeNumber: 42, operation: "REBASING" }),
  "feature/auth, checked out in QA, folder missing, merge request !42, rebasing in progress");
assert.equal(local.title, "feature/auth");

const gone = branchTracking(history, { name: "old", tracking: { ...tracking, gone: true } });
assert.equal(branchAccessibleName({ name: "old", current: false, tracking: gone, pullNumber: 8 }),
  "old, upstream origin/main deleted, pull request #8");
assert.deepEqual([gone.ahead, gone.behind, gone.gone], [0, 0, true]);

const failedRead: History["problems"] = [{ part: "tracking", error: "git failed" }];
const unknown = branchTracking({ ...history, problems: failedRead }, { name: "unknown", tracking: null });
assert.equal(branchAccessibleName({ name: "unknown", current: false, tracking: unknown }), "unknown, upstream status unknown");
assert.deepEqual([unknown.ahead, unknown.behind, unknown.gone], [0, 0, false]);

const stale = branchTracking({ ...history, problems: failedRead, fetched: [] }, { name: "stale", tracking });
assert.deepEqual([stale.ahead, stale.behind], [1, 35]);
assert.match(stale.title, /upstream status may be out of date/);
assert.match(stale.title, /Last fetch from origin: unknown/);

const synced = branchTracking(history, { name: "synced", tracking: { ...tracking, ahead: 0, behind: 0 } });
assert.equal(branchAccessibleName({ name: "synced", current: false, tracking: synced }), "synced");
assert.deepEqual([synced.ahead, synced.behind, synced.gone], [0, 0, false]);

const localUpstream = branchTracking(history, {
  name: "local-topic", tracking: { ...tracking, remote: ".", branch: "integration" },
});
assert.equal(branchAccessibleName({ name: "local-topic", current: false, tracking: localUpstream }),
  "local-topic, 1 commit ahead of local upstream integration, 35 commits behind local upstream integration");
assert.match(localUpstream.title, /Compared with local upstream integration\./);
assert.doesNotMatch(localUpstream.title, /Fetch|to push|to pull/);

{
  const { branchTarget } = await import("../src/lib/favorites/menu.ts");
  const { Store, refs, snapshot } = await import("./favoritesFixture.ts");
  const state = new Store({ favorites: async () => snapshot(), changeFavorite: async () => assert.fail() });
  await state.open();
  const tip = refs[0].target;
  state.history({ head: { branch: "a", commit: tip }, refs, problems: [] }, true);
  assert.deepEqual(branchTarget(state, refs[1])?.key, { kind: "branch", ref: "refs/remotes/origin/b" });
  assert.equal(branchTarget(state, { ...refs[1], kind: "tag" }), null);
  assert.equal(branchTarget(state, { ...refs[1], target: tip }), null);
  assert.equal(branchTarget(state, { ...refs[1], name: "origin/HEAD" }), null);
  state.history({ head: { branch: "a", commit: tip }, refs, problems: failedRead }, true);
  assert.equal(branchTarget(state, refs[0]), null);
}
