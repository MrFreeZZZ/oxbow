import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { commitRecovery } from "../src/lib/changes.ts";
import { approved, reviewedAction, secretRecovery } from "../src/lib/secretRecovery.ts";
import { addLine, cutLine } from "../src/lib/liveLines.ts";
import type { Request, confirm } from "../src/lib/confirm.svelte.ts";
import type { Action, Failure, Plan } from "../src/lib/types.ts";
import type { RepoScope } from "../src/lib/repoScope.ts";
import type { ConsoleReference } from "../src/lib/console.ts";

const source = fs.readFileSync(new URL("../src/lib/confirm.svelte.ts", import.meta.url), "utf8")
  .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
const compiled = compileModule(ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), { filename: "confirm.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");

function fixture(confirmEnabled = false) {
  const plans = new Map<string, ReturnType<typeof Promise.withResolvers<Plan>>>();
  const performed: Action[] = [];
  const checked: Action[] = [];
  const recheck = Promise.withResolvers<string>();
  const execution = Promise.withResolvers<string>();
  const repeated = Promise.withResolvers<string>();
  const final = Promise.withResolvers<string>();
  const withoutUndo: boolean[] = [];
  const openedSettings: string[] = [];
  const openedConsole: ConsoleReference[] = [];
  const dismissed: string[] = [];
  const globals = {
    approved, reviewedAction,
    errorLine: (message: string) => message,
    $: runtime,
    getCurrentWindow: () => ({ listen: async () => () => {} }),
    prefs: { get: (key: string) => key === "oxbow.confirm.enabled" && confirmEnabled },
    addLine,
    cutLine,
    windowOplog: { newest: async () => null },
    windowApi: {
      dismissSecretApproval: async (id: string) => { dismissed.push(id); },
      planAction: (action: Extract<Action, { kind: "renameBranch" }>) => {
        const plan = Promise.withResolvers<Plan>();
        plans.set(action.to, plan);
        return plan.promise;
      },
      recheckSecrets: (action: Action) => {
        checked.push(action);
        return recheck.promise;
      },
      performAction: (action: Action, bypass: boolean) => {
        withoutUndo.push(bypass);
        performed.push(action);
        return [execution, repeated, final][performed.length - 1].promise;
      },
      openSettings: async (section: string) => { openedSettings.push(section); },
      openConsole: async (target: ConsoleReference) => { openedConsole.push(target); },
    },
  };
  const sheet: typeof confirm = Function(...Object.keys(globals), `${compiled}; return confirm;`)(...Object.values(globals));
  const reply = async (name: string) => {
    const display = `git branch -m old ${name}`;
    plans.get(name)!.resolve({ commands: [{ display, args: [], comment: null, input: null, before: null, todo: null }], notKept: [] });
    await Promise.resolve();
  };
  return { sheet, plans, performed, checked, recheck, execution, repeated, final, withoutUndo, reply, openedSettings, openedConsole, dismissed };
}

const rename = (to: string): Request => ({
  title: "Rename old?", body: [], button: "Rename", icon: "edit", always: true,
  action: { kind: "renameBranch", from: "old", to, upstream: null },
});

test("only the latest rename plan enables confirmation, including during the typing pause", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sheet, performed, execution, reply } = fixture();
  const done = sheet.run(rename("initial"));
  assert.equal(sheet.phase, "ask");
  assert.equal(sheet.canGo, false);
  sheet.go();
  assert.equal(performed.length, 0);
  await reply("initial");
  assert.equal(sheet.phase, "ask");
  assert.equal(sheet.canGo, true);

  sheet.edit(rename("first"));
  assert.equal(sheet.phase, "ask");
  sheet.go();
  assert.equal(sheet.canGo, false);
  assert.equal(performed.length, 0);
  t.mock.timers.tick(150);
  sheet.edit(rename("second"));
  await reply("first");
  assert.equal(sheet.commands[0].display, "git branch -m old initial");
  assert.equal(sheet.canGo, false);

  t.mock.timers.tick(150);
  sheet.edit(rename("latest"));
  t.mock.timers.tick(150);
  sheet.go();
  assert.equal(performed.length, 0);
  await reply("latest");
  assert.equal(sheet.commands[0].display, "git branch -m old latest");
  assert.equal(sheet.canGo, true);
  sheet.go();
  await reply("second");
  assert.equal(sheet.phase, "running");
  assert.equal(sheet.commands[0].display, "git branch -m old latest");
  assert.deepEqual(performed, [rename("latest").action]);

  execution.resolve("");
  assert.equal(await done, true);
});

