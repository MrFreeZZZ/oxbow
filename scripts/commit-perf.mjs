// macOS, optimized MCP build. Run from the checkout root:
// node scripts/commit-perf.mjs --suite replay [--series busy,busy-new,busy-back]
// node scripts/commit-perf.mjs --suite paired [--baseline path/to/manifest.json]
// --binary path/to/Oxbow...app is the current checkout's release bundle.
// --blocks N permits shorter paired diagnostics (default 4). No p95 below 20 samples.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { assertMcpPortAvailable, checkTauriMcp, mcpTestIdentifier, requireMcpServer } from './tauri-mcp.mjs';
import { commitTarget, currentTab, lineCounts, checkTime, install, paired, pauses, ready, replay, verifyCommit } from '../app/e2e/commitPerf.mjs';

const script = fileURLToPath(import.meta.url);
const root = dirname(dirname(script));
const bundle = 'Oxbow MCP Test.app';
const executable = 'Contents/MacOS/oxbow';
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
const jsonLines = path => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const gitEnv = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const env = { PATH: process.env.PATH, ...gitEnv, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' };
function git(repo, args, input) {
  return execFileSync('git', args, { cwd: repo, input, env, encoding: 'utf8', maxBuffer: 8 << 20 });
}

// The same patch options as Repo::scan_frozen, replayed against the two verified
// trees. Keep raw bytes even if a repository contains non-UTF-8 lines.
export function scannerPatch(repo, before, after) {
  return execFileSync('git', ['-c', 'core.quotePath=true', 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
    '--full-index', '--no-renames', '--submodule=short', '--text', '-U0', '--src-prefix=a/', '--dst-prefix=b/',
    before, after, '--'], { cwd: repo, env: { ...env, GIT_NO_REPLACE_OBJECTS: '1' }, maxBuffer: 8 << 20 });
}

export function stats(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const n = sorted.length;
  const p50 = n ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2 : null;
  return { n, p50, ...(n >= 20 ? { p95: sorted[Math.ceil(n * 0.95) - 1] } : { values }) };
}

export function schedule(versions, blocks) {
  return Array.from({ length: blocks }, (_, block) =>
    (block % 2 ? versions.slice().reverse() : versions).map(version => ({ version, block }))).flat();
}

function duration(commands) {
  let total = 0, end = 0;
  for (const { time, millis } of commands.slice().sort((a, b) => a.time - b.time)) {
    total += Math.max(0, time + millis - Math.max(time, end));
    end = Math.max(end, time + millis);
  }
  return total;
}

const statuses = (commands, limited = false) => commands.filter(c =>
  / status --porcelain/.test(c.display) && c.display.includes(' -- ') === limited);
export function phases({ commands, millis }) {
  const result = {
    action_ms: millis, action_processes: commands.length, non_git_ms: Math.max(0, millis - duration(commands)),
    pre_status: statuses(commands).length, pre_status_ms: duration(statuses(commands)),
    pre_path_status: statuses(commands, true).length, pre_path_status_ms: duration(statuses(commands, true)),
    fast_import: commands.filter(c => c.display.includes('fast-import')).length,
  };
  for (const [key, role] of [['undo', 'snapshot for Undo'], ['primary', null], ['check', 'check'], ['secrets', 'secrets check'], ['identity', 'check Git identity']]) {
    const group = commands.filter(c => (c.role ?? null) === role);
    result[key + '_ms'] = duration(group);
    result[key + '_processes'] = group.length;
  }
  return result;
}

const original = Array.from({ length: 60 }, (_, i) => 'line ' + i + '\n').join('');
const edited = original.replace('line 5\n', 'line 5\nadded A\nadded B\n').replace('line 46\n', 'changed C\n');
const file = i => i ? 'src/pkg' + String(Math.floor(i / 100)).padStart(3, '0') + '/f' + String(i).padStart(5, '0') + '.txt' : 'a.txt';
const tracked = s => s.name.includes('small') ? 20 : 12000;
function writeEdits(repo, edits) {
  writeFileSync(join(repo, file(0)), edits === 10000 ? original : edited);
  for (let i = 1; i < edits; i++) writeFileSync(join(repo, file(i)), (edits === 10000 ? 'updated ' : 'changed ') + i + '\n');
}

export function fixture(repo, s, hash = process.env.GIT_DEFAULT_HASH ?? 'sha1') {
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main', '--object-format=' + hash]);
  assert.equal(git(repo, ['rev-parse', '--show-object-format']).trim(), hash);
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'qa@example.invalid'], ['gc.auto', '0']]) {
    git(repo, ['config', '--local', key, value]);
  }
  for (let i = 0; i < tracked(s); i++) {
    const path = join(repo, file(i));
    if (i % 100 === 0 || i === 1) mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, i ? 'initial ' + i + '\n' : original);
  }
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'Initial fixture']);
  if (s.edits === 10000) {
    writeEdits(repo, 1200);
    git(repo, ['commit', '-qam', 'Benchmark all files']);
  }
  writeEdits(repo, s.edits);
}

