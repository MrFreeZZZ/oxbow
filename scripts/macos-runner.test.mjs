import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decide, prepare, runPhase, github, execute } from "./macos-runner.mjs";

const sha = "a".repeat(40);
const policy = "0790748ae029c0dd433bca53c3a016930fb63f8a";
const repository = { id: 1501045709, full_name: "MrFreeZZZ/oxbow-build" };
const runner = { id: 2, name: "oxbow-mac", busy: false, status: "online",
  labels: ["self-hosted", "macOS", "ARM64", "oxbow-mac"].map(name => ({ name })) };
const arm = "darwin-aarch64", intel = "darwin-x86_64";
const hash = data => createHash("sha256").update(data).digest("hex");
const start = Date.parse("2026-12-17T17:00:00Z");
const sent = decide({ phase: "tests" }, { kind: "ready" }, 0);

test("queue and dispatch uncertainty close at 120 seconds, independently per request", () => {
  assert.equal(sent.action, "dispatch");
  for (const kind of ["queued", "unmatched"]) {
    assert.equal(decide(sent, { kind }, 119999).action, "wait");
    assert.equal(decide(sent, { kind }, 120000).action, "hosted");
  }
  const other = decide({ phase: "package" }, { kind: "ready" }, 15000);
  assert.equal(decide(other, { kind: "queued" }, 120000).action, "wait");
  assert.equal(decide(sent, { kind: "running" }, 120000).action, "wait");
});

test("only uninterrupted offline time counts, silence and API outages are distinct", () => {
  const running = decide(sent, { kind: "running" }, 5000);
  const lost = decide(running, { kind: "offline" }, 10000);
  assert.equal(decide(lost, { kind: "offline" }, 129999).action, "wait");
  assert.equal(decide(lost, { kind: "offline" }, 130000).action, "hosted");
  for (const kind of ["running", "unknown"]) {
    const back = decide(lost, { kind }, 129000);
    assert.equal(decide(back, { kind: "offline" }, 130000).action, "wait");
  }
  assert.equal(decide(running, { kind: "running" }, 1200000).action, "wait");
  const outage = decide(running, { kind: "unknown" }, 35000);
  assert.equal(decide(outage, { kind: "unknown" }, 334999).action, "wait");
  assert.equal(decide(outage, { kind: "unknown" }, 335000).action, "fail");
  assert.equal(decide(outage, { kind: "success" }, 335000).action, "accept");
  assert.equal(decide(running, { kind: "queued" }, 150000).action, "fail");
});

test("known results take priority, timeouts fail and final decisions never reopen", () => {
  for (const [phase, limit] of [["tests", 3600000], ["package", 7200000]]) {
    const running = decide({ ...sent, phase }, { kind: "running" }, 1000);
    const lost = decide(running, { kind: "offline" }, limit - 119000);
    assert.equal(decide(lost, { kind: "offline" }, limit + 999).action, "wait");
    assert.equal(decide(lost, { kind: "offline" }, limit + 1000).action, "fail");
    for (const [kind, expected] of Object.entries({ success: "accept", failure: "fail", cancelled: "cancel", disk: "hosted" })) {
      const result = decide(lost, { kind }, limit + 1000);
      assert.equal(result.action, expected);
      assert.deepEqual(decide(result, { kind: "success" }, limit + 1001), result);
    }
  }
});

function context(phase = "tests", channel = "preview", legacy = "true") {
  const preview = channel === "preview";
  const ref = preview ? "refs/heads/preview" : "refs/tags/v2026.12.0";
  const outputs = { sha, version: preview ? "2026.12.0-preview.1021" : "2026.12.0",
    tag: preview ? "preview-" + sha : "v2026.12.0", epoch: "1797500000", base_release: "2026.11.3",
    commits_since_release: "72", matrix: JSON.stringify({ include: (preview ? [arm] : [arm, intel, "linux-x86_64", "windows-x86_64"]).map(platform => ({ platform })) }) };
  const { resolve, digest } = prepare(channel, outputs, { phase, gitLegacy: legacy });
  return { OXBOW_LOCAL_MAC: "all", FORCE_HOSTED: "false", MAC_RESOLVE: resolve, MAC_DIGEST: digest, PHASE: phase, GIT_LEGACY: legacy,
    RUNNER_OS: "Linux", RUNNER_ENVIRONMENT: "github-hosted", GITHUB_REPOSITORY: "MrFreeZZZ/oxbow", GITHUB_REPOSITORY_ID: "1405592001",
    GITHUB_EVENT_NAME: "push", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", GITHUB_REF: ref, GITHUB_SHA: sha,
    GITHUB_WORKFLOW_REF: "MrFreeZZZ/oxbow/.github/workflows/" + channel + ".yml@" + ref };
}

