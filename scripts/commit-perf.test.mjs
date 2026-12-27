import test from 'node:test';
import assert from 'node:assert/strict';
import { commitTarget, checkTime, currentTab, lineCounts, paired, ready, replay, verifyCommit } from '../app/e2e/commitPerf.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, scannerPatch, buildRevision, compare, commitPairsStart, jobs, pairedCommits, phases, schedule, selectSeries, stats, waitForMainWindow } from './commit-perf.mjs';

test('patch bytes match a full-index staged scan, including invalid UTF-8', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'oxbow-patch-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, {
    cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('init', '-q', '--template=');
  const empty = git('write-tree').toString().trim();
  writeFileSync(join(cwd, 'demo'), Buffer.from([255, 10]));
  git('add', '--', 'demo');
  const staged = git('write-tree').toString().trim();
  const actual = git('diff', '--cached', '--full-index', '--text', '-U0', empty, '--');
  assert.deepEqual(scannerPatch(cwd, empty, staged), actual);
  assert.ok(actual.length > git('diff', '--cached', '--text', '-U0', empty, '--').length);
});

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
  for (const [hash, width] of [['sha1', 40], ['sha256', 64]]) {
    const actual = { sha: 'b'.repeat(width), parent: 'a'.repeat(width), tree: 't', subject: 'C' };
    const expected = { hash, previous: actual.parent, tree: 't', subject: 'C' };
    verifyCommit(expected, actual);
    for (const bad of [{ sha: actual.parent }, { sha: 'c'.repeat(104 - width) }, { sha: 'a'.repeat(7) },
      { sha: 'g'.repeat(width) }, { parent: 'old' }, { tree: 'wrong' }, { subject: 'stale' }]) {
      assert.throws(() => verifyCommit(expected, { ...actual, ...bad }));
    }
  }
});

