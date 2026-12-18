import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import * as poll from "../src/lib/ci/poll.ts";
import * as filters from "../src/lib/ci/filters.ts";
import * as summary from "../src/lib/ci/summary.ts";
import * as selection from "../src/lib/ci/selection.ts";
import type { CiState } from "../src/lib/ci/state.svelte.ts";
import type { CiSummary, RunKey, RunSummary } from "../src/lib/ci/types.ts";
import { failedJobs, githubRun, gitlabRun } from "./fixtures/ci.ts";

// Exercise the actual rune-backed controller, including selection derived from the filtered list.
const source = fs.readFileSync(new URL("../src/lib/ci/state.svelte.ts", import.meta.url), "utf8")
  .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
const compiled = compileModule(ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }),
  { filename: "state.svelte.js", generate: "client" }).js.code.replace(/^import \* as \$ from .*;$/m, "");
const modules = { ...poll, ...filters, ...summary, ...selection, $: runtime };
const Controller = Function(...Object.keys(modules), compiled + "\nreturn CiState;")(...Object.values(modules));
const counts: CiSummary = { running: 0, queued: false, fresh: true, complete: true, rateLimit: null };
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(row: RunSummary, custom = {}) {
  const api = {
    ciTargets: async () => [row.key.target],
    ciSummary: async () => counts,
    ciRuns: async () => ({ items: [structuredClone(row)], nextCursor: null, complete: true, rateLimit: null }),
    ciWorkflows: async () => [],
    ciDetail: async (key: RunKey, attempt: number | null) => {
      if (key.id !== row.key.id) throw "notFound";
      const chosen = { ...row, attempt: attempt ?? row.attempt };
      return { summary: chosen, jobs: failedJobs(chosen) };
    },
    stopReads: async () => {},
    ...custom,
  };
  const ci: CiState = new Controller(api);
  ci.context({ active: true, hidden: false, ci: true });
  return ci;
}

test("closing the tab discards late responses", async () => {
  const pending = Promise.withResolvers<CiSummary>();
  const ci = fixture(githubRun, { ciSummary: () => pending.promise });
  await ci.discover();
  assert.ok(ci.loading);
  ci.clear();
  pending.resolve(counts);
  await settle();
  assert.equal(ci.target, null);
  assert.equal(ci.summary, null);
  assert.deepEqual(ci.runs, []);
  assert.equal(ci.updatedAt, null);
});

test("ambiguous targets require a choice and switching project clears the old selection", async t => {
  let calls = 0;
  const ci = fixture(githubRun, {
    ciTargets: async () => [githubRun.key.target, { ...gitlabRun.key.target, account: "" }],
    ciSummary: async () => { calls++; return counts; },
  });
  t.after(() => ci.clear());
  await ci.discover();
  assert.equal(calls, 0);
  ci.choose(ci.targets[0]);
  await settle();
  assert.equal(ci.job?.name, "Integration tests");
  ci.choose(ci.targets[1]);
  assert.equal(ci.job, null);
  assert.equal(ci.detail, null);
  assert.equal(ci.selected, null);
  assert.equal(calls, 1);
});

test("refresh preserves selection, pinned attempts and Back restores the job and filters", async t => {
  const ci = fixture({ ...githubRun, attempt: 2 });
  t.after(() => ci.clear());
  await ci.discover();
  await settle();
  ci.showAttempt(1);
  await settle();
  ci.setFilters({ query: "alex" });
  ci.selectJob(ci.detail!.jobs[1].key);
  ci.scrollTop = 73;
  const position = ci.position();
  const before = ci.detail;
  await ci.refresh();
  assert.equal(ci.detail, before);
  assert.equal(ci.detail?.summary.attempt, 1);
  assert.equal(ci.job?.name, "Lint");
  ci.showLatestAttempt();
  await settle();
  assert.equal(ci.detail?.summary.attempt, 2);
  ci.clearFilters();
  ci.restore(position);
  await settle();
  assert.equal(ci.detail?.summary.attempt, 1);
  assert.equal(ci.job?.name, "Lint");
  assert.equal(ci.filters.query, "alex");
  assert.equal(ci.scrollTop, 73);
});

test("a missing run never silently opens its neighbor", async t => {
  const ci = fixture(githubRun);
  t.after(() => ci.clear());
  await ci.discover();
  await settle();
  await ci.openRun({ ...githubRun.key, id: "404" });
  await ci.refresh();
  assert.equal(ci.selected, null);
  assert.match(ci.detailError, /no longer available/);
});

test("GitLab pipeline details establish a review link missing from the list", async t => {
  const ci = fixture(gitlabRun, { ciRuns: async () => ({ items: [{ ...gitlabRun, reviews: [] }], nextCursor: null }) });
  t.after(() => ci.clear());
  await ci.discover();
  await settle();
  await ci.refresh(false);
  assert.deepEqual(ci.runs[0].reviews, ["84"]);
});

test("stale targets do not loop through automatic rediscovery", async t => {
  let calls = 0;
  const ci = fixture(githubRun, { ciSummary: async () => { if (++calls < 6) throw "stale"; return counts; } });
  t.after(() => ci.clear());
  await ci.discover();
  await settle();
  assert.equal(calls, 1);
  assert.equal(ci.target, null);
  assert.equal(ci.runs.length, 0);
});

