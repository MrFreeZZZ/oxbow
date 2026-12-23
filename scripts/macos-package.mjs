// pack runs on macOS. verify and sign consume an isolated directory on Ubuntu.
// The signing job treats both archives as opaque bytes and never runs the bundle.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { environmentInfo, identity, platforms, publicKey, recordPackage, verifyNotarization, verifyArtifact, verifyBuild, zipMacPackage } from "./release.mjs";

const maxArchive = 256 * 1024 * 1024;
const cli = fileURLToPath(new URL("../app/node_modules/@tauri-apps/cli/tauri.js", import.meta.url));

function expected(info, platform, requestId) {
  const resolved = identity(info.channel, info.version, info.sha, info.tag);
  if (!platforms[info.channel].includes(platform) || !platform.startsWith("darwin-")) throw new Error("Invalid Mac platform");
  if (!/^[1-9]\d*-[1-9]\d*-package$/.test(requestId)) throw new Error("Invalid package request ID");
  const prefix = `Oxbow_${info.version}_${platform}`;
  return { tar: `${prefix}.app.tar.gz`, zip: `${prefix}.zip`, receipt: { requestId, ...resolved, platform } };
}

function readRegular(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > limit) throw new Error("Invalid transfer file or size");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function archives(directory, spec, dmg) {
  const { tar, zip } = spec;
  const data = readRegular(join(directory, tar), maxArchive);
  const installer = readRegular(join(directory, zip), maxArchive);
  const hashes = {
    [tar]: createHash("sha256").update(data).digest("hex"),
    [zip]: createHash("sha256").update(installer).digest("hex"),
  };
  const image = dmg ? readRegular(join(directory, dmg), maxArchive) : undefined;
  if (image) hashes[dmg] = createHash("sha256").update(image).digest("hex");
  return { data, installer, image, receipt: { ...spec.receipt, hashes } };
}

function pack(directory, info, platform, requestId) {
  const spec = expected(info, platform, requestId);
  if (process.env.TAURI_SIGNING_PRIVATE_KEY || process.env.TAURI_SIGNING_PRIVATE_KEY_PATH || process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
    throw new Error("Mac packaging must run without updater credentials");
  }
  if (execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== info.sha) throw new Error("Unexpected checkout SHA");
  const bundle = process.env.BUNDLE_DIR;
  verifyBuild(bundle, info, platform);
  mkdirSync(directory);
  const tar = resolve(directory, spec.tar);
  execFileSync("tar", ["-czf", tar, "-C", join(bundle, "macos"), "Oxbow.app"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  zipMacPackage(tar, resolve(directory, spec.zip), info, platform);
  const { receipt } = archives(directory, spec);
  writeFileSync(join(directory, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
}

export function verifyTransfer(directory, info, platform, requestId, notarized) {
  const spec = expected(info, platform, requestId);
  directory = resolve(directory);
  if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) throw new Error("Invalid transfer directory");
  const entries = readdirSync(directory, { withFileTypes: true });
  const names = [spec.tar, spec.zip, "receipt.json"];
  const dmg = notarized && info.channel === "release" ? spec.zip.replace(/\.zip$/, ".dmg") : undefined;
  if (dmg) names.push(dmg);
  if (entries.length !== names.length || entries.some((file) => !file.isFile() || !names.includes(file.name))) {
    throw new Error("Unexpected Mac transfer files");
  }
  const receipt = JSON.parse(readRegular(join(directory, "receipt.json"), 4096));
  const result = archives(directory, spec, dmg);
  if (notarized) {
    verifyNotarization(receipt.apple, notarized.pilot, notarized.input);
    result.receipt.apple = receipt.apple;
  }
  if (!isDeepStrictEqual(receipt, result.receipt)) throw new Error("Mac receipt does not match the request or archive hashes");
  return { apple: receipt.apple, dmg, image: result.image, tar: spec.tar, zip: spec.zip, data: result.data, installer: result.installer };
}

function sign(directory, destination, info, platform, requestId) {
  const { tar, zip, data, installer, dmg, image, apple } = verifyTransfer(directory, info, platform, requestId,
    { input: process.env.TRANSFER_SHA256?.replace(/^sha256:/, ""), pilot: process.env.OXBOW_PILOT === "true" });
  if (!process.env.TAURI_SIGNING_PRIVATE_KEY || !process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD) throw new Error("Missing updater credentials");
  const key = publicKey();
  // Only sign the verified snapshot in a fresh directory, never a path supplied by the producer.
  mkdirSync(destination, { mode: 0o700 });
  const path = resolve(destination, tar);
  writeFileSync(path, data, { flag: "wx" });
  execFileSync(process.execPath, [cli, "signer", "sign", "--app-version", info.version, path], { stdio: "ignore" });
  verifyArtifact(data, readFileSync(`${path}.sig`, "utf8"), key, info.version);
  writeFileSync(join(destination, zip), installer, { flag: "wx" });
  mkdirSync(join(destination, "metadata"));
  if (dmg) writeFileSync(join(destination, dmg), image, { flag: "wx" });
  recordPackage(destination, info, platform, tar, dmg ? [zip, dmg] : [zip], data, apple);
}

if (import.meta.main) {
  try {
    const [command, directory, destination] = process.argv.slice(2);
    const { PLATFORM, REQUEST_ID } = process.env;
    const info = environmentInfo();
    if (command === "pack") pack(directory, info, PLATFORM, REQUEST_ID);
    else if (command === "verify") verifyTransfer(directory, info, PLATFORM, REQUEST_ID);
    else if (command === "sign") sign(directory, destination, info, PLATFORM, REQUEST_ID);
    else throw new Error("Expected pack <output>, verify <input> or sign <input> <output>");
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