function fixture(env = context()) {
  let clock = start;
  const calls = [];
  const abort = new AbortController();
  const run = { id: 42, workflow_id: 458331536, head_sha: policy, head_branch: "main", event: "workflow_dispatch",
    path: ".github/workflows/macos.yml", display_title: "123-2-" + env.PHASE, repository, head_repository: repository,
    run_attempt: 1, status: "in_progress", conclusion: null };
  const job = { id: 99, run_id: 42, name: "Mac", run_attempt: 1, runner_id: 2, head_sha: policy,
    status: "in_progress", started_at: new Date(start).toISOString(), conclusion: null, steps: [] };
  const f = { run, job, calls, abort, env, runners: [structuredClone(runner)], matches: [run],
    finish(conclusion = "success") {
      for (const item of [run, job]) Object.assign(item, { status: "completed", conclusion });
      if (conclusion === "success") {
        const steps = env.PHASE === "tests" ? ["Test core and application"] :
          ["Verify and package Apple Silicon", "Verify and package Intel", "Upload the complete unsigned transfer"];
        if (JSON.parse(env.MAC_RESOLVE).git_legacy === "true") steps.push("Check Git legacy");
        job.steps = steps.map(name => ({ name, conclusion }));
      }
    },
    now: () => clock, signal: abort.signal, sleep(ms) { clock += ms; },
    async api(path, body, signal) {
      calls.push({ path, body, time: clock });
      const response = f.hook?.(path, signal);
      if (response !== undefined) return response;
      if (path.startsWith("/runners")) return { total_count: f.runners.length, runners: f.runners };
      if (path.endsWith("/dispatches")) return { workflow_run_id: 42 };
      if (path.includes("/runs?")) return { total_count: f.matches.length, workflow_runs: f.matches };
      if (path === "/runs/42") return run;
      if (path.startsWith("/runs/42/attempts/1/jobs")) return { total_count: 1, jobs: [job] };
      if (path === "/runs/42/cancel") return {};
      throw Error("Unexpected route");
    } };
  return f;
}

test("Preview binds Git legacy to the authorized test request and checks the private result", async () => {
  const required = context();
  const skipped = context("tests", "preview", "false");
  assert.equal(JSON.parse(required.MAC_RESOLVE).git_legacy, "true");
  assert.equal(context("tests", "preview", "").MAC_DIGEST, required.MAC_DIGEST);
  assert.equal(context("tests", "preview", "unknown").MAC_DIGEST, required.MAC_DIGEST);
  assert.notEqual(required.MAC_DIGEST, skipped.MAC_DIGEST);
  for (const conclusion of ["skipped", "failure", "missing"]) {
    const f = fixture(required);
    f.finish();
    f.job.steps = f.job.steps.filter(step => step.name !== "Check Git legacy");
    if (conclusion !== "missing") f.job.steps.push({ name: "Check Git legacy", conclusion });
    assert.equal((await runPhase(f.env, f)).action, "fail");
  }
  assert.equal(Object.hasOwn(JSON.parse(context("package").MAC_RESOLVE), "git_legacy"), false);
  const mismatch = fixture({ ...skipped, GIT_LEGACY: "true" });
  await assert.rejects(runPhase(mismatch.env, mismatch), /Invalid Mac controller/);
  assert.equal(mismatch.calls.length, 0);
  for (const env of [required, skipped, context("tests", "release")]) {
    const f = fixture(env);
    f.finish();
    assert.equal((await runPhase(env, f)).action, "accept");
  }
});

