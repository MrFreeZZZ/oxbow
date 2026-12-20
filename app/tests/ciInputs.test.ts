import assert from "node:assert/strict";
import test from "node:test";
import { inputDefaults, refOptions, validateInputs, validateVariables } from "../src/lib/ci/inputs.ts";
import { intentFor } from "../src/lib/ci/actions.ts";
import type { WorkflowInput } from "../src/lib/ci/types.ts";
import { githubRun, gitlabRun } from "./fixtures/ci.ts";

const boolean: WorkflowInput = {key:"dry_run",kind:"boolean",required:true,default:"true",label:"Dry run",options:[]};
const choice: WorkflowInput = {key:"environment",kind:"choice",required:true,default:"staging",label:"Environment",options:["staging","production"]};
const number: WorkflowInput = {...choice,kind:"number",key:"count",default:"0"};

test("dispatchFalseIsNotMissing and choiceOutsideOptions",()=>{
  const schema = [boolean,choice,number];
  const values = inputDefaults(schema);
  assert.deepEqual(values,{dry_run:"true",environment:"staging",count:"0"});
  assert.equal(validateInputs(schema,{...values,dry_run:"false"}),"");
  assert.ok(validateInputs(schema,{...values,environment:"other"}));
  assert.ok(validateInputs(schema,{...values,count:"Infinity"}));
  assert.ok(validateInputs(schema,{...values,old:"stale"}));
});

test("switchWorkflowResetsInputs",()=>{
  const fields: WorkflowInput[] = [
    {...boolean,key:"slow_tests",default:"false"},
    {...choice,key:"filter",kind:"string",required:false,default:null},
  ];
  const ci = inputDefaults(fields);
  assert.deepEqual(ci,{slow_tests:"false",filter:""});
  assert.equal(validateInputs(fields,ci),"");
  const docs = inputDefaults([{...boolean,key:"preview"}]);
  assert.deepEqual(docs,{preview:"true"});
});

test("tagBeforeOlderPage, a branch shadowed by a tag is disabled",()=>{
  const ref = {kind:"tag" as const,name:"v1.1.0",sha:"54a8e19"};
  assert.equal(refOptions([ref])[0].off,false);
  assert.ok(refOptions([ref,{...ref,kind:"branch"}]).every(row=>row.off));
  const intent = intentFor({op:"new",target:githubRun.key.target,jobs:[]},{},ref,"10");
  assert.deepEqual(intent,{kind:"start",reference:ref,workflow:"10",fields:{}});
  const again = intentFor({op:"runAgain",target:gitlabRun.key.target,run:gitlabRun,jobs:[]},{SECRET:"hidden"},ref);
  assert.equal("fields" in again,false);
  assert.equal("reviews" in again,false);
});

test("variables may be empty but keys must be unique and valid",()=>{
  const row = {key:"EMPTY",value:""};
  assert.equal(validateVariables([]),"");
  assert.equal(validateVariables([row]),"");
  assert.ok(validateVariables([row,row]));
  assert.ok(validateVariables([{key:"",value:"text"}]));
  assert.ok(validateVariables([{key:"invalid name",value:"text"}]));
});