test("a changed local plan supersedes pending edits and choices, and a cancelled Git plan cannot touch a new sheet", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sheet, plans, performed, reply } = fixture();
  const done = sheet.run(rename("initial"));
  await reply("initial");

  const choice = Promise.withResolvers<Request>();
  const changing = sheet.change(choice.promise);
  sheet.go();
  assert.equal(sheet.canGo, false);
  assert.equal(performed.length, 0);
  sheet.edit(rename("discarded"));
  const local: Request = {
    title: "Save?", body: [], icon: "edit", button: "Save", always: true,
    local: { commands: ["save"], run: async () => "Saved." },
  };
  await sheet.change(local);
  choice.resolve(rename("old-choice"));
  await changing;
  t.mock.timers.tick(150);
  assert.equal(plans.has("discarded") || plans.has("old-choice"), false);
  assert.equal(sheet.canGo, true);
  assert.equal(sheet.commands[0].display, "save");

  sheet.edit(rename("cancelled"));
  t.mock.timers.tick(150);
  sheet.cancel();
  assert.equal(await done, false);
  const next = sheet.run(local);
  plans.get("cancelled")!.reject(new Error("late failure"));
  await Promise.resolve();
  assert.equal(sheet.phase, "ask");
  assert.equal(sheet.canGo, true);
  assert.equal(sheet.commands[0].display, "save");
  sheet.go();
  assert.equal(await next, true);
});

test("a failure of the current Git plan uses the existing error sheet", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sheet, plans, performed, reply } = fixture();
  const done = sheet.run(rename("initial"));
  await reply("initial");
  sheet.edit(rename("failed"));
  t.mock.timers.tick(150);
  plans.get("failed")!.reject(new Error("plan failed"));
  await Promise.resolve();
  assert.equal(sheet.phase, "failed");
  assert.equal(sheet.planning, false);
  assert.equal(sheet.canGo, false);
  assert.deepEqual(sheet.commands, []);
  assert.match(sheet.lines[0].text, /plan failed/);
  sheet.go();
  assert.equal(performed.length, 0);
  sheet.cancel();
  assert.equal(await done, false);
});

test("a commit without an identity offers the repository identity settings", async () => {
  const { sheet, execution, performed, openedSettings } = fixture();
  const action: Action = { kind: "commit", message: "Save work", amend: false };
  const done = sheet.run({ title: "Commit?", body: [], button: "Commit", icon: "commit", action });
  await Promise.resolve();
  const failure: Failure = { kind: "commitIdentity", output: "Author identity unknown", incoming: [], remoteTip: null, hook: null };
  execution.reject(failure);
  await Promise.resolve();
  assert.equal(sheet.phase, "failed");
  assert.equal(sheet.recovery?.title, "Set your Git identity");
  assert.deepEqual(sheet.lines, []);
  await sheet.act();
  assert.deepEqual(openedSettings, ["repository-identity"]);
  assert.deepEqual(performed, [action]);
  assert.equal(await done, false);
});