// The bridge can accept connections before Tauri registers the main window.
// Probe only for startup. Never replay a measured click or a partially run batch.
export async function waitForMainWindow(probe, deadline) {
  for (;;) {
    try {
      await probe();
      return;
    } catch (error) {
      if (!error.message?.includes("Window 'main' not found") || Date.now() >= deadline) throw error;
      await sleep(100);
    }
  }
}

export async function launch(dir, binary, repo, trace, run) {
  const profile = mkdtempSync(join(dir, 'profile-'));
  const childEnv = { ...env, HOME: profile, TMPDIR: profile, OXBOW_MCP_SMOKE_PROFILE: profile };
  if (trace) childEnv.GIT_TRACE2_EVENT = join(dir, 'trace.jsonl');
  await assertMcpPortAvailable();
  const app = spawn(binary, repo ? [repo] : [], { env: childEnv, stdio: 'ignore', cwd: profile });
  const closed = new Promise(resolve => app.once('close', resolve));
  const stop = () => app.kill();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    await once(app, 'spawn');
    if (!repo) return await checkTauriMcp({ expectWelcome: true, screenshot: join(dir, 'smoke.png') });
    // Use the same pinned Tauri MCP driver as the smoke check, retaining its session across clicks.
    const driver = join(dirname(requireMcpServer()), 'driver');
    const session = await import(join(driver, 'session-manager.js'));
    const web = await import(join(driver, 'webview-executor.js'));
    const deadline = Date.now() + 15000;
    for (;;) {
      assert.equal(app.exitCode, null, 'App exited during startup');
      try { await assertMcpPortAvailable(); } catch (e) {
        if (!e.message.includes('already listening')) throw e;
        break;
      }
      if (Date.now() > deadline) throw Error('MCP startup timeout');
      await sleep(100);
    }
    await session.manageDriverSession('start', '127.0.0.1', 9223);
    try {
      assert.equal(session.getSession(9223)?.identifier, mcpTestIdentifier);
      web.resetInitialization();
      const js = async expression => JSON.parse(await web.executeInWebview(
        'return JSON.stringify(' + expression + ')', 'main', mcpTestIdentifier));
      await waitForMainWindow(() => js('document.readyState'), deadline);
      await js('((' + install + ')(' + [trace, JSON.stringify(pauses), ready, checkTime, lineCounts, currentTab, commitTarget].join(',') + '),true)');
      await run(js);
    } finally {
      await session.manageDriverSession('stop', undefined, undefined, 9223);
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    app.kill();
    await closed;
  }
}

