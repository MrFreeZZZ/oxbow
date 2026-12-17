import test from 'node:test';
import assert from 'node:assert/strict';
import { commitTarget, checkTime, currentTab, lineCounts, paired, ready, replay, verifyCommit } from '../app/e2e/commitPerf.mjs';
import { buildRevision, compare, commitPairsStart, jobs, phases, schedule, selectSeries, stats } from './commit-perf.mjs';

test('paired warm runs allow no commits and reject incomplete pairs', () => {
  const split = codes => commitPairsStart([...codes].map(code => ({ code })));
  assert.equal(split('SU'), 2);
  assert.equal(split('SUSCSC'), 2);
  for (const invalid of ['C', 'UC', 'SCS']) assert.throws(() => split(invalid), /paired/);
});

const request = { code: 'H', path: 'a.txt', tab: 'one', expected: '46,7:46,7' };
const after = {
  active: true, tab: 'one', path: 'a.txt', reverse: true, next: true, picked: false,
  diff: '46,7:46,7', source: true,
};

test('a stale but enabled Stage Hunk is not the next hunk', () => {
  assert.equal(ready(request, { ...after, diff: '4,6:4,8 44,7:46,7' }), false);
  assert.equal(ready(request, after), true);
});

test('hidden and different tabs or paths cannot finish the current click', () => {
  for (const change of [{ active: false }, { tab: 'two' }, { path: 'b.txt' }]) {
    assert.equal(ready(request, { ...after, ...change }), false);
  }
});

test('an unchanged source button cannot finish Stage even when both sides exist', () => {
  for (const code of ['S', 'U', 'A', 'a', 'h', 'l']) {
    assert.equal(ready({ ...request, code }, after), false);
    assert.equal(ready({ ...request, code }, { ...after, source: false }), true);
  }
});

test('a pre-existing subject cannot finish Commit', () => {
  const commit = { ...request, code: 'C', subject: 'unique' };
  const state = { ...after, subject: 'unique', existed: true };
  assert.equal(ready(commit, state), false);
  assert.equal(ready(commit, { ...state, existed: false }), true);
});

test('late success remains a timeout', () => {
  assert.throws(() => checkTime(8001, 'H'), /timeout/i);
  checkTime(7999, 'H');
});

test('Commit requires new HEAD, correct parent, tree and unique subject', () => {
  const actual = { sha: 'b'.repeat(40), parent: 'a'.repeat(40), tree: 't', subject: 'C' };
  const expected = { previous: actual.parent, tree: 't', subject: 'C' };
  verifyCommit(expected, actual);
  for (const bad of [{ sha: actual.parent }, { parent: 'old' }, { tree: 'wrong' }, { subject: 'stale' }]) {
    assert.throws(() => verifyCommit(expected, { ...actual, ...bad }));
  }
});

test('all 210 replay actions in session order, with two extra warmups', () => {
  const order = replay.map(({ name, codes }) => [name, codes]);
  assert.deepEqual(order, [
    ['small', 'USUSUSUSUSUSUHhLlAaHhHhHhHhLlLlLlLlAaAaAaSCSCSC'],
    ['large', 'SUSUSUSUSUSUHhHhHhHhAaAaSCSCSC'],
    ['busy', 'USUSUSUSUSUHhHhHhHhLl'], ['busy-new', 'SUSUSUSUSUSU'],
    ['busy-back', 'SUSUSUSU'], ['busy-commit', 'HCSCSC'], ['bulk', 'AaAaAaAaAC'],
    ['control-before', 'SUSUSUSU'], ['control-new', 'SUSUSUSUSUSU'],
    ['control-back', 'SUSUSUSU'], ['control-small', 'SUSUSUHhHhSC'],
    ['bulk-10k', 'SUSUSU'], ['bulk-10k-new', 'SUSUSU'], ['bulk-heavy-commit', 'SC'],
    ['bulk-heavy-more', 'HhHhHhLCSC'], ['bulk-heavy-back', 'HhHhHhSCLCSC'],
  ]);
  assert.equal(order.map(([, codes]) => codes).join('').length, 210);
  assert.deepEqual(replay.filter(s => s.warmup).map(s => s.name), ['small', 'busy']);
});

test('balanced paired blocks separate cold, warm and burst samples', () => {
  const runs = schedule(['A', 'B'], 4);
  assert.equal(runs.map(r => r.version).join(''), 'ABBAABBA');
  for (const series of paired) {
    for (const mode of ['warm', 'burst']) {
      const codes = series[mode];
      for (const code of new Set(codes)) assert.ok(codes.split(code).length - 1 >= 5);
    }
    assert.equal(series.cold, 'S');
  }
});

test('percentiles use nearest rank, retaining slow successes and rare values', () => {
  assert.deepEqual(stats([900, 2, 1, 3]), { n: 4, p50: 2.5, values: [900, 2, 1, 3] });
  assert.deepEqual(stats(Array.from({ length: 20 }, (_, i) => 20 - i)), { n: 20, p50: 10.5, p95: 19 });
});

