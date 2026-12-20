import assert from "node:assert/strict";
import { test } from "node:test";
import { nextDelayMs, sharedSummary, PollBudget } from "../src/lib/ci/poll.ts";
import { githubRun } from "./fixtures/ci.ts";

const target = githubRun.key.target;
test("nextDelayMs observes visibility, tab, activity and screen in order", () => {
  const active = { hidden: false, active: true, busy: true, ci: true };
  assert.equal(nextDelayMs({ ...active, hidden: true, active: false }), 300000);
  assert.equal(nextDelayMs({ ...active, active: false }), 120000);
  assert.equal(nextDelayMs({ ...active, busy: false }), 60000);
  assert.equal(nextDelayMs({ ...active, ci: false }), 15000);
  assert.equal(nextDelayMs(active), 5000);
});

test("two tabs on the same project share a summary but other accounts do not", async () => {
  let calls = 0;
  const read = async () => ({ running: ++calls, queued: false, fresh: true, complete: true, rateLimit: null });
  const a = sharedSummary(target, read);
  const b = sharedSummary({ ...target, session: "tab2" }, read);
  const c = sharedSummary({ ...target, account: "new" }, read);
  assert.deepEqual((await Promise.all([a, b, c])).map(item => item.running), [1, 1, 2]);
  assert.equal((await sharedSummary(target, read)).running, 3);
});

test("retryAfter90 is shared across projects of one account and survives Refresh", () => {
  const budget = new PollBudget();
  budget.update(target, { remaining: null, retryAfter: 90, resetAt: null }, 1000);
  assert.ok(budget.wait({ ...target, projectId: "other" }, 90999) > 0);
  assert.equal(budget.wait({ ...target, account: "other" }, 1000), 0);
  assert.equal(budget.wait(target, 91000), 0);
  budget.update(target, { remaining: 0, resetAt: 250, retryAfter: null }, 91000);
  assert.equal(budget.wait(target, 93000), 157000);
});
