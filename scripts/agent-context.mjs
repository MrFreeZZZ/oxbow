// Run from the checkout root. Print only the requested sections of local guides.
import { lstatSync, readFileSync } from 'node:fs';

const claude = 'CLAUDE.md';
const project = 'docs/project-context.md';
const design = 'docs/design-system.md';
const maintenance = 'docs/maintenance.md';
const groups = {
  start: [[project, '', 'Договорённости'], [claude, '', 'Code rules']],
  git: [[claude, 'Branches and releases']],
  check: [[claude, 'Checking']],
  ui: [[claude, 'UI rules'], [design, 'Перед разработкой', 'Интерактивные макеты']],
  docs: [[maintenance, 'Перед завершением задачи', 'Карта документов'], [claude, 'Keeping this file current']],
};

function sections(file, titles) {
  const parts = [[]];
  let fence;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (fence) {
      if (fence.test(line)) fence = undefined;
    } else {
      const marker = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[1];
      if (marker) fence = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \t]*$`);
      if (line.startsWith('## ')) parts.push([]);
    }
    parts.at(-1).push(line);
  }
  return titles.map(title => {
    if (!title) return parts[0].join('\n').trim();
    const matches = parts.filter(part => part[0] === '## ' + title);
    if (matches.length !== 1) throw new Error(`Check ${file} manually: expected one heading "${title}"`);
    return matches[0].join('\n').trim();
  });
}

function cleanup() {
  const stamp = lstatSync('target/.last-cleanup', { throwIfNoEntry: false });
  if (stamp) {
    const age = Date.now() - stamp.mtimeMs;
    if (!stamp.isFile() || age < 0) throw new Error('Check target/.last-cleanup manually');
    if (age < 86400000) return 'Cleanup already checked within 24 hours.';
  }
  return readFileSync('docs/target-cleanup.md', 'utf8').trim();
}

try {
  const args = process.argv.slice(2);
  const output = [];
  for (const key of new Set(args.length ? args : ['start'])) {
    if (key === 'cleanup') output.push(cleanup());
    else if (Object.hasOwn(groups, key)) {
      for (const [file, ...titles] of groups[key]) {
        output.push(...sections(file, titles));
      }
    } else throw new Error('Usage: node scripts/agent-context.mjs [start|git|check|ui|docs|cleanup ...]');
  }
  console.log(output.join('\n\n'));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
