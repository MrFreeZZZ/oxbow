// Published packages are never replaced. Only the small Preview channel index moves;
// its URLs always refer to an immutable per-commit release.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { identity, platforms, verifyArtifact, verifyNotarization } from "./release.mjs";
import { previewPattern, stablePattern } from "./versioning.mjs";

export function previewDecision(current, next) {
  if (!current) return "advance";
  if (current.channel !== "preview") throw new Error("Existing Preview index has an unexpected channel");
  const parse = (v) => {
    if (previewPattern.test(v)) return v.split(/[.-]/).filter((part) => part !== "preview").map(BigInt);
    if (stablePattern.test(v)) return [...v.split(".").map(BigInt), -1n];
    throw new Error("Invalid Preview version");
  };
  const a = parse(current.version), b = parse(next.version);
  for (let i = 0; i < a.length; i++) {
    if (a[i] > b[i]) return "keep-newer";
    if (a[i] < b[i]) return "advance";
  }
  if (current.commit !== next.commit) throw new Error("Different commits have the same Preview version");
  return "unchanged";
}

function gh(...args) {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function optionalApi(repository, path, decode = JSON.parse, ...options) {
  try { return decode(gh("api", `repos/${repository}/${path}`, ...options)); }
  catch (error) {
    if (/\(HTTP 404\)/.test(String(error.stderr))) return null;
    throw new Error(`GitHub API request failed: ${path}`);
  }
}

function downloadIndex(repository, tag, directory) {
  gh("release", "download", tag, "--repo", repository, "--pattern", "latest.json", "--dir", directory);
  return JSON.parse(readFileSync(join(directory, "latest.json"), "utf8"));
}

export function validatePublished(manifest, info, repository, directory, key) {
  if (manifest.channel !== info.channel || manifest.commit !== info.sha || manifest.version !== info.version) throw new Error("Published build identity does not match");
  if (JSON.stringify(Object.keys(manifest.platforms).sort()) !== JSON.stringify([...platforms[info.channel]].sort())) throw new Error("Published build matrix is incomplete");
  for (const entry of Object.values(manifest.platforms)) {
    const prefix = `https://github.com/${repository}/releases/download/${info.tag}/`;
    if (!entry.url.startsWith(prefix)) throw new Error("Published package URL points to another release");
    const name = decodeURIComponent(entry.url.slice(prefix.length));
    if (/[\\/]/.test(name) || !name || name === "." || name === "..") throw new Error("Invalid published asset name");
    verifyArtifact(readFileSync(join(directory, name)), entry.signature, key, info.version);
  }
}

function main() {
  const info = identity(process.env.CHANNEL, process.env.RELEASE_VERSION, process.env.SOURCE_SHA, process.env.RELEASE_TAG);
  const repository = process.env.GITHUB_REPOSITORY;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error("Invalid repository");
  const work = mkdtempSync(join(tmpdir(), "oxbow-publish-"));
  try {
    let manifest = JSON.parse(readFileSync("release-assets/latest.json", "utf8"));
    const key = JSON.parse(readFileSync("app/src-tauri/tauri.conf.json", "utf8")).plugins.updater.pubkey;
    validatePublished(manifest, info, repository, "release-assets", key);
    for (const platform of platforms[info.channel].filter(p => p.startsWith("darwin-"))) {
      const record = JSON.parse(readFileSync(join("release-assets", "metadata", platform + ".json")));
      verifyNotarization(record.apple, false, record.apple?.input);
    }
    const release = optionalApi(repository, `releases/tags/${info.tag}`);
    // A missing ref returns 404 here; commits/<missing tag> returns 422 instead.
    const tag = optionalApi(repository, `git/ref/tags/${info.tag}`);
    if (tag) {
      // Resolve annotated tags through the commit endpoint too, rather than comparing tag objects.
      const tagSha = optionalApi(repository, `commits/${info.tag}`, (response) => response.trim(),
        "--header", "Accept: application/vnd.github.sha");
      if (tagSha !== info.sha) throw new Error("Remote tag no longer points to the built commit");
    }
    if (release && !release.draft) {
      if (info.channel !== "preview" || !release.prerelease) throw new Error("A published release cannot be overwritten");
      // Recover a retry that published the snapshot but failed before updating the index.
      const verified = manifest.platforms["darwin-aarch64"];
      gh("release", "download", info.tag, "--repo", repository, "--dir", work);
      manifest = JSON.parse(readFileSync(join(work, "latest.json"), "utf8"));
      const snapshot = identity(info.channel, manifest.version, info.sha, info.tag);
      validatePublished(manifest, snapshot, repository, work, key);
      // An older ad-hoc snapshot must never advance the index after notarization is enabled.
      const filename = entry => decodeURIComponent(entry.url.split("/").at(-1));
      const remote = filename(manifest.platforms["darwin-aarch64"]);
      const local = filename(verified);
      if (remote !== `Oxbow_${snapshot.version}_darwin-aarch64.app.tar.gz` || !local.endsWith(".app.tar.gz")) {
        throw new Error("Unexpected Preview package URL");
      }
      for (const suffix of [".app.tar.gz", ".zip"]) {
        const packagePath = name => name.replace(/\.app\.tar\.gz$/, suffix);
        if (!readFileSync(join(work, packagePath(remote))).equals(readFileSync(join("release-assets", packagePath(local))))) {
          throw new Error("Published Preview differs from the notarized packages");
        }
      }
      console.log("Reusing the previously published, verified Preview snapshot.");
    } else {
      if (readFileSync("release-notes.txt", "utf8") !== manifest.notes) throw new Error("Release notes do not match latest.json");
      const title = info.channel === "preview" ? `Oxbow ${info.version} — Preview (${info.sha.slice(0, 7)})` : `Oxbow ${info.version}`;
      const flags = ["--repo", repository, "--title", title, "--notes-file", "release-notes.txt"];
      if (info.channel === "preview") flags.push("--prerelease", "--latest=false");
      if (!release) {
        if (info.channel === "release") flags.push("--verify-tag");
        gh("release", "create", info.tag, "--draft", "--target", info.sha, ...flags);
      } else gh("release", "edit", info.tag, ...flags);
      // The updater reads the verified signatures from latest.json.
      const assets = readdirSync("release-assets", { withFileTypes: true })
        .filter((e) => e.isFile() && e.name !== "latest.json" && !e.name.endsWith(".sig"))
        .map((e) => join("release-assets", e.name));
      gh("release", "upload", info.tag, ...assets, "--repo", repository, "--clobber");
      // Upload the manifest last, after every package has arrived.
      gh("release", "upload", info.tag, "release-assets/latest.json", "--repo", repository, "--clobber");
      if (info.channel === "release") {
        console.log("Release draft is ready. Publish it as Latest when reviewed.");
        return;
      }
      gh("release", "edit", info.tag, "--repo", repository, "--draft=false", "--prerelease", "--latest=false");
    }
    const index = optionalApi(repository, "releases/tags/preview");
    if (index && (index.draft || !index.prerelease || index.name !== "Oxbow Preview updates")) throw new Error("The preview tag is occupied by an unrelated release");
    let current = null;
    if (index?.assets.some((e) => e.name === "latest.json")) {
      const directory = mkdtempSync(join(work, "index-"));
      current = downloadIndex(repository, "preview", directory);
    }
    const decision = previewDecision(current, manifest);
    if (decision !== "advance") {
      console.log(`Preview index: ${decision}.`);
      return;
    }
    if (!index) {
      const occupied = optionalApi(repository, "git/ref/tags/preview");
      if (occupied) throw new Error("The preview tag already exists without a channel index release");
      const notes = "Rolling index for macOS Apple Silicon Preview updates. Signed packages are stored in per-commit Preview releases; latest.json identifies their exact commit.";
      const notesFile = join(work, "index-notes.txt");
      writeFileSync(notesFile, notes);
      gh("release", "create", "preview", "--repo", repository, "--target", info.sha, "--prerelease", "--latest=false", "--title", "Oxbow Preview updates", "--notes-file", notesFile);
    }
    const latest = join(work, "preview-index", "latest.json");
    // Keep the name latest.json for the updater's fixed endpoint.
    mkdirSync(join(work, "preview-index"));
    writeFileSync(latest, `${JSON.stringify(manifest, null, 2)}\n`);
    gh("release", "upload", "preview", latest, "--repo", repository, "--clobber");
    console.log(`Preview index now points to ${info.sha}.`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
