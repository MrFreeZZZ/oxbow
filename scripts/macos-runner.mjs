// The Ubuntu controller owns the only decision for one public attempt and phase.
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import { appendFileSync, createWriteStream, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { identity, platforms, publicKey } from "./release.mjs";
import { verifyTransfer } from "./macos-package.mjs";

const source = "MrFreeZZZ/oxbow";
const build = "MrFreeZZZ/oxbow-build";
const buildId = 1501045709;
const workflow = 458331536;
const policy = "0790748ae029c0dd433bca53c3a016930fb63f8a";
const grace = 120000;
const poll = 15000;
const workLimit = phase => phase === "tests" ? 3600000 : 7200000;
const unavailableLimit = 300000;
const positive = value => Number.isSafeInteger(value) && value > 0;
const digest = value => createHash("sha256").update(value).digest("hex");

function check(ok) {
  if (!ok) throw Error("Invalid Mac controller input or response");
}

function legacyScope(channel, phase, required) {
  if (channel !== "preview" || phase !== "tests") return undefined;
  // Only a verified frontend or documentation change can skip the check.
  return required === "false" ? "false" : "true";
}

export function prepare(channel, outputs, { pilotKey, transfer, phase, gitLegacy } = {}) {
  const { sha, version, tag, epoch, base_release, commits_since_release } = outputs;
  const info = identity(channel, version, sha, tag);
  const all = JSON.parse(outputs.matrix).include.map(item => item.platform);
  check(isDeepStrictEqual(all, platforms[channel]));
  const matrix = all.filter(name => name.startsWith("darwin-"));
  const resolve = JSON.stringify({ repository: source, ...info, epoch, base_release, commits_since_release,
    matrix, pilot_key: pilotKey, transfer, git_legacy: legacyScope(channel, phase, gitLegacy) });
  return { resolve, digest: digest(resolve) };
}

function request(env) {
  const { GITHUB_REF: ref, GITHUB_EVENT_NAME: event, PHASE: phase, MAC_RESOLVE: resolve } = env;
  const spec = JSON.parse(resolve);
  if (phase === "notarize") {
    check(positive(Number(spec.transfer?.id)) && typeof spec.transfer.id === "string" && /^[1-9]\d*$/.test(spec.transfer.id) &&
      /^[a-f0-9]{64}$/.test(spec.transfer.sha256));
  } else check(!Object.hasOwn(spec, "transfer"));
  const { channel, version, sha, tag } = spec;
  check(spec.git_legacy === legacyScope(channel, phase, env.GIT_LEGACY));
  identity(channel, version, sha, tag);
  check(spec.repository === source && digest(resolve) === env.MAC_DIGEST &&
    isDeepStrictEqual(spec.matrix, platforms[channel].filter(name => name.startsWith("darwin-"))));
  check(env.RUNNER_OS === "Linux" && env.RUNNER_ENVIRONMENT === "github-hosted" &&
    env.GITHUB_REPOSITORY === source && env.GITHUB_REPOSITORY_ID === "1405592001" &&
    env.GITHUB_WORKFLOW_REF === source + "/.github/workflows/" + channel + ".yml@" + ref);
  if (env.OXBOW_PILOT === "true") check(event === "workflow_dispatch" && spec.pilot_key === publicKey(env));
  else check(!Object.hasOwn(spec, "pilot_key"));
  check(event === "workflow_dispatch" || event === "push");
  const manual = event === "workflow_dispatch" && channel === "release";
  const fromPreview = channel === "preview" || (spec.pilot_key && ref === "refs/heads/preview");
  check(ref === (fromPreview ? "refs/heads/preview" : manual ? "refs/heads/main" : "refs/tags/" + tag));
  check((manual && !spec.pilot_key) || env.GITHUB_SHA === sha);
  const id = [env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, phase].join("-");
  check(/^[1-9]\d*-[1-9]\d*-(tests|package|notarize)$/.test(id));
  return { id, phase, resolve, spec };
}

// All clocks are milliseconds. Offline requires consecutive observations. An API
// outage breaks that interval and never counts as evidence of a disconnected Mac.
export function decide(state, observation, now) {
  if (["accept", "hosted", "fail", "cancel"].includes(state.action)) return state;
  const { kind } = observation;
  const next = { ...state };
  const result = (action, reason) => ({ ...next, action, reason });
  if (kind === "cancelled") return result("cancel", "cancelled");
  if (kind === "success") return result("accept", "verified private job");
  if (kind === "failure") return result("fail", "private job failed or invalid");
  if (kind === "disk") return result("hosted", "insufficient disk space");
  if (kind === "expired" && now - state.sent >= grace) return result("hosted", "late start");
  if (state.sent == null) {
    if (kind !== "ready") return result("hosted", observation.reason ?? "Mac unavailable");
    next.sent = now;
    return result("dispatch", "Mac ready");
  }
  if (kind === "running" || kind === "offline") {
    next.started ??= observation.started ?? now;
  }
  if (next.started != null && now - next.started >= workLimit(state.phase)) return result("fail", "Mac job time limit");
  next.offline = kind === "offline" ? state.offline ?? now : undefined;
  next.unknown = kind === "unknown" ? state.unknown ?? now : undefined;
  if (kind === "unknown") {
    if (now - next.unknown >= unavailableLimit) return result("fail", "private status unavailable");
  } else if (kind === "queued" || kind === "unmatched") {
    if (next.started != null) return result("fail", "lost job identity");
    if (now - state.sent >= grace) return result("hosted", "no start confirmed");
  } else if (kind === "offline") {
    if (now - next.offline >= grace) return result("hosted", "Mac disconnected");
  } else if (kind !== "running") return result("fail", "unexpected private status");
  return result("wait", kind);
}

async function mac(api, signal, target) {
  const { runnerId } = target;
  const { total_count, runners } = await api("/runners?per_page=100", undefined, signal);
  function eligible(item) {
    const labels = item.labels.map(label => label.name.toLowerCase());
    return ["self-hosted", "macos", "arm64", target.runner].every(label => labels.includes(label));
  }
  const matches = runners.filter(item => item.id === runnerId || item.name === target.runner || eligible(item));
  const [runner] = matches;
  check(total_count === runners.length && matches.length === 1 && runner.id === runnerId && runner.name === target.runner);
  check(eligible(runner));
  return runner;
}

function trusted(run, requestId, id, target) {
  return positive(id) && run.id === id && run.run_attempt === 1 && run.display_title === requestId &&
    run.workflow_id === target.workflow && run.path === ".github/workflows/" + target.file && run.event === "workflow_dispatch" &&
    run.head_branch === "main" && run.head_sha === policy &&
    [run.repository, run.head_repository].every(repo => repo?.id === buildId && repo.full_name === build);
}

async function observe(session, api, signal) {
  const { target } = session;
  const get = path => api(path, undefined, signal);
  const failure = { kind: "failure" };
  if (!session.id && !session.dispatched) {
    // A lost POST response is ambiguous. Never dispatch a second time.
    const created = encodeURIComponent(">=" + new Date(session.sent - 60000).toISOString().slice(0, 19) + "Z");
    const path = `/workflows/${target.workflow}/runs?branch=main&event=workflow_dispatch&created=${created}&per_page=100`;
    let match;
    const seen = new Set();
    for (let page = 1; ; page++) {
      const { total_count, workflow_runs } = await get(path + "&page=" + page);
      // A filtered search is limited to 1000 results. Reject truncated or
      // shifting pages rather than claiming uniqueness from a partial list.
      if (total_count > 1000 || page > 10 || workflow_runs.length !== Math.min(100, total_count - seen.size)) return failure;
      for (const item of workflow_runs) {
        if (!positive(item.id) || seen.has(item.id)) return failure;
        seen.add(item.id);
        if (item.display_title !== session.requestId) continue;
        if (match || (session.candidate && session.candidate !== item.id) || !trusted(item, session.requestId, item.id, target)) return failure;
        // Remember a partial match across API failures. Until uniqueness is
        // proven we may neither cancel this ID nor treat the attempt as absent.
        session.candidate = item.id;
        match = item;
      }
      if (seen.size === total_count) break;
    }
    if (!match) return session.candidate ? failure : { kind: "unmatched" };
    session.id = match.id;
  }
  const id = session.id ?? session.dispatched;
  const path = "/runs/" + id;
  const run = await get(path);
  // Before evaluating run-name GitHub may briefly return the workflow name.
  // Wait only on the dispatch response ID. An unverified title cannot authorize
  // a result, a jobs lookup or cancellation.
  if (!session.id && run.status === "queued" && !run.conclusion && trusted(run, "Private macOS", id, target)) {
    return { kind: "queued" };
  }
  if (!trusted(run, session.requestId, id, target)) {
    session.id = undefined; // Never cancel an unrelated run.
    return failure;
  }
  session.id = id;
  session.done = run.status === "completed";
  if (run.conclusion === "cancelled") return { kind: "cancelled" };
  const { total_count, jobs } = await get(path + "/attempts/1/jobs?per_page=100");
  if (!total_count && !jobs.length && !run.conclusion && !session.job) return { kind: "queued" };
  const [job] = jobs;
  if (total_count !== 1 || jobs.length !== 1 || job.name !== target.job || job.run_id !== session.id ||
    job.run_attempt !== 1 || job.head_sha !== policy || !positive(job.id) || (session.job && session.job !== job.id)) return failure;
  session.job = job.id;
  if (job.conclusion === "cancelled") return { kind: "cancelled" };
  if (job.runner_id && job.runner_id !== target.runnerId) return failure;
  if (!job.conclusion && !run.conclusion && ["queued", "waiting", "pending"].includes(job.status)) return { kind: "queued" };
  if (job.runner_id !== target.runnerId) return failure;
  const errors = job.steps.filter(step => step.conclusion === "failure");
  // An always() cleanup can keep a failed guard in progress. Wait for its
  // conclusion before classifying it, so a failed cleanup cannot be hidden.
  if (errors.length === 1 && ["Insufficient disk space", "Reject expired requests"].includes(errors[0].name)) {
    if (!job.conclusion && !run.conclusion) return { kind: "unknown" };
    if (job.conclusion !== "failure" || (run.conclusion && run.conclusion !== "failure")) return failure;
    if (errors[0].name === "Insufficient disk space") return { kind: "disk" };
    if (errors[0].name === "Reject expired requests") return { kind: "expired" };
  }
  if (errors.length || (run.conclusion && run.conclusion !== "success")) return failure;
  if (job.status === "completed" && job.conclusion === "success") {
    if (!run.conclusion) return { kind: "unknown" };
    const complete = session.required.every(name => job.steps.some(step => step.name === name && step.conclusion === "success"));
    return run.status === "completed" && complete ? { kind: "success" } : failure;
  }
  if (job.status !== "in_progress" || job.conclusion || run.conclusion) return failure;
  const started = Date.parse(job.started_at);
  if (!Number.isFinite(started)) return failure;
  const { status } = await mac(api, signal, target);
  return { kind: status === "online" ? "running" : status === "offline" ? "offline" : "unknown", started };
}

export async function runPhase(env, options = {}) {
  const { now = Date.now, signal = new AbortController().signal, sleep = delay, api = github(env) } = options;
  const phase = env.PHASE;
  const signing = phase === "notarize";
  // Keep the original pin until the protected environment is migrated.
  const buildPin = env.MAC_BUILD_RUNNER_ID || "2";
  check(/^[1-9]\d*$/.test(buildPin) && positive(Number(buildPin)));
  const runnerId = Number(buildPin);
  const target = signing ? { workflow: Number(env.MAC_NOTARY_WORKFLOW_ID), file: "notarize.yml",
    runner: "oxbow-signer", runnerId: Number(env.MAC_NOTARY_RUNNER_ID), job: "Notarize" } :
    { workflow, file: "macos.yml", runnerId, runner: "oxbow-mac", job: "Mac" };
  check(positive(target.workflow) && positive(target.runnerId));
  let receiptKey;
  if (signing) {
    check(target.runnerId !== runnerId && target.workflow !== workflow);
    const key = Buffer.from(env.MAC_SIGNER_RECEIPT_KEY, "base64");
    receiptKey = createPublicKey({ key, format: "der", type: "spki" });
    check(receiptKey.asymmetricKeyType === "ed25519" &&
      receiptKey.export({ format: "der", type: "spki" }).toString("base64") === env.MAC_SIGNER_RECEIPT_KEY);
  }
  const initial = { phase };
  const unavailable = reason => signing ? { action: "fail", reason } : decide(initial, { kind: "unavailable", reason }, now());
  if (signal.aborted) return decide(initial, { kind: "cancelled" }, now());
  const mode = env.OXBOW_LOCAL_MAC;
  if (!signing && (env.FORCE_HOSTED === "true" || !["all", "preview"].includes(mode))) return unavailable("hosted mode");
  const req = request(env);
  if (!signing && mode === "preview" && req.spec.channel !== "preview") return unavailable("preview only");
  let runner;
  try { runner = await mac(api, signal, target); }
  catch { if (!signal.aborted) return unavailable("runner lookup failed"); }
  if (signal.aborted) return decide(initial, { kind: "cancelled" }, now());
  if (runner.status !== "online" || runner.busy !== false) return unavailable("Mac busy or offline");

  let state = decide(initial, { kind: "ready" }, now());
  const required = {
    tests: ["Test core and application"],
    package: ["Verify and package Apple Silicon", "Upload the complete unsigned transfer"],
    notarize: ["Require isolated bridge account", "Request verified signature from local service", "Upload notarized transfer"],
  }[phase];
  if (req.spec.git_legacy === "true") required.push("Check Git legacy");
  if (phase === "package" && req.spec.channel === "release") required.push("Verify and package Intel");
  const session = { target, requestId: req.id, required, sent: state.sent };
  const inputs = { request_id: req.id, phase, start_by: new Date(state.sent + grace).toISOString(), resolve: req.resolve };
  try {
    const response = await api(`/workflows/${target.workflow}/dispatches`, { ref: "main", inputs }, signal);
    if (positive(response.workflow_run_id)) session.dispatched = response.workflow_run_id;
  } catch { /* Recover by exact request ID below. */ }

  function deadline() {
    const hard = state.started == null ? Infinity : state.started + workLimit(phase);
    if (state.unknown != null) return Math.min(hard, state.unknown + unavailableLimit);
    if (state.offline != null) return Math.min(hard, state.offline + grace);
    return state.started == null ? state.sent + grace : hard;
  }
  async function read() {
    // Limit the whole observation, including its sequential GETs. At a deadline
    // allow a bounded final read to catch results already committed by GitHub.
    const left = deadline() - now();
    const timeout = AbortSignal.timeout(left > 0 ? Math.min(left, 10000) : 10000);
    try { return await observe(session, api, AbortSignal.any([signal, timeout])); }
    catch { return { kind: session.id || session.dispatched || session.candidate ? "unknown" : "unmatched" }; }
  }
  while (!signal.aborted) {
    const tick = now();
    const due = deadline();
    let observation = await read();
    // A GET cut short by our own deadline does not start a new five-minute
    // outage or reset the offline timer without a final status check.
    if (tick < due && now() >= due && observation.kind === "unknown" && !signal.aborted) observation = await read();
    let next = decide(state, observation, now());
    // Re-read before committing to fallback. A result may have arrived while
    // we were checking the runner. Once closed, cancellation is best effort.
    if (next.action === "hosted" && !signal.aborted) next = decide(state, await read(), now());
    state = next;
    if (state.action !== "wait" || signal.aborted) break;
    try { await sleep(Math.max(0, Math.min(tick + poll, deadline()) - now()), undefined, { signal }); }
    catch { break; }
  }
  if (signal.aborted) state = { action: "cancel", reason: "parent cancelled" };
  if (state.action === "wait") state = { action: "fail", reason: "poll interrupted" };
  if (session.id && !session.done && state.action !== "accept") {
    try { await api("/runs/" + session.id + "/cancel", {}, AbortSignal.timeout(4500)); }
    catch { /* The private workflow has its own deadline and cannot publish. */ }
  }
  if (signal.aborted) return { action: "cancel", reason: "parent cancelled" };
  if (signing && state.action === "hosted") return { action: "fail", reason: state.reason };
  if (state.action === "accept" && (signing || phase === "package")) {
    try { await receive(req, session.id, api, env.RUNNER_TEMP, signal, receiptKey); }
    catch { return { action: signal.aborted ? "cancel" : "fail", reason: "transfer rejected" }; }
  }
  return { ...state, runId: session.id };
}

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");

// No ambient gh credentials. The signing key and installation token stay in
// this Ubuntu process. Mint again before expiry for long packaging jobs.
export function github(env, send = fetch, now = Date.now, mask = value => console.log("::add-mask::" + value)) {
  let token, expires = 0;
  async function call(path, body, bearer, signal) {
    return send("https://api.github.com" + path, {
      method: body ? "POST" : "GET", body: JSON.stringify(body), signal, redirect: "manual",
      headers: { Authorization: "Bearer " + bearer, Accept: "application/vnd.github+json",
        "Content-Type": "application/json", "X-GitHub-Api-Version": "2026-03-10" },
    });
  }
  async function refresh(signal) {
    const { MAC_APP_ID: app, MAC_INSTALLATION_ID: installation, MAC_APP_PRIVATE_KEY: key } = env;
    check(/^[1-9]\d*$/.test(app) && /^[1-9]\d*$/.test(installation) && key);
    const seconds = Math.floor(now() / 1000);
    const unsigned = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iss: app, iat: seconds - 60, exp: seconds + 540 });
    const jwt = unsigned + "." + sign("RSA-SHA256", Buffer.from(unsigned), key).toString("base64url");
    mask(jwt);
    const permissions = { actions: "write", administration: "read" };
    const response = await call("/app/installations/" + installation + "/access_tokens",
      { repository_ids: [buildId], permissions }, jwt, signal);
    check(response.status === 201);
    const grant = await response.json();
    check(typeof grant.token === "string" && grant.token.length && !/\s/.test(grant.token));
    mask(grant.token);
    check(grant.repositories?.length === 1 && grant.repositories[0].id === buildId &&
      isDeepStrictEqual({ metadata: "read", ...grant.permissions }, { ...permissions, metadata: "read" }));
    const expiry = Date.parse(grant.expires_at);
    check(expiry > now() + 300000);
    token = grant.token;
    expires = expiry;
  }
  return async (path, body, parent) => {
    const timeout = AbortSignal.timeout(10000);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    if (now() + 300000 >= expires) await refresh(signal);
    const response = await call("/repos/" + build + "/actions" + path, body, token, signal);
    if (response.status === 401) expires = 0;
    if (path.endsWith("/zip")) {
      check(response.status === 302);
      const url = new URL(response.headers.get("location"));
      check(url.protocol === "https:" && (url.hostname.endsWith(".blob.core.windows.net") ||
        url.hostname.endsWith(".actions.githubusercontent.com")));
      const deadline = AbortSignal.timeout(300000);
      const download = await send(url.href, { redirect: "error", signal: parent ? AbortSignal.any([parent, deadline]) : deadline });
      check(download.status === 200);
      return download;
    }
    if (path.endsWith("/cancel")) { check(response.status === 202); return; }
    check(response.status === 200);
    return response.json();
  };
}

