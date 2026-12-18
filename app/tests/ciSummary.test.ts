import assert from "node:assert/strict";
import { test } from "node:test";
import { badge, latestFailures } from "../src/lib/ci/summary.ts";
import { githubRun as run, gitlabRun } from "./fixtures/ci.ts";

test("badge ignores filters, queued jobs and unknown running count", () => {
  const summary = { running: 2, fresh: true, queued: true, complete: true, rateLimit: null };
  assert.deepEqual(badge(summary, 1), { running: 2, failures: 1 });
  assert.equal(badge({ ...summary, running: null, complete: false }, 4).running, null);
  assert.equal(badge({ ...summary, running: 0 }, 4).running, 0);
});

test("newer success clears only the failure on its ref and workflow", () => {
  const other = { ...run, workflow: { ...run.workflow!, id: "11" } };
  const tag = { ...run, refType: "tag" as const };
  assert.deepEqual(latestFailures([{ ...run, status: "passed" }, run, other, tag]), [other, tag]);
  assert.deepEqual(latestFailures([{ ...gitlabRun, status: "running" }, gitlabRun]), []);
});
