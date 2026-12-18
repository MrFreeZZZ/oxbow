import assert from "node:assert/strict";
import test from "node:test";
import { actionError, availableActions, checkPlan, executeOnce, intentFor, outcomeMessage, resultFilters, stageActions, stale, type Plan } from "../src/lib/ci/actions.ts";
import { revealResult } from "../src/lib/ci/actionResult.ts";
import type { CiState } from "../src/lib/ci/state.svelte.ts";
import type { CiJob, CiOutcome, RunDetail, RunSummary } from "../src/lib/ci/types.ts";
import { githubRun, gitlabRun, failedJobs } from "./fixtures/ci.ts";

const outcome: CiOutcome = {run:null,job:null,started:[],stopped:null,approvedOnly:false,uncertain:false};
function fixture(run: RunSummary = gitlabRun) {
  const jobs = failedJobs(run);
  const detail: RunDetail = {summary:run,jobs,stages:null,jobsComplete:true,reviewsComplete:true,actions:["rerunFailed"]};
  return {target:run.key.target,detail,error:"",detailError:"",pinned:null};
}
function stageJob(status: CiJob["status"] = "manual"): CiJob {
  return {...failedJobs(gitlabRun)[3],stage:"Production",status,gate:"ready",actions:["playJob"]};
}
function approval(): CiJob {
  return {...stageJob("waiting"),actions:["approve","reject"],deployment:{id:"71",environment:"production",pending:2,rejected:false}};
}
function plan(job: CiJob, op: Plan["op"] = "approve"): Plan {
  return {op,run:job.key.run.target.provider==="github"?githubRun:gitlabRun,target:job.key.run.target,jobs:[job]};
}

test("staleAttemptNoPost and sameLabelNewIdNoPost",()=>{
  const ci = fixture(githubRun);
  const job = ci.detail.jobs[3];
  job.actions = ["rerunJob"];
  const request = plan(job,"rerunJob");
  assert.equal(checkPlan(ci,request),"");
  assert.equal(checkPlan({...ci,selected:{...githubRun,attempt:2}},request),stale);
  ci.detail.summary = {...githubRun,attempt:2};
  assert.equal(checkPlan(ci,request),stale);
  ci.detail.summary = githubRun;
  ci.detail.jobs[3] = {...job,key:{...job.key,id:"109"}};
  assert.equal(checkPlan(ci,request),stale);
  assert.equal(checkPlan({...ci,target:{...ci.target,session:"other"}},request),stale);
});

test("doubleClickOnePost and timeoutNoReplay",async()=>{
  let posts = 0;
  const invoke = async()=>{posts++;throw new Error("marker-secret");};
  const action = executeOnce(githubRun.key.target,invoke);
  assert.equal(await executeOnce({...githubRun.key.target,session:"other"},invoke),null);
  await assert.rejects(action,/marker-secret/);
  assert.equal(posts,1);
  assert.doesNotMatch(actionError("marker-secret"),/marker-secret/);
  assert.match(actionError("unknownOutcome"),/Refresh/);
});

test("staging blocks approval and manual actions until the server confirms readiness",()=>{
  const ci = fixture();
  for (const job of [approval(),stageJob()]) {
    ci.detail.jobs = [job];
    for (const gate of [{waiting:"Staging"},"unknown",undefined] as const) {
      job.gate = gate;
      const expected = gate && typeof gate === "object" ? /Staging/ : /GitLab/;
      const actions = stageActions(ci,false,ci.detail,[job]);
      assert.match(actions.reason || actions.approvals[0].reason,expected);
      assert.match(availableActions(ci,false,ci.detail,job)[0].reason,expected);
      assert.match(checkPlan(ci,plan(job,job.deployment ? "approve" : "playJob")),expected);
    }
    job.gate = "ready";
    assert.equal(availableActions(ci,false,ci.detail,job)[0].reason,"");
  }
});

test("stageJobSetChanged and stageSecondJobRejected",()=>{
  const ci = fixture();
  const jobs = ["110","111","112"].map((id,i)=>({...stageJob(),name:"Deploy "+i,key:{...stageJob().key,id}}));
  const request = {...plan(jobs[0],"playStage"),jobs};
  ci.detail.jobs = [...jobs,approval()];
  assert.equal(checkPlan(ci,request),"");
  ci.detail.jobs = jobs.slice(1);
  assert.equal(checkPlan(ci,request),stale);
  const message = outcomeMessage(request,{...outcome,started:["110"],stopped:"111"});
  assert.match(message,/Started Deploy 0.*Couldn’t start Deploy 1.*Not attempted: Deploy 2/);
});