test('benchmark fixtures use the requested object format', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oxbow-perf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const hash of ['sha1', 'sha256']) {
    const cwd = join(dir, hash);
    fixture(cwd, { name: 'small', edits: 1 }, hash);
    const git = (...args) => execFileSync('git', args, {
      cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();
    assert.equal(git('rev-parse', '--show-object-format'), hash);
    for (const subject of ['One', 'Two']) {
      const previous = git('rev-parse', 'HEAD');
      writeFileSync(join(cwd, 'a.txt'), subject);
      git('add', 'a.txt');
      const tree = git('write-tree');
      git('commit', '-qm', subject);
      const [sha, parent, actualTree, actualSubject] = git('show', '-s', '--format=%H%n%P%n%T%n%s').split('\n');
      verifyCommit({ hash, previous, tree, subject }, { sha, parent, tree: actualTree, subject: actualSubject });
    }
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

test('warm jobs keep the same Commit number across batch splits', () => {
  const series = paired[0];
  const commits = jobs(series, series.warm, 'warm', 1).filter(job => job.code === 'C');
  assert.deepEqual(commits.map(job => job.commit_number), [1, 2, 3, 4, 5]);
  assert.deepEqual(commits.slice(2).map(job => job.subject), ['Perf small 1-3', 'Perf small 1-4', 'Perf small 1-5']);
});

function measurements(name, blocks) {
  const rows = { A: [], B: [] };
  for (const { version, block } of schedule(['B', 'A'], blocks)) {
    for (let commit_number = 1; commit_number <= 5; commit_number++) {
      const i = block * 5 + commit_number;
      rows[version].push({ name, code: 'C', mode: 'warm', block, commit_number,
        patch_bytes: 150, patch_hash: 'same', ui_ms: i + (version === 'A' ? 0 : 100), secrets_ms: i });
    }
  }
  return rows;
}

test('paired_commit_warmups', () => {
  for (const [blocks, missing, n, p95] of [[4, 0, 17], [5, 3, 19], [5, 2, 20, 22], [5, 0, 22, 24]]) {
    const { A, B } = measurements('small', blocks);
    B.length -= missing;
    const other = measurements('large', blocks);
    const report = pairedCommits([...A, ...other.A], [...B.reverse(), ...other.B], paired.slice(0, 2), blocks);
    assert.equal(report.large.metrics.ui_ms.n, blocks === 4 ? 17 : 22);
    const { metrics, excluded_count } = report.small;
    assert.equal(excluded_count, 3 + missing);
    assert.equal(metrics.ui_ms.n, n);
    assert.equal(metrics.ui_ms.A.min, 4);
    assert.equal(metrics.ui_ms.B.max, 103 + n);
    assert.equal(metrics.ui_ms.A.p50, (7 + n) / 2);
    assert.equal(metrics.ui_ms.B.p50, (7 + n) / 2 + 100);
    assert.equal(metrics.ui_ms.A.p95, p95);
    assert.equal(metrics.ui_ms.B.p95, p95 && p95 + 100);
  }
});

test('incomplete or different inputs do not shift warmups or the pair used for each metric', () => {
  const { A, B } = measurements('small', 2);
  B.splice(1, 1);
  A[2].patch_bytes++;
  A[3].patch_hash = 'different';
  A.push({ ...A[0], mode: 'cold' }, { ...A[0], code: 'S' }, { ...A[9] });
  delete A[0].secrets_ms; // First warmup still counts for every metric.
  delete A[6].secrets_ms;
  B[6].secrets_ms = NaN;
  const before = structuredClone({ A, B });
  const report = pairedCommits(A, B, [paired[0]], 2).small;
  assert.deepEqual({ A, B }, before);
  assert.deepEqual(report.excluded, [
    { block: 0, commit_number: 1, reason: 'warmup' },
    { block: 0, commit_number: 2, reason: 'missing B' },
    { block: 0, commit_number: 3, reason: 'different input' },
    { block: 0, commit_number: 4, reason: 'different input' },
    { block: 0, commit_number: 5, reason: 'warmup' },
    { block: 1, commit_number: 1, reason: 'warmup' },
    { block: 1, commit_number: 5, reason: 'duplicate A' },
  ]);
  const both = pairedCommits(A, [...B, { ...B.at(-1) }], [paired[0]], 2).small;
  assert.equal(both.excluded.at(-1).reason, 'duplicate A+B');
  assert.equal(report.metrics.ui_ms.n, 3);
  assert.equal(report.metrics.ui_ms.A.p50, 8);
  assert.equal(report.metrics.ui_ms.B.p50, 108);
  const secrets = report.metrics.secrets_ms;
  assert.equal(secrets.n, 1);
  assert.equal(secrets.A.p50, 9);
  assert.equal(secrets.B.p50, 9);
  assert.equal(secrets.excluded_count, 2);
  assert.deepEqual(secrets.excluded, [
    { block: 1, commit_number: 2, reason: 'invalid A' },
    { block: 1, commit_number: 3, reason: 'invalid B' },
  ]);
  assert.equal(report.metrics.counts_ui_ms.reason, 'No valid measurements');
  assert.ok(!('A' in report.metrics.counts_ui_ms));
});

test('a missing slot in both runs and unverified patch sizes leave no usable sample', () => {
  const { A, B } = measurements('small', 1);
  A.pop();
  B.pop();
  A[3].patch_bytes = B[3].patch_bytes = -1;
  const report = pairedCommits(A, B, [paired[0]], 1).small;
  assert.deepEqual(report.excluded.slice(3), [
    { block: 0, commit_number: 4, reason: 'invalid patch' },
    { block: 0, commit_number: 5, reason: 'missing A+B' },
  ]);
  assert.equal(report.metrics.ui_ms.reason, 'No valid measurements');
  assert.ok(!('n' in report.metrics.ui_ms));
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

test('bridge startup may precede the main window, unrelated errors fail immediately', async () => {
  const absent = new Error("WebView execution failed: Window 'main' not found");
  let calls = 0;
  await waitForMainWindow(async () => { if (!calls++) throw absent; }, Date.now() + 5000);
  assert.equal(calls, 2);
  await assert.rejects(waitForMainWindow(async () => { throw absent; }, 0), absent);
  await assert.rejects(waitForMainWindow(async () => { throw Error('Disconnected'); }, Date.now() + 5000), /Disconnected/);
});
