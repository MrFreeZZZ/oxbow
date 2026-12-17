import assert from 'node:assert/strict';
import test from 'node:test';
import { observe, validateSample } from '../app/e2e/diffSyntaxPerf.mjs';

const expected = { theme: 'dark', left: [[2, 5, 16]], right: [[1, 4, 33]] };

test('only both complete sides in the requested theme finish the measurement', () => {
  const result = {};
  observe(result, expected, { ...expected, left: [], right: [] }, 10);
  observe(result, expected, { ...expected, left: [[2, 3, 16]], right: [] }, 11);
  observe(result, expected, { ...expected, right: [] }, 12);
  assert.equal(result.both, undefined);
  for (const change of [{ theme: 'light' }, { left: [[2, 3, 16]] }, { right: [[1, 4, 32]] }, { right: [[2, 5, 33]] }]) {
    assert.equal(observe(result, expected, { ...expected, ...change }, 15), false);
  }
  assert.equal(observe(result, expected, expected, 17), true);
  assert.deepEqual(result, { text: 10, first: 11, both: 15, exact: 17 });
});

test('hidden and timed out samples are explicit failures even with correct colors', () => {
  for (const error of ['hidden', 'timeout']) {
    const result = {};
    assert.equal(observe(result, expected, expected, 50, error), false);
    assert.deepEqual(result, { error });
  }
});

const theme = 'vscode-2026/dark';

function sample(scenario) {
  const miss = scenario === 'cold' || scenario === 'evicted';
  const counts = { reads: Number(miss), jobs: Number(miss) };
  return {
    scenario, correct: true, exact: 12, missingFrames: 0, incorrectFrames: 0, createdWorkers: Number(miss),
    left: { ...counts }, right: { ...counts },
    jobs: miss ? ['left', 'right'].map(side => ({ side, theme, maxLine: 30, engine: 'rust', workerMs: 3, incomplete: false })) : [],
  };
}

test('both target blocks must be complete and use the expected engine', () => {
  const valid = sample('cold');
  validateSample(valid, { theme, expectEngine: 'rust' });
  assert.equal(valid.error, undefined);
  for (const change of [{ engine: 'javascript' }, { engine: undefined }, { maxLine: 29 }, { incomplete: true }]) {
    const row = sample('cold');
    Object.assign(row.jobs[1], change);
    validateSample(row, { theme, expectEngine: 'rust' });
    assert.ok(row.error, JSON.stringify(change));
  }
});

test('one frame without exact colors or a fresh worker invalidates a cached return', () => {
  for (const change of [{ missingFrames: 1 }, { incorrectFrames: 1 }, { createdWorkers: 1 }]) {
    const row = { ...sample('reopen'), ...change };
    validateSample(row, { theme });
    assert.ok(row.error, JSON.stringify(change));
  }
});

test('only a switch that filled the cache and reloaded both blobs counts as eviction', () => {
  const hit = sample('switch-small');
  validateSample(hit, { theme });
  assert.equal(hit.error, undefined);
  for (const pressureFiles of [1, 23, 24, 25]) {
    const row = { ...sample('evicted'), scenario: 'switch', pressureFiles };
    validateSample(row, { theme });
    if (pressureFiles < 24) assert.ok(row.error);
    else {
      assert.equal(row.error, undefined);
      assert.equal(row.scenario, 'switch-evicted');
    }
  }
  const partial = { ...sample('evicted'), scenario: 'switch', pressureFiles: 25 };
  partial.left.reads = 0;
  validateSample(partial, { theme });
  assert.ok(partial.error);
});
