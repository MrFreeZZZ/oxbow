import { strict as assert } from "node:assert";
import test from "node:test";
import { failedJobs, githubRun, gitlabRun } from "./fixtures/ci.ts";
import { ciDuration, statusPresentation } from "../src/lib/ci/status.ts";

test("durationWithoutStart", () => {
  assert.equal(ciDuration({ startedAt: null, finishedAt: null, status: "queued" }), "—");
  assert.equal(ciDuration({ startedAt: null, finishedAt: null, duration: 0, status: "queued" }), "—");
  assert.equal(ciDuration({ startedAt: 23, finishedAt: 23, duration: 0, status: "passed" }), "0s");
  assert.equal(ciDuration({ startedAt: NaN, finishedAt: 12, status: "failed" }), "—");
  assert.equal(ciDuration({ startedAt: 23, finishedAt: null, status: "passed" }), "—");
  assert.equal(ciDuration({ startedAt: 23, finishedAt: 20, status: "passed" }), "—");
  assert.equal(ciDuration({ startedAt: 23, finishedAt: null, status: "running" }, 107), "1m 24s");
});

test("manual, queued and approval have distinct accessible labels", () => {
  assert.equal(statusPresentation("queued").ariaLabel, "Queued");
  assert.equal(statusPresentation("manual").ariaLabel, "Manual");
  assert.equal(statusPresentation("waiting").ariaLabel, "Waiting for approval");
  assert.equal(statusPresentation("warning").ariaLabel, "Passed with warnings");
  assert.equal(statusPresentation("unknown", "future_state").label, "future_state");
});

test("failed runs retain provider identities, elapsed time and review links", () => {
  for (const [run, number, name, review] of [
    [githubRun, "637", "Integration tests", "42"],
    [gitlabRun, "2845", "integration-tests", "84"],
  ] as const) {
    assert.equal(run.number, number);
    assert.deepEqual(run.reviews, [review]);
    assert.equal(run.sha.length, 40);
    assert.equal(ciDuration(run), "2m 16s");
    const job = failedJobs(run).find(j => j.status === "failed")!;
    assert.equal(job.name, name);
    assert.deepEqual(job.key.run, run.key);
    assert.equal(ciDuration(job), "1m 03s");
    assert.equal(job.key.attempt, run.attempt);
  }
  assert.equal(githubRun.key.id, "9007199254740993");
  assert.equal(gitlabRun.attempt, null);
});