test("a pull with multiple rebase targets keeps Git output and opens the exact Console entry", async () => {
  const remote = fs.readFileSync(new URL("../src/lib/remote.ts", import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  const pullRequest: typeof import("../src/lib/remote.ts").pullRequest = Function(
    ts.transpile(remote, { target: ts.ScriptTarget.ES2022 }) + "; return pullRequest;",
  )();
  const request = pullRequest({} as RepoScope, {
    branch: "main", color: 0, remote: "origin", remotes: ["origin"], unpushed: [],
    tracking: { remote: "origin", branch: "main", ahead: 1, behind: 1, gone: false, rewritten: null, replay: null },
  });
  const { sheet, execution, openedConsole } = fixture();
  const done = sheet.run(request);
  await Promise.resolve();
  const console = { log: "journal", id: 8, time: 12 };
  const failure: Failure = { kind: "pullMultipleBranches", output: "fatal: Cannot rebase onto multiple branches.", incoming: [], remoteTip: null, hook: null, console };
  execution.reject(failure);
  await Promise.resolve();
  assert.equal(sheet.phase, "failed");
  assert.equal(sheet.recovery?.title, "Pull couldn’t rebase");
  assert.match(sheet.recovery?.body.join("") ?? "", /FETCH_HEAD/);
  assert.equal(sheet.recovery?.button, undefined);
  assert.equal(sheet.lines[0].text, failure.output);
  await sheet.openConsole();
  assert.deepEqual(openedConsole, [console]);
  assert.equal(sheet.phase, "failed");
  sheet.cancel();
  assert.equal(await done, false);
});

test("closing the second confirmation revokes the exact approval without running it", async () => {
  const { sheet, dismissed, performed, plans } = fixture();
  const action: Action = { kind: "commit", message: "Save work", amend: false };
  const request: Request = {
    title: "Commit?", body: [], button: "Commit", icon: "commit", action,
    recover: failure => secretRecovery(failure, action, { body: [] }),
  };
  const failure: Failure = { kind: "secrets", secretApproval: "first", output: "", incoming: [], remoteTip: null, hook: null };
  const result = sheet.show(request, failure);
  await Promise.resolve();
  const next = sheet.alternative();
  await Promise.resolve();
  assert.equal(sheet.planning, true);
  assert.equal(sheet.phase, "ask");
  assert.equal(sheet.request?.focusCancel, true);
  plans.values().next().value!.resolve({ commands: [], notKept: [] });
  await next;
  assert.equal(sheet.request?.focusCancel, true);
  sheet.cancel();
  assert.equal(await result, false);
  assert.deepEqual(dismissed, ["first"]);
  assert.deepEqual(performed, []);
});

test("canceling a NoUndo-first retry revokes its comparison handle", async () => {
  const { sheet, dismissed, execution } = fixture();
  const action: Action = { kind: "commit", message: "Save work", amend: false };
  const result = sheet.run({ title: "Commit?", body: [], button: "Commit", icon: "commit", action });
  await Promise.resolve();
  execution.reject({ kind: "noUndo", output: "No snapshot", secretApproval: "compare" });
  await Promise.resolve();
  assert.deepEqual(sheet.recovery?.button?.action, { ...action, secretApproval: "compare" });
  sheet.cancel();
  assert.equal(await result, false);
  assert.deepEqual(dismissed, ["compare"]);
});

test("Check Again drops expired approval and opens a fresh report without executing the action", async () => {
  const { sheet, checked, recheck, performed, plans } = fixture();
  const action: Action = { kind: "commit", message: "Save work", amend: false };
  const failed: Failure = { kind: "secretExpired", output: "Expired", incoming: [], remoteTip: null, hook: null };
  const done = sheet.show({
    title: "Commit?", body: [], button: "Commit Anyway", icon: "commit", action: { ...action, secretApproval: "expired" },
    recover: failure => secretRecovery(failure, action, { body: [] }),
  }, failed);
  assert.equal(sheet.recovery?.title, "Confirmation expired");
  assert.equal(sheet.recovery?.button?.label, "Check Again");
  assert.equal(plans.size, 0);
  const retry = sheet.recover();
  assert.deepEqual(checked, [action]);
  recheck.reject({ ...failed, kind: "secrets", secretApproval: "fresh", output: "" });
  await retry;
  const next = await sheet.recovery?.alt?.request();
  assert.deepEqual(next?.action, { ...action, secretApproval: "fresh" });
  assert.deepEqual(performed, []);
  sheet.cancel();
  assert.equal(await done, false);
});

test("incomplete squash checks its continuation, a clean result never commits", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sheet, checked, recheck, performed } = fixture();
  const done = sheet.show({
    title: "Squash?", body: [], button: "Squash", icon: "commit",
    action: { kind: "merge", method: "squash", message: "Save work", branch: "topic" },
  }, { kind: "secretScan", output: "Incomplete", incoming: [], remoteTip: null, hook: null });
  assert.equal(sheet.recovery?.title, "Secrets check incomplete");
  const retry = sheet.recover();
  assert.deepEqual(checked, [{ kind: "continue", message: null }]);
  recheck.resolve("");
  await retry;
  assert.equal(await done, false);
  assert.deepEqual(performed, []);
});

