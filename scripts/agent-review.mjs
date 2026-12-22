// Read-only Git review snapshots. Preserve patch bytes, including binary changes.
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function git(...args) {
  const result = spawnSync('git', ['--no-optional-locks', '-c', 'core.quotePath=true', ...args], {
    maxBuffer: 128 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !(args.includes('--no-index') && result.status === 1)) {
    throw new Error(result.stderr.toString().trim() || 'Git failed. Review manually.');
  }
  return result.stdout;
}

const rev = ref => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').toString().trim();
const flags = ['diff', '--patch', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv',
  '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--ignore-submodules=none'];

function worktree(base) {
  const patches = [git(...flags, base, '--')];
  const paths = git('ls-files', '-z', '--others', '--exclude-standard');
  for (const path of new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(paths).split('\0')) {
    if (!path) continue;
    const info = lstatSync(path);
    if (!info.isFile() && !info.isSymbolicLink()) throw new Error(`Review manually: ${JSON.stringify(path)}`);
    // A bare dash reads stdin even after "--". Match the index spelling in
    // the two headers only, preserving all bytes in the file itself.
    if (path === '-') {
      const patch = git(...flags, '--no-index', '--', '/dev/null', './-').toString('latin1');
      patches.push(Buffer.from(patch
        .replace(/^diff --git a\/\.\/- b\/\.\/-\n/, 'diff --git a/- b/-\n')
        .replace('\n+++ b/./-\n', '\n+++ b/-\n'), 'latin1'));
    } else {
      patches.push(git(...flags, '--no-index', '--', '/dev/null', path));
    }
  }
  return Buffer.concat(patches);
}

// With renames disabled each header identifies a single path. File order can
// change when a previously untracked file enters the index.
function blocks(patch) {
  const entries = new Map();
  for (const block of patch.toString('latin1').split(/(?=^diff --git )/m)) {
    if (!block) continue;
    const header = block.slice(0, block.indexOf('\n'));
    if (!header.startsWith('diff --git ') || entries.has(header) || /^[-+]Subproject commit .*?-dirty$/m.test(block)) {
      throw new Error('Ambiguous patch or dirty submodule. Review manually.');
    }
    entries.set(header, block);
  }
  return entries;
}

function changes(before, after) {
  const a = blocks(before);
  const b = blocks(after);
  const names = new Set([...a.keys(), ...b.keys()]);
  return [...names].filter(key => a.get(key) !== b.get(key)).map(key => {
    const status = !a.has(key) ? '+' : !b.has(key) ? '-' : '~';
    return status + ' ' + key.slice('diff --git '.length);
  });
}

function main([command, arg, ...extra]) {
  if (extra.length || (command !== 'save' && (!arg || !['compare', 'staged'].includes(command)))) {
    throw new Error('Usage: agent-review.mjs save [base] | compare <directory> | staged <directory>');
  }
  if (git('rev-parse', '--show-prefix').length > 1) throw new Error('Run from the checkout root');
  if (git('ls-files', '-u', '-z').length) throw new Error('Unmerged files. Review manually.');
  const head = rev('HEAD');
  const root = process.cwd();
  const saved = command === 'save' ? null : JSON.parse(readFileSync(join(arg, 'base.json'), 'utf8'));
  if (saved && (saved.root !== root || saved.head !== head)) throw new Error('Checkout or HEAD changed. Full review required.');
  const base = saved ? saved.base : rev(arg ?? 'HEAD');
  const index = git(...flags, '--cached', base, '--');
  const work = command === 'staged' ? null : worktree(base);
  if (rev('HEAD') !== head) throw new Error('HEAD moved during capture. Full review required.');

  if (!saved) {
    blocks(work);
    blocks(index);
    const dir = mkdtempSync(join(tmpdir(), 'oxbow-review-'));
    writeFileSync(join(dir, 'work.patch'), work);
    writeFileSync(join(dir, 'index.patch'), index);
    writeFileSync(join(dir, 'base.json'), JSON.stringify({ root, head, base }));
    console.log(dir);
    return;
  }
  const reviewed = readFileSync(join(arg, 'work.patch'));
  if (command === 'staged') {
    if (head !== base) throw new Error('Staged verification requires a snapshot based on HEAD.');
    const mismatch = changes(reviewed, index);
    if (mismatch.length) throw new Error('Index differs from reviewed worktree:\n' + mismatch.join('\n'));
    console.log('Index matches reviewed worktree.');
    return;
  }
  const changed = changes(reviewed, work);
  const staged = changes(readFileSync(join(arg, 'index.patch')), index);
  console.log(`Worktree: ${changed.length}, index: ${staged.length}`);
  for (const line of changed) console.log('work', line);
  for (const line of staged) console.log('index', line);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
