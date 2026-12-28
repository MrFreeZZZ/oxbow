// Read the working tree, including Oxbow's local, gitignored documentation.
import { execFileSync } from 'node:child_process';
import { existsSync, globSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';

const { marked } = createRequire(new URL('../app/package.json', import.meta.url))('marked');
const localDocs = ['AGENTS.md', 'CLAUDE.md', 'docs/maintenance.md', 'docs/project-context.md', 'docs/changelog.md',
  'docs/architecture.md', 'docs/design-system.md', 'docs/testing/acceptance.md', 'docs/testing/open-checks.md'];

const reviewRules = [
  [/^(app\/|crates\/)/, ['README.md', 'docs/architecture.md', 'docs/testing/acceptance.md', 'docs/testing/open-checks.md']],
  [/^(app\/(src\/|mockups\/|tests\/|assets\/|public\/)|scripts\/(mockups|build-icons))/, ['docs/design-system.md']],
  [/user_?commands?|settingsCommands/i, ['docs/user-commands.md']],
  [/updates?[-_.\/]|updater|release|versioning|distribution|publish/i, ['docs/testing/updater.md', 'README.md']],
  [/macos-(runner|package)|\.github\/workflows\//, ['docs/macos-runner.md', 'docs/testing/macos-runner.md']],
  [/perf|bench|speed|\/examples\//i, ['docs/performance/speed.md', 'docs/performance/measuring-reads.md']],
  [/theme|Cargo\.|package(-lock)?\.json/i, ['THIRD-PARTY-NOTICES.txt']],
  [/trust|secrets|security/i, ['SECURITY.md']],
  [/^(scripts\/|\.github\/|rust-toolchain|Cargo\.)/, ['docs/architecture.md']],
  [/^scripts\/check(?:\.sh|-docs\.)/, ['README.md', 'AGENTS.md', 'docs/maintenance.md']],
];

export function reviewDocs(files) {
  const docs = new Set();
  for (const file of files) {
    docs.add('CLAUDE.md');
    docs.add('docs/project-context.md');
    docs.add('docs/changelog.md');
    for (const [pattern, names] of reviewRules) {
      if (pattern.test(file)) for (const name of names) docs.add(name);
    }
  }
  return [...docs].sort();
}

function parsePage(file, text) {
  const anchors = new Set(), links = [];
  const tokens = marked.lexer(text, { gfm: true });
  marked.walkTokens(tokens, token => {
    if (token.type === 'heading') {
      const slug = token.text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/<[^>]+>/g, '')
        .toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-');
      let id = slug;
      for (let n = 1; anchors.has(id); n++) id = slug + '-' + n;
      anchors.add(id);
    }
    if (token.type === 'link' || token.type === 'image') links.push(token.href);
    if (token.type === 'html') {
      for (const [, attr, value] of token.text.matchAll(/\s(href|src|srcset|id|name)=["']([^"']+)["']/gi)) {
        if (/^(id|name)$/i.test(attr)) anchors.add(value);
        else if (attr.toLowerCase() === 'srcset') {
          for (const item of value.split(',')) links.push(item.trim().split(/\s+/)[0]);
        } else links.push(value);
      }
    }
    // Plans and design specs can name files that have yet to be created.
    if (token.type === 'codespan' && !file.startsWith('docs/superpowers/') &&
        /^(app|scripts|crates|docs|\.github)\/[\w./-]+$/.test(token.text)) links.push('/' + token.text);
  });
  return { text, links, anchors };
}

const buildGuides = new Set(['docs/macos-runner.md', 'docs/macos-signing-setup.md', 'docs/maintenance.md']);

function checkLinks(root, pages, errors) {
  let checked = 0;
  for (const [file, { links }] of pages) {
    for (const link of links) {
      if (!link || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(link)) continue;
      checked++;
      const [path, fragment = ''] = link.split('#', 2);
      let name, anchor;
      try {
        name = decodeURIComponent(path.split('?')[0]);
        anchor = decodeURIComponent(fragment);
      } catch {
        errors.push(file + ': invalid URL encoding in ' + link);
        continue;
      }
      const target = resolve(root, name ? (name.startsWith('/') ? '.' + name : join(dirname(file), name)) : file);
      const key = relative(root, target).split(sep).join('/');
      // Local Mac guides reference the adjacent private checkout. Check only file
      // existence there, without reading its contents or following redirected paths.
      if (buildGuides.has(file) && /^\.\.\/oxbow-build\/(?:\.github\/workflows|docs|macos|scripts)\/[\w-]+\.\w+$/.test(key)) {
        if (!existsSync(target) || realpathSync(target) !== target || !statSync(target).isFile()) {
          errors.push(file + ': missing local target ' + link);
        }
        continue;
      }
      if (key === '..' || key.startsWith('../') || !existsSync(target) ||
          relative(root, realpathSync(target)).split(sep)[0] === '..') {
        errors.push(file + ': missing local target ' + link);
      } else if (anchor && pages.has(key) && !pages.get(key).anchors.has(anchor)) {
        errors.push(file + ': missing heading or anchor ' + link);
      } else if (/^L\d+(?:-L?\d+)?$/.test(anchor) && !pages.has(key) && statSync(target).isFile()) {
        const [from, to = from] = anchor.match(/\d+/g).map(Number);
        const lines = readFileSync(target, 'utf8').replace(/\n$/, '').split('\n').length;
        if (!from || to < from || to > lines) errors.push(file + ': invalid line range ' + link);
      }
    }
  }
  return checked;
}

function checkMap(root, text, errors) {
  const block = text.match(/^## Map\s+```[^\n]*\n([\s\S]*?)^```/m)?.[1];
  if (!block) return errors.push('CLAUDE.md: missing Map block');
  let folder = '';
  for (const line of block.split('\n')) {
    const match = line.match(/^(  )?(\S+)/);
    if (!match) continue;
    const [, nested, name] = match;
    if (!nested) folder = name.endsWith('/') ? name : '';
    const path = nested ? folder + name : name;
    if (!/[<*]/.test(path) && !existsSync(join(root, path))) errors.push('CLAUDE.md: missing map path ' + path);
  }
}

function checkVersions(root, pages, errors) {
  const read = path => readFileSync(join(root, path), 'utf8');
  const json = path => JSON.parse(read(path));
  const app = json('app/package.json');
  const rust = read('rust-toolchain.toml').match(/^channel\s*=\s*"([^"]+)"/m)?.[1];
  const versions = { Rust: rust, Node: app.engines.node.replace(/^>=/, ''), npm: app.engines.npm.replace(/^>=/, '') };
  for (const file of ['README.md', 'docs/architecture.md', 'docs/macos-runner.md']) {
    const text = pages.get(file)?.text;
    if (!text) continue;
    for (const [, name, version] of text.matchAll(/\b(Rust|Node|npm)(?:\.js)?\s+[`≥]*(\d+\.\d+\.\d+)/g)) {
      if (versions[name] !== version) errors.push(file + ': ' + name + ' ' + version + ', expected ' + versions[name]);
    }
  }
  for (const dir of ['app', 'scripts/tauri-mcp']) {
    if (!existsSync(join(root, dir, 'package.json'))) continue;
    const manifest = json(dir + '/package.json');
    const lock = json(dir + '/package-lock.json').packages;
    for (const group of ['dependencies', 'devDependencies']) {
      const expected = manifest[group] ?? {}, actual = lock[''][group] ?? {};
      for (const name of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
        const locked = lock['node_modules/' + name]?.version;
        if (expected[name] !== actual[name] || !locked ||
            (/^\d+\.\d+\.\d+$/.test(expected[name]) && expected[name] !== locked)) {
          errors.push(dir + '/package-lock.json: dependency out of sync: ' + name);
        }
      }
    }
  }
  const packages = json('app/package-lock.json').packages;
  const pins = {
    TypeScript: packages['node_modules/typescript']?.version,
    'svelte-check': packages['node_modules/svelte-check']?.version,
    Marked: packages['node_modules/marked']?.version,
    'vscode-textmate': packages['node_modules/vscode-textmate']?.version,
    'Material Icon Theme': packages['node_modules/material-icon-theme']?.version,
  };
  if (existsSync(join(root, 'scripts/tauri-mcp/package-lock.json'))) {
    const mcp = json('scripts/tauri-mcp/package-lock.json').packages;
    pins.Zod = mcp['node_modules/zod']?.version;
    const server = mcp['node_modules/@hypothesi/tauri-mcp-server']?.version;
    const documented = pages.get('docs/project-context.md')?.text.match(/tauri-mcp\/package-lock\.json\) (\d+\.\d+\.\d+)/)?.[1];
    if (documented && documented !== server) errors.push('docs/project-context.md: expected MCP ' + server);
  }
  // Use the resolved direct dependency when several versions share the same crate name.
  if (existsSync(join(root, 'Cargo.lock'))) {
    const blocks = read('Cargo.lock').split('[[package]]');
    const versions = new Map(blocks.map(block => block.match(/name = "([^"]+)"\s+version = "([^"]+)"/)?.slice(1))
      .filter(Boolean));
    for (const block of blocks.filter(block => /name = "oxbow-(app|core)"/.test(block))) {
      for (const [, name, version] of block.matchAll(/^ "([\w-]+)(?: ([\w.+-]+))?",/gm)) {
        pins[name] = version ?? versions.get(name);
      }
    }
  }
  if (existsSync(join(root, 'THIRD-PARTY-NOTICES.txt'))) {
    const notices = read('THIRD-PARTY-NOTICES.txt');
    for (const [, name, version] of notices.matchAll(/\b(Marked|vscode-textmate|Material Icon Theme|json-strip-comments|zip|plist|sha2|uuid|rustix|windows|windows-sys) (\d+\.\d+\.\d+)/g)) {
      if (version !== pins[name]) errors.push('THIRD-PARTY-NOTICES.txt: ' + name + ' ' + version + ', expected ' + (pins[name] ?? 'no pin'));
    }
  }
  for (const [file, { text }] of pages) {
    if (file !== 'docs/project-context.md' && !file.startsWith('docs/superpowers/')) continue;
    for (const [, name, version] of text.matchAll(/\b(TypeScript|svelte-check|Zod|ureq|keyring|keyring-core|windows-sys) (\d+\.\d+\.\d+)/g)) {
      if (version !== pins[name]) errors.push(file + ': ' + name + ' ' + version + ', expected ' + (pins[name] ?? 'no pin'));
    }
  }
}

function checkChangelog(git, text, errors) {
  const fail = message => errors.push('docs/changelog.md: ' + message);
  const header = text.match(/^Список сверен (?:.+ )?с `preview` на `([a-f0-9]{7,40})`(?: и `oxbow-build\/main` на `[a-f0-9]{7,40}`)?\. Текущий релиз — `(v\d+\.\d+\.\d+)` \(`([a-f0-9]{7,40})`\)/m);
  if (!header) return fail('invalid Список сверен header');
  const [, checked, tag, released] = header;
  if (!git('rev-parse', 'HEAD').startsWith(checked)) fail('Список сверен is behind HEAD ' + git('rev-parse', '--short', 'HEAD'));
  const sections = text.split(/^## /m).slice(1);
  if (!/^Unreleased\s*$/.test(sections[0]?.split('\n')[0])) return fail('missing Unreleased');
  const section = sections[0];
  if (text.match(/^## (v\d+\.\d+\.\d+)\b/m)?.[1] !== tag) fail('wrong first release heading for ' + tag);
  const ref = 'refs/tags/' + tag;
  if (!git('tag', '--list', tag)) return fail('cannot verify missing local tag ' + tag);
  if (!git('rev-parse', ref + '^{commit}').startsWith(released)) fail('wrong release SHA for ' + tag);
  const commits = git('rev-list', ref + '..HEAD').split('\n').filter(Boolean);
  const pending = new Set(commits);
  for (const [, sha] of section.matchAll(/^- `([0-9a-f]{7,40})`/gm)) {
    const matches = commits.filter(commit => commit.startsWith(sha));
    if (matches.length !== 1 || !pending.delete(matches[0])) fail('duplicate, ambiguous or unexpected Unreleased SHA ' + sha);
  }
  for (const sha of pending) fail('missing Unreleased entry ' + sha.slice(0, 10));
}

export function audit(directory, base, env = process.env) {
  const root = realpathSync(directory);
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trimEnd();
  const files = globSync(['**/*.[mM][dD]', '.github/**/*.[mM][dD]'], {
    cwd: root, exclude: ['**/node_modules', '**/target', '**/dist', 'release-assets'],
  }).filter(file => statSync(join(root, file)).isFile())
    .map(file => file.split(sep).join('/')).sort();
  const pages = new Map(files.map(file => [file, parsePage(file, readFileSync(join(root, file), 'utf8'))]));
  const errors = [];
  const local = localDocs.some(file => pages.has(file));
  for (const file of ['README.md', 'SECURITY.md', ...(local ? localDocs : [])]) {
    if (!pages.has(file)) errors.push('missing required document ' + file);
  }
  const checked = checkLinks(root, pages, errors);
  if (pages.has('CLAUDE.md')) checkMap(root, pages.get('CLAUDE.md').text, errors);
  checkVersions(root, pages, errors);
  if (pages.has('docs/changelog.md')) checkChangelog(git, pages.get('docs/changelog.md').text, errors);

  // The explicit base lets a reviewer cover commits already on preview.
  const refs = git('for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin').split('\n');
  const ref = base ?? ['refs/heads/preview', 'refs/remotes/origin/preview', 'refs/heads/main', 'refs/remotes/origin/main']
    .find(candidate => refs.includes(candidate)) ?? 'HEAD';
  const start = !base && git('rev-parse', '--is-shallow-repository') === 'true'
    ? 'HEAD' : git('merge-base', 'HEAD', git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}'));
  const paths = [
    git('diff', '--name-only', '--no-renames', '-z', start, '--'),
    git('diff', '--cached', '--name-only', '--no-renames', '-z', '--'),
    git('ls-files', '-z', '--others', '--exclude-standard'),
  ].flatMap(list => list.split('\0').filter(Boolean));
  return { errors, local, checked, files: files.length, review: reviewDocs(paths) };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--base')) {
    console.error('Usage: node scripts/check-docs.mjs [--base <revision>]');
    process.exitCode = 2;
  } else {
    const result = audit(join(import.meta.dirname, '..'), args[1]);
    console.log('Docs: ' + result.files + ' files, ' + result.checked + ' local references' +
      (result.local ? '' : ' (public checkout only, local notes absent)'));
    if (result.review.length) console.log('Review for this diff: ' + result.review.join(', '));
    for (const error of result.errors) console.error(error);
    if (result.errors.length) process.exitCode = 1;
  }
}
