import test from "node:test";
import assert from "node:assert/strict";
import { decodeLog, logLinks, stepLog } from "../src/lib/ci/logText.ts";
import { githubRun } from "./fixtures/ci.ts";

const sha = githubRun.sha;
const fail = "FAIL  test/integration/retry.test.ts:48";

test("timestamp separators take one display column without changing log text or offsets", () => {
  for (const time of ["2026-12-23T21:09:17.6531809Z", "[21:09:17]", "21:09:17"]) {
    const first = time + " Checking inputs";
    const log = decodeLog(first + "\n" + time + " ERROR", sha);
    assert.equal(log.text, first + "\n" + time + " ERROR");
    assert.equal(log.error, first.length + 1);
    assert.equal(log.maxColumns, first.length + 1);
    assert.equal(decodeLog(time, sha).maxColumns, time.length);
  }
});

for (const [name, count] of [["shortFailure", 169], ["longFailure", 100000]] as const) {
  test(name, () => {
    const prefix = "[12:08:00] PASS worker\n".repeat(count-6);
    const log = decodeLog(prefix + [fail, "  × retries", "    Expected: 3", "    Received: 1", "Tests: 1 failed", "ERROR: exit code 1"].join("\n"), sha);
    assert.equal(log.text.split("\n").length, count);
    assert.equal(log.text.slice(0, log.error).split("\n").length, count-5);
    assert.equal(log.problem?.path, "test/integration/retry.test.ts");
    assert.equal(log.problem?.line, 48);
    assert.match(log.problem!.text, /× retries/);
  });
}

test("splitUtf8AndAnsi", () => {
  const bytes = new TextEncoder().encode("🙂\x1b[31;1mß\x1b[0m\r\nprogress 70%\rready\n");
  for (let split = 0; split <= bytes.length; split++) {
    const decoder = new TextDecoder();
    const parts = [decoder.decode(bytes.slice(0,split),{stream:true}),decoder.decode(bytes.slice(split))];
    const log = decodeLog(parts.join(""), sha);
    assert.equal(log.text, "🙂ß\nready");
    assert.deepEqual(log.spans.get(1), [{from:2,to:3,style:"color:var(--log-red);font-weight:600"}]);
  }
});

test("extended colors and resets carry across lines and progress rewrites", () => {
  const log = decodeLog("\x1b[38;5;196;48;2;1;2;3;3;4mred\nloading\rready\x1b[0m plain",sha);
  assert.equal(log.text, "red\nready plain");
  assert.deepEqual(log.spans.get(2), [{from:0,to:5,style:"color:rgb(255,0,0);background:rgb(1,2,3);font-style:italic;text-decoration:underline"}]);
});

test("oscAndHtmlAreInert", () => {
  const log = decodeLog("\x1b]8;;https://example.com/a.ts:5\x1b\\<b>x</b>\x1b]8;;\x07\x1b[2K\x00\x1b]hidden",sha);
  assert.equal(log.text,"<b>x</b>");
  assert.equal(log.spans.size,0);
  assert.deepEqual([...logLinks("https://example.com/path.ts:42 ../outside.ts:1 /tmp/a:4 C:\\repo\\f:1 file:///x/a:2",sha)],[]);
  assert.deepEqual([...logLinks("abcde12 ./src/main.rs:11:2",sha)].map(l => l.target), ["abcde12","src/main.rs"]);
});

test("GitHub annotations and missing diagnostics", () => {
  const issue = decodeLog("2026-01-03T12:31:02.323Z ##[error]src/main.rs:14:2: not found",sha);
  assert.equal(issue.problem?.line,14);
  assert.equal(issue.error,0);
  assert.equal(decodeLog("$ echo FAIL\n0 errors",sha).problem,null);
});

test("only complete, ordered step boundaries permit slicing", () => {
  const steps = [{name:"Checkout"},{name:"Test"}];
  const log = decodeLog("[12:08:00] ▸ Step 1/2: Checkout\nOK\n[12:08:01] ▸ Step 2/2: Test\n\x1b[31m"+fail,sha);
  const output = stepLog(log,steps,1);
  assert.equal(output.text,fail);
  assert.equal(output.error,0);
  assert.ok(output.spans.has(1));
  assert.equal(stepLog(log,steps,0).problem,null);
  assert.equal(stepLog(log,[...steps].reverse(),1),log);
  const plain = decodeLog("##[group]Test\n"+fail,sha);
  assert.equal(stepLog(plain,steps,1),plain);
});

test("one very long line", () => {
  const line = "x".repeat(1024*1024);
  assert.equal(decodeLog(line+"\n"+fail,sha).error,line.length+1);
});

test("log wrapping measures visible ASCII cells and defers variable widths to CodeMirror",()=>{
  assert.equal(decodeLog("a\n\x1b[31mFAIL\x1b[0m\nabc",sha).maxColumns,4);
  assert.equal(decodeLog("a\tb",sha).maxColumns,Infinity);
  assert.equal(decodeLog("あ",sha).maxColumns,Infinity);
  assert.equal(decodeLog("short\n"+"x".repeat(300),sha).maxColumns,300);
});

test("log links use the shared tooltip for both files and commits", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/lib/ci/LogViewer.svelte", import.meta.url), "utf8");
  const attributes = source.slice(source.indexOf('class:"log-link"'), source.indexOf("if (paintState.pattern)"));
  assert.match(attributes, /"data-tooltip":\s*link\.line/);
  assert.doesNotMatch(attributes, /\btitle\s*:/);
});