test("background polling notices a recovery between two idle summaries", async t => {
  let passed = false;
  const ci = fixture(githubRun, { ciRuns: async () => ({items:[passed ? {...githubRun,status:"passed"} : githubRun],nextCursor:null}) });
  t.after(() => ci.clear());
  ci.context({ active: true, hidden: false, ci: false });
  await ci.discover();
  await settle();
  assert.equal(ci.failures.length, 1);
  passed = true;
  await ci.refresh(false);
  assert.equal(ci.failures.length, 0);
});

test("access lost in details clears private data and manual refresh recovers",async()=>{
  let denied = true;
  const ci = fixture(githubRun, {ciDetail:async()=>{
    if (denied) throw "forbidden";
    return {summary:githubRun,jobs:failedJobs(githubRun)};
  }});
  await ci.discover();
  await settle();
  assert.equal(ci.target,null);
  assert.equal(ci.runs.length,0);
  assert.match(ci.error,/access/);
  denied = false;
  await ci.refresh();
  await settle();
  assert.equal(ci.detail?.summary.key.id,githubRun.key.id);
  ci.clear();
});

test("project-level 404 drops cached runs",async()=>{
  let gone = false;
  const ci = fixture(githubRun,{ciSummary:async()=>{
    if (gone) throw "notFound";
    return counts;
  }});
  await ci.discover();
  await settle();
  assert.equal(ci.runs.length,1);
  gone = true;
  await ci.refresh();
  assert.equal(ci.runs.length,0);
  assert.equal(ci.detail,null);
  ci.clear();
});

test("conditional refresh keeps rows and cursor on 304 and bypasses ETag on demand",async()=>{
  const seen: (string|undefined)[] = [];
  const ci = fixture(githubRun, {ciRuns:async (_t:unknown,_q:unknown,_c:unknown,tag?:string)=>{
    seen.push(tag);
    return {items:tag?[]:[githubRun],nextCursor:tag?null:"2",etag:'"v1"',unchanged:!!tag};
  }});
  await ci.discover();
  await settle();
  const original = ci.runs;
  await ci.refresh(false);
  assert.equal(ci.runs,original);
  assert.equal(ci.hasMore,true);
  await ci.refresh();
  assert.deepEqual(seen,[undefined,'"v1"',undefined]);
  ci.clear();
});

test("the running filter can reveal a run older than the first page",async()=>{
  const older = {...githubRun,key:{...githubRun.key,id:"71"},status:"running"};
  const ci = fixture(githubRun, {
    ciSummary:async()=>({...counts,running:1}),
    ciRuns:async (_t:unknown,q:{status?:string})=>({items:q.status?[older]:[githubRun],nextCursor:q.status?null:"2"}),
  });
  await ci.discover();
  await settle();
  ci.clearFilters("running");
  assert.deepEqual(ci.visible.map(r=>r.key.id),["71"]);
  ci.clear();
});

test("a sidebar filter drops even a pinned detail before the tab is visible",async()=>{
  const ci = fixture({...githubRun,attempt:2});
  await ci.discover();
  await settle();
  ci.showAttempt(1);
  await settle();
  ci.context({active:true,hidden:true,ci:true});
  ci.clearFilters("running");
  assert.equal(ci.visible.length,0);
  assert.equal(ci.detail,null);
  assert.equal(ci.pinned,null);
  ci.clear();
});

test("polling updates approval counts while the pipeline is still manual", async t => {
  const row: RunSummary = {...gitlabRun, status:"manual", rawStatus:"manual"};
  let pending = 2;
  const ci = fixture(row, {ciDetail: async () => ({summary:row, jobs:[{
    ...failedJobs(row)[0], status:"waiting", deployment:{id:"11",environment:"prod",pending,rejected:false},
  }]})});
  t.after(() => ci.clear());
  await ci.discover();
  await settle();
  assert.equal(ci.job?.deployment?.pending,2);
  pending = 1;
  await ci.refresh(false);
  assert.equal(ci.job?.deployment?.pending,1);
});

for (const base of [githubRun,gitlabRun]) {
  test(base.key.target.provider + " keeps the selected older run when it finishes outside page one", async t => {
    let running = true;
    const old = (): RunSummary => ({...base,key:{...base.key,id:"71"},status:running?"running":"passed"});
    const ci = fixture(base, {
      ciSummary: async () => ({...counts,running:Number(running)}),
      ciRuns: async (_:unknown,q:{status?:string}) => ({items:q.status ? (running?[old()]:[]) : [base],nextCursor:"2"}),
      ciDetail: async (key:RunKey) => ({summary:key.id==="71"?old():base,jobs:[]}),
    });
    t.after(() => ci.clear());
    await ci.discover();
    await settle();
    await ci.selectRun(old().key);
    running = false;
    await ci.refresh(false);
    assert.equal(ci.selected?.key.id,"71");
    assert.equal(ci.selected?.status,"passed");
    assert.equal(ci.detail?.summary.status,"passed");
    await ci.refresh(false);
    assert.equal(ci.selected?.key.id,"71");
  });
}

test("GitLab detail enrichment cannot resurrect a superseded failure", async t => {
  const older:RunSummary = {...gitlabRun,refType:"unknown"};
  const newer:RunSummary = {...older,key:{...older.key,id:"98766"},status:"passed",rawStatus:"success"};
  const ci = fixture(newer,{
    ciRuns:async()=>({items:[newer,older],nextCursor:null}),
    ciDetail:async(key:RunKey)=>({summary:{...(key.id===older.key.id?older:newer),refType:"branch"},jobs:[]}),
  });
  t.after(() => ci.clear());
  await ci.discover();
  await settle();
  assert.equal(ci.failures.length,0);
  await ci.selectRun(older.key);
  assert.equal(ci.failures.length,0);
});
