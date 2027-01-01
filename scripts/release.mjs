// Packaging and validation shared by Release and Preview. Uses Node's Ed25519 and BLAKE2b
// implementations to verify the Minisign format used by Tauri before publishing anything.
import { createHash, createPublicKey, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, constants, copyFileSync, mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { previewPattern, stablePattern, resolvePublished } from "./versioning.mjs";

export const channels = JSON.parse(readFileSync(new URL("../app/src-tauri/update-channels.json", import.meta.url), "utf8"));
export const platforms = Object.fromEntries(Object.entries(channels).map(([name, definition]) => [name, definition.platforms]));
const matrix = [
  { name: "macOS Apple Silicon", os: "macos-latest", target: "aarch64-apple-darwin", platform: "darwin-aarch64", bundles: "app" },
  { name: "macOS Intel", os: "macos-latest", target: "x86_64-apple-darwin", platform: "darwin-x86_64", bundles: "app" },
  { name: "Linux x64", os: "ubuntu-22.04", target: "x86_64-unknown-linux-gnu", platform: "linux-x86_64", bundles: "deb,appimage" },
  { name: "Windows x64", os: "windows-latest", target: "x86_64-pc-windows-msvc", platform: "windows-x86_64", bundles: "nsis" },
];

function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}

export function identity(channel, version, sha, tag) {
  requireValue(Object.hasOwn(platforms, channel), "Unknown distribution channel");
  requireValue(stablePattern.test(version) || (channel === "preview" && previewPattern.test(version)), "Invalid distribution version");
  requireValue(/^[a-f0-9]{40}$/.test(sha), "Distribution must use a full commit SHA");
  const expected = channel === "release" ? `v${version}` : `preview-${sha}`;
  requireValue(tag === expected, `Expected distribution tag ${expected}`);
  return { channel, version, sha, tag };
}

function base64(text) {
  const value = text.trim();
  requireValue(/^[A-Za-z0-9+/]+={0,2}$/.test(value), "Invalid base64 encoding");
  const bytes = Buffer.from(value, "base64");
  requireValue(bytes.toString("base64") === value, "Noncanonical base64 encoding");
  return bytes;
}

export function verifyArtifact(data, encodedSignature, encodedPublicKey, version) {
  const keyLines = base64(encodedPublicKey).toString("utf8").trim().split(/\r?\n/);
  const keyPacket = base64(keyLines[1] ?? "");
  requireValue(keyPacket.length === 42 && keyPacket.subarray(0, 2).toString() === "Ed", "Invalid Minisign public key");
  const lines = base64(encodedSignature).toString("utf8").trim().split(/\r?\n/);
  requireValue(lines.length === 4 && lines[2].startsWith("trusted comment: "), "Invalid Minisign signature");
  const packet = base64(lines[1]);
  const globalSignature = base64(lines[3]);
  requireValue(packet.length === 74 && globalSignature.length === 64, "Invalid signature length");
  requireValue(packet.subarray(2, 10).equals(keyPacket.subarray(2, 10)), "Signature belongs to a different key");
  const algorithm = packet.subarray(0, 2).toString();
  requireValue(algorithm === "ED" || algorithm === "Ed", "Unsupported Minisign algorithm");
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), keyPacket.subarray(10)]), format: "der", type: "spki" });
  const signature = packet.subarray(10);
  const signedData = algorithm === "ED" ? createHash("blake2b512").update(data).digest() : data;
  requireValue(verify(null, signedData, publicKey, signature), "Artifact signature verification failed");
  const comment = lines[2].slice("trusted comment: ".length);
  requireValue(verify(null, Buffer.concat([signature, Buffer.from(comment)]), publicKey, globalSignature), "Signed comment verification failed");
  const versions = comment.split("\t").filter((field) => field.startsWith("version:"));
  requireValue(versions.length === 1 && versions[0].slice(8) === version, "Signature version does not match the release");
}

export function distributionPlan(channel, executor) {
  requireValue(Object.hasOwn(platforms, channel) && ["hosted", "local"].includes(executor), "Invalid distribution route");
  const targets = matrix.filter(item => platforms[channel].includes(item.platform));
  const mac = targets.filter(item => item.os === "macos-latest");
  return { hosted: executor === "hosted" ? mac : [], local: executor === "local" ? mac : [],
    other: targets.filter(item => item.os !== "macos-latest") };
}