function controls(repo, output) {
  function measure(phase, step, i, args, stdin) {
    const start = performance.now();
    git(repo, args, stdin);
    output.push({ repo: basename(repo), phase, step, i, ms: +(performance.now() - start).toFixed(2) });
  }
  const patch = git(repo, ['diff', '--', 'a.txt']);
  const first = patch.slice(0, patch.indexOf('\n@@', patch.indexOf('@@') + 2) + 1);
  assert.ok(first.includes('+added B') && !first.includes('changed C'));
  const add = ['add', '--pathspec-from-file=-', '--pathspec-file-nul'];
  const status = ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all'];
  for (const [phase, text] of [['E', edited], ['O', original]]) {
    writeFileSync(join(repo, 'a.txt'), text);
    const prefix = phase === 'O' ? ['-c', 'core.quotePath=false'] : [];
    for (const kind of phase === 'E' ? ['file', 'hunk'] : ['file']) {
      const file = kind === 'file';
      for (let i = 0; i <= 10; i++) {
        const run = (step, args, stdin) => measure(phase + '-' + kind, step, i, [...prefix, ...args], stdin);
        run('stage', file ? add : ['apply', '--cached', '-'], file ? ':(literal)a.txt\0' : first);
        run('status-stage', status);
        run('unstage', file ? ['restore', '--staged', '--', ':(literal)a.txt'] : ['apply', '--cached', '--reverse', '-'], file ? undefined : first);
        run('status-unstage', status);
      }
    }
    for (let i = 0; i < 6; i++) {
      writeFileSync(join(repo, 'a.txt'), text + i + '\n');
      git(repo, [...prefix, ...add], ':(literal)a.txt\0');
      measure(phase, 'commit', i, [...prefix, 'commit', '-qm', 'Control commit']);
    }
  }
  writeFileSync(join(repo, 'a.txt'), edited);
}

export function commitPairsStart(warm) {
  const first = warm.findIndex(job => job.code === 'C');
  if (first < 0) return warm.length;
  assert.ok(first > 0 && /^(SC)+$/.test(warm.slice(first - 1).map(job => job.code).join('')),
    'Warm commits must be paired with Stage');
  return first - 1;
}

// Git -U3 hunk coordinates for O -> E, E -> O and the CLI control (O + "5\n" -> E).
export function jobs(s, codes, mode, block = 0) {
  const fast = mode === 'burst';
  let commits = 0;
  const heavy = s.edits === 10000;
  return Array.from(codes, (code, i) => {
    const reverse = heavy && (mode !== 'replay' || (s.name === 'bulk-heavy-back' && commits === 0));
    const control = s.name === 'control-small' ? ' 58,4:60,3' : '';
    const full = reverse ? '4,8:4,6 46,7:44,7' : '4,6:4,8 44,7:46,7' + control;
    const staged = code === 'l' ? (reverse ? '4,7:4,6' : '4,6:4,7') : reverse ? '4,8:4,6' : '4,6:4,8';
    const before = 'hl'.includes(code) ? staged : full;
    const expected = code === 'H' ? (reverse ? '44,7:44,7' : '46,7:46,7' + (control ? ' 60,4:60,3' : ''))
      : code === 'L' ? (reverse ? '4,7:4,6 45,7:44,7' : '5,6:5,7 45,7:46,7' + control) : full;
    let index = 0;
    if (fast && 'SU'.includes(code)) index = Math.floor(i / 2) % Math.min(5, s.edits);
    if (mode === 'replay') {
      if (['small', 'large'].includes(s.name)) index = commits;
      if (s.name === 'busy-commit') index = Math.max(0, commits - 1);
    }
    const subject = code === 'C' ? 'Perf ' + s.name + ' ' + block + '-' + (++commits) : undefined;
    const pause = fast ? 0 : code === 'C' ? pauses.commit : s.name === 'bulk' ? pauses.bulk
      : heavy && 'SU'.includes(code) ? pauses.heavy : pauses.normal;
    const job = { code, mode, last: i === codes.length - 1, path: file(index), subject, before, expected, pause, reverse, filter: s.edits > 3, fast };
    if (mode === 'warm' && code === 'C') job.commit_number = commits;
    return job;
  });
}

// Never await a long batch inside an MCP command. The bridge has a shorter timeout than one click.
async function batch(js, repo, switchTab, steps, rows) {
  const args = JSON.stringify([repo, switchTab, steps]);
  await js('(commitPerf.run(...' + args + '),true)');
  const limit = Date.now() + (steps.length + 1) * 20000;
  while (!await js('commitPerf.done')) {
    if (Date.now() > limit) throw Error('MCP batch timeout');
    await sleep(180);
  }
  const result = await js('({error:commitPerf.error,rows:commitPerf.rows})');
  rows.push(...result.rows.map((r, i) => ({ ...steps[i], ...r })));
  if (result.error) throw Error(result.error + ' after ' + result.rows.length + ' clicks');
  assert.equal(result.rows.length, steps.length);
}