test("off, unknown mode, release in preview mode and force_hosted bypass all private calls", async () => {
  for (const change of [{ OXBOW_LOCAL_MAC: "" }, { OXBOW_LOCAL_MAC: "other" }, { OXBOW_LOCAL_MAC: "off" },
    { FORCE_HOSTED: "true" }, { OXBOW_LOCAL_MAC: "preview" }]) {
    const f = fixture({ ...context("tests", "release"), ...change });
    assert.equal((await runPhase(f.env, f)).action, "hosted");
    assert.equal(f.calls.length, 0);
  }
});

test("missing rights, offline, busy and wrong or ambiguous runners bypass dispatch", async () => {
  for (const runners of [[], [runner, runner], [runner, { ...runner, name: "other", id: 8 }], ...[{ busy: true }, { status: "offline" }, { labels: [] },
    { id: 3 }, { name: "another" }].map(change => [{ ...runner, ...change }]), null]) {
    const f = fixture();
    f.runners = runners;
    assert.equal((await runPhase(f.env, f)).action, "hosted");
    assert.equal(f.calls.length, 1);
  }
});

test("untrusted refs, hosts, PRs and altered payloads cannot use the App", async () => {
  for (const change of [{ GITHUB_REF: "refs/heads/main" }, { GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_REPOSITORY_ID: "2" },
    { GITHUB_WORKFLOW_REF: "any" }, { RUNNER_OS: "macOS" }, { RUNNER_ENVIRONMENT: "self-hosted" },
    { GITHUB_SHA: policy }, { MAC_DIGEST: sha }, { PHASE: "shell" }]) {
    const f = fixture({ ...context(), ...change });
    await assert.rejects(runPhase(f.env, f));
    assert.equal(f.calls.length, 0);
  }
});

test("a replacement builder must match its configured ID before dispatch and on the job", async () => {
  for (const [registered, executing, action] of [[725, 725, "accept"], [2, 725, "hosted"], [725, 2, "fail"]]) {
    const f = fixture({ ...context(), MAC_BUILD_RUNNER_ID: "725" });
    f.runners[0].id = registered;
    f.job.runner_id = executing;
    f.finish();
    assert.equal((await runPhase(f.env, f)).action, action);
    if (action === "hosted") assert.ok(!f.calls.some(c => c.body));
  }
  for (const pin of ["0", "0725", "725e0", "-1", "9007199254740993"]) {
    const f = fixture({ ...context(), MAC_BUILD_RUNNER_ID: pin });
    await assert.rejects(runPhase(f.env, f));
    assert.equal(f.calls.length, 0);
  }
});

test("lost dispatch response recovers the exact run once, without reserializing resolve", async () => {
  const f = fixture();
  f.hook = path => { if (path.endsWith("/dispatches")) throw Error("timeout"); };
  f.finish();
  assert.equal((await runPhase(f.env, f)).action, "accept");
  const posts = f.calls.filter(c => c.body);
  assert.deepEqual(posts.map(c => c.body), [{ ref: "main", inputs: { phase: "tests", request_id: "123-2-tests",
    start_by: "2026-12-17T17:02:00.000Z", resolve: f.env.MAC_RESOLVE } }]);
  assert.equal(hash(posts[0].body.inputs.resolve), f.env.MAC_DIGEST);
  assert.deepEqual(JSON.parse(f.env.MAC_RESOLVE).matrix, [arm]);
});

test("ambiguous response cannot accept another attempt, duplicates or reruns", async () => {
  for (const duplicate of [true, false]) {
    const f = fixture();
    f.hook = path => path.endsWith("/dispatches") ? {} : undefined;
    f.matches = duplicate ? [f.run, { ...f.run, id: 43 }] : [{ ...f.run, display_title: "123-1-tests" }];
    assert.equal((await runPhase(f.env, f)).action, duplicate ? "fail" : "hosted");
    assert.equal(f.calls.filter(c => c.path.endsWith("/dispatches")).length, 1);
    if (!duplicate) assert.equal(f.now() - start, 120000);
  }
  for (const change of [{ workflow_id: 1 }, { id: 5 }, { run_attempt: 2 }, { head_sha: sha }, { repository: { id: 1 } }]) {
    const f = fixture();
    Object.assign(f.run, change);
    f.finish();
    assert.equal((await runPhase(f.env, f)).action, "fail");
  }
});

