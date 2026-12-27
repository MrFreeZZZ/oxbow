import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequest, mergeRequest, type NewPull } from "../src/lib/pr.ts";
import type { BranchContext } from "../src/lib/branches";
import type { RepoScope } from "../src/lib/repoScope";
import type { Action, PullCall, PullRequest } from "../src/lib/types";

const remote = "deleteRemoteBranch", local = "deleteMergedBranch";

async function merge(failAt: "plan" | "perform", denied: string[], mode = "github") {
  const sha = "a".repeat(64);
  const planned: Action[] = [], performed: Action[] = [];
  const calls: PullCall[] = [];
  const send = (steps: PullCall[]) => calls.push(...steps);
  const api = {
    githubCallsPreview: () => [], gitlabCallsPreview: () => [],
    githubRun: send, gitlabRun: send,
    async planAction(action: Action) {
      planned.push(action);
      if (failAt === "plan" && denied.includes(action.kind)) throw "fatal: changed";
      return { commands: [{ display: action.kind }] };
    },
    async performAction(action: Action) {
      performed.push(action);
      if (failAt === "perform" && denied.includes(action.kind)) throw { output: "fatal: changed" };
    },
  };
  const ctx = { history: { refs: [{ kind: "local", name: "feature", target: sha }] }, colorOf: () => 0 };
  const pr = {
    number: 12, base: "main", head: "feature", headOwner: mode === "fork" ? "other" : "owner", headSha: sha,
    settings: { deleteBranchOnMerge: mode === "automatic" },
    gitlab: mode === "gitlab" ? { mergeMethod: "ff", squashOption: "never" } : null,
  };
  const request = await mergeRequest({ api } as unknown as RepoScope, ctx as unknown as BranchContext,
    { remote: "origin", owner: "owner" }, pr as PullRequest, "merge", true);
  const result = await request.local!.run();
  return { request, result, planned, performed, calls, sha };
}

test("merge keeps each rejected cleanup with its destination and the PR tip", async () => {
  for (const stage of ["plan", "perform"] as const) {
    for (const denied of [[remote], [local], [remote, local]]) {
      const { request, result, planned, performed, sha } = await merge(stage, denied);
      assert.deepEqual(planned.slice(1), [
        { kind: remote, remote: "origin", branch: "feature", expect: sha },
        { kind: local, base: "main", branch: "feature", sha },
      ]);
      for (const [kind, where] of [[remote, "on origin"], [local, "here"]]) {
        const skipped = stage === "plan" && denied.includes(kind);
        assert.equal(performed.some((a) => a.kind === kind), !skipped);
        assert.equal(request.local!.commands.includes(kind), !skipped);
        const reason = "feature stays " + where + ": changed";
        assert.equal(request.body.join("").includes(reason), skipped);
        assert.equal(result.includes(reason), denied.includes(kind));
      }
    }
  }
});

test("forks, automatic deletion and GitLab API deletion never plan a Git push", async () => {
  for (const mode of ["fork", "automatic", "gitlab"]) {
    const { planned, calls } = await merge("plan", [], mode);
    assert.ok(!planned.some((a) => a.kind === remote));
    assert.equal(calls[0].kind, "merge");
    assert.equal(calls[0].deleteBranch, mode === "gitlab");
  }
});

test("Push and Create stops before the forge call if submodule verification fails", async () => {
  for (const stage of ["plan", "perform"]) {
    for (const lab of [true, false]) {
      const sent: PullCall[] = [];
      const send = (calls: PullCall[]) => sent.push(...calls);
      const api = {
        githubCallsPreview: () => [], gitlabCallsPreview: () => [],
        githubRun: send, gitlabRun: send,
        async planAction(action: Action) {
          assert.equal(action.kind, "push");
          if (stage === "plan") throw "Cannot verify libs/lint";
          return { commands: [{ display: "git push" }] };
        },
        async performAction() { throw { output: "Cannot verify libs/lint" }; },
      };
      const ctx = { history: { submodules: [] }, colorOf: () => 0 };
      const pull = {
        branch: "topic", base: "main", title: "Test", body: "", commits: 1, reviewers: [], others: [],
        stack: null, push: { kind: "push", remote: "origin" }, gitlab: lab ? { create: {} } : null,
      };
      await assert.rejects(async () => {
        const request = await createRequest({ api } as unknown as RepoScope, ctx as unknown as BranchContext,
          pull as unknown as NewPull);
        await request.local!.run();
      }, (e) => e === "Cannot verify libs/lint");
      assert.deepEqual(sent, []);
    }
  }
});