test("the commit override shows an ellipsis exactly when it asks before executing", async () => {
  for (const enabled of [false, true]) for (const amend of [false, true]) {
    for (const kind of ["check", "hook", "secrets"] as const) {
      const { sheet, plans, performed } = fixture(enabled);
      const action = { kind: "commit", message: "Save work", amend } as const;
      const failure: Failure = { kind, output: "", incoming: [], remoteTip: null, hook: null,
        secretApproval: kind === "secrets" ? "once" : undefined };
      const verb = amend ? "Amend" : "Commit";
      const ask = enabled || kind === "secrets";
      sheet.show({ title: verb, body: [], button: verb, icon: "commit", action,
        recover: f => commitRecovery(f, action, action.message, "main") }, failure);
      await Promise.resolve();
      assert.equal(sheet.alternativeLabel, verb + (kind === "hook" ? " Without Hook" : " Anyway") + (ask ? "…" : ""));
      const next = sheet.alternative();
      await Promise.resolve();
      if (ask) plans.values().next().value!.resolve({ commands: [], notKept: [] });
      await next;
      assert.equal(sheet.phase, ask ? "ask" : "running");
      assert.equal(sheet.recovering, false);
      if (ask) {
        assert.equal(sheet.request?.button, verb + " Anyway");
        assert.deepEqual(performed, []);
        sheet.cancel();
      } else {
        const flag = kind === "hook" ? { noVerify: true } : { skipChecks: true };
        assert.deepEqual(performed, [{ ...action, ...flag }]);
      }
    }
  }
});

test("Check Again after staging in Fix uses the post-stage expectation on each check", async () => {
  const { sheet, recheck, checked, performed } = fixture();
  const expect = { head: "head", branch: "main", upstream: null, remotes: "", files: "before" };
  const retryFixExpect = { ...expect, files: "after" };
  const action: Action = { kind: "fix", expect, fix: { kind: "addToLast", paths: ["demo"] } };
  const failed: Failure = { kind: "secretScan", output: "Incomplete", incoming: [], remoteTip: null, hook: null };
  const done = sheet.show({
    title: "Add?", body: [], button: "Add", icon: "commit", action,
  }, { ...failed, retryFixExpect });
  const retry = sheet.recover();
  recheck.reject(failed);
  await retry;
  await sheet.recover();
  assert.deepEqual(checked, Array(2).fill({ ...action, expect: retryFixExpect }));
  assert.equal(action.expect.files, "before");
  assert.deepEqual(performed, []);
  sheet.cancel();
  assert.equal(await done, false);
});

test("Continue Without Undo stays with a retry through a second secrets confirmation", async () => {
  const actions: Action[] = [
    { kind: "commit", message: "Save work", amend: false },
    { kind: "addToCommit", commit: "head" },
    { kind: "fix", expect: { head: "head", branch: "main", upstream: null, remotes: "", files: "before" }, fix: { kind: "addToLast", paths: ["demo"] } },
  ];
  for (const action of actions) {
    const { sheet, plans, performed, execution, repeated, final, withoutUndo } = fixture();
    const done = sheet.run({
      title: "Save?", body: [], button: "Save", icon: "commit", action,
      recover: failure => secretRecovery(failure, action, { body: [] }),
    });
    await Promise.resolve();
    execution.reject({ kind: "noUndo", output: "No snapshot", secretApproval: "compare" });
    await Promise.resolve();
    sheet.recover();
    assert.deepEqual(withoutUndo, [false, true]);
    const failed: Failure = { kind: "secrets", secretApproval: "fresh", output: "", incoming: [], remoteTip: null, hook: null,
      retryFixExpect: action.kind === "fix" ? { ...action.expect, files: "after" } : undefined };
    repeated.reject(failed);
    await Promise.resolve();
    const next = sheet.alternative();
    await Promise.resolve();
    plans.values().next().value!.resolve({ commands: [], notKept: [] });
    await next;
    assert.equal(sheet.request?.withoutUndo, true);
    sheet.go();
    assert.deepEqual(withoutUndo, [false, true, true]);
    assert.deepEqual(performed[2], approved(action, failed));
    final.reject({ kind: "changed", output: "Changed" });
    await Promise.resolve();
    sheet.cancel();
    assert.equal(await done, false);
  }
});

test("a stopped squash leaves both approvals behind when Continue opens", async () => {
  const { sheet, plans, execution, repeated, final, withoutUndo, performed } = fixture();
  const next: Action = { kind: "continue", message: null };
  const done = sheet.run({
    title: "Squash?", body: [], button: "Squash", icon: "commit",
    action: { kind: "merge", method: "squash", message: "Original", branch: "topic" },
    recover: () => ({
      title: "Squash stopped before commit", body: [], icon: "key", tone: "warn", note: "",
      alt: { label: "Continue…", request: () => ({
        title: "Commit?", body: [], button: "Commit", icon: "commit", action: next, always: true,
      }) },
    }),
  });
  await Promise.resolve();
  execution.reject({ kind: "noUndo", output: "No snapshot" });
  await Promise.resolve();
  sheet.recover();
  repeated.reject({ kind: "secrets", output: "" });
  await Promise.resolve();
  const open = sheet.alternative();
  await Promise.resolve();
  plans.values().next().value!.resolve({ commands: [], notKept: [] });
  await open;
  assert.equal(sheet.request?.withoutUndo, undefined);
  sheet.go();
  assert.deepEqual(withoutUndo, [false, true, false]);
  assert.deepEqual(performed[2], next);
  final.reject({ kind: "noUndo", output: "New snapshot", secretApproval: "new" });
  await Promise.resolve();
  assert.deepEqual(sheet.recovery?.button?.action, { ...next, secretApproval: "new" });
  sheet.cancel();
  assert.equal(await done, false);
});

