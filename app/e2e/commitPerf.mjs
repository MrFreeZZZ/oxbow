// Canonical order is launch order (the archive exports control-small before control-before).
export const replay = [
  ['small', 'SU'.repeat(6) + 'HhLlAa' + 'Hh'.repeat(4) + 'Ll'.repeat(4) + 'Aa'.repeat(3) + 'SC'.repeat(3), true],
  ['large', 'SU'.repeat(6) + 'Hh'.repeat(4) + 'AaAaSCSCSC'],
  ['busy', 'SU'.repeat(5) + 'Hh'.repeat(4) + 'Ll', true],
  ['busy-new', 'SU'.repeat(6)], ['busy-back', 'SU'.repeat(4)], ['busy-commit', 'HCSCSC'],
  ['bulk', 'Aa'.repeat(4) + 'AC'],
  ['control-before', 'SU'.repeat(4)], ['control-new', 'SU'.repeat(6)],
  ['control-back', 'SU'.repeat(4)], ['control-small', 'SUSUSUHhHhSC'],
  ['bulk-10k', 'SUSUSU'], ['bulk-10k-new', 'SUSUSU'], ['bulk-heavy-commit', 'SC'],
  ['bulk-heavy-more', 'HhHhHhLCSC'], ['bulk-heavy-back', 'HhHhHhSCLCSC'],
].map(([name, codes, warmup = false], i) => ({
  name, codes: warmup ? 'U' + codes : codes, warmup, trace: i < 7,
  repo: name.startsWith('bulk') ? 'bulk' : name.startsWith('busy') ? 'busy'
    : name.startsWith('control-') && name !== 'control-small' ? 'control' : name,
  edits: name.includes('small') || name === 'large' ? 3 : i >= 11 ? 10000 : 1200,
  extra: name.endsWith('-new') || ['bulk-heavy-commit', 'bulk-heavy-more'].includes(name),
}));

export const paired = replay.filter(s => ['small', 'large', 'busy', 'busy-new', 'bulk-10k', 'bulk-10k-new'].includes(s.name))
  .map(s => ({ ...s, trace: false, warmup: false, repo: s.name, cold: 'S',
    warm: 'SUHhLl'.repeat(5) + (!s.extra && s.edits < 10000 ? 'Aa'.repeat(5) : '') + 'SC'.repeat(5),
    burst: 'SU'.repeat(5) + 'Hh'.repeat(5) }));

export const pauses = { open: 180, summary: 350, normal: 450, commit: 600, bulk: 1200, heavy: 1550 };

export function verifyCommit({ previous, tree, subject, hash }, actual) {
  const width = hash === 'sha1' ? 40 : hash === 'sha256' ? 64 : 0;
  if (!width || typeof actual.sha !== 'string' || actual.sha.length !== width || !/^[a-f0-9]+$/.test(actual.sha) || actual.sha === previous || actual.parent !== previous ||
      actual.subject !== subject || actual.tree !== tree) throw Error('Unexpected commit SHA, parent, subject or tree');
}

// These functions also run inside WKWebView. Keep them free of imports.
export function checkTime(elapsed, description) {
  if (elapsed >= 8000) throw Error('8s timeout: ' + description);
}

export function ready({ code, path, tab, subject, expected }, state) {
  if (!state.active || state.tab !== tab || state.path !== path) return false;
  if (code === 'C') return !state.existed && state.subject === subject;
  if (!state.reverse) return false;
  if (code === 'H' || code === 'L') return state.next && !state.picked && state.diff === expected;
  return !state.source;
}

export function lineCounts(code, reverse, neighbor = false) {
  const full = neighbor ? '+1 −1' : reverse ? '+1 −3' : '+3 −1';
  if (code === 'H') return { staged: reverse ? '+0 −2' : '+2 −0', unstaged: '+1 −1' };
  if (code === 'L') return { staged: reverse ? '+0 −1' : '+1 −0', unstaged: reverse ? '+1 −2' : '+2 −1' };
  return 'SA'.includes(code) ? { staged: full } : { unstaged: full };
}

export function currentTab(repo, tab, current) {
  return tab?.dataset.tabPath === repo && current && current.id === tab.getAttribute('aria-controls') && current;
}

export function commitTarget(subject, value, button) {
  return subject === value && button?.isConnected && !button.disabled && button;
}

