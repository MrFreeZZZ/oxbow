import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { distributionPlan, selectArtifacts, mergePackages, buildConfig, macBundleVersion, macInfoPlist, verifyMacVersions, collect, identity, manifest, platforms, verifyArtifact, verifyBuildMetadata } from "./release.mjs";
import { previewDecision, validatePublished } from "./publish-release.mjs";
import { migration, nextVersion, publishedBase, resolveVersions } from "./versioning.mjs";
import { compatibilityRequired } from "./git-compatibility-scope.mjs";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const id = Buffer.from("0102030405060708", "hex");
const rawKey = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
const keyPacket = Buffer.concat([Buffer.from("Ed"), id, rawKey]);
const key = Buffer.from(`untrusted comment: test\n${keyPacket.toString("base64")}\n`).toString("base64");
const data = Buffer.from("Oxbow signed distribution fixture");
const sha = "a".repeat(40);
const apple = { identifier: "app.oxbow.desktop", team: "UYP5Z54C7X", input: "c".repeat(64),
  status: "Accepted", cdhash: "b".repeat(40) };

function signature(bytes, version = "0.1.550") {
  const raw = sign(null, createHash("blake2b512").update(bytes).digest(), privateKey);
  const packet = Buffer.concat([Buffer.from("ED"), id, raw]);
  const comment = `timestamp:1700000000\tfile:test\tversion:${version}`;
  const global = sign(null, Buffer.concat([raw, Buffer.from(comment)]), privateKey);
  return Buffer.from(`untrusted comment: test\n${packet.toString("base64")}\ntrusted comment: ${comment}\n${global.toString("base64")}\n`).toString("base64");
}

