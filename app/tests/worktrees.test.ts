import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import { onlyPrefix } from "../src/lib/branchPrefixes.ts";
import { tilde as tildeIn } from "../src/lib/term.ts";
import type { BranchContext } from "../src/lib/branches.ts";
import type { RepoScope } from "../src/lib/repoScope.ts";

const source = readFileSync(new URL("../src/lib/worktrees.ts", import.meta.url), "utf8");
const request = source.slice(source.indexOf("export async function pullWorktreeRequest"), source.indexOf("/** Branch chips"));
const setup = Function( "newWorktreeRequest", "newWorktreeSheet", "freeBranches", "freeFolder", "tilde",
  `${ts.transpile(request.replace("export ", ""), { target: ts.ScriptTarget.ES2022 })}; return pullWorktreeRequest;`);

test("Review worktrees use the fetched head unless they can use a local or tracking branch", async () => {
  const fetches: unknown[][] = [];
  const sha = "a".repeat(40);
  let tips: { base: string; head: string } | null = { base: "b".repeat(40), head: sha };
  let fetchError: Error | undefined;
  const fetch = (forge: string) => async (number: number, base: string) => {
    fetches.push([forge, number, base]);
    if (fetchError) throw fetchError;
    return { tips, stale: null };
  };
  const scope = { api: { pullFetch: fetch("GitHub"), gitlabFetch: fetch("GitLab"), worktreeCopyFiles: async () => [".env.local"] } };
  const worktree = setup(
    (_scope, _ctx, _path, branch) => ({ branch, create: false }),
    (_scope, _ctx, _path, _shown, _free, state) => state,
    () => [], async () => "/worktree", (path) => path);
  const pull = { number: 7, base: "main", head: "feature", headSha: "c".repeat(40) };
  const local = { kind: "local", name: "feature" };
  const remote = { kind: "remote", name: "origin/feature" };
  const make = (refs = [], fork = false, gitlab = false) => worktree(scope, { history: { refs } }, "/repo", pull, "origin", fork, gitlab);

  assert.deepEqual(await make([local, remote]), { branch: "feature", create: false });
  assert.deepEqual(fetches, []);
  assert.equal((await make([remote])).from, "refs/remotes/origin/feature");
  assert.equal((await make()).from, sha);
  for (const [gitlab, branch] of [[false, "pr/7"], [true, "mr/7"]] as const) {
    const state = await make([local, remote], true, gitlab);
    assert.equal(state.branch, branch);
    assert.equal(state.from, sha);
    assert.deepEqual(state.files, [".env.local"]);
    assert.equal(state.copy, undefined);
  }
  assert.deepEqual(fetches, [["GitHub", 7, "main"], ["GitHub", 7, "main"], ["GitHub", 7, "main"], ["GitLab", 7, "main"]]);

  tips = null;
  await assert.rejects(make(), /Could not find the fetched review head/);
  fetchError = new Error("fetch failed");
  await assert.rejects(make([], true, true), fetchError);
});

test("New Worktree includes the exact ignored files only after the user opts in", async () => {
  const module = source.replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  const newWorktreeRequest: typeof import("../src/lib/worktrees.ts").newWorktreeRequest = Function(
    "homeDir", "onlyPrefix", "tildeIn", ts.transpile(module, { target: ts.ScriptTarget.ES2022 }) + "; return newWorktreeRequest;",
  )(async () => "/home", onlyPrefix, tildeIn);
  let files = [".env.local", "nested/settings.json"];
  const scope = { api: { folderState: async () => "missing", worktreeCopyFiles: async () => files } } as unknown as RepoScope;
  const ctx = { history: { head: { branch: "main" }, refs: [{ kind: "local", name: "topic" }], rows: [], worktrees: [] }, colorOf: () => 0 } as unknown as BranchContext;
  const initial = await newWorktreeRequest(scope, ctx, "/repos/example");
  const option = (request: typeof initial) => request.options?.find((item) => item.label.startsWith("Copy ignored"));
  assert.equal(initial.action?.kind, "worktreeAdd");
  assert.equal(option(initial)?.on, false);
  assert.ok(!("copy" in initial.action!));
  const enabled = await option(initial)!.toggle();
  assert.equal(option(enabled)?.on, true);
  assert.deepEqual(enabled.action, { ...initial.action, copy: { source: "/repos/example", paths: files } });
  assert.deepEqual((await option(enabled)!.toggle()).action, initial.action);

  files = [];
  assert.equal(option(await newWorktreeRequest(scope, ctx, "/repos/example")), undefined);
});