// Both Mac targets enter assembly directly from the pinned private signer.
export function selectArtifacts(channel, run, attempt, artifacts, claims) {
  const expected = platforms[channel].filter(name => !name.startsWith("darwin-"));
  const prefix = `distribution-${attempt}-`;
  const current = artifacts.filter(item => item.name.startsWith(prefix));
  requireValue(current.length === expected.length && Object.keys(claims).length === expected.length, "Unexpected artifact count");
  const ids = expected.map(platform => {
    const item = current.find(entry => entry.name === prefix + platform);
    requireValue(item && item.expired === false && item.workflow_run?.id === run &&
      Number.isSafeInteger(item.id) && item.id > 0 && String(item.id) === claims[platform], "Wrong distribution artifact ID");
    return item.id;
  });
  requireValue(new Set(ids).size === ids.length, "Duplicate artifact ID");
  return ids;
}

// download-artifact extracts a single ID directly and multiple IDs into named directories.
// Inspect each tree before copying any file. The publish directory must be fresh.
export function mergePackages(download, destination, info, attempt) {
  const targets = platforms[info.channel];
  const files = [];
  if (targets.length > 1) {
    const dirs = readdirSync(download, { withFileTypes: true });
    requireValue(dirs.length === targets.length && dirs.every(item => item.isDirectory()), "Unexpected artifact directories");
  }
  for (const platform of targets) {
    const root = targets.length === 1 ? download : join(download, `distribution-${attempt}-${platform}`);
    const prefix = `Oxbow_${info.version}_${platform}`;
    const mac = platform.startsWith("darwin-"), linux = platform.startsWith("linux-");
    const filename = prefix + (mac ? ".app.tar.gz" : linux ? ".AppImage" : "-setup.exe");
    const names = [filename, filename + ".sig"];
    if (mac || linux) names.push(prefix + (mac ? ".zip" : ".deb"));
    if (mac && info.channel === "release") names.push(prefix + ".dmg");
    const entries = readdirSync(root, { withFileTypes: true });
    requireValue(entries.length === names.length + 1 && entries.every(item => item.name === "metadata"
      ? item.isDirectory() : item.isFile() && names.includes(item.name)), "Unexpected package files");
    const meta = readdirSync(join(root, "metadata"), { withFileTypes: true });
    requireValue(meta.length === 1 && meta[0].isFile() && meta[0].name === platform + ".json", "Unexpected package metadata");
    const record = JSON.parse(readFileSync(join(root, "metadata", meta[0].name), "utf8"));
    requireValue(record.platform === platform && record.filename === filename &&
      JSON.stringify(record.installers) === JSON.stringify(names.slice(2)), "Mismatched package metadata");
    for (const name of [...names, join("metadata", meta[0].name)]) files.push([join(root, name), join(destination, name)]);
  }
  mkdirSync(destination);
  mkdirSync(join(destination, "metadata"));
  for (const [file, dest] of files) copyFileSync(file, dest, constants.COPYFILE_EXCL);
}

function acceptedIds(env) {
  const needs = JSON.parse(env.BUILD_JOBS);
  const claims = {};
  const { other } = distributionPlan(env.CHANNEL, "hosted");
  requireValue(needs.build.result === (other.length ? "success" : "skipped"), "Unexpected build job result");
  for (const { platform } of other) claims[platform] = needs.build.outputs[platform];
  const run = Number(env.GITHUB_RUN_ID);
  const endpoint = `repos/${env.GITHUB_REPOSITORY}/actions/runs/${run}/artifacts?per_page=100`;
  const pages = JSON.parse(execFileSync("gh", ["api", "--paginate", "--slurp", endpoint], { encoding: "utf8" }));
  const items = pages.flatMap(page => page.artifacts);
  requireValue(items.length === pages[0].total_count, "Incomplete artifact listing");
  return selectArtifacts(env.CHANNEL, run, Number(env.GITHUB_RUN_ATTEMPT), items, claims).join(",");
}

function updaterKey(pilot, pilotKey) {
  const production = JSON.parse(readFileSync("app/src-tauri/tauri.conf.json", "utf8")).plugins.updater.pubkey;
  if (!pilot) return production;
  const packet = key => base64(base64(key).toString("utf8").trim().split(/\r?\n/)[1]);
  requireValue(typeof pilotKey === "string" && /^[A-Za-z0-9+/]{64,510}={0,2}$/.test(pilotKey), "Missing pilot public key");
  const test = packet(pilotKey);
  requireValue(test.length === 42 && test.subarray(0, 2).toString() === "Ed" &&
    !test.subarray(10).equals(packet(production).subarray(10)), "Pilot requires a separate signing key");
  return pilotKey;
}

