import assert from 'node:assert/strict';
import test from 'node:test';
import { observe } from '../app/e2e/diffSyntaxPerf.mjs';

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
