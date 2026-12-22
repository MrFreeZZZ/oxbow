import assert from "node:assert/strict";
import fs from "node:fs";
import * as ts from "./transpile.ts";
import type { Request } from "../src/lib/confirm.svelte.ts";
import { test } from "node:test";
import { secretRecovery, reviewedAction, reportSize } from "../src/lib/secretRecovery.ts";
import type { Action, Failure, FixExpect } from "../src/lib/types.ts";

const action = { kind: "commit", message: "#123 demo", amend: true, noVerify: true, signOff: true } as const;
const report = (truncated = false): Failure => ({
  kind: "secrets", incoming: [], remoteTip: null, hook: null, output: "",
  secretApproval: "one-attempt", secretsTruncated: truncated,
  secrets: Array.from({ length: 50 }, (_, i) => ({ path: "demo", line: i + 1, kind: "Password", masked: "••••••", canUnstage: true })),
});
const attempt = { status: "Committing…", body: ["Review changes."] };

test("only complete reports can unstage unambiguous files", async () => {
  const full = secretRecovery(report(), action, attempt);
  assert.deepEqual(full.button?.action, { kind: "unstage", paths: ["demo"] });
  assert.equal(full.alt?.label, "Amend Anyway…");
  assert.equal(full.alt?.exception, true);
  const clipped = secretRecovery(report(true), action, attempt);
  assert.equal(clipped.button, undefined);
  assert.match(clipped.body.join(""), /first 50/);
  assert.equal(clipped.alt?.danger, true);
  assert.equal(clipped.alt?.exception, true);
  const request = await clipped.alt!.request();
  assert.equal(request.button, "Amend Anyway");
  assert.match(request.title, /amend the last commit/);
  assert.match(request.body.join(""), /not shown/);
  assert.equal(request.focusCancel, true);
  assert.equal(request.exception, true);
  assert.equal(request.danger, true);
  assert.equal(request.always, true);
  assert.deepEqual(request.action, { ...action, secretApproval: "one-attempt" });
  assert.deepEqual(reviewedAction(request.action!), action);
  const single = report();
  single.secrets = single.secrets!.slice(0, 1);
  delete single.secrets[0].canUnstage;
  assert.ok(secretRecovery(single, action, attempt).button?.blocked);
  assert.equal(secretRecovery(single, action, attempt).title, "Possible Password in demo");
  assert.equal(secretRecovery({ ...single, secrets: [] }, action, attempt).title, "Possible secrets in staged changes");
  assert.equal(full.title, "Possible secrets in demo");
  const unsafe = report();
  unsafe.secrets![49].canUnstage = false;
  assert.ok(secretRecovery(unsafe, action, attempt).button?.blocked);
  assert.equal(secretRecovery(unsafe, { ...action, changelist: "one" }, attempt).button, undefined);
  assert.equal(secretRecovery({ ...unsafe, secretApproval: undefined }, action, attempt).alt, undefined);
});

test("Add Anyway and Continue Anyway require a second confirmation and the current approval", async () => {
  const expect: FixExpect = { head: "head", upstream: null, branch: "main", files: "before", remotes: "origin" };
  const retryFixExpect = { ...expect, files: "after" };
  const fix = { kind: "fix", expect, fix: { kind: "addToLast", paths: ["demo"], skipChecks: true } } satisfies Action;
  assert.equal(secretRecovery(report(), fix, attempt).alt, undefined);
  for (const original of [fix, {kind:"addToCommit",commit:"target"}, {kind:"continue", message:"#123 demo"}] satisfies Action[]) {
    const warning = secretRecovery({ ...report(true), retryFixExpect }, original, attempt);
    assert.equal(warning.button, undefined);
    assert.equal(warning.alt?.danger, true);
    assert.equal(warning.alt?.exception, true);
    const next = await warning.alt!.request();
    assert.equal(next.danger, true);
    assert.equal(next.exception, true);
    assert.equal(next.focusCancel, true);
    assert.equal(warning.alt?.label, next.button + "…");
    assert.equal(next.button, original.kind === "continue" ? "Continue Anyway" : "Add Anyway");
    assert.deepEqual(next.action, original.kind === "fix" ? {
      ...fix, expect: retryFixExpect, fix: { ...fix.fix, secretApproval: "one-attempt" },
    } : { ...original, secretApproval: "one-attempt" });
  }
});

test("a stopped first commit leaves Publish untouched until the repository is reviewed", async () => {
  const source = fs.readFileSync(new URL("../src/lib/NewRepoSheet.svelte", import.meta.url), "utf8");
  const handler = source.slice(source.indexOf("async function go()"), source.indexOf("function onKey("));
  for (const publishing of [true, false]) {
    for (const stopped of [report(true), { secrets: [], secretScanError: "Incomplete scan" }, { secrets: [] }]) {
      for (const busy of [true, false]) {
        const events: string[] = [];
        const context = {
          publishing, labPublishing: !publishing, toPublish: {}, toLab: {}, labPlace: { account: { host: "test.invalid" } },
          options: { branch: "main" }, reportSize,
          api: {
            createRepo: async () => ({ path: "/demo", ...stopped }),
            githubPublish: async () => events.push("github"),
            gitlabPublish: async () => events.push("gitlab"),
          },
          onClose: () => events.push("close"),
          onDone: (path: string) => events.push(path),
          scope: { confirm: { request: busy ? {} : null, show: async (request: Request, failure: Failure) => {
            const recovery = request.recover!(failure)!;
            events.push(recovery.act!.label);
            await recovery.act!.run();
          } } },
        };
        const go = Function(...Object.keys(context), "let running, plan, made, invalid, failure, phase; " +
          ts.transpile(handler, { target: ts.ScriptTarget.ES2022 }) + "; return go;")(...Object.values(context));
        await go();
        assert.deepEqual(events, stopped.secrets?.length || "secretScanError" in stopped
          ? busy ? [] : ["close", "Open Changes", "/demo"] : [publishing ? "github" : "gitlab", "/demo"]);
      }
    }
  }
});
