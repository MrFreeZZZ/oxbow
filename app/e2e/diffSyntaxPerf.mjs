// These functions are also injected into WKWebView. Keep them free of imports.
export function observe(result, expected, sample, elapsed, error) {
  if (error) {
    result.error = error;
    return false;
  }
  if (!sample) return false;
  result.text ??= elapsed;
  if (sample.left.length || sample.right.length) result.first ??= elapsed;
  if (!sample.left.length || !sample.right.length) return false;
  result.both ??= elapsed;
  if (sample.theme !== expected.theme || ['left', 'right'].some(side =>
    JSON.stringify(sample[side]) !== JSON.stringify(expected[side]))) return false;
  result.exact ??= elapsed;
  return true;
}

export function installSyntax({ repo, other, path, sides, ink, returnDelayMs, blobPaths }, observe) {
  const now = () => performance.now();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const active = () => document.querySelector('.repo-tab-view.active');
  const find = selector => active()?.querySelector(selector);
  const tab = dir => [...active().querySelectorAll('.tab-button')].find(t => t.dataset.tabPath === dir);
  const open = title => [...active().querySelectorAll('.history [role=treeitem]')]
    .find(el => el.textContent.includes(title))?.querySelector('.open-changes');
  const target = () => open('Show file filters');
  const file = name => find('aside:not(.details-hidden) .file[data-path="' + name + '"]');
  const code = () => tab(repo)?.ariaCurrent === 'true' && file(path)?.querySelector('.code:not(.nowrap)');
  async function wait(read, label) {
    const start = now();
    while (!read()) {
      if (document.hidden) throw Error('hidden');
      if (now() - start > 8000) throw Error('timeout: ' + label);
      await sleep(20);
    }
  }

  // Keep the diagnostic observer alive across setup, the click and the first exact frame.
  const events = blobPaths && [];
  const trace = (kind, path, details) => events.push({ at: now(), kind, path, ...details });
  const mutations = { childList: true, subtree: true, attributes: true, characterData: true };
  if (events) {
    new MutationObserver(records => {
      const paths = new Set();
      for (const { target, addedNodes, removedNodes } of records) {
        const owner = (target.nodeType === 3 ? target.parentElement : target)?.closest('.file[data-path]');
        if (owner) paths.add(owner.dataset.path);
        else for (const node of [...addedNodes, ...removedNodes]) {
          if (node.matches?.('.file[data-path]')) paths.add(node.dataset.path);
          for (const file of node.querySelectorAll?.('.file[data-path]') ?? []) paths.add(file.dataset.path);
        }
      }
      trace('dom', undefined, { paths: [...paths], mutations: records.length });
    }).observe(document.body, mutations);
  }
  const reads = [], jobs = [], workers = new Set();
  let pressure;
  const port = window.webkit.messageHandlers.ipc;
  const send = port.postMessage.bind(port);
  port.postMessage = data => {
    if (typeof data === 'string' && data.includes('source_bytes')) {
      const { cmd, payload } = JSON.parse(data);
      if (cmd === 'source_bytes') {
        const source = payload.source;
        const side = sides.find(s => s.blob === source.id);
        if (side) reads.push(side.name);
        if (events) trace('read', source.path ?? blobPaths[source.id], { blob: source.id, side: side?.name });
      }
    }
    return send(data);
  };
  let created = 0;
  window.Worker = class extends Worker {
    constructor(url, options) {
      super(url, options);
      if (!String(url).includes('browseCode.worker')) return;
      window.syntaxURL = String(url);
      workers.add(this);
      const generation = ++created;
      if (events) trace('create', undefined, { generation, name: options.name });
      const terminate = this.terminate.bind(this);
      this.terminate = () => {
        if (events) trace('terminate', undefined, { generation });
        workers.delete(this);
        terminate();
      };
      const post = this.postMessage.bind(this);
      // A cancellation has a new id. Attribute it to the active job before its acknowledgement.
      let current;
      this.postMessage = (data, ...args) => {
        if (data.cancel) {
          if (events) trace('cancel', current?.path, { generation, id: current?.id, cancelId: data.id });
          current = undefined;
        } else if (data.path) {
          current = { id: data.id, path: data.path };
          if (data.path === path) {
            const side = sides.find(s => s.text.startsWith(data.text, data.checkpoint?.offset ?? 0));
            const job = { side: side?.name, theme: data.theme, generation, start: now(), maxLine: data.maxLine };
            current.job = job;
            current.side = side;
            jobs.push(job);
          }
          if (events) trace('job', data.path, { generation, id: data.id, side: current.side?.name, maxLine: data.maxLine });
        }
        post(data, ...args);
      };
      this.addEventListener('message', ({ data }) => {
        if (current?.id !== data.id) return;
        const { job, side, path } = current;
        if (events) trace(data.ranges ? 'block' : data.done ? 'done' : 'error', path, {
          generation, id: data.id, side: side?.name, engine: data.engine, block: data.block,
        });
        if (data.ranges) {
          if (pressure && data.ranges.length && path.startsWith('fill-')) pressure.add(path);
          if (!job) return;
          job.workerMs = now() - job.start;
          job.engine = data.engine;
          job.incomplete = data.block !== 0 || data.ranges.length !== side?.prefix?.length ||
            !data.ranges.every((value, i) => value === side.prefix[i]);
        } else {
          if (job && !data.done) job.incomplete = true;
          current = undefined;
        }
      });
    }
  };
  // Capture the real idle disposal callback. Leave the 10s retention and job budgets alone.
  const timers = new Map();
  const schedule = window.setTimeout, cancel = window.clearTimeout;
  window.setTimeout = (fn, ms, ...args) => {
    const id = schedule(fn, ms, ...args);
    if (ms === 180000) timers.set(id, fn);
    return id;
  };
  window.clearTimeout = id => { timers.delete(id); cancel(id); };

  function snapshot() {
    const root = code();
    if (!root || !root.querySelector('.half .selection-text')) return;
    const sample = { theme: document.documentElement.dataset.theme, left: [], right: [], tokens: 0 };
    for (const row of root.querySelectorAll('.half')) {
      const name = row.dataset.side;
      const line = Number(row.querySelector('.no')?.textContent);
      const source = sides.find(s => s.name === name);
      const text = row.querySelector('.selection-text');
      if (!text || text.textContent !== source.lines[line - 1]) return;
      const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
      let at = source.offsets[line - 1];
      while (walker.nextNode()) {
        const node = walker.currentNode, end = at + node.length;
        const el = node.parentElement;
        if (el.classList.contains('syntax-token')) {
          sample.tokens++;
          const flags = Number(el.classList.contains('diff-font-italic')) + 2 * el.classList.contains('diff-font-bold')
            + 4 * Number(el.className.match(/diff-font-decoration-(\d+)/)?.[1] ?? 0);
          const index = Number(el.className.match(/diff-ink-\d+-(\d+)/)?.[1]);
          const style = (index + 1) * 16 + flags;
          const previous = sample[name].at(-1);
          if (previous?.[1] === at && previous[2] === style) previous[1] = end;
          else sample[name].push([at, end, style]);
        }
        at = end;
      }
    }
    return sample;
  }

  const toggle = () => find('[data-history-diff-toggle]');
  async function prepare(scenario) {
    if (scenario === 'tab') {
      if (tab(other)) tab(other).click();
      else await window.__TAURI_INTERNALS__.invoke('plugin:event|emit_to', {
        target: { kind: 'AnyLabel', label: 'main' }, event: 'menu-open', payload: other,
      });
      await wait(() => tab(other)?.ariaCurrent === 'true' && find('.history'), 'second tab');
      return tab(repo);
    }
    if (scenario === 'reopen') {
      toggle().click();
      await wait(() => toggle()?.ariaExpanded === 'false' && !code(), 'Hide Diff');
      return toggle();
    }
    if (scenario === 'switch-small') {
      open('Small switch').click();
      await wait(() => file('small.mjs')?.querySelector('.syntax-token'), 'small change');
    }
    if (scenario === 'switch' || scenario === 'evicted') {
      pressure = new Set();
      open('Cache pressure').click();
      const count = scenario === 'switch' ? 1 : 25;
      for (let i = 0; i < count; i++) {
        const name = 'fill-' + String(i).padStart(2, '0') + '.mjs';
        await wait(() => file(name), name);
        file(name).scrollIntoView({ block: 'center' });
        await wait(() => file(name)?.querySelector('.syntax-token'), name + ' tokens');
      }
    }
    if (scenario === 'worker-reset') {
      open('Empty start').click();
      await wait(() => !code() && timers.size && workers.size, 'idle syntax worker');
      for (const [id, dispose] of timers) { clearTimeout(id); dispose(); }
      if (workers.size) throw Error('worker survived idle disposal');
      open('Worker probe').click();
      await wait(() => file('probe.mjs'), 'worker probe');
      file('probe.mjs').scrollIntoView({ block: 'center' });
      await wait(() => workers.size && file('probe.mjs')?.querySelector('.syntax-token'), 'new worker');
    }
    return target();
  }

  window.measureDiffSyntax = async function measureDiffSyntax(scenario, expected) {
    const button = await prepare(scenario);
    if (scenario !== 'cold' && returnDelayMs) await sleep(returnDelayMs);
    if (code()) throw Error('previous diff still visible');
    const startReads = reads.length, startJobs = jobs.length;
    const result = { scenario, missingFrames: 0, incorrectFrames: 0, created };
    if (pressure) {
      result.pressureFiles = pressure.size;
      pressure = undefined;
    }
    await new Promise(resolve => {
      let start, frame, sample, correct;
      const elapsed = () => now() - start;
      const observer = new MutationObserver(check);
      const timeout = setTimeout(() => finish('timeout'), 7000);
      const hidden = () => { if (document.hidden) finish('hidden'); };
      function finish(error) {
        if (error) observe(result, expected, sample, elapsed(), error);
        clearTimeout(timeout);
        cancelAnimationFrame(frame);
        document.removeEventListener('visibilitychange', hidden);
        observer.disconnect();
        result.correct = !!correct && !error;
        result.tokens = sample?.tokens;
        resolve();
      }
      function check() {
        const ms = elapsed();
        sample = snapshot();
        correct = observe(result, expected, sample, ms);
      }
      function paint() {
        if (document.hidden) return finish('hidden');
        if (sample && !correct) result.incorrectFrames++;
        if (result.text !== undefined && (!sample?.left.length || !sample?.right.length)) result.missingFrames++;
        if (correct) {
          result.frame = elapsed();
          return finish();
        }
        frame = requestAnimationFrame(paint);
      }
      observer.observe(document.body, mutations);
      document.addEventListener('visibilitychange', hidden);
      result.start = start = now();
      button.click();
      check();
      frame = requestAnimationFrame(paint);
    });
    result.createdWorkers = created - result.created;
    if (events) {
      result.events = events.splice(0);
      result.tokensByPath = Object.fromEntries([...active().querySelectorAll('aside:not(.details-hidden) .file[data-path]')]
        .map(el => [el.dataset.path, el.querySelectorAll('.syntax-token').length]));
    }
    result.jobs = jobs.slice(startJobs);
    for (const { name } of sides) result[name] = {
      reads: reads.slice(startReads).filter(s => s === name).length,
      jobs: result.jobs.filter(j => j.side === name).length,
    };
    return result;
  };

  // A separate full-file pass uses a fresh instance of the bundled worker.
  window.fullPass = async (path, text, theme) => {
    if (!window.referenceWorker) {
      target().click();
      await wait(() => window.syntaxURL, 'syntax worker URL');
      window.referenceWorker = new Worker(window.syntaxURL, { type: 'module' });
      window.referenceWorker.postMessage({ ink });
    }
    const worker = window.referenceWorker;
    function run(id) {
      return new Promise((resolve, reject) => {
        const ranges = [], start = now();
        worker.onmessage = ({ data }) => {
          if (data.ranges && data.engine === 'javascript') ranges.push(...data.ranges);
          else if (data.done) resolve({ ms: now() - start, ranges });
          else reject(Error('incomplete worker result: ' + path));
        };
        worker.postMessage({ path, text, theme, id });
      });
    }
    await run(1);
    // A whole pass shorter than one line budget cannot contain stoppedEarly.
    for (let id = 2; id <= 5; id++) {
      const pass = await run(id);
      if (pass.ms < 199) return pass;
    }
    throw Error('cannot certify full pass: ' + path);
  };
}