function collect(repo, entries) {
  for (const entry of jsonLines(join(repo, '.git/oxbow/console.jsonl'))) entries.set(entry.id, entry);
}

function details(row, entries, nextWall) {
  const events = entries.filter(e => e.time >= row.wall && e.time < nextWall);
  const actions = events.filter(e => e.kind === 'action');
  assert.equal(actions.length, 1, 'Expected one action per click at ' + row.wall);
  const action = actions[0];
  assert.ok(!action.failed && !action.stopped);
  const reads = events.filter(e => e.kind === 'read');
  const refresh = reads.find(e => e.title === (row.code === 'C' ? 'Read the repository again' : 'Read the changes after staging'));
  const background = reads.filter(e => e !== refresh).flatMap(e => e.commands);
  const count = reads.find(e => e.title === 'Count the changed lines');
  const end = count && count.time + count.millis;
  return {
    ...phases(action), refresh_ms: refresh?.millis, refresh_status: statuses(refresh?.commands ?? []).length,
    refresh_status_ms: duration(statuses(refresh?.commands ?? [])),
    background_processes: background.length, background_ms: duration(background),
    background_status: statuses(background).length, background_status_ms: duration(statuses(background)),
    counts_start_ms: count && count.time - row.wall, counts_end_ms: end && end - row.wall,
    counts_backend_ms: end && end <= nextWall && !count.failed && !count.stopped ? end - row.wall : undefined,
    next_click_ms: Number.isFinite(nextWall) ? nextWall - row.wall : undefined,
    diff_files: action.commands.filter(c => c.display.includes('diff-files')).length,
  };
}

// Validate outside all click timers. Operation Log retains the tree of every intermediate index,
// including transitions in the middle of a burst that cannot be sampled by polling git status.
function validate(repo, rows) {
  const hash = git(repo, ['rev-parse', '--show-object-format']).trim();
  const log = jsonLines(join(repo, '.git/oxbow/oplog.jsonl'));
  assert.equal(log.length, rows.length, 'Operation Log length');
  const commits = new Set();
  const checked = new Set();
  let head = git(repo, ['rev-list', '--max-count=1', 'HEAD~' + rows.filter(r => r.code === 'C').length]).trim();
  let clean = git(repo, ['rev-parse', head + '^{tree}']).trim();
  let index = clean;
  for (const [i, row] of rows.entries()) {
    const e = log[i];
    assert.ok(!e.failed && e.headBefore.commit === head && e.before.index === index);
    const { code, path } = row;
    if (code === 'C') {
      const [sha, parent, tree, subject] = git(repo, ['show', '-s', '--format=%H%n%P%n%T%n%s', e.headAfter.commit]).split('\n');
      verifyCommit({ hash, previous: head, subject: row.subject, tree: index }, { sha, parent, tree, subject });
      assert.ok(!commits.has(sha));
      commits.add(sha);
      if (row.mode === 'warm') {
        // Reconstruct the verified staged diff outside click timers, before advancing clean.
        const patch = scannerPatch(repo, clean, index);
        row.patch_bytes = Buffer.byteLength(patch);
        row.patch_hash = createHash('sha256').update(patch).digest('hex');
      }
      head = sha;
      clean = tree;
      row.object_format = hash;
      row.sha = sha;
    } else if ('Uahl'.includes(code)) {
      index = clean;
    } else {
      index = e.after.index;
      const key = [clean, index, code, path].join('/');
      if (!checked.has(key)) {
        const names = git(repo, ['diff-tree', '-r', '--name-only', '-z', clean, index]).split('\0').filter(Boolean);
        if (code === 'A') {
          assert.deepEqual(names, Array.from({ length: row.edits }, (_, n) => file(n)));
          assert.equal(index, e.before.worktree);
        } else {
          assert.deepEqual(names, [path]);
          const text = git(repo, ['show', index + ':' + path]);
          if (code === 'S') assert.equal(text, git(repo, ['show', e.before.worktree + ':' + path]));
          else {
            const base = git(repo, ['show', clean + ':' + path]);
            const expected = row.reverse ? base.replace(code === 'H' ? 'added A\nadded B\n' : 'added A\n', '')
              : base.replace('line 5\n', code === 'H' ? 'line 5\nadded A\nadded B\n' : 'line 5\nadded A\n');
            assert.equal(text, expected);
          }
        }
        checked.add(key);
      }
    }
    assert.equal(e.headAfter.commit, head);
    assert.equal(e.after.index, index);
  }
  assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), head);
  assert.equal(git(repo, ['write-tree']).trim(), index);
  const state = git(repo, ['status', '--porcelain', '-z']).split('\0').filter(Boolean);
  if (rows.at(-1).name === 'bulk') assert.equal(state.length, 0);
  if (rows.at(-1).edits === 10000 && rows.at(-1).code === 'C') {
    assert.deepEqual(state.filter(s => s.startsWith(' M ')), Array.from({ length: 9999 }, (_, i) => ' M ' + file(i + 1)));
  }
}

