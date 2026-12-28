import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { audit, reviewDocs } from './check-docs.mjs';

function repo(t, local = true) {
  const sandbox = mkdtempSync(join(tmpdir(), 'oxbow-docs-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, 'oxbow');
  mkdirSync(root);
  // A hook can point Git at another repository or index even with a different cwd.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_CONFIG_GLOBAL = devNull;
  env.GIT_CONFIG_NOSYSTEM = '1';
  function put(file, content) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Docs', '-c', 'user.email=docs@example.com',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'preview');
  put('.gitignore', '*.md\n!README.md\n!SECURITY.md\n');
  put('README.md', 'Rust 1.2.3, Node.js 26.0.0, npm 12.0.0\n');
  put('SECURITY.md', '# Security');
  put('app/package.json', '{"engines":{"node":">=26.0.0","npm":">=12.0.0"},"dependencies":{"marked":"18.0.0"}}');
  put('app/package-lock.json', '{"packages":{"":{"dependencies":{"marked":"18.0.0"}},"node_modules/marked":{"version":"18.0.0"}}}');
  put('rust-toolchain.toml', '[toolchain]\nchannel = "1.2.3"');
  git('add', '.');
  git('commit', '-qm', 'Release');
  const release = git('rev-parse', '--short', 'HEAD');
  git('tag', 'v2026.1.0');
  if (local) {
    for (const file of ['AGENTS.md', 'CLAUDE.md', 'docs/maintenance.md', 'docs/project-context.md', 'docs/design-system.md',
      'docs/architecture.md', 'docs/testing/acceptance.md', 'docs/testing/open-checks.md']) put(file, '# Example');
    put('CLAUDE.md', '## Map\n```\napp/\n  package.json   npm dependencies\n```');
  }
  function log(head, entries = '') {
    put('docs/changelog.md', 'Список сверен с `preview` на `' + head + '`. Текущий релиз — `v2026.1.0` (`' + release +
      '`).\n\n## Unreleased\n\n' + entries + '\n\n## v2026.1.0\n');
  }
  if (local) log(release);
  return { root, put, git, log, release, check: base => audit(root, base, env) };
}

test('fixture setup and audit leave the caller’s staged files untouched', t => {
  const parent = repo(t);
  parent.put('keep.txt', 'staged only');
  parent.git('add', 'keep.txt');
  const index = join(parent.root, '.git', 'index');
  const before = readFileSync(index);
  const previous = process.env.GIT_INDEX_FILE;
  try {
    process.env.GIT_INDEX_FILE = index;
    const child = repo(t);
    const result = child.check();
    assert.deepEqual(readFileSync(index), before);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.review, []);
    assert.equal(child.git('status', '--porcelain'), '');
  } finally {
    if (previous === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previous;
  }
});

test('reads ignored notes, decoded links, repeated headings, references and HTML, skipping examples', t => {
  const { put, check } = repo(t);
  put('docs/тест 1.md', '# Один\n# Один\n<a id="custom"></a>');
  put('docs/index.md', '[link](тест%201.md#один-1) [reference][r]\n\n[r]: <тест 1.md#custom>\n\n' +
    '`[none](absent)`\n\n```md\n[none](missing)\n```\n\n[site](https://example.com)\n');
  assert.deepEqual(check().errors, []);
  put('docs/index.md', '[bad](тест%201.md#lost) ![gone](missing.png)\n\n<source srcset="ghost.png">\n\n`app/gone.ts`');
  const errors = check().errors.join('\n');
  for (const name of ['#lost', 'missing.png', 'ghost.png', 'app/gone.ts']) assert.ok(errors.includes(name), errors);
});

test('only the Mac guides and maintenance map may link to the adjacent build sources', t => {
  const { root, put, check } = repo(t);
  put('../oxbow-build/scripts/sign.py', 'example');
  put('../oxbow-build/docs/macos-signing-setup.md', '# Setup');
  put('../oxbow-build/.github/workflows/macos.yml', 'name: Mac');
  put('docs/macos-runner.md', '[sign](../../oxbow-build/scripts/sign.py)');
  put('docs/maintenance.md', '[setup](../../oxbow-build/docs/macos-signing-setup.md)');
  put('docs/macos-signing-setup.md', '[job](../../oxbow-build/.github/workflows/macos.yml)');
  assert.deepEqual(check().errors, []);

  put('../other/file', 'outside');
  put('README.md', '[private](../oxbow-build/scripts/sign.py)');
  put('docs/macos-runner.md', '[missing](../../oxbow-build/scripts/gone.py) [other](../../other/file) ' +
    '[escape](../../oxbow-build/scripts/%2e%2e/../other/file)');
  const errors = check().errors;
  assert.equal(errors.length, 4);
  assert.ok(errors.some(e => e.startsWith('README.md:')));
  if (process.platform !== 'win32') {
    symlinkSync('../../other/file', join(root, '../oxbow-build/scripts/alias.py'));
    put('docs/macos-runner.md', '[alias](../../oxbow-build/scripts/alias.py)');
    assert.match(check().errors.join('\n'), /alias\.py/);
  }
});

test('missing map paths and mismatched versions are errors, planned paths are allowed', t => {
  const { put, check } = repo(t);
  put('docs/superpowers/plans/future.md', '`app/future.ts`');
  assert.deepEqual(check().errors, []);
  put('CLAUDE.md', '## Map\n```\napp/\n  missing.ts   former module\n```');
  put('docs/architecture.md', 'Rust 1.2.0, Node.js ≥25.0.0 and npm ≥11.0.0');
  put('app/package-lock.json', '{"packages":{"":{"dependencies":{"marked":"17.0.0"}}}}');
  const errors = check().errors.join('\n');
  for (const name of ['app/missing.ts', '1.2.3', '26.0.0', '12.0.0', 'marked']) assert.ok(errors.includes(name), errors);
});

test('public checkout checks README even without local notes', t => {
  const { put, check } = repo(t, false);
  assert.equal(check().local, false);
  assert.deepEqual(check().errors, []);
  put('README.md', '[missing](absent.md)');
  assert.match(check().errors.join('\n'), /absent.md/);
  put('AGENTS.md', '# Local');
  assert.match(check().errors.join('\n'), /docs\/changelog.md/);
});

test('notices follow the app dependency even when another crate uses a newer version', t => {
  const { put, check } = repo(t, false);
  put('Cargo.lock', `[[package]]
name = "oxbow-app"
version = "0.1.0"
dependencies = [
 "windows-sys 0.61.2",
 "zip",
]
[[package]]
name = "windows-sys"
version = "0.61.2"
[[package]]
name = "windows-sys"
version = "0.101.0"
[[package]]
name = "zip"
version = "9.9.0"
`);
  put('THIRD-PARTY-NOTICES.txt', 'windows-sys 0.61.2, zip 9.9.0, Marked 18.0.0');
  assert.deepEqual(check().errors, []);
  put('THIRD-PARTY-NOTICES.txt', 'windows-sys 0.101.0, zip 9.8.0, Marked 17.0.0');
  const errors = check().errors.join('\n');
  for (const pin of ['0.61.2', '9.9.0', '18.0.0']) assert.ok(errors.includes(pin), errors);
});

test('source line anchors and ignored nested documents are checked, build output is skipped', t => {
  const { put, check } = repo(t);
  put('scripts/example.mjs', 'one\ntwo\n');
  put('target/old.md', '[expired](no.md)');
  put('app/node_modules/demo/README.md', '[expired](no.md)');
  put('docs/nested/QA.md', '[lines](../../scripts/example.mjs#L1-L2)');
  assert.deepEqual(check().errors, []);
  put('scripts/example.mjs', 'one\n');
  assert.match(check().errors.join('\n'), /QA.md: invalid line range/);
});

test('the changelog checks the preview SHA even when the private build SHA follows it', t => {
  const { put, check, release } = repo(t);
  const header = (preview, build) => put('docs/changelog.md',
    'Список сверен 27 декабря 2026 года с `preview` на `' + preview + '` и `oxbow-build/main` на `' + build +
    '`. Текущий релиз — `v2026.1.0` (`' + release + '`).\n\n## Unreleased\n\n## v2026.1.0\n');
  const other = release.startsWith('0000000') ? '1111111' : '0000000';
  header(release, other);
  assert.deepEqual(check().errors, []);
  header(other, release);
  assert.match(check().errors.join('\n'), /behind HEAD/);
});

test('Unreleased must cover the range, even with an up-to-date header', t => {
  const { git, put, log, check, release } = repo(t);
  git('config', 'core.abbrev', '12');
  put('app/src/view.svelte', 'hello');
  git('add', 'app');
  git('commit', '-qm', 'New view');
  const first = git('rev-parse', '--short', 'HEAD');
  git('commit', '-qm', 'Another change', '--allow-empty');
  const head = git('rev-parse', '--short', 'HEAD');
  assert.match(check().errors.join('\n'), /Список сверен/);
  const entry = sha => '- `' + sha + '` — Изменение';
  log(head, entry(head));
  assert.deepEqual(check().errors, ['docs/changelog.md: missing Unreleased entry ' + first.slice(0, 10)]);
  log(head, entry(head) + '\n' + entry(first));
  assert.deepEqual(check(release).errors, []);
  assert.ok(check(release).review.includes('docs/design-system.md'));
  log(head, entry(first) + '\n' + entry(first) + '\n' + entry(head) + '\n' + entry('badfeed'));
  assert.ok(check().errors.some(error => error.includes('badfeed')));
  assert.ok(check().errors.some(error => error.includes(first)));
});

test('review suggestions include staged, unstaged and untracked paths and are advisory', t => {
  const { put, git, check } = repo(t);
  put('scripts/macos-runner.mjs', '');
  git('add', 'scripts');
  put('app/src/lib/Panel.svelte', '');
  put('README.md', 'Rust 1.2.3, Node.js 26.0.0, npm 12.0.0\nEdited');
  const result = check();
  assert.deepEqual(result.errors, []);
  for (const doc of ['docs/macos-runner.md', 'docs/design-system.md', 'docs/testing/acceptance.md', 'README.md']) {
    assert.ok(result.review.includes(doc), doc);
  }
  assert.ok(reviewDocs(['crates/oxbow-core/src/history.rs']).includes('docs/architecture.md'));
});