export function install(trace, pauses, ready, checkTime, lineCounts, currentTab, commitTarget) {
  const now = () => performance.now();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const active = () => document.querySelector('.repo-tab-view.active:not([hidden]):not([inert])');
  const enabled = button => Boolean(button?.isConnected && !button.disabled);
  const named = (scope, selector, name) =>
    [...scope.querySelectorAll(selector)].find(e => e.textContent.trim() === name);
  const input = (field, value) => {
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  async function wait(read, description) {
    const start = now();
    for (;;) {
      checkTime(now() - start, description);
      const value = read();
      if (value) return value;
      await frame();
    }
  }

  // The trace keeps only allowlisted command names and timestamps, never arguments or results.
  const calls = [];
  if (trace) {
    const tracked = new Set(['perform_action', 'working_snapshot', 'working_counts', 'working_diff_page', 'history', 'changelists']);
    const port = window.webkit.messageHandlers.ipc;
    const send = port.postMessage.bind(port);
    const pending = new Map();
    const callbacks = window.__TAURI_INTERNALS__.callbacks;
    const get = callbacks.get;
    port.postMessage = data => {
      if (typeof data === 'string') {
        const { cmd, callback, error } = JSON.parse(data);
        if (tracked.has(cmd)) {
          const call = { cmd, start: Date.now() };
          calls.push(call);
          const finish = () => {
            call.end = Date.now();
            pending.delete(callback);
            pending.delete(error);
          };
          pending.set(callback, finish);
          pending.set(error, finish);
        }
      }
      return send(data);
    };
    callbacks.get = function(id) {
      pending.get(id)?.();
      return get.call(this, id);
    };
  }

  let root;
  async function open(repo, switchTab) {
    if (switchTab) await window.__TAURI__.event.emitTo('main', 'menu-open', repo);
    root = await wait(() => {
      const tab = document.querySelector('.tab-button[aria-current=true]');
      return currentTab(repo, tab, active());
    }, 'active repository tab');
    await wait(() => root.querySelector('.row.worktree'), 'worktree');
    if (!root.querySelector('.row.worktree.picked[aria-expanded=true]')) root.querySelector('.row.worktree').click();
    await wait(() => root.querySelector('.history .file[data-group=unstaged]'), 'working files');
    if (innerWidth !== 1360 || innerHeight !== 860) throw Error('Unexpected viewport ' + innerWidth + 'x' + innerHeight);
  }

  let generation = 0;
  async function click(job) {
    const { code, path, subject, fast, expected, before, pause } = job;
    const forward = 'SAHL'.includes(code);
    const from = forward ? 'unstaged' : 'staged';
    const to = forward ? 'staged' : 'unstaged';
    const all = 'Aa'.includes(code);
    const partial = 'HhLl'.includes(code);
    const q = selector => root.querySelector(selector);
    const row = group => q('.history .file[data-group="' + group + '"][data-path="' + path + '"]');
    const button = group => all ? q('.history .ghead[data-group="' + group + '"] .button')
      : row(group)?.querySelector('.stage-action');
    const file = () => q('.diff section.file[data-path="' + path + '"]');
    const hunk = name => file() && named(file(), '[data-diff-change] button', name);
    const coords = () => [...(file()?.querySelectorAll('[data-diff-change] .hunk .header') ?? [])]
      .map(e => e.textContent.match(/@@ -(\d+,\d+) \+(\d+,\d+) @@/)?.slice(1).join(':')).join(' ');
    const summary = () => named(root, '.graph .row:not(.worktree) .summary', subject);
    const activeTab = () => active() === root && document.visibilityState === 'visible' && document.hasFocus();
    const tab = root.id;
    let target;
    if (code === 'C') {
      q('.open-commit')?.click();
      input(await wait(() => q('[placeholder^=Summary]'), 'Summary'), subject);
      await wait(() => enabled(q('.commit .go')), 'Commit');
      await sleep(pauses.summary);
      target = await wait(() => commitTarget(subject, q('[placeholder^=Summary]')?.value, q('.commit .go')),
        'enabled Commit with expected Summary after pause');
      if (summary()) throw Error('Commit subject already visible');
    } else {
      const filter = q('.history input[placeholder="Filter files"]');
      const value = all || !job.filter ? '' : path.split('/').pop();
      if (filter && filter.value !== value) {
        input(filter, value);
        await frame();
      }
      await wait(() => enabled(button(from)), code + ' source ' + path);
      target = button(from);
      if (all && target.textContent.trim() !== (forward ? 'Stage All' : 'Unstage All')) throw Error('Unexpected bulk action');
      if (partial) {
        const verb = forward ? 'Stage' : 'Unstage';
        row(from).querySelector('button.name').click();
        await wait(() => row(from)?.classList.contains('open') && enabled(hunk(verb + ' Hunk')) &&
          coords() === before, 'open ' + code + ' ' + before);
        if (!fast) await sleep(pauses.open);
        if ('Ll'.includes(code)) {
          file().querySelector('[data-diff-change] .pick').click();
          await frame();
          target = hunk(verb + ' 1 Line');
        } else target = hunk(verb + ' Hunk');
      }
    }
    if (!activeTab()) throw Error('Inactive tab before ' + code + ' (tab=' + (active() === root) +
      ', focus=' + document.hasFocus() + ', visibility=' + document.visibilityState + ')');
    if (!enabled(target)) throw Error('Disabled ' + code);
    const current = ++generation;
    const result = { code, path, wall: Date.now() };
    const start = now();
    target.click();
    do {
      await frame();
      const elapsed = Math.round(now() - start);
      checkTime(elapsed, code + ' ' + path + (partial ? ' diff ' + coords() : ''));
      if (!activeTab()) throw Error('Lost active tab during ' + code + ' (tab=' + (active() === root) +
        ', focus=' + document.hasFocus() + ', visibility=' + document.visibilityState + ')');
      result.first_ms ??= elapsed;
      if (!enabled(target)) result.busy_ms ??= elapsed;
      const reverse = button(to);
      const state = {
        tab: active().id, active: activeTab(), reverse: enabled(reverse), source: Boolean(button(from)),
        path: all || code === 'C' ? path : reverse?.closest('[data-path]').dataset.path,
        subject: code === 'C' && summary()?.textContent.trim(), existed: false,
      };
      if (partial) {
        state.diff = coords();
        state.next = enabled(hunk('Stage Hunk'));
        state.picked = Boolean(file()?.querySelector('.pick.on'));
        if (state.reverse && state.next && !state.picked && state.diff === expected &&
            row('unstaged')?.classList.contains('open')) result.diff_ms ??= elapsed;
      }
      if (ready({ ...job, tab }, state)) result.ui_ms ??= elapsed;
    } while (result.ui_ms == null || (partial && result.diff_ms == null));
    // Observe the visible target's two counters. A new burst click supersedes the
    // previous observation. Only the final sample waits, after the click timer.
    if (job.mode !== 'replay' && job.mode !== 'setup' && code !== 'C') {
      const expectedCounts = Object.entries(lineCounts(code, job.reverse, path !== 'a.txt'));
      const measured = () => expectedCounts.every(([group, text]) => {
        // Paired runs can include an older build that displays both counters.
        const actual = row(group)?.querySelector('.file-line-counts')?.textContent.trim();
        return actual === text || actual === text.replace(/^\+0 | −0$/, '');
      });
      const observe = async () => {
        while (generation === current && activeTab()) {
          const elapsed = Math.round(now() - start);
          if (elapsed >= 8000) break;
          if (measured()) {
            result.counts_ui_ms = elapsed;
            return;
          }
          await frame();
        }
      };
      if (fast && !job.last) void observe();
      else {
        await observe();
        if (result.counts_ui_ms == null) throw Error('8s timeout: visible counts ' + code + ' ' + path + ' ' +
          [row('unstaged'), row('staged')].map(r => r?.querySelector('.file-line-counts')?.textContent));
      }
    }
    if (pause) await sleep(Math.max(0, pause + result.ui_ms - (now() - start)));
    return result;
  }

  window.commitPerf = {
    calls, rows: [],
    async run(repo, switchTab, jobs) {
      this.done = false;
      this.error = null;
      this.rows = [];
      try {
        if (repo) await open(repo, switchTab);
        for (const job of jobs) this.rows.push(await click(job));
      } catch (e) {
        this.error = String(e);
      } finally {
        this.done = true;
      }
    },
  };
}