function csv(path, rows) {
  const keys = [...new Set(rows.flatMap(r => Object.keys(r)))];
  const field = v => /[",\n]/.test(String(v)) ? '"' + String(v).replaceAll('"', '""') + '"' : v;
  writeFileSync(path, [keys.join(','), ...rows.map(r => keys.map(k => field(r[k])).join(','))].join('\n') + '\n');
}

const summaryMetrics = ['ui_ms', 'diff_ms', 'counts_backend_ms', 'counts_ui_ms', 'action_processes', 'undo_processes', 'undo_ms', 'non_git_ms',
  'pre_status', 'refresh_status', 'background_status', 'background_ms', 'fast_import'];

function summarize(rows) {
  const result = {};
  for (const [key, list] of Object.entries(Object.groupBy(rows, r => [r.name, r.mode, r.code].join('/')))) {
    result[key] = {};
    for (const metric of summaryMetrics) {
      const values = list.map(r => r[metric]).filter(Number.isFinite);
      if (values.length) result[key][metric] = stats(values);
    }
  }
  return result;
}

function pairedMetric(pairs, metric) {
  const excluded = [], a = [], b = [];
  for (const { block, commit_number, A, B } of pairs) {
    const invalid = [];
    if (!Number.isFinite(A[metric])) invalid.push('A');
    if (!Number.isFinite(B[metric])) invalid.push('B');
    if (invalid.length) excluded.push({ block, commit_number, reason: 'invalid ' + invalid.join('+') });
    else {
      a.push(A[metric]);
      b.push(B[metric]);
    }
  }
  const summary = values => {
    const { p50, p95 } = stats(values);
    return { min: Math.min(...values), p50, ...(p95 !== undefined && { p95 }), max: Math.max(...values) };
  };
  const sample = a.length ? { n: a.length, A: summary(a), B: summary(b) } : { reason: 'No valid measurements' };
  return { excluded_count: excluded.length, excluded, ...sample };
}

function pairIssue(left, right) {
  if (!left && !right) return 'missing A+B';
  if (!left || !right) return left ? 'missing B' : 'missing A';
  if (left.length > 1 && right.length > 1) return 'duplicate A+B';
  if (left.length !== 1 || right.length !== 1) return left.length !== 1 ? 'duplicate A' : 'duplicate B';
  const A = left[0], B = right[0];
  if ([A, B].some(r => !r.patch_hash || !Number.isSafeInteger(r.patch_bytes) || r.patch_bytes <= 0)) return 'invalid patch';
  const inputs = ['patch_hash', 'patch_bytes', 'path', 'reverse', 'edits', 'tracked', 'extra'];
  if (inputs.some(field => A[field] !== B[field])) return 'different input';
}

export function pairedCommits(before, after, series, blocks) {
  const key = r => [r.name, r.block, r.commit_number].join('/');
  const group = rows => Object.groupBy(rows.filter(r => r.mode === 'warm' && r.code === 'C'), key);
  const a = group(before), b = group(after);
  const result = {};
  for (const { name, warm } of series) {
    const excluded = [], pairs = [];
    const count = [...warm].filter(code => code === 'C').length;
    let warmups = 0;
    // Visit planned slots, including gaps in both files, in original click order.
    for (let block = 0; block < blocks; block++) {
      for (let commit_number = 1; commit_number <= count; commit_number++) {
        const id = key({ name, block, commit_number });
        let reason = pairIssue(a[id], b[id]);
        if (!reason && warmups < 3) {
          reason = 'warmup';
          warmups++;
        }
        if (reason) excluded.push({ block, commit_number, reason });
        else pairs.push({ block, commit_number, A: a[id][0], B: b[id][0] });
      }
    }
    const metrics = {};
    for (const metric of [...summaryMetrics, 'action_ms', 'secrets_ms', 'secrets_processes']) {
      metrics[metric] = pairedMetric(pairs, metric);
    }
    result[name] = { excluded_count: excluded.length, excluded, metrics };
  }
  return result;
}

export function compare(before, after) {
  const rows = [];
  for (const scenario of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[scenario] ?? {}, b = after[scenario] ?? {};
    for (const metric of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const left = a[metric], right = b[metric];
      const delta = left && right ? right.p50 - left.p50 : undefined;
      rows.push({ scenario, metric, n_before: left?.n ?? 0, n_after: right?.n ?? 0,
        p50_before: left?.p50, p50_after: right?.p50, delta,
        improvement_pct: left?.p50 && right ? +(-100 * delta / left.p50).toFixed(2) : undefined,
        p95_before: left?.p95, p95_after: right?.p95 });
    }
  }
  return rows;
}

function report(run) {
  const rows = run.rows;
  csv(join(run.dir, 'measurements.csv'), rows);
  const summary = summarize(rows);
  save(join(run.dir, 'summary.json'), summary);
  return summary;
}

async function session(run, dir, series, pairedRun, block) {
  const { binary } = run;
  const repos = new Map();
  const cli = [];
  for (const s of series) {
    if (repos.has(s.repo)) continue;
    const repo = join(dir, s.repo);
    if (!existsSync(repo)) fixture(repo, s);
    if (s.repo.startsWith('control')) controls(repo, cli);
    if (s.edits === 10000 && !pairedRun) writeEdits(repo, 10000);
    repos.set(s.repo, { repo, entries: new Map(), rows: [] });
  }
  if (cli.length) {
    csv(join(dir, 'cli.csv'), cli);
    const groups = Object.groupBy(cli.filter(r => r.i || r.step === 'commit'), r => [r.repo, r.phase, r.step].join('/'));
    save(join(dir, 'cli.json'), Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, stats(v.map(r => r.ms))])));
  }
  const first = series[0];
  const trace = first.trace;
  let previous;
  const extra = (repo, on) => {
    const path = join(repo, 'untracked.txt');
    if (on) {
      if (!existsSync(path)) writeFileSync(path, 'extra\n', { flag: 'wx' });
    }
    else if (existsSync(path)) unlinkSync(path);
  };
  if (pairedRun) extra(repos.get(first.repo).repo, first.extra);
  await launch(dir, binary, repos.get(first.repo).repo, trace, async js => {
    for (const s of series) {
      console.log(run.version, block, s.name);
      const { repo, entries, rows } = repos.get(s.repo);
      const changed = previous !== repo;
      let open = changed ? repo : null;
      async function perform(steps) {
        const batchRows = [];
        try {
          await batch(js, open, changed && !!previous && !!open, steps, batchRows);
        } finally {
          rows.push(...batchRows.map(row => ({ ...row, name: s.name, edits: s.edits, extra: s.extra, tracked: tracked(s), block, trace })));
          save(join(dir, s.repo + '-clicks.json'), rows);
          collect(repo, entries);
        }
        open = null;
      }
      if (pairedRun) {
        await perform([...jobs(s, s.cold, 'cold'), ...jobs(s, 'U', 'setup')]);
        await perform(jobs(s, s.burst, 'burst'));
        await sleep(s.edits === 10000 ? 2000 : 600);
        const warm = jobs(s, s.warm, 'warm', block);
        const split = commitPairsStart(warm);
        await perform(warm.slice(0, split));
        for (let i = split; i < warm.length; i += 2) {
          if (i !== split) {
            const reverse = (s.edits === 10000) !== ((i - split) % 4 === 2);
            warm[i].reverse = warm[i + 1].reverse = reverse;
            writeFileSync(join(repo, 'a.txt'), reverse ? original : edited);
            await sleep(900);
          }
          await perform(warm.slice(i, i + 2));
        }
      } else {
        extra(repo, s.extra);
        if (s.name === 'bulk-heavy-more' || s.name === 'bulk-heavy-back') {
          writeFileSync(join(repo, 'a.txt'), s.name.endsWith('back') ? original : edited);
          await sleep(900);
        }
        if (s.warmup) await perform(jobs(s, 'S', 'setup'));
        const actions = jobs(s, s.codes, 'replay');
        if (s.name === 'bulk-heavy-back') {
          await perform(actions.splice(0, 8));
          writeFileSync(join(repo, 'a.txt'), edited);
          await sleep(900);
        }
        await perform(actions);
      }
      previous = repo;
    }
    await sleep(2000);
    if (trace) {
      const calls = await js('commitPerf.calls');
      assert.ok(calls.some(c => c.cmd === 'perform_action' && c.end));
      csv(join(dir, 'ipc.csv'), calls);
    }
  });
  for (const { repo, entries, rows } of repos.values()) {
    collect(repo, entries);
    const events = [...entries.values()].sort((a, b) => a.time - b.time);
    const prior = run.history.get(repo) ?? [];
    const sequence = [...prior, ...rows];
    validate(repo, sequence);
    run.history.set(repo, sequence);
    for (const [i, row] of rows.entries()) {
      if (row.mode === 'setup') continue;
      const { before, expected, filter, fast, subject, last, ...record } = row;
      run.rows.push({ ...record, ...details(row, events, rows[i + 1]?.wall ?? Infinity) });
    }
  }
  report(run);
}

