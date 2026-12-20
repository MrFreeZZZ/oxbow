import assert from "node:assert/strict";
import { test } from "node:test";
import { filterRuns, emptyFilters } from "../src/lib/ci/filters.ts";
import { chooseJob, mergePage, revealStage } from "../src/lib/ci/selection.ts";
import { githubRun, gitlabRun, failedJobs } from "./fixtures/ci.ts";

test("filter by actor, SHA, number and status with mutually exclusive quick filters", () => {
  for (const query of ["alex", "C4A71DE", "#637", "CI", "failed"]) {
    assert.deepEqual(filterRuns([githubRun], { ...emptyFilters(), query }), [githubRun]);
  }
  const running = { ...githubRun, status: "running" as const };
  assert.deepEqual(filterRuns([running, githubRun], { ...emptyFilters(), status: "latest" }), []);
  assert.deepEqual(filterRuns([running, githubRun], { ...emptyFilters(), status: "running" }), [running]);
});

test("same label, different job IDs, explicit pick survives refresh", () => {
  for (const row of [githubRun, gitlabRun]) {
    const jobs = failedJobs(row);
    const failed = chooseJob(jobs, null)!;
    assert.equal(failed.name, row === githubRun ? "Integration tests" : "integration-tests");
    const sameName = { ...jobs[0], name: failed.name };
    assert.equal(chooseJob([failed, sameName], sameName.key)?.key.id, sameName.key.id);
    assert.deepEqual(revealStage(["Build", "Test"], failed), row === gitlabRun ? ["Build"] : ["Build", "Test"]);
  }
});

test("identical refresh keeps rows, pagination deduplicates on ID", () => {
  const rows = [githubRun];
  assert.equal(mergePage(rows, [structuredClone(githubRun)], false), rows);
  const next = { ...githubRun, key: { ...githubRun.key, id: "other" } };
  assert.deepEqual(mergePage(rows, [githubRun, next], true), [githubRun, next]);
  assert.deepEqual(mergePage(rows, [next], false), [next]);
});

test("same-second runs from different pages use the full provider ID for latest failures", () => {
  const older = { ...githubRun, key: { ...githubRun.key, id: "9007199254740992" } };
  const passed = { ...githubRun, status: "passed" as const };
  const rows = mergePage([older], [passed], true);
  assert.deepEqual(rows, [passed, older]);
  assert.deepEqual(filterRuns(rows, { ...emptyFilters(), status: "latest" }), []);
});