function fixture(t, channel = "preview") {
  const root = mkdtempSync(join(tmpdir(), "oxbow-distribution-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const info = identity(channel, "0.1.550", sha, channel === "preview" ? `preview-${sha}` : "v0.1.550");
  const directory = join(root, "release-assets");
  mkdirSync(join(directory, "metadata"), { recursive: true });
  for (const platform of platforms[channel]) {
    const prefix = `Oxbow_${info.version}_${platform}`;
    const mac = platform.startsWith("darwin-"), linux = platform.startsWith("linux-");
    const filename = prefix + (mac ? ".app.tar.gz" : linux ? ".AppImage" : "-setup.exe");
    const installers = mac ? [`${prefix}.zip`] : linux ? [`${prefix}.deb`] : [];
    if (mac && channel === "release") installers.push(prefix + ".dmg");
    for (const installer of installers) writeFileSync(join(directory, installer), data);
    writeFileSync(join(directory, filename), data);
    writeFileSync(join(directory, `${filename}.sig`), signature(data));
    writeFileSync(join(directory, "metadata", `${platform}.json`), JSON.stringify({ ...info, platform, filename, installers, apple: mac ? apple : undefined, sha256: createHash("sha256").update(data).digest("hex"),
      dmgSha256: mac && channel === "release" ? createHash("sha256").update(data).digest("hex") : undefined,
      zipSha256: mac ? createHash("sha256").update(data).digest("hex") : undefined }));
  }
  return { root, directory, info };
}

test("Release requires a matching tag and Preview uses an immutable commit tag", () => {
  assert.throws(() => identity("release", "0.1.550", sha, "v0.1.549"), /Expected/);
  assert.throws(() => identity("preview", "0.1.550", sha, "preview"), /Expected/);
  assert.throws(() => identity("preview", "0.1.550", "abc", "preview-abc"), /full commit/);
  assert.throws(() => identity("other", "0.1.550", sha, "other"), /Unknown/);
});

test("signed data, public key and version must all match", () => {
  const sig = signature(data);
  verifyArtifact(data, sig, key, "0.1.550");
  assert.throws(() => verifyArtifact(Buffer.from("changed"), sig, key, "0.1.550"), /verification failed/);
  assert.throws(() => verifyArtifact(data, sig, key, "0.1.551"), /version/);
  const changed = Buffer.from(Buffer.from(sig, "base64").toString().replace("0.1.550", "0.1.551")).toString("base64");
  assert.throws(() => verifyArtifact(data, changed, key, "0.1.551"), /comment verification/);
  const wrongPacket = Buffer.from(keyPacket); wrongPacket[12] ^= 1;
  const wrongKey = Buffer.from(`untrusted comment: test\n${wrongPacket.toString("base64")}\n`).toString("base64");
  assert.throws(() => verifyArtifact(data, sig, wrongKey, "0.1.550"), /verification failed/);
});

test("build configurations bind full versions and the correct channel endpoint", () => {
  for (const channel of ["release", "preview"]) {
    const info = identity(channel, "0.1.550", sha, channel === "release" ? "v0.1.550" : `preview-${sha}`);
    const config = buildConfig(info);
    assert.equal(config.version, info.version);
    assert.equal(config.bundle.createUpdaterArtifacts, true);
    assert.deepEqual(buildConfig(info, { localMac: true }), {
      ...config, bundle: { createUpdaterArtifacts: false, macOS: { ...config.bundle.macOS, signingIdentity: "-" } },
    });
    assert.deepEqual(config.plugins.updater.endpoints, [channel === "release"
      ? "https://github.com/MrFreeZZZ/oxbow/releases/latest/download/latest.json"
      : "https://github.com/MrFreeZZZ/oxbow/releases/download/preview/latest.json"]);
  }
  assert.throws(() => identity("release", "0.1.0550", sha, "v0.1.0550"), /Invalid distribution version/);
});

test("the built executable must match the package version, channel, architecture and source", () => {
  const info = identity("preview", "0.1.550", sha, `preview-${sha}`);
  const metadata = { version: info.version, commit: sha.slice(0, 7), buildChannel: "preview", channel: "preview", platform: "darwin-aarch64" };
  verifyBuildMetadata(metadata, info, "darwin-aarch64");
  const resolved = { ...info, baseRelease: "2026.8.0", commitsSinceRelease: "52" };
  verifyBuildMetadata({ ...metadata, baseRelease: "2026.8.0", commitsSinceRelease: 52 }, resolved, "darwin-aarch64");
  assert.throws(() => verifyBuildMetadata({ ...metadata, baseRelease: "2026.7.0", commitsSinceRelease: 52 }, resolved, "darwin-aarch64"), /base Release/);
  assert.throws(() => verifyBuildMetadata({ ...metadata, baseRelease: "2026.8.0", commitsSinceRelease: 51 }, resolved, "darwin-aarch64"), /distance/);
  for (const [field, value] of [["version", "0.1.0"], ["buildChannel", "release"], ["platform", "darwin-x86_64"], ["commit", "bbbbbbb"], ["commit", `${sha.slice(0, 7)}, modified`]]) {
    assert.throws(() => verifyBuildMetadata({ ...metadata, [field]: value }, info, "darwin-aarch64"));
  }
  verifyBuildMetadata({ ...metadata, commit: `${sha.slice(0, 7)}, modified` }, info, "darwin-aarch64", true);
});

for (const channel of ["release", "preview"]) {
  test(`${channel} manifest has exactly the supported platforms and pinned URLs`, (t) => {
    const { directory, info } = fixture(t, channel);
    const result = manifest(directory, info, "MrFreeZZZ/oxbow", "Release notes", key);
    assert.deepEqual(Object.keys(result.platforms).sort(), [...platforms[channel]].sort());
    for (const entry of Object.values(result.platforms)) {
      assert.ok(entry.url.startsWith(`https://github.com/MrFreeZZZ/oxbow/releases/download/${info.tag}/`));
      assert.equal(entry.signature, signature(data));
    }
    validatePublished(result, info, "MrFreeZZZ/oxbow", directory, key);
  });
}

test("incomplete and duplicate matrices cannot be published", (t) => {
  const { directory, info } = fixture(t, "release");
  const file = join(directory, "metadata", "windows-x86_64.json");
  unlinkSync(file);
  assert.throws(() => manifest(directory, info, "MrFreeZZZ/oxbow", "", key), /Incomplete/);
  copyFileSync(join(directory, "metadata", "darwin-aarch64.json"), file);
  assert.throws(() => manifest(directory, info, "MrFreeZZZ/oxbow", "", key), /duplicate/);
});

test("mixed commits, changed artifacts and path escapes are rejected", (t) => {
  const { directory, info } = fixture(t);
  const path = join(directory, "metadata", "darwin-aarch64.json");
  const entry = JSON.parse(readFileSync(path));
  writeFileSync(path, JSON.stringify({ ...entry, sha: "b".repeat(40) }));
  assert.throws(() => manifest(directory, info, "MrFreeZZZ/oxbow", "", key), /Mixed/);
  writeFileSync(path, JSON.stringify({ ...entry, filename: "../outside" }));
  assert.throws(() => manifest(directory, info, "MrFreeZZZ/oxbow", "", key), /filename/);
  writeFileSync(path, JSON.stringify(entry));
  writeFileSync(join(directory, entry.filename), "changed");
  assert.throws(() => manifest(directory, info, "MrFreeZZZ/oxbow", "", key), /changed after/);
});

test("Windows and Linux collection require valid signatures and preserve installers", (t) => {
  const { root } = fixture(t);
  const info = identity("release", "0.1.550", sha, "v0.1.550");
  for (const [platform, folder, suffix] of [["linux-x86_64", "appimage", ".AppImage"], ["windows-x86_64", "nsis", "-setup.exe"]]) {
    const bundle = join(root, platform);
    mkdirSync(join(bundle, folder), { recursive: true });
    const path = join(bundle, folder, `Oxbow${suffix}`);
    writeFileSync(path, data);
    if (platform.startsWith("linux")) { mkdirSync(join(bundle, "deb")); writeFileSync(join(bundle, "deb", "Oxbow.deb"), data); }
    assert.throws(() => collect(bundle, join(root, `out-${platform}`), platform, info, key), /ENOENT/);
    writeFileSync(`${path}.sig`, signature(data));
    const entry = collect(bundle, join(root, `out-${platform}`), platform, info, key);
    assert.equal(entry.platform, platform);
    assert.equal(entry.installers.length, platform.startsWith("linux") ? 1 : 0);
    writeFileSync(path, "tampered");
    assert.throws(() => collect(bundle, join(root, `bad-${platform}`), platform, info, key), /verification failed/);
  }
});

test("Preview cannot regress, treats numeric versions correctly and detects collisions", () => {
  const current = { channel: "preview", version: "0.1.550", commit: sha };
  assert.equal(previewDecision(null, current), "advance");
  assert.equal(previewDecision(current, { ...current, version: "0.1.99" }), "keep-newer");
  assert.equal(previewDecision(current, { ...current, version: "0.1.551" }), "advance");
  assert.equal(previewDecision(current, current), "unchanged");
  assert.throws(() => previewDecision(current, { ...current, commit: "b".repeat(40) }), /same Preview version/);
});

// A local gh stand-in exercises publication and retries without touching GitHub.
function publisher(t, channel) {
  const f = fixture(t, channel);
  mkdirSync(join(f.root, "app/src-tauri"), { recursive: true });
  writeFileSync(join(f.root, "app/src-tauri/tauri.conf.json"), JSON.stringify({ plugins: { updater: { pubkey: key } } }));
  const bin = join(f.root, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const fs=require('node:fs'),p=require('node:path'),root=process.env.FAKE_GH_DIR;
const args=process.argv.slice(2),stateFile=p.join(root,'state.json');
const state=fs.existsSync(stateFile)?JSON.parse(fs.readFileSync(stateFile)):{releases:{},tags:{},calls:[]};
state.tags??={};
state.calls.push(args); const save=()=>fs.writeFileSync(stateFile,JSON.stringify(state));
const fail=(status=404)=>{save();console.error('(HTTP '+status+')');process.exit(1)};
const value=flag=>args[args.indexOf(flag)+1];
if(args[0]==='api'){
 const endpoint=args[1];let result;
 if(endpoint.includes('/releases/tags/'))result=state.releases[endpoint.split('/').pop()];
 else if(endpoint.includes('/git/ref/tags/'))result=state.tags[endpoint.split('/').pop()];
 else if(endpoint.includes('/commits/')){
  const ref=state.tags[endpoint.split('/').pop()];if(!ref)fail(422);
  result=value('--header')==='Accept: application/vnd.github.sha'
   ? ref.commit
   : {sha:ref.commit,files:[{patch:'+'.repeat(1024*1024)}]};
 }
 if(!result)fail();save();console.log(typeof result==='string'?result:JSON.stringify(result));
}else{
 const tag=args[2],dir=p.join(root,'remote-'+tag),r=state.releases[tag];
 if(args[1]==='create'){state.tags[tag]={object:{type:'commit',sha:process.env.SOURCE_SHA},commit:process.env.SOURCE_SHA};state.releases[tag]={draft:args.includes('--draft'),prerelease:args.includes('--prerelease'),name:value('--title'),assets:[]};fs.mkdirSync(dir,{recursive:true});}
 else if(args[1]==='edit'){if(!r)fail();if(args.includes('--draft=false'))r.draft=false;}
 else if(args[1]==='upload'){
  if(tag==='preview'&&process.env.FAIL_INDEX_ONCE&&!state.failed){state.failed=true;save();process.exit(1);}
  for(const file of args.slice(3,args.indexOf('--repo'))){const name=p.basename(file);fs.copyFileSync(file,p.join(dir,name));r.assets=r.assets.filter(e=>e.name!==name);r.assets.push({name});}
 }else if(args[1]==='download'){
  fs.mkdirSync(value('--dir'),{recursive:true});
  for(const file of fs.readdirSync(dir)){if(args.includes('--pattern')&&file!==value('--pattern'))continue;fs.copyFileSync(p.join(dir,file),p.join(value('--dir'),file));}
 }else fail();
 if(args.includes('--notes-file'))state.releases[tag].body=fs.readFileSync(value('--notes-file'),'utf8');
 save();
}
`);
  chmodSync(join(bin, "gh"), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_GH_DIR: f.root, CHANNEL: channel, RELEASE_VERSION: f.info.version, SOURCE_SHA: sha, RELEASE_TAG: f.info.tag, GITHUB_REPOSITORY: "MrFreeZZZ/oxbow" };
  const notes = spawnSync(process.execPath, [join(import.meta.dirname, "release.mjs"), "notes"], { cwd: f.root, env, encoding: "utf8" });
  assert.equal(notes.status, 0, notes.stderr);
  const body = readFileSync(join(f.root, "release-notes.txt"), "utf8");
  assert.ok(existsSync(new URL("../BUILDING.md", import.meta.url)));
  assert.ok(body.includes(`[Source code](https://github.com/MrFreeZZZ/oxbow/archive/${sha}.tar.gz)`));
  assert.ok(body.includes(`[Build instructions](https://github.com/MrFreeZZZ/oxbow/blob/${sha}/BUILDING.md)`));
  manifest(f.directory, f.info, env.GITHUB_REPOSITORY, body, key);
  const script = resolve(dirname(new URL(import.meta.url).pathname), "publish-release.mjs");
  return { ...f, run: (extra = {}) => spawnSync(process.execPath, [script], { cwd: f.root, env: { ...env, ...extra }, encoding: "utf8" }), state: () => JSON.parse(readFileSync(join(f.root, "state.json"))) };
}

test("Release stays a draft and uploads its manifest last", (t) => {
  const f = publisher(t, "release"), result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const state = f.state();
  assert.equal(state.releases[f.info.tag].draft, true);
  assert.equal(state.releases[f.info.tag].prerelease, false);
  assert.equal(state.calls.filter((a) => a[1] === "upload").at(-1)[3], "release-assets/latest.json");
  assert.equal(state.releases.preview, undefined);
  const release = state.releases[f.info.tag];
  assert.equal(release.assets.length, 10);
  assert.equal(release.assets.filter(a => a.name.endsWith(".zip")).length, 2);
  assert.equal(release.assets.filter(a => a.name.endsWith(".dmg")).length, 2);
  assert.ok(release.assets.every(({ name }) => !name.endsWith(".sig")));
  const remote = join(f.root, `remote-${f.info.tag}`);
  const published = JSON.parse(readFileSync(join(remote, "latest.json")));
  validatePublished(published, f.info, "MrFreeZZZ/oxbow", remote, key);
  assert.equal(release.body, published.notes);
  assert.ok(release.body.startsWith("## Oxbow 0.1.550\n"));
  assert.doesNotMatch(release.body, /macOS installation/);
  assert.doesNotMatch(release.body, /xattr|ad-hoc/);
  assert.ok(release.body.includes("\n\n### Download\n\n"));
  const links = [...release.body.split("### Download")[1].matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)];
  assert.equal(links.length, 5);
  const base = `https://github.com/MrFreeZZZ/oxbow/releases/download/${f.info.tag}/`;
  for (const [platform, label, suffix] of [
    ["macOS (Apple Silicon)", "DMG", "darwin-aarch64.dmg"],
    ["macOS (Intel)", "DMG", "darwin-x86_64.dmg"],
    ["Linux x64", "AppImage", "linux-x86_64.AppImage"],
    ["Linux x64 (Debian / Ubuntu)", "DEB", "linux-x86_64.deb"],
    ["Windows x64", "Setup (EXE)", "windows-x86_64-setup.exe"],
  ]) {
    const name = `Oxbow_${f.info.version}_${suffix}`;
    assert.ok(release.assets.some((asset) => asset.name === name));
    assert.ok(release.body.includes(`| ${platform} | [${label}](${base}${name}) |`));
  }
});

test("a draft cannot use different notes from the updater manifest", (t) => {
  const f = publisher(t, "release");
  writeFileSync(join(f.root, "release-notes.txt"), "Edited after generating latest.json");
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Release notes do not match latest.json/);
  assert.ok(f.state().calls.every((args) => args[0] === "api"));
});

test("the first Preview publishes when its tag does not exist yet", (t) => {
  const f = publisher(t, "preview"), result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const state = f.state();
  assert.ok(state.calls.some((a) => a[0] === "api" && a[1].endsWith(`/git/ref/tags/${f.info.tag}`)));
  assert.ok(state.calls.every((a) => a[0] !== "api" || !a[1].includes("/commits/")));
  assert.equal(state.releases[f.info.tag].draft, false);
  assert.deepEqual(state.releases[f.info.tag].assets.map(({ name }) => name).sort(), [
    "Oxbow_0.1.550_darwin-aarch64.app.tar.gz", "Oxbow_0.1.550_darwin-aarch64.zip", "latest.json",
  ]);
  assert.match(state.releases[f.info.tag].body, /Preview build for macOS Apple Silicon/);
  assert.doesNotMatch(state.releases[f.info.tag].body, /### Download/);
  assert.equal(JSON.parse(readFileSync(join(f.root, "remote-preview/latest.json"))).commit, sha);
});

test("an existing lightweight or annotated tag must resolve to the built commit", (t) => {
  for (const type of ["commit", "tag"]) {
    const f = publisher(t, "preview");
    writeFileSync(join(f.root, "state.json"), JSON.stringify({ releases: {}, calls: [], tags: {
      [f.info.tag]: { object: { type, sha: type === "tag" ? "c".repeat(40) : sha }, commit: sha },
    } }));
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(f.state().calls.some((a) => a[0] === "api" && a[1].endsWith(`/commits/${f.info.tag}`)));
  }
});

test("a tag pointing to another commit stops publication before any mutation", (t) => {
  const f = publisher(t, "preview");
  writeFileSync(join(f.root, "state.json"), JSON.stringify({ releases: {}, calls: [], tags: {
    [f.info.tag]: { object: { type: "commit", sha: "b".repeat(40) }, commit: "b".repeat(40) },
  } }));
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Remote tag no longer points to the built commit/);
  assert.ok(f.state().calls.every((a) => a[0] === "api"));
});

test("Preview recovers after snapshot publication without replacing signed packages", (t) => {
  const f = publisher(t, "preview");
  assert.equal(f.run({ FAIL_INDEX_ONCE: "1" }).status, 1);
  assert.equal(f.state().releases[f.info.tag].draft, false);
  const before = f.state().calls.filter((a) => a[1] === "upload" && a[2] === f.info.tag).length;
  const retry = f.run(); assert.equal(retry.status, 0, retry.stderr);
  const state = f.state();
  assert.equal(state.calls.filter((a) => a[1] === "upload" && a[2] === f.info.tag).length, before);
  const index = JSON.parse(readFileSync(join(f.root, "remote-preview/latest.json")));
  assert.equal(index.commit, sha);
  assert.equal(state.releases.preview.prerelease, true);
  assert.ok(state.calls.some((a) => a.includes("--latest=false")));
});

test("a published stable release cannot be replaced", (t) => {
  const f = publisher(t, "release");
  writeFileSync(join(f.root, "state.json"), JSON.stringify({ releases: { [f.info.tag]: { draft: false } }, calls: [] }));
  assert.equal(f.run().status, 1);
  assert.ok(f.state().calls.every((a) => a[0] === "api"));
});

test("a delayed Preview run leaves a newer channel index untouched", (t) => {
  const f = publisher(t, "preview");
  assert.equal(f.run().status, 0);
  const path = join(f.root, "remote-preview/latest.json");
  const newer = { ...JSON.parse(readFileSync(path)), version: "0.1.551", commit: "b".repeat(40) };
  writeFileSync(path, JSON.stringify(newer));
  const before = f.state().calls.filter((a) => a[1] === "upload" && a[2] === "preview").length;
  const delayed = f.run(); assert.equal(delayed.status, 0, delayed.stderr);
  assert.equal(f.state().calls.filter((a) => a[1] === "upload" && a[2] === "preview").length, before);
  assert.deepEqual(JSON.parse(readFileSync(path)), newer);
});

test("year-based planned releases and hotfixes preserve the published series", () => {
  assert.equal(nextVersion("2026.8.0", "planned", 2026), "2026.9.0");
  assert.equal(nextVersion("2026.8.0", "hotfix", 2026), "2026.8.1");
  assert.equal(nextVersion("2026.8.3", "planned", 2027), "2027.1.0");
  assert.equal(nextVersion("2026.8.3", "hotfix", 2027), "2026.8.4");
  assert.throws(() => nextVersion("2026.8.0", undefined, 2026), /explicitly/);
  assert.throws(() => nextVersion("2026.8.0", "planned", 2025), /year/);
});

const published = { tag_name: migration.tag, published_at: "2026-11-27T07:32:00Z", draft: false, prerelease: false };
function versionGit(...args) {
  const command = args.join(" ");
  if (command === `rev-parse ${migration.tag}^{commit}`) return migration.commit;
  if (command === "rev-parse HEAD") return sha;
  if (command === "rev-list --count HEAD") return "1009";
  if (command === `merge-base --is-ancestor ${migration.source} HEAD`) return "";
  if (command === `rev-list --count ${migration.source}..HEAD`) return "12";
  throw new Error(`Unexpected git command: ${command}`);
}

test("migration is fixed and Preview uses total HEAD count, with a separate Release distance", () => {
  const result = resolveVersions({ channel: "preview", year: 2026, release: published, git: versionGit });
  assert.equal(result.version, "2026.9.0-preview.1009");
  assert.equal(result.tag, `preview-${sha}`);
  assert.equal(result.base_release, "2026.8.0");
  assert.equal(result.base_source, migration.source);
  assert.equal(result.commits_since_release, "12");
  assert.equal(resolveVersions({ channel: "preview", year: 2027, release: published, git: versionGit }).version, "2027.1.0-preview.1009");
  assert.throws(() => publishedBase(published, () => sha), /Migration tag moved/);
});

test("only published stable Releases can be the base, never a draft or bare tag", () => {
  for (const release of [null, { ...published, draft: true }, { ...published, prerelease: true }, { ...published, published_at: null }, { tag_name: "v2026.99.0" }]) {
    assert.throws(() => publishedBase(release, versionGit), /published stable/);
  }
});

test("Release preparation requires a choice and tagged builds must match a possible next version", () => {
  const options = { channel: "release", year: 2026, release: published, git: versionGit };
  assert.equal(resolveVersions({ ...options, kind: "planned" }).version, "2026.9.0");
  assert.equal(resolveVersions({ ...options, kind: "hotfix" }).version, "2026.8.1");
  assert.equal(resolveVersions({ ...options, tag: "v2026.8.1" }).release_kind, "hotfix");
  assert.equal(resolveVersions({ ...options, tag: "v2026.9.0" }).release_kind, "planned");
  assert.throws(() => resolveVersions(options), /explicitly/);
  assert.throws(() => resolveVersions({ ...options, tag: "v2026.10.0" }), /explicitly/);
  assert.throws(() => resolveVersions({ ...options, kind: "planned", tag: "v2026.8.1" }), /differs/);
});

test("a published promotion merge uses its advanced source off main", (t) => {
  const root = mkdtempSync(join(tmpdir(), "oxbow-version-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-b", "main");
  git("config", "user.name", "Test"); git("config", "user.email", "test@example.com");
  git("commit", "--allow-empty", "-m", "Initial");
  git("checkout", "-b", "preview"); git("commit", "--allow-empty", "-m", "Advanced source");
  const source = git("rev-parse", "HEAD");
  git("checkout", "main"); git("merge", "--no-ff", "preview", "-m", "Promote");
  git("tag", "v2026.9.0");
  const commit = git("rev-parse", "HEAD");
  git("checkout", "preview"); git("commit", "--allow-empty", "-m", "Next change");
  const result = resolveVersions({ channel: "preview", year: 2026, release: { ...published, tag_name: "v2026.9.0" }, git });
  assert.equal(result.base_commit, commit);
  assert.equal(result.base_source, source);
  assert.equal(result.commits_since_release, "1");
  assert.equal(result.version, "2026.10.0-preview.3");
});

test("Preview index migrates from numeric versions and compares prerelease ordinals numerically", () => {
  const current = { channel: "preview", version: "0.1.999", commit: sha };
  const next = { ...current, version: "2026.9.0-preview.1009" };
  assert.equal(previewDecision(current, next), "advance");
  assert.equal(previewDecision(next, current), "keep-newer");
  assert.equal(previewDecision(next, { ...next, version: "2026.9.0-preview.99" }), "keep-newer");
  assert.equal(previewDecision(next, { ...next, version: "2026.9.0-preview.1010" }), "advance");
  assert.equal(previewDecision(next, { ...next, version: "2027.1.0-preview.1020" }), "advance");
  assert.equal(previewDecision(next, next), "unchanged");
  assert.throws(() => previewDecision(next, { ...next, commit: "b".repeat(40) }), /same Preview version/);
  assert.throws(() => previewDecision(next, { ...next, version: "2026.9.0-preview.01" }), /Invalid Preview/);
  identity("preview", next.version, sha, `preview-${sha}`);
  assert.throws(() => identity("release", next.version, sha, `v${next.version}`), /Invalid distribution/);
});

test("CLI resolves one published snapshot per run and preparation writes no output files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "oxbow-version-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin"); mkdirSync(bin);
  const responses = {
    [`rev-parse ${migration.tag}^{commit}`]: migration.commit,
    "rev-parse HEAD": sha,
    "merge-base --is-ancestor HEAD refs/remotes/origin/main": "",
    "rev-list --count HEAD": "1009",
    [`merge-base --is-ancestor ${migration.source} HEAD`]: "",
    [`rev-list --count ${migration.source}..HEAD`]: "12",
    "show -s --format=%ct HEAD": "1795760000",
  };
  writeFileSync(join(bin, "git"), `#!/usr/bin/env node
const values = ${JSON.stringify(responses)};
const key = process.argv.slice(2).join(' ');
if (!(key in values)) process.exit(2);
if (key === "merge-base --is-ancestor HEAD refs/remotes/origin/main" && process.env.OFF_MAIN === "1") process.exit(1);
console.log(values[key]);
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node\nconst fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(join(root, "calls"))}, JSON.stringify(process.argv.slice(2))+'\\n'); console.log(${JSON.stringify(JSON.stringify(published))});\n`);
  for (const name of ["git", "gh"]) chmodSync(join(bin, name), 0o755);
  const output = join(root, "output");
  writeFileSync(output, "sentinel\n");
  const script = resolve(dirname(new URL(import.meta.url).pathname), "release.mjs");
  const invoke = (args, extra = {}) => {
    writeFileSync(join(root, "calls"), "");
    return spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8", env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: "MrFreeZZZ/oxbow", ...extra,
    } });
  };
  const run = (args, extra) => {
    const result = invoke(args, extra);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(join(root, "calls"), "utf8").trim().split("\n").map(JSON.parse), [["api", "repos/MrFreeZZZ/oxbow/releases/latest"]]);
    return JSON.parse(result.stdout);
  };
  const year = new Date().getUTCFullYear();
  const planned = year === 2026 ? "2026.9.0" : `${year}.1.0`;
  assert.equal(run(["prepare", "planned"]).version, planned);
  assert.equal(run(["prepare", "hotfix"]).version, "2026.8.1");
  const rejected = invoke(["prepare", "planned"], { OFF_MAIN: "1" });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /HEAD must belong to origin\/main/);
  assert.equal(readFileSync(join(root, "calls"), "utf8"), "");
  assert.equal(readFileSync(output, "utf8"), "sentinel\n");
  const result = run(["resolve"], { CHANNEL: "preview" });
  assert.equal(result.version, `${planned}-preview.1009`);
  assert.equal(run(["resolve"], { CHANNEL: "release", RELEASE_TAG: "v2026.8.1" }).version, "2026.8.1");
  const pilot = run(["resolve"], { CHANNEL: "release", OXBOW_PILOT: "true", RELEASE_TAG: "" });
  assert.equal(pilot.version, planned);
  assert.equal(pilot.tag, "v" + planned);
  assert.equal(invoke(["resolve"], { CHANNEL: "release", RELEASE_TAG: "" }).status, 1);
  assert.match(readFileSync(output, "utf8"), /base_release=2026.8.0\n/);
});