export function buildRevision(sha, commit, patchHash) {
  const short = commit.split(', ')[0];
  assert.ok(/^[0-9a-f]{7,40}$/.test(short) && sha.startsWith(short), 'Binary revision differs from checkout');
  assert.equal(commit, patchHash ? short + ', modified' : short, 'Binary and checkout disagree about local changes');
}

// Record a digest, never the source patch or local settings. Build info embeds only a short SHA.
function sourcePatch(binary) {
  const paths = ['app/src', 'app/src-tauri', 'app/package.json', 'app/package-lock.json',
    'app/index.html', 'app/vite.config.ts', 'crates', 'Cargo.toml', 'Cargo.lock'];
  const patch = git(root, ['diff', '--no-ext-diff', '--binary', 'HEAD', '--', ...paths]);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths]).split('\0').filter(Boolean);
  if (!patch && !untracked.length) return null;
  const changed = git(root, ['diff', '--name-only', '-z', 'HEAD', '--', ...paths]).split('\0').filter(Boolean);
  for (const path of changed.concat(untracked)) {
    if (existsSync(join(root, path))) assert.ok(statSync(join(root, path)).mtimeMs <= statSync(binary).mtimeMs,
      'Source changed after the build, rebuild the candidate');
  }
  const digest = createHash('sha256').update(patch);
  for (const path of untracked) digest.update(path).update(hash(join(root, path)));
  return digest.digest('hex');
}