export function publicKey(env = process.env) {
  return updaterKey(env.OXBOW_PILOT === "true", env.OXBOW_PILOT_PUBLIC_KEY);
}

function one(directory, suffix) {
  const files = readdirSync(directory).filter((name) => name.endsWith(suffix));
  requireValue(files.length === 1, `Expected one ${suffix} in ${directory}, got ${files.length}`);
  return join(directory, files[0]);
}

export function collect(directory, destination, platform, info, key = publicKey()) {
  requireValue(platforms[info.channel]?.includes(platform), "Platform does not belong to this channel");
  identity(info.channel, info.version, info.sha, info.tag);
  mkdirSync(join(destination, "metadata"), { recursive: true });
  const prefix = `Oxbow_${info.version}_${platform}`;
  let source, filename;
  const installers = [];
  if (platform.startsWith("darwin-")) {
    source = one(join(directory, "macos"), ".app.tar.gz");
    filename = `${prefix}.app.tar.gz`;
    const zip = join(destination, `${prefix}.zip`);
    installers.push(basename(zip));
  } else if (platform.startsWith("linux-")) {
    source = one(join(directory, "appimage"), ".AppImage");
    filename = `${prefix}.AppImage`;
    copyFileSync(one(join(directory, "deb"), ".deb"), join(destination, `${prefix}.deb`));
    installers.push(`${prefix}.deb`);
  } else {
    source = one(join(directory, "nsis"), "-setup.exe");
    filename = `${prefix}-setup.exe`;
  }
  const signature = readFileSync(`${source}.sig`, "utf8").trim();
  const data = readFileSync(source);
  verifyArtifact(data, signature, key, info.version);
  if (platform.startsWith("darwin-")) {
    zipMacPackage(source, join(destination, installers[0]), info, platform, process.env.OXBOW_VERIFY_ALLOW_MODIFIED === "1");
  }
  copyFileSync(source, join(destination, filename));
  copyFileSync(`${source}.sig`, join(destination, `${filename}.sig`));
  return recordPackage(destination, info, platform, filename, installers, data);
}

export function verifyNotarization(apple, pilot, input) {
  // Both pilot and production artifacts include metadata. Reject private fields before signing.
  const cdhash = apple?.cdhash;
  const identifier = pilot ? "app.oxbow.pilot" : "app.oxbow.desktop";
  requireValue(typeof cdhash === "string" && /^[a-f0-9]{40}$/.test(cdhash) &&
    typeof input === "string" && /^[a-f0-9]{64}$/.test(input) &&
    isDeepStrictEqual(apple, { status: "Accepted", team: "UYP5Z54C7X", identifier, cdhash, input }),
    "Missing or mismatched notarization receipt");
}

export function recordPackage(destination, info, platform, filename, installers, data, apple) {
  const entry = { ...info, platform, filename, installers, apple, sha256: createHash("sha256").update(data).digest("hex") };
  if (platform.startsWith("darwin-")) entry.zipSha256 = createHash("sha256").update(readFileSync(join(destination, installers[0]))).digest("hex");
  if (platform.startsWith("darwin-") && installers.length === 2) {
    entry.dmgSha256 = createHash("sha256").update(readFileSync(join(destination, installers[1]))).digest("hex");
  }
  writeFileSync(join(destination, "metadata", `${platform}.json`), `${JSON.stringify(entry, null, 2)}\n`);
  return entry;
}

