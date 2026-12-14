import assert from "node:assert/strict";
import { test } from "node:test";
import { offerBackup } from "../src/lib/backup.ts";
import type { Request } from "../src/lib/confirm.svelte";
import type { History } from "../src/lib/types";

test("the optional backup protects the deleted branch, even when HEAD points elsewhere", () => {
  const target = "a".repeat(40);
  const history = {
    head: { branch: "main", commit: "b".repeat(40) },
    refs: [{ kind: "local", name: "dev", target }, { kind: "local", name: "backup/dev-before-delete", target: "c".repeat(40) }],
  } as Pick<History, "head" | "refs">;
  const request: Request = {
    title: "Delete dev?", button: "Delete", body: [], icon: "drop",
    action: { kind: "deleteBranch", name: "dev", force: true, upstream: null },
  };
  const initial = offerBackup(request, history);
  assert.equal(initial.options?.[0].on, false);
  assert.equal(initial.action?.backup, undefined);
  const checked = initial.options![0].toggle();
  assert.deepEqual(checked.action?.backup, { name: "backup/dev-before-delete-2", source: "dev", commit: target });
  assert.equal(checked.options![0].toggle().action?.backup, undefined);
  assert.equal(offerBackup({ ...request, action: { kind: "reset", mode: "mixed", commit: target } }, history).options, undefined);
});

test("a branch named backup cannot block the backup of a nested branch", () => {
  const commit = "d".repeat(40);
  const history = {
    head: { branch: "feature/a", commit },
    refs: [{ kind: "local", name: "backup", target: commit }],
  } as Pick<History, "head" | "refs">;
  const sheet = offerBackup({
    title: "Reset?", button: "Reset", body: [], icon: "reset",
    action: { kind: "reset", mode: "hard", commit: "a".repeat(40) },
  }, history);
  assert.deepEqual(sheet.options![0].toggle().action?.backup,
    { name: "backup-feature-a-before-reset", source: "feature/a", commit });
});

test("a backup survives repeated message edits and changing the rebase target, but can be switched off", async () => {
  const commit = "b".repeat(40);
  const history = {
    head: { branch: "topic", commit },
    refs: [{ kind: "local", name: "topic", target: commit }],
  } as Pick<History, "head" | "refs">;
  const sheet = (value: string): Request => offerBackup({
    title: "Reword", button: "Save", body: [], icon: "edit",
    fields: [{ label: "Message", text: { value, edit: sheet } }],
    action: { kind: "editStack", plan: { top: "topic" } as import("../src/lib/types").StackPlan },
  }, history);
  const checked = sheet("a").options![0].toggle();
  const next = checked.fields![0].text!.edit("ab").fields![0].text!.edit("abc");
  assert.equal(next.fields![0].text!.value, "abc");
  assert.equal(next.options![0].on, true);
  assert.deepEqual(next.action?.backup, checked.action?.backup);
  assert.equal(next.options![0].toggle().fields![0].text!.edit("abcd").action?.backup, undefined);

  const rebase = (branch: string): Request => offerBackup({
    title: "Rebase", button: "Rebase", body: [], icon: "rebase",
    fields: [{ label: "Bring in", chips: [{ label: "next", on: false, pick: async () => rebase("next") }] }],
    action: { kind: "merge", method: "rebase", branch, message: null },
  }, history);
  const before = rebase("main").options![0].toggle();
  const after = await before.fields![0].chips![0].pick();
  assert.deepEqual(after.action?.backup, before.action?.backup);
  assert.equal(after.action?.kind === "merge" && after.action.branch, "next");
});