test("recheck the result at the offline boundary before closing the local route", async () => {
  for (const result of ["success", "failure", "cancelled", null]) {
    const f = fixture();
    let boundaryReads = 0;
    f.hook = path => {
      if (path === "/runs/42") {
        f.runners[0].status = "offline";
        if (f.now() >= start + 120000 && ++boundaryReads === 2 && result) f.finish(result);
      }
      if (path.endsWith("/cancel")) { f.finish(); throw Error("late cancellation"); }
    };
    const out = await runPhase(f.env, f);
    assert.equal(out.action, result === "success" ? "accept" : result === "failure" ? "fail" : result ? "cancel" : "hosted");
    assert.equal(boundaryReads, 2);
    assert.equal(f.now() - start, 120000);
    assert.equal(f.calls.filter(c => c.path.endsWith("/cancel")).length, result ? 0 : 1);
  }
});

test("queue expiry, low disk and application errors use distinct routes", async () => {
  for (const [name, action] of [["queued", "hosted"], ["Insufficient disk space", "hosted"],
    ["Test core and application", "fail"], ["Compile Intel application", "fail"], ["Validate request and check out the authorized commit", "fail"]]) {
    const f = fixture();
    if (name === "queued") Object.assign(f.job, { status: "queued", runner_id: null, started_at: null });
    else { f.finish("failure"); f.job.steps = [{ name, conclusion: "failure" }]; }
    assert.equal((await runPhase(f.env, f)).action, action);
    if (name === "queued") assert.equal(f.now() - start, 120000);
  }
});

test("a known private run is cancelled on parent cancellation and working time limit", async () => {
  for (const cancel of [true, false]) {
    const f = fixture();
    f.hook = path => { if (cancel && path.includes("/jobs")) f.abort.abort(); };
    assert.equal((await runPhase(f.env, f)).action, cancel ? "cancel" : "fail");
    assert.equal(f.now() - start, cancel ? 0 : 3600000);
    assert.equal(f.calls.at(-1).path, "/runs/42/cancel");
  }
});

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "oxbow-controller-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("installation JWT, scope, refresh, masking and redirect isolation", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = { ...context(), MAC_APP_ID: "101", MAC_INSTALLATION_ID: "202", MAC_APP_PRIVATE_KEY: privateKey };
  const tokens = ["ghs_fixture_header.payload.signature".padEnd(520, "a"), "ghs_fixture_refresh.payload.signature".padEnd(704, "b")];
  let clock = start, count = 0;
  const masked = [];
  const api = github(env, async (url, init) => {
    if (url === "https://example.blob.core.windows.net/download") {
      assert.equal(init.headers, undefined);
      return new Response("zip");
    }
    const token = init.headers.Authorization.slice(7);
    assert.ok(masked.includes(token));
    assert.equal(init.headers["X-GitHub-Api-Version"], "2026-03-10");
    if (url.endsWith("/app/installations/202/access_tokens")) {
      const [header, payload, signature] = token.split(".");
      assert.ok(verify("RSA-SHA256", Buffer.from(header + "." + payload), publicKey, Buffer.from(signature, "base64url")));
      assert.equal(JSON.parse(Buffer.from(payload, "base64url")).iss, "101");
      assert.deepEqual(JSON.parse(init.body), { repository_ids: [repository.id], permissions: { actions: "write", administration: "read" } });
      return Response.json({ token: tokens[count++], expires_at: new Date(clock + 3600000).toISOString(),
        repositories: [repository], permissions: { actions: "write", administration: "read", metadata: "read" } }, { status: 201 });
    }
    assert.equal(token, tokens[count - 1]);
    assert.ok(url.startsWith("https://api.github.com/repos/MrFreeZZZ/oxbow-build/actions/"));
    if (url.endsWith("/zip")) return Response.redirect("https://example.blob.core.windows.net/download", 302);
    return Response.json({});
  }, () => clock, token => masked.push(token));
  await api("/runners");
  clock += 3000000;
  await api("/runners");
  assert.equal(count, 1);
  clock += 360000;
  assert.equal(await (await api("/artifacts/44/zip")).text(), "zip");
  assert.equal(count, 2);
});