test("Preview recovery uses the immutable snapshot version after the calculated version changes", (t) => {
  const f = publisher(t, "preview");
  assert.equal(f.run({ FAIL_INDEX_ONCE: "1" }).status, 1);
  const snapshot = JSON.parse(readFileSync(join(f.root, `remote-${f.info.tag}/latest.json`)));
  const before = f.state().calls.filter((a) => a[1] === "upload" && a[2] === f.info.tag).length;
  const nextVersion = "2027.1.0-preview.550";
  const next = structuredClone(snapshot);
  next.version = nextVersion;
  for (const entry of Object.values(next.platforms)) entry.signature = signature(data, nextVersion);
  writeFileSync(join(f.directory, "latest.json"), JSON.stringify(next));
  const retry = f.run({ RELEASE_VERSION: nextVersion });
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, "remote-preview/latest.json"))), snapshot);
  assert.equal(f.state().calls.filter((a) => a[1] === "upload" && a[2] === f.info.tag).length, before);
  // Compare the saved snapshot to the index, even when the recalculated version would advance it.
  const index = { ...snapshot, version: "2026.9.0-preview.550", commit: "b".repeat(40) };
  writeFileSync(join(f.root, "remote-preview/latest.json"), JSON.stringify(index));
  const indexUploads = f.state().calls.filter((a) => a[1] === "upload" && a[2] === "preview").length;
  assert.equal(f.run({ RELEASE_VERSION: nextVersion }).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, "remote-preview/latest.json"))), index);
  assert.equal(f.state().calls.filter((a) => a[1] === "upload" && a[2] === "preview").length, indexUploads);
});

