import type { LogChunk } from "../src/lib/ci/types.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@codemirror/state";
import { logAnchor, logChange, logMatches, logReader, returnedToEnd, sameJob } from "../src/lib/ci/logPosition.ts";
import { failedJobs, githubRun } from "./fixtures/ci.ts";

test("resume only when scrolling down to the last line", () => {
  assert.equal(returnedToEnd(undefined,100,100),false);
  assert.equal(returnedToEnd(100,99.5,100),true);
  assert.equal(returnedToEnd(100,75,100),false);
  assert.equal(returnedToEnd(0,0,0),false);
});

test("growing the pane after a partial scroll keeps Follow paused", () => {
  const endAtInput = 1927;
  assert.equal(returnedToEnd(endAtInput,1798,1927),false);
  assert.equal(returnedToEnd(endAtInput,1627,1627),false);
  assert.equal(returnedToEnd(1627,1627,1627),true);
});

test("resizeWithHit", () => {
  const doc = EditorState.create({doc:"row\n".repeat(99999)}).doc;
  const hit = doc.line(50000).from;
  assert.equal(logAnchor(false,hit,30),hit);
  assert.equal(logAnchor(true,hit,30),"end");
  assert.equal(logAnchor(false,undefined,30),30);
  assert.equal(logAnchor(false,undefined,-1),"snapshot");
});

test("manualScrollAfterAppend", () => {
  const old = "keep this\nstop\n";
  const state = EditorState.create({doc:old, selection:{anchor:3,head:old.length}});
  const transaction = state.update({changes:logChange(old,old+"more")});
  assert.equal(transaction.scrollIntoView,false);
  assert.deepEqual(transaction.state.selection.main.toJSON(),state.selection.main.toJSON());
  assert.equal(transaction.state.doc.toString(),old+"more");
});

test("traceTruncated", () => {
  const old = "abc\nprogress 1";
  for (const text of ["abc\nprogress 2","abc","rotated",""]) {
    const state = EditorState.create({doc:old});
    assert.equal(state.update({changes:logChange(old,text)}).state.doc.toString(),text);
  }
  assert.equal(logChange(old,old),undefined);
});

test("wrongJobResponse", () => {
  const [a,b] = failedJobs(githubRun);
  assert.equal(sameJob(a.key,a.key),true);
  assert.equal(sameJob(a.key,b.key),false);
  assert.equal(sameJob(a.key,{...a.key,attempt:7}),false);
  assert.equal(sameJob(a.key,{...a.key,run:{...a.key.run,target:{...a.key.run.target,session:"other"}}}),false);
  assert.equal(sameJob(a.key,undefined),false);
});

test("ignore a completed request after switching jobs and coalesce repeated refreshes", async () => {
  const [first, second] = failedJobs(githubRun);
  let selected = first.key;
  const response = Promise.withResolvers<LogChunk>();
  let reads = 0;
  const accepted: string[] = [];
  const read = logReader(first.key, () => selected, () => {
    reads++;
    return response.promise;
  }, result => accepted.push(result.text), () => assert.fail());
  const pending = read();
  await read();
  await read();
  assert.equal(reads,1);
  selected = second.key;
  response.resolve({text:"old",skippedLines:0,truncated:false,cursor:{bytes:3,version:"a"},append:false});
  await pending;
  assert.equal(reads,1);
  assert.deepEqual(accepted,[]);
  selected = first.key;
  await Promise.all([read(),read(),read()]);
  assert.equal(reads,3);
  assert.deepEqual(accepted,["old","old"]);
});

test("case-sensitive literal hits and a dense one-character search", () => {
  assert.equal(logMatches("ab. AB.", "ab.",true).count,1);
  assert.equal(logMatches("ab. AB.", "ab.",false).count,2);
  assert.equal(logMatches("abx", "ab.",true).count,0);
  const dense = logMatches("a".repeat(1024*1024),"a",true);
  assert.equal(dense.count,1024*1024);
  assert.equal(dense.at(dense.count-1)?.from,dense.count-1);
});

test("the viewer reuses a verified prefix, replaces rotated logs and resets on access loss",async()=>{
  const key = failedJobs(githubRun)[0].key;
  const replies = ["a","b","","rotated",null,"fresh"];
  const cursors: (number|undefined)[] = [], shown:string[] = [];
  let size = 0;
  const read = logReader(key,()=>key,async(_,cursor)=>{
    cursors.push(cursor?.bytes);
    const text = replies.shift();
    if (text == null) throw "forbidden";
    const append = text === "b" || !text;
    size = append ? size + text.length : text.length;
    return {text,append,cursor:{bytes:size,version:String(size)},skippedLines:0,truncated:false};
  },log=>shown.push(log.text),reason=>assert.equal(reason,"forbidden"));
  while (replies.length) await read();
  assert.deepEqual(cursors,[undefined,1,2,2,7,undefined]);
  assert.deepEqual(shown,["a","ab","ab","rotated","fresh"]);
});