const signer = generateKeyPairSync("ed25519");
const receiptKey = signer.publicKey.export({ type: "spki", format: "der" }).toString("base64");

function archive(dir, env, change) {
  const spec = JSON.parse(env.MAC_RESOLVE);
  const files = {};
  const requestId = "123-2-package";
  for (const platform of spec.matrix) {
    if (change === "partial" && platform === intel) continue;
    const prefix = "Oxbow_" + spec.version + "_" + platform;
    const hashes = {};
    const names = [prefix + ".app.tar.gz", prefix + ".zip"];
    if (spec.transfer && spec.channel === "release" && change !== "missing-dmg") names.push(prefix + ".dmg");
    for (const name of names) {
      files[platform + "/" + name] = name;
      hashes[name] = hash(name);
    }
    const { channel, version, tag } = spec;
    files[platform + "/receipt.json"] = JSON.stringify({ requestId: change === "receipt" ? "123-1-package" : requestId,
      channel, version, sha, tag, platform, hashes,
      apple: spec.transfer && change !== "unsigned" ? { input: change === "wrong-input" ? hash("wrong") : spec.transfer.sha256,
        team: "UYP5Z54C7X", identifier: "app.oxbow.desktop", cdhash: sha, status: "Accepted",
        ...(change === "private-id" && { submission: "00000000-0000-4000-8000-000000000000" }) } : undefined });
    if (spec.transfer && change !== "missing-proof") {
      const receipt = platform + "/receipt.json";
      const message = ["123-2-notarize", change === "other-run" ? "43" : "42",
        change === "other-request" ? sha : env.MAC_DIGEST, hash(files[receipt])];
      const key = change === "forged" ? generateKeyPairSync("ed25519").privateKey : signer.privateKey;
      files[platform + "/receipt.sig"] = sign(null, Buffer.from(JSON.stringify(message)), key).toString("base64");
      if (change === "changed-receipt") files[receipt] += " ";
      if (change === "changed-dmg") files[platform + "/" + prefix + ".dmg"] = "tampered";
      if (change === "changed-archive") files[platform + "/" + prefix + ".zip"] += "x";
    }
  }
  if (change === "escape") files["../outside"] = "bad";
  const bytes = execFileSync("python3", ["-c", `
import io, json, sys, zipfile
out = io.BytesIO()
with zipfile.ZipFile(out, 'w') as archive:
    for name, value in json.load(sys.stdin).items():
        archive.writestr(name, value)
sys.stdout.buffer.write(out.getvalue())`], { input: JSON.stringify(files), cwd: dir });
  return { bytes, artifact: { name: "macos-" + requestId, expired: false, id: 44, size_in_bytes: bytes.length,
    digest: "sha256:" + hash(bytes), workflow_run: { id: 42, repository_id: repository.id, head_repository_id: repository.id,
      head_sha: policy, head_branch: "main" } } };
}

test("accept only a complete private artifact bound to the exact run, digest, platforms and receipts", async t => {
  for (const change of ["valid", "digest", "partial", "receipt", "escape", "wrong-run", "extra", "name", "expired"]) {
    const env = { ...context("package", "release"), RUNNER_TEMP: temp(t) };
    const f = fixture(env);
    const { bytes, artifact } = archive(env.RUNNER_TEMP, env, change);
    if (change === "digest") artifact.digest = "sha256:" + hash("other");
    if (change === "wrong-run") artifact.workflow_run.id++;
    if (change === "name") artifact.name = "macos-123-1-package";
    if (change === "expired") artifact.expired = true;
    f.finish();
    f.hook = path => {
      if (path === "/runs/42/artifacts") return { total_count: change === "extra" ? 2 : 1, artifacts: [artifact] };
      if (path === "/artifacts/44/zip") return new Response(bytes);
    };
    const result = await runPhase(env, f);
    assert.equal(result.action, change === "valid" ? "accept" : "fail", change);
    if (change === "valid") assert.ok(readFileSync(join(env.RUNNER_TEMP, artifact.name, intel, "receipt.json")));
  }
});