// Read only the expected files into fresh regular files. Do not extract paths,
// permissions, links or timestamps supplied by the private artifact.
const unpack = `
import json, os, shutil, sys, zipfile
expected = json.loads(sys.argv[2])
with zipfile.ZipFile(sys.argv[1]) as archive:
    for item in archive.infolist():
        name = item.orig_filename
        if name not in expected or item.file_size > expected.pop(name):
            raise ValueError("Unexpected transfer entry")
        os.makedirs(os.path.dirname(name), exist_ok=True)
        with archive.open(item) as src, open(name, "xb") as dest:
            shutil.copyfileobj(src, dest)
    if expected:
        raise ValueError("Missing transfer entry")
`;

// The private runner transports the archives. Only the Mac service can attest
// the receipt for this exact public request and private workflow run.
function verifyReceipt(dir, req, runId, key) {
  const file = join(dir, "receipt.sig");
  const encoded = readFileSync(file, "utf8");
  const signature = Buffer.from(encoded, "base64");
  const hash = digest(readFileSync(join(dir, "receipt.json")));
  const message = Buffer.from(JSON.stringify([req.id, String(runId), digest(req.resolve), hash]));
  check(signature.length === 64 && signature.toString("base64") === encoded && verify(null, message, key, signature));
  unlinkSync(file);
}