test("reused Preview snapshots still require their own valid version, exact SHA, channel and signature", (t) => {
  for (const [field, value] of [["version", "invalid"], ["version", "0.1.551"], ["commit", sha.slice(0, 7)], ["commit", "b".repeat(40)], ["channel", "release"]]) {
    const f = publisher(t, "preview");
    assert.equal(f.run({ FAIL_INDEX_ONCE: "1" }).status, 1);
    const path = join(f.root, `remote-${f.info.tag}/latest.json`);
    const snapshot = JSON.parse(readFileSync(path));
    writeFileSync(path, JSON.stringify({ ...snapshot, [field]: value }));
    const uploads = f.state().calls.filter((a) => a[1] === "upload").length;
    const retry = f.run();
    assert.equal(retry.status, 1, `${field}: ${value}`);
    assert.match(retry.stderr, /Invalid distribution version|Published build identity|Signature version/);
    assert.equal(f.state().calls.filter((a) => a[1] === "upload").length, uploads);
  }
});

test("Preview packaging keeps signed SemVer and puts the build count in the macOS bundle version", () => {
  const version = "2026.9.0-preview.748";
  const info = identity("preview", version, sha, `preview-${sha}`);
  const config = buildConfig(info);
  assert.equal(config.version, version);
  assert.equal(config.bundle.macOS.bundleVersion, "2026.17.748");
  const plist = macInfoPlist(version);
  assert.match(plist, /NSAppleEventsUsageDescription/);
  assert.match(plist, /CFBundleShortVersionString<\/key><string>2026\.9\.0<\/string>/);
  assert.match(plist, /CFBundleVersion<\/key><string>2026\.17\.748<\/string>/);
  const nested = macInfoPlist(version, '<plist version="1.0"><dict><key>Nested</key><dict></dict></dict></plist>');
  assert.match(nested, /<key>Nested<\/key><dict><\/dict>\s*<key>CFBundleShortVersionString/);
  verifyMacVersions("2026.9.0", "2026.17.748", info);
  verifyMacVersions("2026.9.0", "2026.18.0", { version: "2026.9.0" });
  assert.throws(() => verifyMacVersions(version, "2026.17.748", info));
  assert.throws(() => verifyMacVersions("2026.9.0", "2026.9.0", info));
  verifyArtifact(data, signature(data, version), key, version);
  assert.throws(() => verifyArtifact(data, signature(data, version), key, "2026.9.0"));
});