test("one decision and a sanitized summary, no output after cancellation or failure", async t => {
  for (const conclusion of ["success", "failure", "cancelled"]) {
    const dir = temp(t);
    const f = fixture();
    f.env.GITHUB_OUTPUT = join(dir, "outputs");
    f.env.GITHUB_STEP_SUMMARY = join(dir, "summary");
    writeFileSync(f.env.GITHUB_OUTPUT, "");
    f.finish(conclusion);
    const result = await execute(f.env, f);
    const output = readFileSync(f.env.GITHUB_OUTPUT, "utf8");
    assert.equal(output, conclusion === "success" ? "executor=local\nrun_id=42\n" : "");
    const summary = readFileSync(f.env.GITHUB_STEP_SUMMARY, "utf8");
    assert.ok(summary.includes(result.reason) && summary.includes("0s") && !summary.includes(dir));
  }
});

test("slow dispatch and two concurrent phases cannot extend or share a queue deadline", async () => {
  const tests = fixture(), pkg = fixture(context("package"));
  tests.finish();
  pkg.hook = path => { if (path.endsWith("/dispatches")) pkg.sleep(9500); };
  Object.assign(pkg.job, { status: "queued", runner_id: null, started_at: null });
  const result = await Promise.all([tests, pkg].map(f => runPhase(f.env, f)));
  assert.deepEqual(result.map(r => r.action), ["accept", "hosted"]);
  assert.equal(pkg.now() - start, 120000);
  assert.equal(tests.now(), start);
});

test("a failing guard may still be in cleanup when the controller first sees it", async () => {
  for (const name of ["Insufficient disk space", "Reject expired requests"]) {
    const f = fixture();
    f.hook = path => {
      if (path !== "/runs/42") return;
      if (f.now() < start + 120000) Object.assign(f.job, { status: "queued", runner_id: null });
      else {
        Object.assign(f.job, { status: "in_progress", runner_id: 2, steps: [{ name, conclusion: "failure" }] });
        if (f.now() > start + 120000) f.finish("failure");
      }
    };
    assert.equal((await runPhase(f.env, f)).action, "hosted", name);
  }
});

test("a skipped test, wrong runner, cancelled run or timed out build never authorizes local success", async () => {
  for (const change of [{ runner_id: 3 }, { steps: [{ name: "Test core and application", conclusion: "skipped" }] },
    { conclusion: "timed_out" }, { name: "not Mac" }, { run_attempt: 2 }]) {
    const f = fixture();
    f.finish();
    Object.assign(f.job, change);
    assert.equal((await runPhase(f.env, f)).action, "fail");
  }
});

test("one transient API outage recovers, a prolonged one aborts without fallback", async () => {
  for (const recover of [false, true]) {
    const f = fixture();
    f.hook = path => {
      if (path !== "/runs/42" || f.now() === start) return;
      if (recover && f.now() >= start + 30000) f.finish();
      else throw Error("unavailable");
    };
    const result = await runPhase(f.env, f);
    assert.equal(result.action, recover ? "accept" : "fail");
    assert.equal(f.now() - start, recover ? 30000 : 315000);
  }
});

test("manual Release is confined to main even when the selected tag has a different SHA", async () => {
  for (const ref of ["refs/heads/main", "refs/heads/preview", "refs/tags/v2026.12.0"]) {
    const f = fixture({ ...context("tests", "release"), GITHUB_REF: ref, GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_SHA: policy, GITHUB_WORKFLOW_REF: "MrFreeZZZ/oxbow/.github/workflows/release.yml@" + ref });
    f.finish();
    if (ref === "refs/heads/main") assert.equal((await runPhase(f.env, f)).action, "accept");
    else await assert.rejects(runPhase(f.env, f));
  }
});