test("replacedDeploymentNoPost, rejectedNeverRetries, approveOnlyKeepsPassedJobs",()=>{
  const ci = fixture();
  const job = approval();
  ci.detail.jobs = [job];
  const request = plan(job);
  assert.equal(checkPlan(ci,request),"");
  const intent = intentFor(request);
  assert.equal(intent.kind,"deployment");
  assert.equal(intent.play,false);
  assert.equal(intent.approve,true);
  ci.detail.jobs = [failedJobs(gitlabRun)[0],job];
  assert.equal(checkPlan(ci,request),"");
  ci.detail.jobs = [{...job,deployment:{...job.deployment!,id:"72"}}];
  assert.equal(checkPlan(ci,request),stale);
  const rejected: CiJob = {...job,deployment:{...job.deployment!,rejected:true},actions:["rerunJob","playJob","approve"]};
  ci.detail.jobs = [rejected];
  assert.deepEqual(availableActions(ci,false,ci.detail,rejected),[]);
  assert.deepEqual(availableActions(ci,false,ci.detail),[]);
  assert.deepEqual(stageActions(ci,false,ci.detail,[rejected]).manual,[]);
  assert.match(outcomeMessage(request,{...outcome,approvedOnly:true},"approveRun"),/Approved.*could not be started/);
});

test("warning can retry only when allowed, unavailable actions cannot submit",()=>{
  const ci = fixture();
  const job: CiJob = {...stageJob("warning"),actions:[]};
  ci.detail.jobs = [job];
  assert.deepEqual(availableActions(ci,false,ci.detail,job),[]);
  job.actions = ["rerunJob"];
  assert.equal(availableActions(ci,false,ci.detail,job)[0].reason,"");
  assert.ok(availableActions(ci,true,ci.detail,job)[0].reason);
  assert.deepEqual(availableActions({...ci,pinned:1},false,ci.detail,job),[]);
  ci.error = "Offline";
  assert.equal(checkPlan(ci,plan(job,"rerunJob")),"Offline");
});

test("dispatch without ID refreshes alone, a confirmed ID drops only conflicting filters",async()=>{
  const request: Plan = {target:githubRun.key.target,op:"new",jobs:[]};
  const filters = {branch:githubRun.refName,status:"running" as const,query:"alex",workflowId:"11"};
  assert.deepEqual(resultFilters([githubRun],githubRun,filters),{...filters,status:"",workflowId:""});
  let reads = 0;
  await revealResult({position:()=>({}),refresh:async()=>{reads++;}} as unknown as CiState,request,outcome,()=>true);
  assert.equal(reads,1);
  assert.match(outcomeMessage(request,outcome),/no run ID/);
});

test("retry selects the new job ID for the same pipeline",async()=>{
  const ci = fixture();
  const old = ci.detail.jobs[3];
  const next = {...old,key:{...old.key,id:"999"}};
  ci.detail.jobs = [next,old];
  let selected = "";
  const state = {...ci,runs:[gitlabRun],filters:{workflowId:"",branch:"",status:"",query:""},
    position:()=>({run:gitlabRun.key.id,filters:state.filters}),refresh:async()=>{},selectRun:async()=>{},selectJob:(key: CiJob["key"])=>selected=key.id};
  await revealResult(state as unknown as CiState,plan(old,"rerunJob"),{...outcome,run:gitlabRun.key.id,job:"999"},()=>true);
  assert.equal(selected,"999");
});

test("navigation during refresh never returns the reader to the submitted pipeline",async()=>{
  const ci = fixture();
  const gate = Promise.withResolvers<void>();
  let active = gitlabRun.key.id;
  const state = {...ci,visible:[gitlabRun],position:()=>({run:active}),refresh:()=>gate.promise,
    selectRun:async()=>{assert.fail("the user navigated away");}};
  const pending = revealResult(state as unknown as CiState,plan(ci.detail.jobs[3],"rerunJob"),
    {...outcome,run:active,job:"123"},()=>true);
  active = "other";
  gate.resolve();
  await pending;
  assert.equal(active,"other");
});