export function validateSample(row, { theme, expectEngine }) {
  if (row.error) return;
  const sides = [row.left, row.right];
  // The fast 25-file switch can race cache pressure. Keep proven misses out of the hit series.
  if (row.scenario === 'switch' && row.pressureFiles >= 24 && sides.every(s => s.reads && s.jobs)) {
    row.scenario = 'switch-evicted';
  }
  const miss = ['cold', 'evicted', 'switch-evicted'].includes(row.scenario);
  if (row.jobs.length !== (miss ? 2 : 0) || row.jobs.some(j => !j.side || j.theme !== theme ||
    !Number.isFinite(j.workerMs) || !j.engine || j.maxLine !== 30 || j.incomplete !== false)) row.error = 'invalid job';
  else if (row.scenario === 'cold' && expectEngine && row.jobs.some(j => j.engine !== expectEngine))
    row.error = 'expected engine ' + expectEngine;
  else if (sides.some(s => s.reads !== Number(miss) || s.jobs !== Number(miss))) row.error = 'unexpected cache state';
  else if (!miss && row.createdWorkers) row.error = 'new worker on cache hit';
  else if (!row.correct || !Number.isFinite(row.exact) || (!miss && (row.missingFrames || row.incorrectFrames)))
    row.error = 'incorrect colors';
}