export function zipMacPackage(source, zip, info, platform, allowModified = false) {
  const extracted = mkdtempSync(join(tmpdir(), "oxbow-package-"));
  try {
    execFileSync("tar", ["-xzf", resolve(source), "-C", extracted]);
    const app = join(extracted, "Oxbow.app");
    verifyMacPackage(app, info, platform, allowModified);
    execFileSync("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, zip]);
  } finally { rmSync(extracted, { recursive: true, force: true }); }
}

export function manifest(directory, info, repository, notes, key = publicKey(), pilot = false) {
  let input;
  identity(info.channel, info.version, info.sha, info.tag);
  requireValue(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository), "Invalid GitHub repository");
  const entries = readdirSync(join(directory, "metadata")).map((file) => JSON.parse(readFileSync(join(directory, "metadata", file), "utf8")));
  const expected = [...platforms[info.channel]].sort();
  requireValue(JSON.stringify(entries.map((e) => e.platform).sort()) === JSON.stringify(expected), "Incomplete or duplicate platform matrix");
  const result = { version: info.version, notes, pub_date: new Date().toISOString(), platforms: {}, channel: info.channel, commit: info.sha };
  for (const entry of entries) {
    requireValue(["channel", "version", "sha", "tag"].every((k) => entry[k] === info[k]), "Mixed builds in release artifacts");
    requireValue(entry.filename === basename(entry.filename) && !entry.filename.includes("\\"), "Invalid asset filename");
    const mac = entry.platform.startsWith("darwin-");
    if (mac) {
      input ??= entry.apple?.input;
      verifyNotarization(entry.apple, pilot, input);
      const prefix = `Oxbow_${info.version}_${entry.platform}`;
      const installers = [prefix + ".zip"];
      if (info.channel === "release") installers.push(prefix + ".dmg");
      requireValue(entry.filename === prefix + ".app.tar.gz" && isDeepStrictEqual(entry.installers, installers), "Invalid Mac package names");
    }
    for (const installer of entry.installers) {
      requireValue(installer === basename(installer) && !installer.includes("\\"), "Invalid installer filename");
      const bytes = readFileSync(join(directory, installer));
      requireValue(bytes.length > 0, "Empty installer");
      if (mac) {
        const dmg = installer.endsWith(".dmg");
        requireValue(createHash("sha256").update(bytes).digest("hex") === (dmg ? entry.dmgSha256 : entry.zipSha256),
          (dmg ? "DMG" : "ZIP") + " changed after collection");
      }
    }
    const file = join(directory, entry.filename);
    const signature = readFileSync(`${file}.sig`, "utf8").trim();
    const data = readFileSync(file);
    requireValue(createHash("sha256").update(data).digest("hex") === entry.sha256, "Artifact changed after collection");
    verifyArtifact(data, signature, key, info.version);
    result.platforms[entry.platform] = { url: `https://github.com/${repository}/releases/download/${info.tag}/${encodeURIComponent(entry.filename)}`, signature };
  }
  writeFileSync(join(directory, "latest.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

export function environmentInfo() {
  return { ...identity(process.env.CHANNEL, process.env.RELEASE_VERSION, process.env.SOURCE_SHA, process.env.RELEASE_TAG),
    baseRelease: process.env.OXBOW_BASE_RELEASE, commitsSinceRelease: process.env.OXBOW_COMMITS_SINCE_RELEASE };
}

export function buildConfig(info, { localMac = false, pilot = false, pilotKey } = {}) {
  identity(info.channel, info.version, info.sha, info.tag);
  const macOS = { bundleVersion: macBundleVersion(info.version), infoPlist: resolve("app/release-Info.plist") };
  if (localMac) macOS.signingIdentity = "-";
  return {
    version: info.version,
    ...(pilot && { identifier: "app.oxbow.pilot" }),
    bundle: { createUpdaterArtifacts: !localMac, macOS },
    plugins: { updater: { endpoints: [channels[info.channel].endpoint],
      ...(pilot && { pubkey: updaterKey(true, pilotKey), requireSignedVersion: true }) } },
  };
}

export function macBundleVersion(version) {
  const [shortVersion, count] = version.split("-preview.");
  const [year, series, patch] = shortVersion.split(".");
  if (year.length < 4) return shortVersion;
  // Use the slot before each Release series for its Preview builds.
  const releaseSeries = 2n * BigInt(series);
  return count === undefined ? `${year}.${releaseSeries}.${patch}` : `${year}.${releaseSeries - 1n}.${count}`;
}

// Merge version overrides into the existing plist so automation permissions survive packaging.
export function macInfoPlist(version, source = readFileSync(new URL("../app/src-tauri/Info.plist", import.meta.url), "utf8")) {
  requireValue(stablePattern.test(version) || previewPattern.test(version), "Invalid macOS version");
  const numeric = version.split("-")[0];
  return source.replace(/<\/dict>(\s*<\/plist>\s*)$/, (_, end) =>
    `    <key>CFBundleShortVersionString</key><string>${numeric}</string>\n    <key>CFBundleVersion</key><string>${macBundleVersion(version)}</string>\n</dict>${end}`);
}

export function verifyMacVersions(shortVersion, bundleVersion, info) {
  const numeric = info.version.split("-")[0];
  requireValue(shortVersion === numeric && bundleVersion === macBundleVersion(info.version), "macOS numeric bundle versions differ from distribution version");
}

export function verifyBuildMetadata(metadata, info, platform, allowModified = false) {
  requireValue(metadata.version === info.version, "Executable version differs from distribution version");
  requireValue(metadata.buildChannel === info.channel && metadata.channel === info.channel, "Executable belongs to a different update channel");
  requireValue(metadata.platform === platform, "Executable architecture differs from the package target");
  const commit = metadata.commit.split(",")[0];
  requireValue(/^[a-f0-9]{7,40}$/.test(commit) && info.sha.startsWith(commit), "Executable was built from another commit");
  if (info.baseRelease !== undefined) requireValue(metadata.baseRelease === info.baseRelease, "Executable base Release differs from resolve");
  if (info.commitsSinceRelease !== undefined) requireValue(String(metadata.commitsSinceRelease) === String(info.commitsSinceRelease), "Executable commit distance differs from resolve");
  requireValue(allowModified || !metadata.commit.includes(","), "Distribution executable contains uncommitted changes");
}

export function verifyMacPackage(app, info, platform, allowModified = false) {
  const plist = join(app, "Contents/Info.plist");
  const field = (key) => execFileSync("plutil", ["-extract", key, "raw", "-o", "-", plist], { encoding: "utf8" }).trim();
  verifyMacVersions(field("CFBundleShortVersionString"), field("CFBundleVersion"), info);
  requireValue(field("NSAppleEventsUsageDescription").length > 0, "Missing macOS automation permission description");
  const binary = join(app, "Contents/MacOS/oxbow");
  const arch = execFileSync("lipo", ["-archs", binary], { encoding: "utf8" }).trim();
  requireValue(arch === (platform === "darwin-aarch64" ? "arm64" : "x86_64"), "macOS executable architecture mismatch");
  execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "pipe" });
  if (platform === `darwin-${process.arch === "arm64" ? "aarch64" : "x86_64"}`) {
    verifyBuildMetadata(JSON.parse(execFileSync(binary, ["--build-info"], { encoding: "utf8" })), info, platform, allowModified);
  }
}

// Tauri ships this prebuilt plugin outside the application's Cargo graph.
export function verifyDebContents(root) {
  const lib = join(root, "usr/lib/Oxbow");
  const plugin = "gstreamer-1.0/libgsttauriasset.so";
  const libraries = readdirSync(root, { recursive: true })
    .map(name => name.replaceAll("\\", "/")).filter(name => /\.so(?:\.|$)/.test(name));
  requireValue(libraries.length === 1 && libraries[0] === `usr/lib/Oxbow/${plugin}`,
    "Review the shared libraries shipped in the DEB");
  for (const [file, source] of [
    [join(lib, "THIRD-PARTY-NOTICES.txt"), "../target/notices/THIRD-PARTY-NOTICES.txt"],
    [join(root, "usr/share/doc/oxbow/copyright"), "../app/src-tauri/deb/THIRD-PARTY-NOTICES.txt"],
  ]) {
    requireValue(readFileSync(file).equals(readFileSync(new URL(source, import.meta.url))), `Stale DEB file: ${file}`);
  }
  const digest = createHash("sha256").update(readFileSync(join(lib, plugin))).digest("hex");
  requireValue(digest === "7e94585bd146e20022df4fee574f10967840bae9ded3b5099a13b182cdb0d2f8",
    "Review the DEB notices for the new Tauri GStreamer plugin");
}

export function verifyBuild(directory, info, platform, allowModified = false) {
  requireValue(allowModified || execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim() === "", "Distribution checkout contains uncommitted changes");
  requireValue(platforms[info.channel].includes(platform), "Unsupported distribution platform");
  if (platform.startsWith("darwin-")) {
    verifyMacPackage(join(directory, "macos", "Oxbow.app"), info, platform, allowModified);
    return;
  }
  if (platform === "linux-x86_64") {
    const root = mkdtempSync(join(tmpdir(), "oxbow-deb-"));
    try {
      execFileSync("dpkg-deb", ["--extract", one(join(directory, "deb"), ".deb"), root]);
      verifyDebContents(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
  if (platform === `${os}-${arch}`) {
    const binary = join(directory, "..", platform.startsWith("windows-") ? "oxbow.exe" : "oxbow");
    const metadata = JSON.parse(execFileSync(resolve(binary), ["--build-info"], { encoding: "utf8" }));
    verifyBuildMetadata(metadata, info, platform, allowModified);
  }
}

function downloadTable(info, repository) {
  const base = `https://github.com/${repository}/releases/download/${info.tag}/Oxbow_${info.version}_`;
  return `### Download

| Platform | Package |
| --- | --- |
| macOS (Apple Silicon) | [DMG](${base}darwin-aarch64.dmg) |
| macOS (Intel) | [DMG](${base}darwin-x86_64.dmg) |
| Linux x64 | [AppImage](${base}linux-x86_64.AppImage) |
| Linux x64 (Debian / Ubuntu) | [DEB](${base}linux-x86_64.deb) |
| Windows x64 | [Setup (EXE)](${base}windows-x86_64-setup.exe) |`;
}

function main() {
  const command = process.argv[2];
  if (command === "select-artifacts") {
    appendFileSync(process.env.GITHUB_OUTPUT, `ids=${acceptedIds(process.env)}\n`);
  } else if (command === "merge-packages") {
    mergePackages("downloads", "release-assets", environmentInfo(), process.env.GITHUB_RUN_ATTEMPT);
  } else if (command === "matrix") {
    console.log(JSON.stringify({ include: matrix }));
  } else if (command === "prepare" || command === "resolve") {
    if (command === "prepare") {
      try {
        execFileSync("git", ["merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main"], { stdio: "ignore" });
      } catch {
        throw new Error("HEAD must belong to origin/main. Fetch origin/main before preparing a Release.");
      }
    }
    const channel = command === "prepare" ? "release" : process.env.CHANNEL;
    const pilot = command === "resolve" && channel === "release" && process.env.OXBOW_PILOT === "true";
    const kind = command === "prepare" ? process.argv[3] : pilot ? "planned" : undefined;
    const outputs = resolvePublished(channel, kind, command === "prepare" || pilot ? undefined : process.env.RELEASE_TAG);
    if (command === "prepare") {
      console.log(JSON.stringify(outputs, null, 2));
      return;
    }
    identity(channel, outputs.version, outputs.sha, outputs.tag);
    outputs.epoch = execFileSync("git", ["show", "-s", "--format=%ct", "HEAD"], { encoding: "utf8" }).trim();
    const plan = distributionPlan(channel, "hosted");
    outputs.matrix = JSON.stringify({ include: [...plan.hosted, ...plan.other] });
    outputs.darwin = JSON.stringify({ include: plan.hosted });
    if (plan.other.length) outputs.other = JSON.stringify({ include: plan.other });
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(""));
    console.log(JSON.stringify(outputs, null, 2));
  } else if (command === "config" || command === "config-macos") {
    const config = buildConfig(environmentInfo(), { localMac: command === "config-macos",
      pilot: process.env.OXBOW_PILOT === "true", pilotKey: process.env.OXBOW_PILOT_PUBLIC_KEY });
    writeFileSync("app/release-Info.plist", macInfoPlist(config.version));
    writeFileSync("app/release-config.json", `${JSON.stringify(config, null, 2)}\n`);
  } else if (command === "collect") {
    collect(process.env.BUNDLE_DIR, "release-assets", process.env.PLATFORM, environmentInfo());
  } else if (command === "verify-build") {
    const info = environmentInfo();
    const platform = process.env.PLATFORM;
    verifyBuild(process.env.BUNDLE_DIR, info, platform, process.env.OXBOW_VERIFY_ALLOW_MODIFIED === "1");
    console.log(`Verified ${platform} package identity.`);
  } else if (command === "notes") {
    const info = environmentInfo();
    const description = info.channel === "preview"
      ? "Preview build for macOS Apple Silicon."
      : downloadTable(info, process.env.GITHUB_REPOSITORY);
    const repo = `https://github.com/${process.env.GITHUB_REPOSITORY}`;
    const source = `[Source code](${repo}/archive/${info.sha}.tar.gz) · [Build instructions](${repo}/blob/${info.sha}/BUILDING.md)`;
    writeFileSync("release-notes.txt", `## Oxbow ${info.version}\n\nBuilt from commit ${info.sha}.\n\n${source}\n\n${description}\n`);
  } else if (command === "manifest") {
    manifest("release-assets", environmentInfo(), process.env.GITHUB_REPOSITORY, readFileSync("release-notes.txt", "utf8"), publicKey(), process.env.OXBOW_PILOT === "true");
  } else throw new Error("Unknown release command");
}

if (import.meta.main) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
