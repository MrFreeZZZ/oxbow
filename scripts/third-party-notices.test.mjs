import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appDependencies, generate, verifyGlslExclusion } from "./third-party-notices.mjs";
import { verifyDebContents } from "./release.mjs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8").replaceAll("\r\n", "\n");

const prefix = read("THIRD-PARTY-NOTICES.txt");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "oxbow-notices-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { id: "example@1", dir, license: "MIT", url: "https://example.org/source" };
}

test("follow normal dependencies through the workspace and skip dev and build tools", () => {
  const dep = (pkg, ...kinds) => ({ pkg, dep_kinds: kinds.map(kind => ({ kind })) });
  const nodes = [
    { id: "app", deps: [dep("core", null), dep("test", "dev"), dep("tool", "build")] },
    { id: "core", deps: [dep("shared", "dev", null)] },
    { id: "shared", deps: [dep("transitive", null)] },
    { id: "transitive", deps: [] },
  ];
  const packages = nodes.map(({ id }) => ({ id, name: "oxbow-" + id }));
  const result = appDependencies({ packages, workspace_members: ["app", "core"], resolve: { nodes } });
  assert.deepEqual(result.map(p => p.id), ["shared", "transitive"]);
});

test("regeneration preserves curated notices and groups only identical texts deterministically", t => {
  const pkg = fixture(t);
  const other = fixture(t);
  other.id = "example@2";
  writeFileSync(join(pkg.dir, "LICENSE"), "Same license\r\n");
  writeFileSync(join(other.dir, "LICENSE"), "Same license\n");
  writeFileSync(join(other.dir, "NOTICE"), "Additional credit");
  mkdirSync(join(pkg.dir, "src", "vendor"), { recursive: true });
  writeFileSync(join(pkg.dir, "src", "vendor", "LICENSE-UNICODE"), "Vendored data");
  const result = generate(prefix, [other, pkg]);
  assert.ok(result.startsWith(prefix));
  assert.match(result, /example@1, example@2\n\nSame license/);
  assert.match(result, /example@2\n\nAdditional credit/);
  assert.match(result, /example@1\n\nVendored data/);
  assert.equal(generate(prefix, [pkg, other]), result);
  writeFileSync(join(other.dir, "NOTICE"), "Revised credit");
  assert.notEqual(generate(prefix, [pkg, other]), result);
});

test("shared terms keep attribution and extra clauses, including modified license variants", t => {
  const pkg = fixture(t);
  const mit = prefix.split("## MIT License\n")[1].split("\n## ")[0].trim();
  const wrapped = mit.replace(/\s+/g, "\n");
  writeFileSync(join(pkg.dir, "LICENSE"), "Copyright Alice\n" + wrapped + "\nAdditional terms.");
  const custom = mit.replace("without restriction", "with special restrictions");
  writeFileSync(join(pkg.dir, "NOTICE"), "Copyright Bob\n" + custom);
  const result = generate(prefix, [pkg]).slice(prefix.length);
  assert.match(result, /Copyright Alice\nSee the MIT License above\.\nAdditional terms\./);
  assert.ok(result.includes("Copyright Bob\n" + custom));
  const apache = read("crates/oxbow-core/templates/license/apache-2.0.txt");
  writeFileSync(join(pkg.dir, "LICENSE"), apache.replace("Copyright [yyyy] [name of copyright owner]", "Copyright Alice"));
  const changed = generate(prefix, [pkg]).slice(prefix.length);
  assert.match(changed, /See Apache License 2.0 under Material Theme above\./);
  assert.match(changed, /Copyright Alice/);
  assert.doesNotMatch(changed, /END OF TERMS AND CONDITIONS/);
});

test("incomplete hand-written or packaged license texts fail closed", t => {
  const pkg = fixture(t);
  assert.throws(() => generate("", [pkg]), /Missing shared MIT or Apache/);
  writeFileSync(join(pkg.dir, "LICENSE.spdx"), "MIT");
  writeFileSync(join(pkg.dir, "NOTICE"), "Author");
  assert.throws(() => generate(prefix, [pkg]), /missing license text/);
  writeFileSync(join(pkg.dir, "LICENSE"), " ");
  assert.throws(() => generate(prefix, [pkg]), /Invalid notice/);
  assert.throws(() => generate(prefix, [{ ...pkg, license: null }]), /Missing license or source/);
});

test("the pinned Shiki grammars include their upstream notices", () => {
  const langs = JSON.parse(read("app/package-lock.json")).packages["node_modules/@shikijs/langs"];
  assert.ok(prefix.includes("Grammar notices for @shikijs/langs " + langs.version + ":"), "Review tm-grammars NOTICE");
  for (const name of ["Jason Nutter", "Brian Malehorn", "Aaron Sky", "Sebastian Wiesner", "GraphQL Contributors",
    "Karuna Murti", "The Nushell Project Developers", "toml.tmbundle", "yaml.tmbundle"]) {
    assert.ok(prefix.includes(name), name);
  }
});