async function receive(req, runId, api, temp, signal, receiptKey) {
  const { total_count, artifacts } = await api("/runs/" + runId + "/artifacts", undefined, signal);
  const [artifact] = artifacts;
  const name = "macos-" + req.id;
  check(total_count === 1 && artifacts.length === 1 && positive(artifact.id) && artifact.name === name && artifact.expired === false);
  const origin = artifact.workflow_run;
  check(origin.id === runId && origin.repository_id === buildId && origin.head_repository_id === buildId &&
    origin.head_branch === "main" && origin.head_sha === policy);
  const { channel, version, tag, sha, matrix } = req.spec;
  const info = identity(channel, version, sha, tag);
  const withDmg = req.phase === "notarize" && channel === "release";
  check(positive(artifact.size_in_bytes) && artifact.size_in_bytes <= matrix.length * (withDmg ? 769 : 513) * 1024 ** 2);
  const expected = {};
  for (const platform of matrix) {
    const prefix = platform + "/Oxbow_" + version + "_" + platform;
    expected[prefix + ".app.tar.gz"] = expected[prefix + ".zip"] = 256 * 1024 ** 2;
    if (withDmg) expected[prefix + ".dmg"] = 256 * 1024 ** 2;
    expected[platform + "/receipt.json"] = 4096;
    if (req.phase === "notarize") expected[platform + "/receipt.sig"] = 88;
  }
  const root = realpathSync(temp);
  const dir = mkdtempSync(join(root, "mac-transfer-"));
  const file = join(dir, "download.zip");
  try {
    const zip = await api("/artifacts/" + artifact.id + "/zip", undefined, signal);
    const hash = createHash("sha256");
    let bytes = 0;
    await pipeline(zip.body, async function* (stream) {
      for await (const chunk of stream) {
        bytes += chunk.length;
        check(bytes <= artifact.size_in_bytes);
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(file, { flags: "wx" }), { signal });
    check(bytes === artifact.size_in_bytes && "sha256:" + hash.digest("hex") === artifact.digest);
    execFileSync("python3", ["-I", "-c", unpack, file, JSON.stringify(expected)],
      { cwd: dir, env: { PATH: process.env.PATH }, timeout: 60000, stdio: "ignore" });
    rmSync(file);
    for (const platform of matrix) {
      const expectedApple = req.phase === "notarize"
        ? { input: req.spec.transfer.sha256, pilot: !!req.spec.pilot_key } : undefined;
      if (expectedApple) verifyReceipt(join(dir, platform), req, runId, receiptKey);
      verifyTransfer(join(dir, platform), info, platform, req.id.replace(/-notarize$/, "-package"), expectedApple);
    }
    signal.throwIfAborted();
    renameSync(dir, join(root, name));
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function execute(env, options = {}) {
  const now = options.now ?? Date.now;
  const start = now();
  let result;
  try { result = await runPhase(env, options); }
  catch { result = { action: "fail", reason: "invalid controller input" }; }
  if (options.signal?.aborted) result = { action: "cancel", reason: "parent cancelled" };
  const seconds = Math.ceil((now() - start) / 1000);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `Mac controller — ${result.action} (${result.reason}, ${seconds}s)\n`);
  if (result.action === "accept") appendFileSync(env.GITHUB_OUTPUT, `executor=local\nrun_id=${result.runId}\n`);
  if (result.action === "hosted") appendFileSync(env.GITHUB_OUTPUT, "executor=hosted\n");
  return result;
}

if (import.meta.main) {
  try {
    const env = process.env;
    if (process.argv[2] === "prepare") {
      const transfer = env.PHASE === "notarize" ? { id: env.TRANSFER_ID, sha256: env.TRANSFER_SHA256?.replace(/^sha256:/, "") } : undefined;
      const prepared = prepare(env.CHANNEL, JSON.parse(env.RESOLVED), {
        pilotKey: env.OXBOW_PILOT === "true" ? publicKey() : undefined, transfer,
        phase: env.PHASE, gitLegacy: env.GIT_LEGACY,
      });
      appendFileSync(env.GITHUB_OUTPUT, `resolve=${prepared.resolve}\ndigest=${prepared.digest}\n`);
    } else if (process.argv[2] === "run") {
      const controller = new AbortController();
      for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => controller.abort());
      const result = await execute(env, { signal: controller.signal });
      if (result.action === "cancel" || result.action === "fail") process.exitCode = 1;
    } else throw Error();
  } catch {
    console.error("Mac controller failed");
    process.exitCode = 1;
  }
}