test("unstaging and closing a tab release the prompt and retained output", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const close of [false, true]) {
    const { sheet, dismissed, execution, performed, plans } = fixture();
    const action: Action = { kind: "commit", message: "Save", amend: false };
    const done = sheet.show({
      ...rename("review"), action, recover: f => secretRecovery(f, action, { body: [] }),
    }, { kind: "secrets", secretApproval: "release", output: "", incoming: [], remoteTip: null, hook: null,
      secrets: [{ path: "a", canUnstage: true, line: 1, masked: "***", kind: "Password" }] });
    plans.values().next().value!.resolve({ commands: [], notKept: [] });
    if (close) sheet.dispose();
    else {
      sheet.recover();
      assert.deepEqual(performed, [{ kind: "unstage", paths: ["a"] }]);
      sheet.onEvent({ kind: "command", display: "git restore --staged a" });
      execution.resolve("");
    }
    assert.equal(await done, !close);
    assert.deepEqual(dismissed, ["release"]);
    assert.deepEqual(sheet.lines, []);
    assert.deepEqual(sheet.commands, []);
  }
});

test("recovery runs once and a stale result cannot dismiss the next dialog", async () => {
  for (const mode of ["act", "alternative"] as const) {
    const { sheet } = fixture();
    let count = 0;
    const gate = Promise.withResolvers<void>();
    const run = async () => { count++; await gate.promise; return "Old"; };
    const done = sheet.show({ ...rename("first"), recover: () => ({
      title: "Retry", body: [], tone: "warn", icon: "key",
      act: { label: "Reload", run }, alt: { label: "Again", request: async () => { await run(); return rename("old"); } },
    }) }, { kind: "other", output: "", incoming: [], remoteTip: null, hook: null });
    const first = sheet[mode]();
    await sheet[mode]();
    assert.equal(count, 1);
    assert.equal(sheet.recovering, true);
    sheet.cancel();
    assert.equal(await done, false);
    const next = sheet.show({ ...rename("next"), title: "New" }, { kind: "other", output: "", incoming: [], remoteTip: null, hook: null });
    gate.resolve();
    await first;
    assert.equal(sheet.request?.title, "New");
    assert.equal(sheet.toast, null);
    sheet.cancel();
    assert.equal(await next, false);
  }
});

test("Check Again keeps a multiline continuation and handles cancellation and errors", async () => {
  for (const kind of ["cancelled", "other"] as const) {
    const { sheet, checked, recheck, performed } = fixture();
    const action: Action = { kind: "continue", message: "Title\n\n#123 edited" };
    const failure: Failure = { kind: "secretScan", output: "Incomplete", incoming: [], remoteTip: null, hook: null };
    const done = sheet.show({ ...rename("continue"), action }, failure);
    const retry = sheet.recover();
    assert.deepEqual(checked, [action]);
    recheck.reject({ ...failure, kind });
    await retry;
    if (kind === "other") {
      assert.equal(sheet.failure?.kind, "other");
      sheet.cancel();
    }
    assert.equal(await done, false);
    assert.deepEqual(performed, []);
  }
});

test("a request arriving after disposal resolves without opening a sheet", { timeout: 1000 }, async () => {
  const { sheet, plans, performed } = fixture();
  sheet.dispose();
  assert.equal(await sheet.run(rename("late")), false);
  assert.equal(sheet.request, null);
  assert.equal(plans.size, 0);
  assert.deepEqual(performed, []);
});