test("the built worker must register an empty GLSL scope and ship no GLSL rules", t => {
  const { dir } = fixture(t);
  const assets = join(dir, "assets");
  mkdirSync(assets);
  assert.throws(() => verifyGlslExclusion(dir), /empty GLSL scope/);
  const cpp = join(assets, "cpp-hash.js");
  writeFileSync(cpp, 'export default [{include:"source.glsl",name:"meta.string.quoted.double.raw.glsl.cpp"}]');
  assert.throws(() => verifyGlslExclusion(dir), /empty GLSL scope/);
  writeFileSync(cpp, 'export default [{name:`glsl`,scopeName:`source.glsl`,patterns:[]}]');
  verifyGlslExclusion(dir);
  // A second chunk can import the original even when the C++ placeholder is present.
  writeFileSync(join(assets, "other.mjs"), read("app/node_modules/@shikijs/langs/dist/glsl.mjs"));
  assert.throws(() => verifyGlslExclusion(dir), /GLSL rules.*other\.mjs/);
});

test("DEB verification rejects missing or stale notices and unreviewed binaries", t => {
  const { dir } = fixture(t);
  const lib = join(dir, "usr/lib/Oxbow");
  const plugin = join(lib, "gstreamer-1.0/libgsttauriasset.so");
  const copyright = join(dir, "usr/share/doc/oxbow/copyright");
  const resource = join(lib, "THIRD-PARTY-NOTICES.txt");
  const { bundle } = JSON.parse(read("app/src-tauri/tauri.conf.json"));
  const source = bundle.linux.deb.files["/usr/share/doc/oxbow/copyright"];
  const credits = readFileSync(new URL("../app/src-tauri/" + source, import.meta.url), "utf8");
  const notices = read("target/notices/THIRD-PARTY-NOTICES.txt");
  assert.ok(credits.includes("gst-plugin-tauri 0.0.2"));
  assert.ok(credits.includes("gstreamer-base@0.25.4"));
  assert.ok(notices.includes("Copyright © 1991-2023 Unicode, Inc."));
  mkdirSync(join(lib, "gstreamer-1.0"), { recursive: true });
  mkdirSync(join(dir, "usr/share/doc/oxbow"), { recursive: true });
  assert.throws(() => verifyDebContents(dir), /shared libraries/);
  writeFileSync(plugin, "unreviewed");
  writeFileSync(resource, notices);
  assert.throws(() => verifyDebContents(dir), /ENOENT.*copyright/);
  writeFileSync(copyright, "stale");
  assert.throws(() => verifyDebContents(dir), /Stale DEB file/);
  writeFileSync(copyright, credits);
  assert.throws(() => verifyDebContents(dir), /GStreamer plugin/);
  writeFileSync(resource, "stale");
  assert.throws(() => verifyDebContents(dir), /Stale DEB file/);
  writeFileSync(join(lib, "new.so.1"), "new");
  assert.throws(() => verifyDebContents(dir), /shared libraries/);
});

test("the distributed resource includes the reviewed upstream exceptions and runtime notices", () => {
  const { bundle } = JSON.parse(read("app/src-tauri/tauri.conf.json"));
  assert.equal(bundle.resources["../../target/notices/THIRD-PARTY-NOTICES.txt"], "THIRD-PARTY-NOTICES.txt");
  const text = read("target/notices/THIRD-PARTY-NOTICES.txt");
  assert.doesNotMatch(text, /GLSL grammar source|GLSL\.tmbundle/i);
  assert.doesNotMatch(prefix, /## Dependency sources and notices/);
  assert.ok(text.startsWith(prefix));
  const wrapped = text.replace(/\s+/g, " ");
  const standardMit = prefix.split("## MIT License\n")[1].split("\n## ")[0].trim().replace(/\s+/g, " ");
  assert.equal(wrapped.split(standardMit).length, 2);
  assert.equal(wrapped.split("END OF TERMS AND CONDITIONS").length, 2);
  assert.equal(wrapped.split("Mozilla Public License Version 2.0").length, 2);
  const [manual, generated] = text.split("## Dependency sources and notices\n");
  // These upstream texts aren't shipped in the crates. Review changes against the linked originals.
  const exceptions = manual.slice(manual.indexOf("## objc2 project")).trim();
  assert.equal(hash("sha256", exceptions), "4b5b877114a0ae328d771a8cdfa9d7a85dec7ae9b1bbeab86bce9c248a4968a7");
  for (const notice of ["Svelte Contributors", "Tokio Contributors", "Yevhenii Reizner", "UNICODE LICENSE V3",
    "Mozilla Public License Version 2.0", "Community Data License Agreement", "AWS Libcrypto", "LICENSE-BoringSSL"]) {
    assert.ok(generated.includes(notice), notice);
  }
  for (const name of ["uluru", "cssparser", "dtoa-short", "option-ext", "selectors"]) {
    assert.ok(generated.includes(`[MPL-2.0]  https://crates.io/api/v1/crates/${name}/`), name);
  }
  assert.doesNotMatch(generated, /^tauri-plugin-mcp-bridge@/m);
});