function prepare(version, sha, source, options, series, order, patchHash) {
  const parent = join(root, 'target/commit-perf', sha);
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, options.suite + '-'));
  const binary = join(dir, bundle, executable);
  cpSync(source, join(dir, bundle), { recursive: true, verbatimSymlinks: true });
  const build = JSON.parse(execFileSync(binary, ['--build-info'], { env, encoding: 'utf8' }));
  buildRevision(sha, build.commit, patchHash);
  const manifest = {
    build, patchHash, sha, version, suite: options.suite, started: new Date().toISOString(), order, series, pauses,
    platform: process.platform, arch: process.arch, release: release(), node: process.version,
    git: git(root, ['--version']).trim(), gitEnv, window: [1360, 860],
    binary: join(bundle, executable), binaryHash: hash(binary), driverHash: hash(script),
    scenarioHash: hash(join(root, 'app/e2e/commitPerf.mjs')), bridge: mcpTestIdentifier,
    scope: 'Synthetic Git only. Log intervals are wall-clock unions. counts_backend_ms excludes superseded reads. counts_ui_ms observes the visible target of paired index writes.',
    requested: options.series ?? 'all',
    setup: 'Initial Stage before small/busy U. Paired cold S then setup U, burst, warm and alternating SC from identical edits.',
    externalEditPause: 900, burstSettle: { normal: 600, heavy: 2000 }, sessionSettle: 2000, retries: 0, status: 'running',
  };
  console.log(version, dir);
  save(join(dir, 'manifest.json'), manifest);
  return { version, dir, binary, manifest, rows: [], history: new Map() };
}