test("macOS bundle versions order Preview, Release and hotfixes by series", () => {
  assert.deepEqual([
    "0.1.750", "2026.8.9", "2026.9.0-preview.748", "2026.9.0-preview.749",
    "2026.9.0", "2026.9.1", "2026.10.0-preview.999", "2027.1.0-preview.1000",
  ].map(macBundleVersion), [
    "0.1.750", "2026.16.9", "2026.17.748", "2026.17.749",
    "2026.18.0", "2026.18.1", "2026.19.999", "2027.1.1000",
  ]);
});

const requestId = "12345-1-package";

function transfer(t, platform = "darwin-aarch64", channel = "preview") {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "oxbow-transfer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const version = channel === "preview" ? "2026.12.0-preview.1020" : "2026.12.0";
  const info = identity(channel, version, sha, channel === "preview" ? `preview-${sha}` : `v${version}`);
  const directory = join(root, "input");
  mkdirSync(directory);
  const tar = `Oxbow_${version}_${platform}.app.tar.gz`;
  const zip = `Oxbow_${version}_${platform}.zip`;
  const hashes = {};
  for (const [file, bytes] of [[tar, data], [zip, Buffer.from("separate installer")]]) {
    writeFileSync(join(directory, file), bytes);
    hashes[file] = createHash("sha256").update(bytes).digest("hex");
  }
  const receipt = { requestId, ...info, platform, hashes };
  const path = join(directory, "receipt.json");
  writeFileSync(path, JSON.stringify(receipt));
  return { root, directory, path, receipt, info, platform, tar, zip };
}

test("a Mac receipt binds the request, resolved identity, platform and both file names", async (t) => {
  const { verifyTransfer } = await import("./macos-package.mjs");
  const { path, receipt, directory, info, platform, zip } = transfer(t);
  const verify = () => verifyTransfer(directory, info, platform, requestId);
  verify();
  for (const change of [
    { requestId: "12345-2-package" }, { sha: "b".repeat(40) }, { version: "2026.12.0" },
    { tag: "other" }, { channel: "release" }, { platform: "darwin-x86_64" },
    { hashes: { ...receipt.hashes, "../escape": receipt.hashes[zip] } }, { extra: "unexpected" },
  ]) {
    writeFileSync(path, JSON.stringify({ ...receipt, ...change }));
    assert.throws(verify, /receipt/i);
  }
  writeFileSync(path, JSON.stringify(receipt));
  assert.throws(() => verifyTransfer(directory, info, platform, ""), /request/i);
  assert.throws(() => verifyTransfer(directory, info, "darwin-x86_64", requestId), /platform/i);
  const intel = transfer(t, "darwin-x86_64", "release");
  verifyTransfer(intel.directory, intel.info, intel.platform, requestId);
  assert.throws(() => verifyTransfer(intel.directory, intel.info, "linux-x86_64", requestId), /platform/i);
});

test("Mac transfer rejects unexpected entries, linked files, empty or oversized files and changed bytes", async (t) => {
  const { verifyTransfer } = await import("./macos-package.mjs");
  for (const change of [
    (f) => unlinkSync(join(f.directory, f.zip)),
    (f) => writeFileSync(join(f.directory, "other"), "extra"),
    (f) => writeFileSync(join(f.directory, f.zip), "changed"),
    (f) => writeFileSync(join(f.directory, f.tar), "changed"),
    (f) => truncateSync(join(f.directory, f.tar), 0),
    (f) => truncateSync(join(f.directory, f.zip), 256 * 1024 * 1024 + 1),
    (f) => truncateSync(f.path, 65536),
    (f) => linkSync(join(f.directory, f.zip), join(f.root, "link")),
    (f) => { unlinkSync(f.path); mkdirSync(f.path); },
    (f) => { symlinkSync(f.directory, join(f.root, "link"), "dir"); f.directory = join(f.root, "link") + "/"; },
    (f) => { symlinkSync(f.root, join(f.root, "alias"), "dir"); f.directory = join(f.root, "alias/input"); },
    (f) => {
      const file = join(f.directory, f.tar);
      copyFileSync(file, join(f.root, "other"));
      unlinkSync(file);
      symlinkSync("../other", file);
    },
  ]) {
    const f = transfer(t);
    change(f);
    assert.throws(() => verifyTransfer(f.directory, f.info, f.platform, requestId), /transfer|receipt|file|directory/i);
  }
});

test("Mac manifest rejects a swapped ZIP, removed installer or mismatched asset names", (t) => {
  const { directory, info } = fixture(t);
  const path = join(directory, "metadata", "darwin-aarch64.json");
  const entry = JSON.parse(readFileSync(path));
  const check = () => manifest(directory, info, "MrFreeZZZ/oxbow", "", key);
  for (const change of [{ installers: [] }, { installers: ["other.zip"] }, { filename: "other.app.tar.gz" }, { zipSha256: undefined }]) {
    writeFileSync(path, JSON.stringify({ ...entry, ...change }));
    assert.throws(check, /Mac|ZIP/);
  }
  writeFileSync(path, JSON.stringify(entry));
  writeFileSync(join(directory, entry.installers[0]), "replaced");
  assert.throws(check, /ZIP/);
});

const macScript = join(import.meta.dirname, "macos-package.mjs");

test("package commands launched through a symlink report errors instead of skipping execution", (t) => {
  const { root } = transfer(t);
  for (const name of ["release.mjs", "macos-package.mjs"]) {
    const link = join(root, name);
    symlinkSync(join(import.meta.dirname, name), link);
    const result = spawnSync(process.execPath, [link, "unknown"], { cwd: root, env: { PATH: process.env.PATH } });
    assert.equal(result.status, 1, name);
  }
});

test("hosted Mac collection rejects an invalid signature before extracting the archive", (t) => {
  const { root, directory, info, platform, tar } = transfer(t);
  const mac = join(root, "macos");
  mkdirSync(mac);
  copyFileSync(join(directory, tar), join(mac, tar));
  writeFileSync(join(mac, tar + ".sig"), signature(data, "2026.12.1"));
  assert.throws(() => collect(root, join(root, "out"), platform, info, key), /Signature version/);
});

function macCommand(f, command, credentials = {}) {
  const { info, platform, root, directory } = f;
  const env = {
    PATH: process.env.PATH, HOME: root, CHANNEL: info.channel, SOURCE_SHA: info.sha,
    RELEASE_VERSION: info.version, RELEASE_TAG: info.tag, PLATFORM: platform, REQUEST_ID: requestId, ...credentials,
  };
  return spawnSync(process.execPath, [macScript, command, directory, join(root, "signed")], { cwd: root, env, encoding: "utf8" });
}

test("signing rechecks the verified files before accessing credentials or creating output", (t) => {
  const f = transfer(t);
  const check = macCommand(f, "verify");
  assert.equal(check.status, 0, check.stderr);
  assert.match(macCommand(f, "pack", { TAURI_SIGNING_PRIVATE_KEY: "forbidden" }).stderr, /without updater credentials/);
  assert.match(macCommand(f, "sign").stderr, /notarization receipt/);
  writeFileSync(f.path, JSON.stringify({ ...f.receipt, apple }));
  assert.match(macCommand(f, "sign", { TRANSFER_SHA256: apple.input }).stderr, /Missing updater credentials/);
  writeFileSync(join(f.directory, f.tar), "changed after preflight");
  const result = macCommand(f, "sign");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /receipt/);
  assert.equal(existsSync(join(f.root, "signed")), false);
});