test("lost POST response searches all pages and rejects cross-page duplicates", async () => {
  for (const duplicate of [false, true]) {
    const f = fixture();
    f.finish();
    const first = Array.from({ length: 100 }, (_, i) => ({ id: i + 100, display_title: "other-" + i }));
    if (duplicate) first[20] = { ...f.run, id: 120 };
    f.hook = path => {
      if (path.endsWith("/dispatches")) throw Error("lost");
      if (path.includes("/runs?")) return { total_count: 101, workflow_runs: path.includes("&page=2") ? [f.run] : first };
    };
    assert.equal((await runPhase(f.env, f)).action, duplicate ? "fail" : "accept");
  }
});

test("no additional polling interval after a slow offline or deadline observation", async () => {
  const f = fixture();
  f.hook = path => {
    if (path === "/runs/42") f.runners[0].status = "offline";
    if (path.startsWith("/runners") && f.runners[0].status === "offline" && f.now() === start) f.sleep(6000);
  };
  assert.equal((await runPhase(f.env, f)).action, "hosted");
  assert.equal(f.now() - start, 126000);
});

test("a delayed cancel cannot adopt a late successful package", async () => {
  const f = fixture(context("package"));
  Object.assign(f.job, { status: "queued", runner_id: null });
  let cancelSignal;
  f.hook = (path, signal) => {
    if (path.endsWith("/cancel")) {
      cancelSignal = signal;
      f.sleep(3500);
      f.finish();
    }
  };
  assert.equal((await runPhase(f.env, f)).action, "hosted");
  assert.ok(cancelSignal instanceof AbortSignal);
  assert.equal(f.now() - start, 123500);
  assert.ok(!f.calls.some(c => c.path.includes("artifacts")));
});

test("a later page failure cannot hide an observed cancelled attempt behind fallback", async () => {
  const f = fixture();
  f.finish("cancelled");
  const first = [f.run, ...Array.from({ length: 99 }, (_, i) => ({ id: i + 100, display_title: "other-" + i }))];
  f.hook = path => {
    if (path.endsWith("/dispatches") || path.includes("&page=2")) throw Error("unavailable");
    if (path.includes("/runs?")) return { total_count: 101, workflow_runs: first };
  };
  assert.equal((await runPhase(f.env, f)).action, "fail");
  assert.ok(!f.calls.some(c => c.path.endsWith("/cancel")));
});

test("only a manual Release pilot may use the exact preview SHA", async () => {
  const pilot_key = Buffer.from("untrusted comment: fixture\n" + Buffer.concat([Buffer.from("Ed"), Buffer.alloc(40)]).toString("base64") + "\n").toString("base64");
  const base = context("tests", "release");
  const ref = "refs/heads/preview";
  const manual = { ...base, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: ref,
    GITHUB_WORKFLOW_REF: base.GITHUB_WORKFLOW_REF.replace(base.GITHUB_REF, ref) };
  const resolve = JSON.stringify({ ...JSON.parse(base.MAC_RESOLVE), pilot_key });
  const env = { ...manual, OXBOW_PILOT: "true", OXBOW_PILOT_PUBLIC_KEY: pilot_key, MAC_RESOLVE: resolve, MAC_DIGEST: hash(resolve) };
  for (const invalid of [manual, { ...env, GITHUB_SHA: policy }, { ...env, GITHUB_EVENT_NAME: "push" },
    { ...env, OXBOW_PILOT_PUBLIC_KEY: "" }]) {
    const f = fixture(invalid);
    await assert.rejects(runPhase(f.env, f));
    assert.equal(f.calls.length, 0);
  }
  const f = fixture(env);
  f.finish();
  assert.equal((await runPhase(env, f)).action, "accept");
});

