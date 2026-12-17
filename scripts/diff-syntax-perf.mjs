// macOS, MCP debug build. Run from the checkout root:
// node scripts/diff-syntax-perf.mjs --binary '.../Oxbow MCP Test.app' --rounds 20
// Pass --reference target/.../reference.json on candidates to require exact matches.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { launch, stats } from './commit-perf.mjs';
import { installSyntax, observe, validateSample } from '../app/e2e/diffSyntaxPerf.mjs';
import { mcpTestIdentifier, requireMcpServer } from './tauri-mcp.mjs';

const { values } = parseArgs({ options: {
  diagnostic: { type: 'boolean', default: false }, 'expect-engine': { type: 'string' },
  'return-delay-ms': { type: 'string', default: '0' },
  profile: { type: 'string', default: 'debug' }, scenarios: { type: 'string' },
  binary: { type: 'string' }, rounds: { type: 'string', default: '20' }, reference: { type: 'string' },
} });
const expectEngine = values['expect-engine'];
const returnDelayMs = Number(values['return-delay-ms']);
assert(expectEngine === undefined || ['javascript', 'oniguruma', 'rust'].includes(expectEngine));
assert(Number.isSafeInteger(returnDelayMs) && returnDelayMs >= 0);
const all = ['cold', 'reopen', 'switch', 'switch-small', 'tab', 'evicted', 'expired', 'worker-reset'];
const scenarios = values.scenarios?.split(',') ?? all;
assert(scenarios[0] === 'cold' && scenarios.every(s => all.includes(s)), 'Start with cold, then choose from ' + all);
assert(['debug', 'release'].includes(values.profile));
const rounds = Number(values.rounds);
assert(Number.isSafeInteger(rounds) && rounds > 0);
const binary = resolve(values.binary, 'Contents/MacOS/oxbow');
const dir = mkdtempSync(resolve('target/diff-syntax-perf-'));
console.log(dir);
const save = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data) + '\n');
const repo = join(dir, 'fixture'), other = join(dir, 'other');
const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trimEnd();
const revision = '1441ec9e052e69159242789ee6aaf98582ba1258';
const path = 'app/e2e/browse-commit-search.mjs';
const theme = 'vscode-2026/dark';
const settings = {
  'oxbow.theme.detectSystem': false, 'oxbow.theme.manual': theme, 'oxbow.diff.layout': 'split',
  'oxbow.diff.files': 'expanded', 'oxbow.diff.contextLines': 5, 'oxbow.diff.wrap': true,
};

function fixture() {
  for (const cwd of [repo, other]) {
    git(dir, 'init', '-q', '-b', 'preview', cwd);
    git(cwd, 'config', 'user.name', 'Bench');
    git(cwd, 'config', 'user.email', 'qa@example.invalid');
  }
  git(other, 'commit', '-qm', 'Second tab', '--allow-empty');
  git(repo, 'fetch', '-q', '--depth=2', process.cwd(), revision);
  git(repo, 'checkout', '-q', '-B', 'preview', 'FETCH_HEAD');
  for (let i = 0; i < 25; i++) {
    writeFileSync(join(repo, 'fill-' + String(i).padStart(2, '0') + '.mjs'), 'export const number = ' + i + ';\n');
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Cache pressure');
  writeFileSync(join(repo, 'small.mjs'), 'export const small = true;\n');
  git(repo, 'add', 'small.mjs');
  git(repo, 'commit', '-qm', 'Small switch');
  writeFileSync(join(repo, 'probe.mjs'), 'export const probe = true;\n');
  git(repo, 'add', 'probe.mjs');
  git(repo, 'commit', '-qm', 'Worker probe');
  git(repo, 'commit', '-qm', 'Empty start', '--allow-empty');
}
fixture();
const revisions = [git(repo, 'rev-parse', revision + '^'), revision];
const files = git(repo, 'diff', '--name-only', ...revisions).split('\n');
assert.equal(files.length, 16);
const blobText = blob => execFileSync('git', ['cat-file', 'blob', blob], { cwd: repo, env, encoding: 'utf8' });
const sides = revisions.map((rev, index) => {
  const blob = git(repo, 'rev-parse', rev + ':' + path);
  const text = blobText(blob), lines = text.split('\n'), offsets = [0];
  for (const line of lines) offsets.push(offsets.at(-1) + line.length + 1);
  return { name: index ? 'right' : 'left', blob, text, lines, offsets };
});
const blobPaths = values.diagnostic ? {} : undefined;
if (blobPaths) {
  for (const change of git(repo, 'diff', '--raw', '--no-abbrev', revisions[0], 'HEAD').split('\n')) {
    const [meta, file] = change.split('\t');
    const [, , before, after] = meta.split(' ');
    blobPaths[before] = blobPaths[after] = file;
  }
}
const baseline = !values.reference;
const ink = JSON.parse(readFileSync('app/src/lib/diffSyntaxColors.json'));
const manifest = {
  checkoutSha: git('.', 'rev-parse', 'HEAD'), build: JSON.parse(execFileSync(binary, ['--build-info'], { env })),
  revisions, binary, binaryHash: createHash('sha256').update(readFileSync(binary)).digest('hex'),
  diagnostic: values.diagnostic, expectEngine, returnDelayMs,
  profile: values.profile, scenarios, arch: process.arch, settings, baseline, rounds, reference: values.reference,
};
save('manifest.json', manifest);

async function wait(js, expr, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await js(expr);
    if (value) return value;
    await sleep(50);
  }
  throw Error('MCP timeout: ' + expr);
}
async function call(js, expr) {
  await js('(window.out=null,(' + expr + ').then(value=>window.out={value},e=>window.out={error:String(e)}),true)');
  const result = await wait(js, 'window.out', 30000);
  if (result.error) throw Error(result.error);
  return result.value;
}
async function focus(js) {
  const { manageWindow } = await import(join(requireMcpServer(), '../driver/plugin-commands.js'));
  await manageWindow({ action: 'focus', windowId: 'main', appIdentifier: mcpTestIdentifier });
  await wait(js, '!document.hidden');
}
async function setup(js) {
  await wait(js, 'document.body.innerText.includes("Show file filters")');
  await focus(js);
  await call(js, '(async()=>{for(const [key,value] of Object.entries(' + JSON.stringify(settings) +
    '))await window.__TAURI_INTERNALS__.invoke("set_setting",{key,value});return true})()');
  await sleep(400);
  const size = await js('[innerWidth,innerHeight,devicePixelRatio]');
  if (manifest.size) assert.deepEqual(size, manifest.size);
  manifest.size = size;
  save('manifest.json', manifest);
  await js('((' + installSyntax + ')(' + JSON.stringify({ repo, other, path, sides, ink, returnDelayMs, blobPaths }) + ',' + observe + '),true)');
}