const tauri = join(import.meta.dirname, "../app/node_modules/@tauri-apps/cli/tauri.js");
if (process.platform === "linux") {
  test("Ubuntu signs verified Preview and Intel transfers with a disposable Tauri key", { skip: !existsSync(tauri) && "Run npm ci in app first" }, (t) => {
    const preview = transfer(t);
    const secret = join(preview.root, "test.key");
    const password = "disposable-fixture";
    const generated = spawnSync(process.execPath, [tauri, "signer", "generate", "--ci", "--password", password, "--write-keys", secret], {
      cwd: preview.root, stdio: "ignore", env: { PATH: process.env.PATH, HOME: preview.root },
    });
    assert.equal(generated.status, 0);
    const pubkey = readFileSync(`${secret}.pub`, "utf8").trim();
    for (const f of [preview, transfer(t, "darwin-x86_64", "release")]) {
      mkdirSync(join(f.root, "app/src-tauri"), { recursive: true });
      writeFileSync(join(f.root, "app/src-tauri/tauri.conf.json"), JSON.stringify({ plugins: { updater: { pubkey } } }));
      const dmg = f.zip.replace(/\.zip$/, ".dmg");
      if (f.info.channel === "release") {
        writeFileSync(join(f.directory, dmg), "image");
        f.receipt.hashes[dmg] = createHash("sha256").update("image").digest("hex");
      }
      writeFileSync(f.path, JSON.stringify({ ...f.receipt, apple }));
      const result = macCommand(f, "sign", {
        TRANSFER_SHA256: apple.input,
        TAURI_SIGNING_PRIVATE_KEY: readFileSync(secret, "utf8").trim(), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password,
      });
      assert.equal(result.status, 0, result.stderr);
      const output = join(f.root, "signed");
      const files = [f.tar, f.zip, `${f.tar}.sig`, "metadata"];
      if (f.info.channel === "release") {
        files.push(dmg);
        assert.equal(readFileSync(join(output, dmg), "utf8"), "image");
        const meta = JSON.parse(readFileSync(join(output, "metadata", f.platform + ".json")));
        assert.equal(meta.dmgSha256, f.receipt.hashes[dmg]);
      }
      assert.deepEqual(readdirSync(output).sort(), files.sort());
      assert.deepEqual(readFileSync(join(output, f.tar)), data);
      assert.deepEqual(readFileSync(join(output, f.zip)), readFileSync(join(f.directory, f.zip)));
      const sig = readFileSync(join(output, `${f.tar}.sig`), "utf8").trim();
      verifyArtifact(data, sig, pubkey, f.info.version);
      assert.throws(() => verifyArtifact(data, sig, pubkey, "2026.12.1"), /version/);
      const changed = Buffer.from(data);
      changed[0] ^= 1;
      assert.throws(() => verifyArtifact(changed, sig, pubkey, f.info.version), /verification failed/);
      if (f === preview) {
        const latest = manifest(output, f.info, "MrFreeZZZ/oxbow", "test", pubkey);
        assert.equal(latest.platforms[f.platform].signature, sig);
      }
    }
  });
}

if (process.platform === "darwin") {
  test("Mac packing verifies a native bundle and supports the existing hosted collector", async (t) => {
    const { verifyTransfer } = await import("./macos-package.mjs");
    const platform = process.arch === "arm64" ? "darwin-aarch64" : "darwin-x86_64";
    const f = transfer(t, platform, "release");
    const git = (...args) => execFileSync("git", args, { cwd: f.root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: f.root } }).trim();
    git("init", "--quiet");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "Fixture");
    f.info.sha = git("rev-parse", "HEAD");
    const app = join(f.root, "macos/Oxbow.app");
    const binary = join(app, "Contents/MacOS/oxbow");
    mkdirSync(dirname(binary), { recursive: true });
    const plist = macInfoPlist(f.info.version).replace("</dict>", `
      <key>CFBundleExecutable</key><string>oxbow</string>
      <key>CFBundleIdentifier</key><string>app.oxbow.package-test</string>
      <key>CFBundlePackageType</key><string>APPL</string></dict>`);
    writeFileSync(join(app, "Contents/Info.plist"), plist);
    // Standalone Mach-O fixture exercises lipo, codesign and --build-info without a GUI.
    const metadata = { platform, version: f.info.version, commit: f.info.sha, channel: "release", buildChannel: "release" };
    execFileSync("xcrun", ["clang", "-arch", process.arch === "arm64" ? "arm64" : "x86_64", "-x", "c", "-", "-o", binary], {
      input: `#include <stdio.h>\nint main(void) { puts(${JSON.stringify(JSON.stringify(metadata))}); }\n`,
    });
    execFileSync("codesign", ["--force", "--sign", "-", app], { stdio: "pipe" });
    f.directory = join(f.root, "package");
    const pack = macCommand(f, "pack", { BUNDLE_DIR: f.root });
    assert.equal(pack.status, 0, pack.stderr);
    const { data: archive } = verifyTransfer(f.directory, f.info, platform, requestId);
    const source = join(f.root, "macos", f.tar);
    copyFileSync(join(f.directory, f.tar), source);
    writeFileSync(source + ".sig", signature(archive, f.info.version));
    const out = join(f.root, "hosted");
    const entry = collect(f.root, out, platform, f.info, key);
    assert.deepEqual(entry.installers, [f.zip]);
    assert.equal(entry.zipSha256, createHash("sha256").update(readFileSync(join(out, f.zip))).digest("hex"));
    assert.deepEqual(readFileSync(join(out, f.tar)), archive);
  });
}

test("the selected executor owns both Mac targets and the other matrix never includes a Mac", () => {
  for (const channel of ["preview", "release"]) for (const executor of ["hosted", "local"]) {
    const { hosted, local, other } = distributionPlan(channel, executor);
    const mac = platforms[channel].filter(name => name.startsWith("darwin-"));
    const rest = platforms[channel].filter(name => !mac.includes(name));
    assert.deepEqual(hosted.map(item => item.platform), executor === "hosted" ? mac : []);
    assert.deepEqual(local.map(item => item.platform), executor === "local" ? mac : []);
    assert.deepEqual(other.map(item => item.platform), rest);
  }
  assert.throws(() => distributionPlan("release", "unknown"));
});

test("only exact non-Mac artifacts of this attempt join the private Mac transfer", () => {
  const targets = ["linux-x86_64", "windows-x86_64"];
  const items = targets.map((platform, i) => ({
    id: 501 + i, name: "distribution-2-" + platform, expired: false, workflow_run: { id: 91 },
  }));
  const ids = Object.fromEntries(items.map((item, i) => [targets[i], String(item.id)]));
  const select = (list = items, claims = ids) => selectArtifacts("release", 91, 2, list, claims);
  const mac = { ...items[0], name: "distribution-2-darwin-aarch64" };
  const past = { ...mac, name: "distribution-1-darwin-aarch64", id: 31 };
  assert.deepEqual(select([...items, past, { name: "mac-transfer-2" }]), items.map(item => item.id));
  assert.deepEqual(selectArtifacts("preview", 91, 2, [], {}), []);
  assert.throws(() => selectArtifacts("preview", 91, 2, [mac], {}));
  assert.throws(() => select([...items, mac]));
  assert.throws(() => select(items.slice(1)));
  assert.throws(() => select([...items, { ...items[0], id: 800 }]));
  for (const change of [{ id: 300 }, { expired: true }, { workflow_run: { id: 92 } }]) {
    assert.throws(() => select([{ ...items[0], ...change }, ...items.slice(1)]));
  }
  assert.throws(() => select(items, { ...ids, "linux-x86_64": "31" }));
  assert.throws(() => select(items, { ...ids, "linux-x86_64": undefined }));
});

test("notarization binds the transfer, Apple team and pilot identity before updater signing", async t => {
  const { verifyTransfer } = await import("./macos-package.mjs");
  const f = transfer(t);
  const verify = (pilot = false) => verifyTransfer(f.directory, f.info, f.platform, requestId, { input: apple.input, pilot });
  assert.throws(verify, /notarization/);
  for (const change of [{ team: "other" }, { input: "d".repeat(64) }, { status: "Invalid" }, { cdhash: "" },
    { submission: "00000000-0000-4000-8000-000000000000" }, { privateLog: "internal" },
    { identifier: "app.oxbow.pilot" }]) {
    writeFileSync(f.path, JSON.stringify({ ...f.receipt, apple: { ...apple, ...change } }));
    assert.throws(verify, /notarization/);
  }
  verify(true);
  writeFileSync(f.path, JSON.stringify({ ...f.receipt, apple }));
  verify();
  assert.throws(() => verify(true), /notarization/);
  assert.throws(() => verifyTransfer(f.directory, f.info, f.platform, requestId), /receipt/i);
});

