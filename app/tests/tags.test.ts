import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import type { RepoScope } from "../src/lib/repoScope.ts";
import type { History, TagComparison } from "../src/lib/types.ts";

const source = fs.readFileSync(new URL("../src/lib/tags.ts", import.meta.url), "utf8")
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const useRemoteTagRequest: typeof import("../src/lib/tags.ts").useRemoteTagRequest =
  Function(js + "; return useRemoteTagRequest;")();

const difference = { name: "v1", localId: "a".repeat(40), remoteId: "b".repeat(40) };
const comparison: TagComparison = {
  remote: "origin", target: "first-target", checkedAt: 1, stale: false, differences: [difference], unknown: [],
};
const history = (tagComparison: TagComparison) => ({ tagComparison }) as History;

test("using a remote tag requires a current difference for the selected tag and target", () => {
  const scope = {} as RepoScope;
  for (const patch of [{ stale: true }, { target: null }, { differences: [] }]) {
    assert.equal(useRemoteTagRequest(scope, history({ ...comparison, ...patch }), "v1"), null);
  }
  assert.equal(useRemoteTagRequest(scope, history(comparison), "v2"), null);
  const action = useRemoteTagRequest(scope, history(comparison), "v1")?.action;
  assert.ok(action?.kind === "useRemoteTag");
  assert.deepEqual(action, { kind: "useRemoteTag", ...difference, remote: "origin",
    target: "first-target", temporary: action.temporary });
  assert.match(action.temporary, /^[\da-f-]{36}$/);
});

test("replanning a remote tag offers the fresh difference or prevents replacing a matching tag", async () => {
  const calls: unknown[] = [];
  const updated = { ...difference, localId: "c".repeat(40), remoteId: "d".repeat(40) };
  const fresh = { ...comparison, target: "updated-target", differences: [updated] };
  const scope = { api: {
    refreshRemoteTags: async () => { calls.push("refresh"); },
    history: async (count: number) => { calls.push(count); return history(fresh); },
  } } as RepoScope;
  const request = useRemoteTagRequest(scope, history(comparison), "v1");
  assert.ok(request?.replan);
  const replanned = await request.replan();
  assert.equal(replanned.title, "Review updated tag comparison");
  const action = replanned.action;
  assert.ok(action?.kind === "useRemoteTag");
  assert.deepEqual(action, { kind: "useRemoteTag", ...updated, remote: "origin",
    target: "updated-target", temporary: action.temporary });

  fresh.differences = [];
  const resolved = await request.replan();
  assert.equal(resolved.invalid, "A confirmed difference is required.");
  assert.equal(resolved.action, undefined);
  assert.deepEqual(calls, ["refresh", 1, "refresh", 1]);
});
