import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'oxbow-agent-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { TMPDIR: cwd, TMP: cwd, TEMP: cwd, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' });
  const run = (bin, ...args) => execFileSync(bin, args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  const git = (...args) => run('git', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args);
  const tool = name => (...args) => run(process.execPath, join(import.meta.dirname, `agent-${name}.mjs`), ...args);
  function put(path, data) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), data);
  }
  return { cwd, put, git, context: tool('context'), review: tool('review') };
}

test('context selects complete sections once and fails on missing headings', t => {
  const { put, context } = fixture(t);
  put('CLAUDE.md', 'Intro\n## Map\nskip\n## Code rules\ncode\n### Sub\nmore\n## Next\nskip');
  put('docs/project-context.md', 'Start\n## Договорённости\nrules\n## Next\nskip');
  const start = context('start', 'start');
  assert.equal(start, 'Start\n\n## Договорённости\nrules\n\nIntro\n\n## Code rules\ncode\n### Sub\nmore');
  assert.throws(() => context('check'), /expected one heading/);
});

test('context ignores headings inside fenced examples and keeps the following rules', t => {
  const { put, context } = fixture(t);
  const rules = [
    '## Code rules', 'Before', '````sh', '## comment', '```', '## Still code', '  ````',
    '  ~~~md', '## Code rules', '~~~~', 'After',
  ];
  put('CLAUDE.md', ['Intro', ...rules, '## Next', 'skip'].join('\r\n'));
  put('docs/project-context.md', 'Start\n## Договорённости\nrules\n');
  assert.deepEqual(context().split(/\r?\n/).slice(-rules.length), rules);
});

test('cleanup reads the guide only when due and never updates the marker', t => {
  const { cwd, put, context } = fixture(t);
  put('docs/target-cleanup.md', 'Instructions');
  assert.equal(context('cleanup'), 'Instructions');
  put('target/.last-cleanup', '');
  assert.match(context('cleanup'), /already checked/);
  utimesSync(join(cwd, 'target/.last-cleanup'), 1, 1);
  assert.equal(context('cleanup'), 'Instructions');
  assert.equal(context('cleanup'), 'Instructions');
});

function repository(t) {
  const repo = fixture(t);
  const { put, git } = repo;
  git('init', '-q');
  put('.gitignore', 'oxbow-review-*/\n*.ignored\n');
  put('tracked', 'original\n');
  put('deleted', 'old\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return repo;
}

test('review reads a literal dash, detects edits and matches the staged patch byte for byte', t => {
  const { put, git, review } = repository(t);
  const content = Buffer.concat([Buffer.from('++ b/./-\n'), Buffer.from([0xff, 0x0a])]);
  put('-', content);
  const dir = review('save');
  put('-', 'changed\n');
  assert.equal(review('compare', dir), 'Worktree: 1, index: 0\nwork ~ a/- b/-');
  git('add', '--', './-');
  assert.throws(() => review('staged', dir), /Index differs/);
  put('-', content);
  git('add', '--', './-');
  assert.equal(review('staged', dir), 'Index matches reviewed worktree.');
});

test('review compares the index and worktree separately without staging files', t => {
  const { cwd, put, git, review } = repository(t);
  git('rm', '-q', 'deleted');
  put('tracked', 'staged\n');
  git('add', 'tracked');
  put('tracked', 'worktree\n');
  put('empty', '');
  put('new file', Buffer.from([0, 255, 0]));
  put('skip.ignored', 'private');
  const index = () => readFileSync(join(cwd, '.git/index'));
  const before = index();
  const dir = review('save');
  assert.equal(review('compare', dir), 'Worktree: 0, index: 0');
  assert.throws(() => review('staged', dir), /Index differs/);
  assert.deepEqual(index(), before);
  const patch = readFileSync(join(dir, 'work.patch'), 'utf8');
  assert.match(patch, /GIT binary patch/);
  assert.doesNotMatch(patch, /skip.ignored/);
  put('tracked', 'changed\n');
  assert.equal(review('compare', dir), 'Worktree: 1, index: 0\nwork ~ a/tracked b/tracked');
  put('late', 'extra');
  assert.match(review('compare', dir), /work \+ a\/late b\/late/);
  rmSync(join(cwd, 'late'));
  put('tracked', 'worktree\n');
  git('add', '--', 'empty', 'new file', 'tracked');
  assert.equal(review('staged', dir), 'Index matches reviewed worktree.');
  assert.match(review('compare', dir), /^Worktree: 0, index: 3/);
  git('commit', '-qm', 'update');
  assert.throws(() => review('compare', dir), /Full review required/);
  assert.throws(() => review('staged', review('save', 'HEAD~1')), /based on HEAD/);
});