export function selectSeries(all, requested) {
  const pairedRun = all === paired;
  const names = requested?.split(',') ?? all.map(s => s.name);
  assert.ok(names.every(name => all.some(s => s.name === name)), 'Unknown series');
  return all.filter((s, i) => names.includes(s.name) || (!pairedRun &&
    all.slice(i + 1).some(later => later.repo === s.repo && names.includes(later.name))));
}

async function main() {
  const { values } = parseArgs({ options: {
    suite: { type: 'string' }, binary: { type: 'string' }, series: { type: 'string' },
    baseline: { type: 'string' }, blocks: { type: 'string', default: '4' },
  } });
  assert.ok(['replay', 'paired'].includes(values.suite), 'Use --suite replay or --suite paired');
  const pairedRun = values.suite === 'paired';
  const blocks = pairedRun ? Number(values.blocks) : 1;
  assert.ok(Number.isInteger(blocks) && blocks >= 1);
  const all = pairedRun ? paired : replay;
  const series = selectSeries(all, values.series);
  const sha = git(root, ['rev-parse', 'HEAD']).trim();
  const source = resolve(values.binary ?? join(root, 'target/tauri-mcp/release/bundle/macos', bundle));
  const order = schedule(values.baseline ? ['A', 'B'] : ['A'], blocks);
  requireMcpServer();
  const runs = {};
  if (values.baseline) {
    const path = resolve(values.baseline);
    const base = JSON.parse(readFileSync(path));
    assert.match(base.sha, /^[a-f0-9]{40}$/);
    const saved = join(dirname(path), bundle);
    assert.equal(hash(join(saved, executable)), base.binaryHash, 'Baseline binary changed');
    runs.A = prepare('A', base.sha, saved, values, series, order, base.patchHash ?? null);
  }
  const key = values.baseline ? 'B' : 'A';
  runs[key] = prepare(key, sha, source, values, series, order, sourcePatch(join(source, executable)));
  try {
    for (const run of Object.values(runs)) await launch(run.dir, run.binary, null, false);
    for (const { version, block } of order) {
      const run = runs[version];
      if (pairedRun) {
        for (const s of series) {
          const dir = join(run.dir, 'block-' + block + '-' + s.name);
          mkdirSync(dir);
          await session(run, dir, [s], true, block);
        }
      } else {
        for (const trace of [true, false]) {
          const batch = series.filter(s => s.trace === trace);
          if (batch.length) await session(run, run.dir, batch, false, 0);
        }
      }
    }
    if (runs.B) {
      const differences = compare(summarize(runs.A.rows), summarize(runs.B.rows));
      csv(join(runs.B.dir, 'comparison.csv'), differences);
      if (pairedRun) save(join(runs.B.dir, 'paired-commits.json'), pairedCommits(runs.A.rows, runs.B.rows, series, blocks));
      runs.B.manifest.baseline = runs.A.dir;
    }
    for (const run of Object.values(runs)) {
      run.manifest.status = 'complete';
      console.log(run.version, run.rows.length, 'verified clicks');
    }
  } catch (error) {
    for (const run of Object.values(runs)) {
      run.manifest.status = 'failed';
      run.manifest.error = error.message;
    }
    throw error;
  } finally {
    for (const run of Object.values(runs)) {
      run.manifest.finished = new Date().toISOString();
      run.manifest.samples = run.rows.length;
      save(join(run.dir, 'manifest.json'), run.manifest);
    }
  }
}

if (resolve(process.argv[1] ?? '') === script) await main();