test("neither missing evidence nor a pilot can reach the production manifest", t => {
  const f = fixture(t, "release");
  const path = join(f.directory, "metadata/darwin-x86_64.json");
  const entry = JSON.parse(readFileSync(path));
  for (const changed of [undefined, { ...apple, identifier: "app.oxbow.pilot" }, { ...apple, input: "e".repeat(64) },
    { ...apple, submission: "00000000-0000-4000-8000-000000000000" }]) {
    writeFileSync(path, JSON.stringify({ ...entry, apple: changed }));
    assert.throws(() => manifest(f.directory, f.info, "MrFreeZZZ/oxbow", "", key), /notarization/);
  }
});

test("recovery never advances the Preview index with a different archived ZIP", t => {
  const f = publisher(t, "preview");
  assert.equal(f.run({ FAIL_INDEX_ONCE: "1" }).status, 1);
  writeFileSync(join(f.root, "remote-" + f.info.tag, "Oxbow_0.1.550_darwin-aarch64.zip"), "old");
  assert.match(f.run().stderr, /differs from the notarized packages/);
});

test("a pilot requires a separate trusted updater key and an isolated bundle identifier", () => {
  const info = identity("preview", "2026.12.0-preview.1021", sha, "preview-" + sha);
  for (const localMac of [true, false]) {
    const pilot = buildConfig(info, { localMac, pilot: true, pilotKey: key });
    assert.equal(pilot.identifier, "app.oxbow.pilot");
    assert.equal(pilot.plugins.updater.pubkey, key);
    assert.equal(pilot.plugins.updater.requireSignedVersion, true);
    assert.equal(pilot.bundle.createUpdaterArtifacts, !localMac);
    assert.throws(() => buildConfig(info, { localMac, pilot: true }));
    const production = JSON.parse(readFileSync("app/src-tauri/tauri.conf.json")).plugins.updater.pubkey;
    assert.throws(() => buildConfig(info, { localMac, pilot: true, pilotKey: production }));
    assert.equal(buildConfig(info, { localMac }).identifier, undefined);
  }
});

test("downloaded artifacts are isolated before merging and unexpected files cannot overwrite assets", t => {
  const { root, directory, info } = fixture(t, "release");
  const download = join(root, "download");
  for (const platform of platforms.release) {
    const dest = join(download, "distribution-2-" + platform);
    mkdirSync(join(dest, "metadata"), { recursive: true });
    const file = platform + ".json";
    const entry = JSON.parse(readFileSync(join(directory, "metadata", file)));
    copyFileSync(join(directory, "metadata", file), join(dest, "metadata", file));
    for (const name of [entry.filename, entry.filename + ".sig", ...entry.installers]) copyFileSync(join(directory, name), join(dest, name));
  }
  const assembled = join(root, "assembled");
  mergePackages(download, assembled, info, 2);
  manifest(assembled, info, "MrFreeZZZ/oxbow", "test", key);
  writeFileSync(join(download, "distribution-2-linux-x86_64", "latest.json"), "unexpected");
  assert.throws(() => mergePackages(download, join(root, "bad"), info, 2));
});

test("Git compatibility counts version skips across the Git 3.0 boundary", t => {
  const cwd = mkdtempSync(join(tmpdir(), "oxbow-git-counts-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "git"), `#!/bin/sh
case "$1" in
  version) echo "git version $TEST_VERSION" ;;
  rev-parse) echo HEAD ;;
  init) ;;
  -C) case "$4" in
    --show-object-format) echo sha1 ;;
    --show-ref-format|--show-ref-storage-format|--show-object-storage-format) echo files ;;
    *) exit 1 ;;
  esac ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(cwd, "cargo"), `#!/bin/sh
echo 'test disabled_hook_is_not_blamed_for_cleanup ... ok'
echo 'test reftable_keeps_live_stashes_and_their_parents_out_of_recovery ... ok'
echo 'test candidate_pages_cover_every_tip_once ... ok'
echo 'test timing ... ignored'
echo 'test result: ok. 3 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out'
`, { mode: 0o755 });
  for (const [version, skips, partial] of [
    ["2.48.0", 2, true], ["2.49.0", 1, false], ["2.50.1 (Apple Git-155)", 1, false],
    ["2.97.0", 1, false], ["2.98.0", 0, false], ["3.0.0", 0, false],
  ]) {
    const legacy = skips > 0;
    execFileSync("bash", [resolve("scripts/git-compatibility.sh"), "sha1", "files", legacy ? "legacy" : version], {
      cwd, env: { HOME: cwd, TMPDIR: cwd, PATH: `${cwd}:${process.env.PATH}`, TEST_VERSION: version },
    });
    const dir = legacy ? "legacy-sha1-files" : "sha1-files";
    const counts = readFileSync(join(cwd, "target/git-compatibility", dir, "counts.log"), "utf8");
    for (const suite of ["core", "app", "protected"]) {
      assert.ok(counts.includes(`${suite}: ${3 - skips} passed, 0 failed, 1 ignored, ${skips} version skips`), version);
    }
    assert.equal(counts.includes("only the migration step skipped"), partial, version);
  }
});

