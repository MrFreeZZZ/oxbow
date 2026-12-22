import { commitRecovery } from "../src/lib/changes.ts";
import { checkCommands, checkFailed, checkProblem, checkRecovery, checkSub, movedCheck, withCheck } from "../src/lib/commitChecks.ts";
import { trustWhy } from "../src/lib/trust.ts";
import type { Action, CommitCheck, Failure } from "../src/lib/types.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const list: CommitCheck[] = [
  { command: "ruff check .", on: true },
  { command: "npm test", on: false },
];

test("the list is written whole, a check turned off with #", () => {
  assert.deepEqual(checkCommands(list), [
    "git config --local --unset-all oxbow.check",
    'git config --local --add oxbow.check "ruff check ."',
    'git config --local --add oxbow.check "# npm test"',
  ]);
  assert.deepEqual(checkCommands([]), ["git config --local --unset-all oxbow.check"]);
  assert.deepEqual(checkCommands([{ command: "make", on: true }]).at(-1), "git config --local --add oxbow.check make");
});

test("a check needs a command of its own", () => {
  assert.equal(checkProblem(list, null, "  "), "Type a command");
  assert.equal(checkProblem(list, null, "npm test"), "This check is in the list already");
  assert.equal(checkProblem(list, 1, "npm test"), null, "editing keeps its own command");
  assert.match(checkProblem(list, null, "#lint") ?? "", /can’t start with #/);
  assert.equal(checkProblem(list, null, "cargo fmt --check"), null);
});

test("adding, editing and moving keep the others as they were", () => {
  assert.deepEqual(withCheck(list, null, " cargo test "), [...list, { command: "cargo test", on: true }]);
  assert.deepEqual(withCheck(list, 1, "npm run test"), [list[0], { command: "npm run test", on: false }]);
  assert.deepEqual(movedCheck(list, 1, -1), [list[1], list[0]]);
  assert.deepEqual(movedCheck(list, 0, -1), list, "the first stays first");
  assert.deepEqual(movedCheck(list, 1, 1), list, "the last stays last");
  const moved = movedCheck(list, 0, 1);
  moved[0].on = true;
  assert.equal(list[1].on, false, "the list given is not changed");
});

test("a row says whether its check runs", () => {
  assert.match(checkSub(list[0], false), /^Runs before each commit/);
  assert.match(checkSub(list[1], false), /^Off/);
  assert.match(checkSub(list[0], true), /Restricted/);
  assert.equal(trustWhy({ kind: "check", key: "oxbow.check", value: "npm test", origin: ".git/config" }), "Oxbow runs it before each commit");
});

test("a failed check offers Try Again and Commit Anyway, which skips the checks once", async () => {
  const action: Action & { kind: "commit" } = { kind: "commit", message: "Add banner", amend: false };
  const failure: Failure = { kind: "check", output: "1 error", incoming: [], remoteTip: null, hook: null, check: "ruff check ." };
  const seen: Action[] = [];
  const again = (_: Failure, next: Action & { kind: "commit" }) => (seen.push(next), null);
  const recovery = checkRecovery(failure, action, "Add banner", "main", again);
  assert.equal(recovery.title, "A check before commit failed");
  assert.ok(recovery.body.some((part) => typeof part === "object" && "code" in part && part.code === "ruff check ."));
  assert.equal(recovery.button?.label, "Try Again");
  assert.deepEqual(recovery.button?.action, action);
  recovery.button?.recover?.(failure);
  assert.equal(recovery.alt?.label, "Commit Anyway…");
  assert.equal(recovery.alt?.danger, true);
  assert.equal(recovery.alt?.exception, true);
  const anyway = await recovery.alt!.request();
  assert.equal(anyway.button, "Commit Anyway");
  assert.equal(anyway.danger, true);
  assert.equal(anyway.exception, true);
  assert.equal(anyway.focusCancel, true);
  assert.deepEqual(anyway.action, { ...action, skipChecks: true });
  // Should a hook then stop it, its way out keeps the checks skipped.
  anyway.recover?.({ ...failure, kind: "hook" });
  assert.deepEqual(seen, [action, { ...action, skipChecks: true }]);

  const amend = checkRecovery(failure, { ...action, amend: true }, "Add banner", "main", again);
  assert.equal(amend.alt?.label, "Amend Anyway…");
  assert.equal(amend.alt?.exception, true);
  const confirmAmend = await amend.alt!.request();
  assert.equal(confirmAmend.button, "Amend Anyway");
  assert.deepEqual(confirmAmend.action, { ...action, amend: true, skipChecks: true });
  assert.equal(confirmAmend.exception, true);
  assert.equal(confirmAmend.focusCancel, true);
  assert.match(String(checkFailed(failure, "making the fixup commit").body.at(-1)), /before making the fixup commit/);
});

test("the hook override names the actual action on both red buttons", async () => {
  const failed: Failure = { kind: "hook", hook: "pre-commit", output: "", incoming: [], remoteTip: null };
  for (const amend of [false, true]) {
    const action = { kind: "commit", message: "Add banner", amend } as const;
    const warning = commitRecovery(failed, action, action.message, "main")!;
    assert.equal(warning.alt?.label, amend ? "Amend Without Hook…" : "Commit Without Hook…");
    assert.equal(warning.alt?.danger, true);
    assert.equal(warning.alt?.exception, true);
    const confirmation = await warning.alt!.request();
    assert.equal(confirmation.button, amend ? "Amend Anyway" : "Commit Anyway");
    assert.match(confirmation.title, amend ? /^Amend without/ : /^Commit without/);
    assert.equal(confirmation.danger, true);
    assert.equal(confirmation.exception, true);
    assert.equal(confirmation.focusCancel, true);
    assert.deepEqual(confirmation.action, { ...action, noVerify: true });
  }
});

test("chained failures keep the selected commit mode and only the requested exceptions", async () => {
  const failed: Failure = { kind: "check", output: "", incoming: [], remoteTip: null, hook: null };
  for (const amend of [false, true]) {
    const action = { kind: "commit", message: "Add banner", amend, changelist: "one", signOff: true } as const;
    const verb = amend ? "Amend" : "Commit";
    const check = commitRecovery(failed, action, action.message, "main")!;
    const skipped = await check.alt!.request();
    const hook = skipped.recover!({ ...failed, kind: "hook", hook: "commit-msg" })!;
    assert.equal(hook.alt?.label, verb + " Without Hook…");
    const bypass = await hook.alt!.request();
    assert.equal(bypass.button, verb + " Anyway");
    const warning = bypass.recover!({ ...failed, kind: "secrets", secretApproval: "once", secretsTruncated: true })!;
    assert.equal(warning.alt?.label, verb + " Anyway…");
    assert.ok(warning.body.join("").includes(verb + " Anyway includes"));
    const approved = await warning.alt!.request();
    assert.equal(approved.button, verb + " Anyway");
    assert.deepEqual(approved.action, { ...action, skipChecks: true, noVerify: true, secretApproval: "once" });
  }
});

test("Add to Last and Add to Commit carry a skipped check through a fresh secret prompt", async () => {
  const { readFileSync } = await import("node:fs");
  const { transpile, ScriptTarget } = await import("./transpile.ts");
  const { secretRecovery } = await import("../src/lib/secretRecovery.ts");
  const fixes = readFileSync(new URL("../src/lib/fixes.ts", import.meta.url), "utf8");
  const stack = readFileSync(new URL("../src/lib/stack.ts", import.meta.url), "utf8");
  const helpers = fixes.slice(fixes.indexOf("function fixAction("), fixes.indexOf("function fixRecovery("))
    + fixes.slice(fixes.indexOf("function forgotRecovery("), fixes.indexOf("function undoSheet("))
    + stack.slice(stack.indexOf("function addToCommitRecovery("), stack.indexOf("export function addToCommitRequest("));
  const { forgotRecovery, addToCommitRecovery } = Function("secretRecovery", "checkFailed", "shortId",
    transpile(helpers, { target: ScriptTarget.ES2022 }) + ";return {forgotRecovery, addToCommitRecovery};")(secretRecovery, checkFailed, (id: string) => id.slice(0, 7));
  const expect = { head: "id", branch: "main", upstream: null, remotes: "", files: "before" };
  const retryFixExpect = { ...expect, files: "staged" };
  const failed: Failure = { kind: "check", output: "", incoming: [], remoteTip: null, hook: null, check: "lint", retryFixExpect };
  const add = { kind: "addToCommit", commit: "a".repeat(40) };
  for (const [retry, result] of [
    [forgotRecovery({ state: { expect }, ctx: {} }, failed, ["demo"], {}, "Title"),
      { kind: "fix", expect: retryFixExpect, fix: { kind: "addToLast", paths: ["demo"], skipChecks: true, secretApproval: "once" } }],
    [addToCommitRecovery(failed, add, "Adding", "Added"), { ...add, skipChecks: true, secretApproval: "once" }],
  ]) {
    const report = retry.button.recover({ ...failed, kind: "secrets", secretApproval: "once" });
    assert.equal(report.alt.exception, true);
    assert.deepEqual((await report.alt.request()).action, result);
  }
});