const reference = {};
await launch(dir, binary, repo, false, async js => {
  await setup(js);
  for (const file of files) for (const rev of revisions) {
    const blob = git(repo, 'rev-parse', rev + ':' + file);
    const pass = await call(js, 'fullPass(...' + JSON.stringify([file, blobText(blob), theme]) + ')');
    reference[blob] = { file, ...pass };
  }
});
save('reference.json', reference);
const expected = { theme: 'dark' };
const oracle = baseline ? reference : JSON.parse(readFileSync(values.reference));
for (const [blob, pass] of Object.entries(reference)) {
  const expected = oracle[blob].ranges;
  assert(pass.ranges.length === expected.length && pass.ranges.every((value, i) => value === expected[i]),
    pass.file + ' ' + blob + ' differs from reference');
}
const total = Object.values(reference).reduce((sum, pass) => sum + pass.ranges.length / 3, 0);
console.log('Full ranges', total);
assert.equal(total, 195518);
// Pinned to the full successful JS pass on 87164f1, including UTF-16 offsets and styles.
const digest = createHash('sha256').update(JSON.stringify(Object.values(reference).map(x => x.ranges))).digest('hex');
assert.equal(digest, 'bc332b293aab128bc7f91d100c770e9a677bd666e6153ff8a64234e3ee972475');
for (const side of sides) {
  const { name, blob, offsets } = side;
  const { ranges } = oracle[blob];
  side.prefix = [];
  expected[name] = [];
  for (let i = 0; i < ranges.length; i += 3) {
    if (ranges[i] >= offsets[30]) break;
    side.prefix.push(...ranges.slice(i, i + 3));
    if (ranges[i] >= offsets[18]) expected[name].push(ranges.slice(i, i + 3));
  }
}

const rows = [];
await launch(dir, binary, repo, false, async js => {
  let retry = 0;
  for (let round = 1; round <= rounds;) {
    if (round > 1 || retry) {
      await js('(setTimeout(()=>location.reload(),5),true)');
      await sleep(450);
    }
    await setup(js);
    const attempt = [];
    for (const scenario of scenarios) {
      if (scenario === 'expired') await sleep(10300);
      if (await js('document.hidden')) await focus(js);
      const args = JSON.stringify([scenario === 'expired' ? 'reopen' : scenario, expected]);
      const sample = await call(js, 'measureDiffSyntax(...' + args + ')').catch(e => ({ error: e.message }));
      const row = { ...sample, round, retry, scenario };
      validateSample(row, { theme, expectEngine });
      appendFileSync(join(dir, 'samples.jsonl'), JSON.stringify(row) + '\n');
      console.log(round, row.scenario, row.text, row.both, row.exact, row.tokens, row.error ?? '');
      if (/^(Error: )?hidden$/.test(row.error) && retry < 3) break;
      assert(!row.error, JSON.stringify({ ...row, events: undefined }));
      attempt.push(row);
    }
    if (attempt.length !== scenarios.length) {
      retry++;
      continue;
    }
    rows.push(...attempt);
    retry = 0;
    round++;
  }
});
const summary = {};
for (const scenario of new Set(rows.map(r => r.scenario))) {
  const group = rows.filter(r => r.scenario === scenario);
  const metrics = summary[scenario] = { correct: group.filter(r => r.correct).length };
  for (const key of ['text', 'first', 'both', 'exact', 'frame', 'missingFrames', 'incorrectFrames']) {
    metrics[key] = stats(group.map(r => r[key]).filter(Number.isFinite));
  }
  metrics.afterText = stats(group.map(r => (r.exact ?? r.both) - r.text));
  metrics.worker = stats(group.map(r => r.jobs.reduce((ms, j) => ms + j.workerMs, 0)));
}
save('summary.json', summary);
