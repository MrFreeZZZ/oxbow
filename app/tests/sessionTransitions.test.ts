// Run the real session controllers with plain state and controlled backend replies. These
// tests cover ordering and failed requests without needing a WebView or a live Git repository.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import * as ts from "./transpile.ts";
import { Tickets } from "../src/lib/loads.ts";
import { Latest } from "../src/lib/latest.ts";

function controller(file: string, globals: Record<string, unknown>, result: string) {
  const source = fs.readFileSync(new URL(`../src/lib/${file}`, import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/export /g, "");
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  return Function(...Object.keys(globals), `${js}; return ${result};`)(...Object.values(globals));
}
function deferred() {
  let resolve!: (value?: any) => void;
  const promise = new Promise<any>((done) => { resolve = done; });
  return { promise, resolve };
}
function session() {
  let backend: string | null = "A";
  const api = {
    closeRepo: async () => { backend = null; },
    openRepo: async (path: string) => { backend = path; return { path, name: path }; },
    goneFolder: async () => null,
  };
  class HistoryLoader {
    history: unknown = "A";
    stopPaging() {} reset() {} opened() {}
    clear() { this.history = null; }
    async first() { throw new Error("history failed"); }
  }
  const noop = { forget() {}, reset() {} };
  const reads: string[] = [];
  const frames = new Map<number, () => void>();
  let id = 0;
  const timers = new Map<number, () => void>();
  const scope = {
    api, activity: noop, nav: {}, confirm: { cancel() {}, dismiss() {} }, search: { clear() {} },
    oplog: { ...noop, loadOnOpen: () => reads.push("oplog") },
    lfs: { ...noop, load: () => reads.push("lfs") },
    github: { clear() {}, load: (path: string) => reads.push(path) },
  };
  const C = controller("repoSession.svelte.ts", {
    $state: (v: unknown) => v, Tickets, HistoryLoader,
    requestAnimationFrame: (fn: () => void) => { frames.set(++id, fn); return id; },
    cancelAnimationFrame: (n: number) => frames.delete(n),
    setTimeout: (fn: () => void) => { timers.set(++id, fn); return id; },
    clearTimeout: (n: number) => timers.delete(n),
  }, "RepoSession");
  function paint() {
    const current = [...frames.values()];
    frames.clear();
    current.forEach(fn => fn());
  }
  const state = new C(scope, { leaving() {}, closed() {}, opened() {} });
  state.repo = { path: "A" };
  const pending = () => [frames.size, timers.size];
  const expire = () => { for (const fn of timers.values()) fn(); };
  return { state, api, backend: () => backend, paint, reads, expire, pending };
}
{
  const { state, reads, paint, expire } = session();
  state.attach({ path: "B" }, { rows: [] });
  paint();
  assert.deepEqual(reads, []);
  paint();
  expire();
  assert.deepEqual(reads, ["B", "oplog", "lfs"]);
}
{
  const { state, reads, paint, expire, pending } = session();
  state.attach({ path: "B" }, { rows: [] });
  await state.close();
  assert.deepEqual(pending(), [0, 0]);
  paint();
  paint();
  assert.deepEqual(reads, []);
  state.attach({ path: "C" }, { rows: [] });
  expire();
  paint();
  paint();
  assert.deepEqual(reads, ["C", "oplog", "lfs"]);
}
{
  const { state, reads, paint, expire, pending } = session();
  state.attach({ path: "A" }, { rows: [] });
  paint();
  state.attach({ path: "B" }, { rows: [] });
  assert.deepEqual(pending(), [1, 1]);
  paint();
  assert.deepEqual(reads, []);
  state.dispose();
  assert.deepEqual(pending(), [0, 0]);
  expire();
  paint();
  assert.deepEqual(reads, []);
}
{
  const { state, backend } = session();
  await state.load("B");
  assert.equal(state.repo, null);
  assert.equal(state.loader.history, null);
  assert.equal(backend(), null);
  assert.equal(state.phase, "failed");
  assert.match(state.error, /history failed/);
}
{
  const { state, backend } = session();
  await state.close();
  assert.equal(state.repo, null);
  assert.equal(backend(), null);
}
{
  const { state, backend, api } = session();
  const opening = deferred();
  const open = api.openRepo;
  api.openRepo = async (path: string) => { await opening.promise; return open(path); };
  state.loader.first = async () => ({ rows: [] });
  const first = state.load("B");
  await Promise.resolve(); await Promise.resolve();
  const closed = state.close();
  const next = state.load("C");
  opening.resolve();
  await Promise.all([first, closed, next]);
  assert.equal(state.repo.path, "C");
  assert.equal(backend(), "C");
  assert.equal(state.phase, "ready");
}

{
  const replies: ReturnType<typeof deferred>[] = [];
  const api = {
    gitSettings: async () => null, repoSettings: () => { const d = deferred(); replies.push(d); return d.promise; },
    githubAccount: async () => null, gitlabAccounts: async () => [], trustedRepos: async () => [],
  };
  const { load, model } = controller("settingsModel.svelte.ts", { $state: (v: unknown) => v, api, Latest }, "({load, model})");
  const a = load(), b = load();
  replies[1].resolve({ path: "B" }); await b;
  replies[0].resolve({ path: "A" }); await a;
  assert.equal(model.repo.path, "B");
  assert.equal(model.loading, false);
}

test("Settings ignores focus during either read and refreshes on the next focus after both finish", async () => {
  const settingsReads: ReturnType<typeof deferred>[] = [];
  const fileReads: ReturnType<typeof deferred>[] = [];
  const api = {
    gitSettings: async () => null,
    repoSettings: () => {
      const read = deferred();
      settingsReads.push(read);
      return read.promise;
    },
    githubAccount: async () => null,
    gitlabAccounts: async () => [],
    trustedRepos: async () => [],
    repoFiles: () => {
      const read = deferred();
      fileReads.push(read);
      return read.promise;
    },
  };
  const globals = { $state: (value: unknown) => value, api, Latest };
  const { load, model } = controller("settingsModel.svelte.ts", globals, "({load, model})");
  const { loadRepoFiles, repoFiles } = controller("repoFileState.svelte.ts", globals, "({loadRepoFiles, repoFiles})");
  const window = fs.readFileSync(new URL("../src/lib/SettingsWindow.svelte", import.meta.url), "utf8");
  const handler = window.match(/<svelte:window\s+onfocus=\{([\s\S]*?)\}\s*\/>/)?.[1];
  assert.ok(handler);
  let prefsReads = 0;
  const prefs = { reload: async () => { prefsReads++; } };
  const focus = Function("model", "repoFiles", "load", "loadRepoFiles", "prefs", `return (${handler});`)(
    model, repoFiles, load, loadRepoFiles, prefs,
  );
  const repo = { path: "A" };
  repoFiles.repo = repo.path;
  const initial = load();
  focus();
  assert.equal(settingsReads.length, 1);
  assert.equal(fileReads.length, 0);
  settingsReads[0].resolve(repo);
  await initial;
  assert.equal(settingsReads.length, 1, "focus during the initial load is not replayed");
  assert.equal(fileReads.length, 0);

  focus();
  assert.equal(settingsReads.length, 2);
  assert.equal(fileReads.length, 1);
  settingsReads[1].resolve(repo);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(model.loading, false);
  assert.equal(repoFiles.loading, true);
  focus();
  assert.equal(settingsReads.length, 2);
  assert.equal(fileReads.length, 1);
  fileReads[0].resolve({ files: [] });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(settingsReads.length, 2, "focus during the file read is not replayed");
  assert.equal(fileReads.length, 1);

  focus();
  assert.equal(settingsReads.length, 3);
  assert.equal(fileReads.length, 2);
  assert.equal(prefsReads, 2);
  settingsReads[2].resolve(repo);
  fileReads[1].resolve({ files: [] });
});