test("a dispatch can temporarily show the workflow name before GitHub evaluates run-name", async () => {
  for (const [change, expected, elapsed] of [
    [{}, "accept", 15000],
    [{ head_sha: sha }, "fail", 0],
    [{ display_title: "123-1-tests" }, "fail", 0],
    [{ status: "completed", conclusion: "success" }, "fail", 0],
  ]) {
    const f = fixture();
    f.hook = path => {
      if (path !== "/runs/42") return;
      if (f.now() === start) return { ...f.run, status: "queued", display_title: "Private macOS", ...change };
      f.finish();
    };
    assert.equal((await runPhase(f.env, f)).action, expected);
    assert.equal(f.now() - start, elapsed);
    assert.equal(f.calls.filter(c => c.path.endsWith("/dispatches")).length, 1);
    assert.ok(!f.calls.some(c => c.time === start && c.path.includes("/attempts")));
  }
  const f = fixture();
  Object.assign(f.run, { status: "queued", display_title: "Private macOS" });
  assert.equal((await runPhase(f.env, f)).action, "hosted");
  assert.equal(f.now() - start, 120000);
  assert.ok(!f.calls.some(c => c.path.endsWith("/cancel")));
});

test("every build route requires the pinned signer and both notarized archives", async t => {
  for (const channel of ["preview", "release"]) for (const change of [
    "valid", "busy", "offline", "wrong-runner", "builder", "wrong-input", "unsigned", "failed", "partial", "wrong-policy", "private-id",
    "missing-proof", "other-run", "other-request", "forged", "changed-receipt", "changed-archive", "missing-dmg", "changed-dmg",
  ]) {
    const env = { ...context("notarize", channel), RUNNER_TEMP: temp(t), FORCE_HOSTED: "true",
      OXBOW_LOCAL_MAC: "off", MAC_SIGNER_RECEIPT_KEY: receiptKey, MAC_NOTARY_RUNNER_ID: "9", MAC_NOTARY_WORKFLOW_ID: "87" };
    env.MAC_RESOLVE = JSON.stringify({ ...JSON.parse(env.MAC_RESOLVE), transfer: { id: "77", sha256: hash("input") } });
    env.MAC_DIGEST = hash(env.MAC_RESOLVE);
    const f = fixture(env);
    if (change === "valid") {
      await assert.rejects(runPhase({ ...env, MAC_BUILD_RUNNER_ID: env.MAC_NOTARY_RUNNER_ID }, f));
      assert.deepEqual(f.calls, []);
    }
    f.runners.push({ id: 9, name: "oxbow-signer", status: change === "offline" ? "offline" : "online",
      busy: change === "busy", labels: ["self-hosted", "macOS", "ARM64", "oxbow-signer"].map(name => ({ name })) });
    if (change !== "builder") Object.assign(f.run, { workflow_id: 87, path: ".github/workflows/notarize.yml" });
    if (change === "wrong-policy") f.run.head_sha = sha;
    f.finish(change === "failed" ? "failure" : "success");
    Object.assign(f.job, { name: "Notarize", runner_id: change === "wrong-runner" ? 2 : 9,
      steps: ["Require isolated bridge account", "Request verified signature from local service", "Upload notarized transfer"].map(name => ({ name, conclusion: "success" })) });
    const { bytes, artifact } = archive(env.RUNNER_TEMP, env, change);
    artifact.name = "macos-123-2-notarize";
    f.hook = path => {
      if (path === "/runs/42/artifacts") return { total_count: 1, artifacts: [artifact] };
      if (path === "/artifacts/44/zip") return new Response(bytes);
    };
    const result = await runPhase(env, f);
    const ok = change === "valid" || (channel === "preview" && ["partial", "missing-dmg"].includes(change));
    assert.equal(result.action, ok ? "accept" : "fail", channel + " " + change);
    if (ok) assert.equal(f.calls.find(c => c.body?.inputs).path, "/workflows/87/dispatches");
  }
});

test("missing or malformed service keys prevent dispatch", async () => {
  for (const key of [undefined, "", receiptKey + "!"]) {
    const env = { ...context("notarize", "preview"), MAC_NOTARY_RUNNER_ID: "9", MAC_NOTARY_WORKFLOW_ID: "87",
      MAC_SIGNER_RECEIPT_KEY: key };
    const f = fixture(env);
    await assert.rejects(runPhase(env, f));
    assert.deepEqual(f.calls, []);
  }
});