test("cancelling a multi-step action keeps its total in the toast and releases the steps", async () => {
  const { sheet, execution } = fixture();
  const action: Action = { kind: "commit", message: "Save work", amend: false };
  const done = sheet.run({ title: "Commit?", body: [], button: "Commit", icon: "commit", action });
  await Promise.resolve();
  sheet.onEvent({ kind: "parts", names: ["one", "two", "three"] });
  for (const name of ["one", "two"]) sheet.onEvent({ kind: "part", name, state: "done", error: null, inner: null });
  execution.reject({ kind: "cancelled", output: "", incoming: [], remoteTip: null, hook: null });
  assert.equal(await done, false);
  assert.deepEqual(sheet.parts, []);
  assert.equal(sheet.toast?.text, "Stopped after 2 of 3. Nothing else was run.");
  sheet.dispose();
});

test("timed toast actions pause and expire, and silent local requests leave no second toast", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { sheet } = fixture(false);
  const action = { label: "Undo", run: () => {} };
  const request: Request = {
    title: "Remove?", button: "Remove", icon: "discard", always: true, body: [],
    local: { commands: [], run: async () => "" },
  };
  const done = sheet.run(request);
  assert.equal(sheet.phase, "ask");
  sheet.go();
  assert.ok(await done);
  assert.equal(sheet.toast, null);
  sheet.say("Removed", "done", action, 8000);
  assert.equal(sheet.toast?.id, 1);
  assert.equal(sheet.toastTime, 8000);
  t.mock.timers.tick(1000);
  sheet.hold();
  t.mock.timers.tick(9000);
  assert.equal(sheet.toastTime, 7000);
  sheet.release();
  t.mock.timers.tick(7000);
  assert.equal(sheet.toast, null);
  sheet.say("Existing", "info", action);
  t.mock.timers.tick(10000);
  assert.equal(sheet.toast?.text, "Existing");
  assert.ok(await sheet.run({ ...request, always: false, local: { commands: [], run: async () => "Normal" } }));
  assert.equal(sheet.toast?.text, "Normal");
  assert.equal(sheet.toastTime, 5000);
});

test("manual relink waits for rename output, the failure sheet and the originating tab", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const failed of [false, true]) {
    const { sheet, reply, execution } = fixture();
    const done = sheet.run({ ...rename("new"), done: "Renamed" });
    await reply("new");
    sheet.go();
    sheet.relinkRequired = true;
    sheet.showRelinkWarning(true);
    assert.equal(sheet.toast, null);
    if (failed) execution.reject("push -u failed");
    else execution.resolve("");
    await new Promise(resolve => setImmediate(resolve));
    sheet.showRelinkWarning(true);
    if (failed) {
      assert.equal(sheet.failure?.output, "push -u failed");
      assert.equal(sheet.toast, null);
      sheet.cancel();
    } else {
      assert.equal(sheet.toast?.text, "Renamed");
      sheet.dismiss();
    }
    assert.equal(await done, !failed);
    sheet.showRelinkWarning(false);
    assert.equal(sheet.toast, null);
    sheet.showRelinkWarning(true);
    assert.equal(sheet.toast?.text, "Could not update Favorites. Relink the branch manually.");
    sheet.dismiss();
    sheet.showRelinkWarning(true);
    assert.equal(sheet.toast, null);
    sheet.relinkRequired = true;
    sheet.dispose();
    sheet.showRelinkWarning(true);
    assert.equal(sheet.toast, null);
  }
});

test("Favorites uses one real local sheet and one timed Undo with confirmations disabled", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { entry, Store, snapshot } = await import("./favoritesFixture.ts");
  const { FavoriteActions } = await import("../src/lib/favorites/actions.ts");
  const { sheet } = fixture(false);
  let revision = 1;
  const state = new Store({
    favorites: async () => snapshot(),
    changeFavorite: async ({ change }) => snapshot(++revision, change.kind === "remove" ? [] : [entry]),
  });
  const actions = new FavoriteActions(state, sheet, () => true);
  await state.open();
  state.drafts.edit(entry, "card");
  state.drafts.update(entry.id, { text: "separate" });
  const removed = actions.remove(entry.id);
  assert.equal(sheet.request?.always, true);
  assert.equal(sheet.phase, "ask");
  sheet.go();
  assert.ok(await removed);
  assert.equal(sheet.toast?.id, 1);
  assert.equal(sheet.toastTime, 8000);
  assert.equal(sheet.toast?.action?.label, "Undo");
  assert.equal(sheet.toastUndo, null);
  const undo = sheet.toast!.action!;
  sheet.dismiss();
  undo.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sheet.request, null);
  assert.equal(sheet.toast, null);
  assert.equal(state.entry(entry.id)?.note, "mine");
  assert.equal(state.drafts.get(entry.id)?.text, "separate");
});