test("Git coverage compares the whole change with a successful push or the PR base", t => {
  const cwd = mkdtempSync(join(tmpdir(), "oxbow-git-scope-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "--object-format=sha1");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  function commit(path) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), path);
    git("add", "-A");
    git("commit", "-qm", "Change");
    return git("rev-parse", "HEAD");
  }
  const base = commit("crates/core.rs");
  const ui = commit("app/src/App.svelte");
  const docs = commit("docs/guide.md");
  const run = { id: 12, event: "push", conclusion: "success", head_branch: "preview", head_sha: base };
  const job = { name: "distribute / git-compatibility / Check Git compatibility scope", conclusion: "success", head_sha: base };
  const calls = [];
  const api = path => {
    calls.push(path);
    return path.includes("/jobs?") ? { jobs: [job] } : { workflow_runs: [run] };
  };
  const push = { event: "push", branch: "preview", revision: docs, api, cwd };
  assert.equal(compatibilityRequired(push), false);
  assert.match(calls[0], /preview\.yml\/runs\?branch=preview&event=push&status=success/);
  assert.match(calls[1], /runs\/12\/jobs/);
  assert.equal(compatibilityRequired({ ...push, event: "workflow_dispatch" }), true);
  assert.equal(compatibilityRequired({ ...push, api: () => { throw new Error("offline"); } }), true);
  job.conclusion = "skipped";
  assert.equal(compatibilityRequired(push), true);
  job.conclusion = "success";
  run.head_branch = "main";
  assert.equal(compatibilityRequired({ ...push, branch: "main" }), false);
  assert.match(calls.at(-2), /ci\.yml\/runs\?branch=main&/);
  run.head_branch = "preview";
  const pr = { cwd, event: "pull_request", prBase: ui, revision: docs };
  assert.equal(compatibilityRequired(pr), false);
  assert.equal(compatibilityRequired({ ...pr, prBase: sha }), true);
  assert.equal(compatibilityRequired({ ...pr, prBase: docs, revision: ui }), true);
  // A later UI-only push must not hide an unverified core change.
  commit("crates/new.rs");
  assert.equal(compatibilityRequired({ ...push, revision: commit("app/src/app.css") }), true);
  git("mv", "crates/core.rs", "docs/moved.md");
  assert.equal(compatibilityRequired({ ...pr, prBase: git("rev-parse", "HEAD"), revision: commit("README.md") }), true);
  for (const path of ["Cargo.lock", "app/package.json", "app/src-tauri/src/main.rs", ".github/workflows/ci.yml", "unknown"]) {
    const prBase = git("rev-parse", "HEAD");
    assert.equal(compatibilityRequired({ ...pr, prBase, revision: commit(path) }), true, path);
  }
});

test("Preview requires the shared Git workflow on the resolved commit before packaging", () => {
  const workflow = name => readFileSync(`.github/workflows/${name}.yml`, "utf8");
  const distribution = workflow("distribution");
  const call = source => source.match(/^  git-compatibility:\n((?:    .*\n)+)/m)[1];
  for (const source of [workflow("ci"), distribution]) {
    assert.match(call(source), /uses: \.\/\.github\/workflows\/git-compatibility\.yml/);
    assert.doesNotMatch(call(source), /secrets:|continue-on-error:/);
  }
  assert.match(call(workflow("ci")), /revision: \$\{\{ github\.sha \}\}/);
  assert.match(call(distribution), /needs: resolve\s+if: inputs.channel == 'preview'/);
  assert.match(call(distribution), /revision: \$\{\{ needs\.resolve\.outputs\.sha \}\}/);
  const matrix = workflow("git-compatibility");
  assert.match(matrix, /name: Check Git compatibility scope/);
  assert.match(matrix, /fetch-depth: 0/);
  assert.match(matrix, /run: node scripts\/git-compatibility-scope\.mjs/);
  assert.match(matrix, /formats:\s+needs: scope\s+if: needs.scope.outputs.required != 'false'/);
  assert.match(matrix, /ref: \$\{\{ inputs\.revision \}\}/);
  assert.match(matrix, /fail-fast: false/);
  assert.match(matrix, /hash: \[sha1, sha256\]\s+refs: \[files, reftable\]/);
  assert.match(matrix, /legacy_in_mac_tests:\s+type: boolean\s+default: false/);
  assert.match(matrix, /value: \$\{\{ jobs\.scope\.outputs\.required \}\}/);
  const include = matrix.match(/fromJSON\(inputs\.legacy_in_mac_tests && '\[\]' \|\|\s+'([^']+)'\)/);
  assert.ok(include);
  assert.deepEqual(JSON.parse(include[1]), [{ git: "legacy", hash: "sha1", refs: "files", os: "macos-15" }]);
  assert.doesNotMatch(call(workflow("ci")), /legacy_in_mac_tests/);
  assert.match(call(distribution), /legacy_in_mac_tests: true/);
  assert.match(distribution, /PHASE: tests\s+GIT_LEGACY: \$\{\{ needs\.git-compatibility\.outputs\.required \}\}/);
  const hosted = distribution.slice(distribution.indexOf("  macos-tests:"), distribution.indexOf("  gate:"));
  assert.match(hosted, /needs: \[resolve, git-compatibility, test-route\]/);
  assert.match(hosted, /if: inputs.channel == 'preview' && needs.git-compatibility.outputs.required != 'false'\s+run: PATH="\/usr\/bin:\$PATH" scripts\/git-compatibility.sh sha1 files legacy/);
  assert.match(hosted, /name: git-legacy-sha1-files/);
  assert.doesNotMatch(hosted, /continue-on-error/);
  assert.match(matrix, /DEVELOPER_DIR=\/Applications\/Xcode_26\./);
  for (const [start, end] of [["test-route", "macos-tests"], ["gate", "package-route"]]) {
    const job = distribution.slice(distribution.indexOf("  " + start + ":"), distribution.indexOf("  " + end + ":"));
    assert.match(job, /needs: \[.*git-compatibility.*\]/);
    assert.match(job, /!cancelled\(\)/);
    assert.ok(job.replace(/\s+/g, " ").includes(
      "((inputs.channel == 'preview' && needs.git-compatibility.result == 'success') || " +
      "(inputs.channel == 'release' && needs.git-compatibility.result == 'skipped'))"));
  }
});

test("the pre-checkout guard enforces exact case for refs and controller modes", t => {
  const workflow = readFileSync(".github/workflows/distribution.yml", "utf8");
  const guard = workflow.match(/id: mode[\s\S]*?run: \|\n((?:          .*\n)+)/);
  assert.ok(guard && guard.index < workflow.indexOf("actions/checkout@"));
  const dir = mkdtempSync(join(tmpdir(), "oxbow-route-"));
  const file = join(dir, "outputs");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function invoke(extra) {
    writeFileSync(file, "");
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", guard[1]], { env: {
      GITHUB_OUTPUT: file, GITHUB_REF: "refs/heads/preview", GITHUB_EVENT_NAME: "workflow_dispatch",
      CHANNEL: "preview", OXBOW_PILOT: "false", MODE: "preview", FORCE_HOSTED: "false", ...extra,
    } });
    return result.status === 0 ? readFileSync(file, "utf8").trim() : "rejected";
  }
  assert.equal(invoke({}), "enabled=true");
  for (const change of [{ MODE: "ALL" }, { MODE: "other" }, { MODE: "" }, { FORCE_HOSTED: "true" }]) {
    assert.equal(invoke(change), "enabled=false");
  }
  assert.equal(invoke({ GITHUB_REF: "refs/heads/Preview" }), "rejected");
  const release = { CHANNEL: "release", GITHUB_REF: "refs/heads/main", MODE: "all" };
  assert.equal(invoke(release), "rejected");
  const pilot = { ...release, GITHUB_REF: "refs/heads/preview", OXBOW_PILOT: "true" };
  assert.equal(invoke(pilot), "enabled=true");
  assert.equal(invoke({ ...pilot, OXBOW_PILOT: "false", RELEASE_TAG: "v2026.12.0" }), "rejected");
  assert.equal(invoke({ ...pilot, GITHUB_EVENT_NAME: "push" }), "rejected");
  assert.equal(invoke({ ...pilot, GITHUB_REF: "refs/heads/Preview" }), "rejected");
  assert.equal(invoke({ ...release, OXBOW_PILOT: "true" }), "enabled=true");
  assert.equal(invoke({ ...release, RELEASE_TAG: "v2026.12.0", MODE: "preview" }), "enabled=false");
  assert.equal(invoke({ ...release, RELEASE_TAG: "v2026.12.0", GITHUB_REF: "refs/heads/Main" }), "rejected");
  assert.equal(invoke({ ...release, GITHUB_REF: "refs/tags/v2026.12.0", GITHUB_EVENT_NAME: "push", RELEASE_TAG: "v2026.12.0" }), "enabled=true");
});

test("pilot and hosted jobs cannot upload a signed Mac app or use production publication", () => {
  const workflow = readFileSync(".github/workflows/distribution.yml", "utf8");
  const mac = workflow.slice(workflow.indexOf("  macos-build:"), workflow.indexOf("  assemble:"));
  assert.match(mac, /config-macos/);
  assert.match(mac, /macos-package\.mjs pack/);
  assert.doesNotMatch(mac, /secrets\.|TAURI_SIGNING|APPLE_SIGNING|release-assets/);
  const assemble = workflow.slice(workflow.indexOf("  assemble:"));
  assert.match(assemble, /PHASE: notarize/);
  assert.ok(assemble.indexOf("*controller-run") < assemble.indexOf("TAURI_SIGNING_PRIVATE_KEY:"));
  assert.match(assemble, /- id: bundle\s+if: inputs.pilot == false/);
  const report = assemble.slice(assemble.indexOf("name: pilot-"), assemble.indexOf("- id: bundle"));
  assert.deepEqual(report.match(/release-assets\/\S*/g), ["release-assets/metadata/", "release-assets/latest.json"]);
  for (const channel of ["preview", "release"]) {
    const source = readFileSync(`.github/workflows/${channel}.yml`, "utf8");
    for (const job of ["distribute", "publish"]) {
      const guard = source.split("  " + job + ":\n")[1].split("    permissions:")[0];
      assert.match(guard, /inputs.pilot != true && vars.OXBOW_PUBLISH_NOTARIZED == 'true'/);
    }
  }
});

test("Release requires both DMGs and binds their bytes to the installer metadata", t => {
  for (const arch of ["aarch64", "x86_64"]) {
    const { directory, info } = fixture(t, "release");
    const path = join(directory, "metadata", "darwin-" + arch + ".json");
    const entry = JSON.parse(readFileSync(path));
    const check = () => manifest(directory, info, "MrFreeZZZ/oxbow", "", key);
    check();
    const [zip, dmg] = entry.installers;
    for (const installers of [[zip], [dmg, zip], [zip, "other.dmg"]]) {
      writeFileSync(path, JSON.stringify({ ...entry, installers }));
      assert.throws(check, /Mac package names/);
    }
    writeFileSync(path, JSON.stringify(entry));
    writeFileSync(join(directory, dmg), "tampered");
    assert.throws(check, /DMG/);
    unlinkSync(join(directory, dmg));
    assert.throws(check, /ENOENT/);
  }
});