test('parallel Undo work is counted once, retaining the non-process gap', () => {
  const action = { time: 100, millis: 60, commands: [
    { time: 100, millis: 20, role: 'snapshot for Undo', display: 'git add -u' },
    { time: 110, millis: 15, role: 'snapshot for Undo', display: 'git write-tree' },
    { time: 130, millis: 10, display: 'git add' },
    { time: 145, millis: 5, role: 'snapshot for Undo', display: 'git update-ref' },
  ] };
  const result = phases(action);
  assert.equal(result.undo_ms, 30);
  assert.equal(result.undo_processes, 3);
  assert.equal(result.non_git_ms, 20);
});

test('AB summaries report missing measurements, signed improvement and p95 only for n >= 20', () => {
  const name = 'busy/warm/U';
  const base = { [name]: { ui_ms: stats(Array(20).fill(200)), counts_ms: stats([700]) } };
  const after = { [name]: { ui_ms: stats(Array(20).fill(150)) } };
  const results = compare(base, after);
  assert.equal(results[0].scenario, name);
  assert.equal(results[0].improvement_pct, 25);
  assert.equal(results[0].p95_after, 150);
  assert.equal(results[1].n_after, 0);
  assert.equal(results[1].p95_before, undefined);
  assert.equal(results[1].improvement_pct, undefined);
});

test('burst changes targets, partial control and reverse edits have distinct coordinates', () => {
  const s = paired.find(s => s.name === 'bulk-10k-new');
  const batch = jobs(s, s.burst, 'burst');
  assert.equal(new Set(batch.slice(0, 10).map(r => r.path)).size, 5);
  assert.ok(batch.every(r => !r.pause));
  assert.equal(batch[10].before, '4,8:4,6 46,7:44,7');
  assert.equal(batch[10].expected, '44,7:44,7');
  const control = replay.find(s => s.name === 'control-small');
  assert.equal(jobs(control, 'H', 'replay')[0].expected, '46,7:46,7 60,4:60,3');
});

test('reverse line unstage uses the deletion from the staged diff', () => {
  const heavy = paired.find(s => s.name === 'bulk-10k');
  assert.equal(jobs(heavy, 'l', 'warm')[0].before, '4,7:4,6');
});

test('full and path-limited status commands cannot be conflated', () => {
  const result = phases({ millis: 22, commands: [
    { time: 1, millis: 12, display: 'git status --porcelain=v2 -z --untracked-files=all -- a.txt' },
    { time: 13, millis: 9, display: 'git --no-optional-locks status --porcelain=v2 -z --untracked-files=all' },
  ] });
  assert.equal(result.pre_status, 1);
  assert.equal(result.pre_status_ms, 9);
  assert.equal(result.pre_path_status, 1);
  assert.equal(result.pre_path_status_ms, 12);
});

test('a stale release cannot silently stand in for the current HEAD or a dirty candidate', () => {
  const sha = '9c2aa33' + '1'.repeat(33);
  assert.throws(() => buildRevision(sha, '1234567', null));
  assert.throws(() => buildRevision(sha, '9c2aa33', 'patch-hash'));
  assert.throws(() => buildRevision(sha, '9c2aa33, modified', null));
  assert.doesNotThrow(() => buildRevision(sha, '9c2aa33, modified', 'patch-hash'));
});

test('visible counts must match both sides of the actual patch', () => {
  assert.deepEqual(lineCounts('H', false), { staged: '+2 −0', unstaged: '+1 −1' });
  assert.deepEqual(lineCounts('L', true), { staged: '+0 −1', unstaged: '+1 −2' });
  assert.deepEqual(lineCounts('h', true), { unstaged: '+1 −3' });
  assert.deepEqual(lineCounts('U', false, true), { unstaged: '+1 −1' });
});

test('a sole heavy replay keeps the traced bulk preparation and previous state transitions', () => {
  const subset = selectSeries(replay, 'bulk-heavy-commit');
  assert.deepEqual(subset.map(s => [s.name, s.trace]), [
    ['bulk', true], ['bulk-10k', false], ['bulk-10k-new', false], ['bulk-heavy-commit', false],
  ]);
  assert.equal(new Set(subset.map(s => s.repo)).size, 1);
  assert.deepEqual(selectSeries(paired, 'bulk-10k-new').map(s => s.name), ['bulk-10k-new']);
  assert.throws(() => selectSeries(paired, '../'));
});

test('open waits for the exact active repository without interacting with trust prompts', () => {
  const tab = { dataset: { tabPath: '/fixture/one' }, getAttribute: () => 'repo-panel-3' };
  const root = { id: 'repo-panel-3' };
  assert.ok(currentTab('/fixture/one', tab, root));
  assert.ok(!currentTab('/fixture/two', tab, root));
  assert.ok(!currentTab('/fixture/one', tab, { id: 'repo-panel-2' }));
  assert.ok(!currentTab('/fixture/one', null, root));
});

test('Commit must remain enabled for the same Summary after the input pause', () => {
  const button = { isConnected: true, disabled: false };
  assert.equal(commitTarget('unique', 'unique', button), button);
  assert.ok(!commitTarget('unique', 'old', button));
  assert.ok(!commitTarget('unique', 'unique', { ...button, disabled: true }));
  assert.ok(!commitTarget('unique', 'unique', { ...button, isConnected: false }));
});
