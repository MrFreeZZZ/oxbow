import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "../src/lib/api.ts";
import type { RepoScope } from "../src/lib/repoScope.ts";
import type { BranchContext } from "../src/lib/branches.ts";
import { mergeRequest, resumeOperation, clearContinuationDraft } from "../src/lib/merge.ts";
import type { MergePreview } from "../src/lib/types.ts";

test("merge sends the displayed default and edited messages to Git", async (t) => {
  const branch = { kind: "local", name: "feature", target: "tip" } as const;
  const ctx = {
    history: { refs: [branch], rows: [], head: { branch: "main" }, protected: [] },
    colorOf: () => 0,
  } as unknown as BranchContext;
  const preview = {
    branch: branch.name, incoming: [], incomingCount: 1, ours: [], oursCount: 0,
    base: null, conflicts: [], files: 1, touchedHere: 0,
  } satisfies MergePreview;
  const fetch = t.mock.method(api, "mergePreview", async () => preview);
  const request = await mergeRequest({ api } as RepoScope, ctx, branch);
  assert.deepEqual(fetch.mock.calls[0].arguments, ["refs/heads/feature"]);
  const message = request.fields?.find((field) => field.label === "Message")?.text;
  assert.ok(message);
  assert.equal(message.value, "Merge branch 'feature' into main");
  assert.deepEqual(request.action, {
    kind: "merge", branch: "refs/heads/feature", method: "merge", message: message.value,
  });
  const custom = "Bring in feature\n\nKeep its history.";
  const edited = await message.edit(custom);
  assert.deepEqual(edited.action, {
    kind: "merge", branch: "refs/heads/feature", method: "merge", message: custom,
  });
});

test("Continue from a stopped squash shares its draft only with the same operation bar", async () => {
  const branch = { kind: "local", name: "feature", target: "tip" } as const;
  const operation = { kind: "squash", message: "#123 original", branch: "main", incoming: "feature", squashSource: "a".repeat(40) } as const;
  const history = {
    refs: [branch], rows: [], head: { branch: "main", commit: "original" },
    protected: [], worktrees: [{ current: true, path: "/demo" }], operation,
  };
  const ctx = { history, colorOf: () => 0 } as unknown as BranchContext;
  const scope = { api: {
    mergePreview: async () => ({ incoming: [], ours: [], oursCount: 0, conflicts: [], files: 1, touchedHere: 0 }),
    history: async () => history,
  } } as unknown as RepoScope;
  const merge = await mergeRequest(scope, ctx, branch, "squash", operation.message);
  assert.equal(merge.fields?.find(f => f.label === "Message")?.text?.multiline, true);
  const recovery = merge.recover!({ kind: "secrets", incoming: [], remoteTip: null, hook: null, output: "" });
  const sheet = await recovery!.alt!.request();
  assert.equal(sheet.fields![0].text!.multiline, true);
  const body = "Title\n\n#123 edited";
  assert.deepEqual(sheet.fields![0].text!.edit(body).action, {kind:"continue", message:body});
  const open = (tab = scope) => resumeOperation(tab, ctx, ctx.history.operation!).fields![0].text!.value;
  assert.equal(open(), body);
  history.operation = { ...operation, squashSource: "b".repeat(40) };
  assert.equal(open(), operation.message);
  history.operation = operation;
  await sheet.fields![0].text!.edit(body);
  assert.equal(open({ ...scope }), operation.message);
  history.head.commit = "moved";
  assert.equal(open(), operation.message);
  await sheet.fields![0].text!.edit("#123 revised");
  clearContinuationDraft(scope);
  history.head.commit = "original";
  assert.equal(open(), operation.message);
});
