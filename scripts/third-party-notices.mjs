// Build the bundled notices without changing the curated source file.
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { distributionPlan } from "./release.mjs";

const root = resolve(import.meta.dirname, "..");
const manual = join(root, "THIRD-PARTY-NOTICES.txt");
const output = join(root, "target/notices/THIRD-PARTY-NOTICES.txt");
const read = file => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const json = file => JSON.parse(read(file));

export function appDependencies({ packages, resolve, workspace_members }) {
  const members = new Set(workspace_members);
  const app = packages.find(p => members.has(p.id) && p.name === "oxbow-app");
  const nodes = new Map(resolve.nodes.map(node => [node.id, node.deps]));
  const reachable = new Set([app.id]);
  for (const id of reachable) {
    for (const dep of nodes.get(id)) {
      if (dep.dep_kinds.some(k => k.kind === null)) reachable.add(dep.pkg);
    }
  }
  return packages.filter(p => reachable.has(p.id) && !members.has(p.id));
}

function rustPackages() {
  const crates = new Map();
  const targets = new Set();
  for (const channel of ["release", "preview"]) {
    const { hosted, other } = distributionPlan(channel, "hosted");
    for (const { target } of [...hosted, ...other]) targets.add(target);
  }
  for (const target of targets) {
    // Resolve each shipped platform independently, including proc macros.
    // Cargo may unify features, so this is a conservative set of normal dependencies.
    const metadata = execFileSync("cargo", ["metadata", "--locked", "--format-version", "1", "--filter-platform", target], {
      cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    });
    for (const pkg of appDependencies(JSON.parse(metadata))) {
      const { name, version, license, source, manifest_path } = pkg;
      if (source !== "registry+https://github.com/rust-lang/crates.io-index") throw new Error("Review source: " + pkg.id);
      const id = name + "@" + version;
      crates.set(id, { id, license, dir: dirname(manifest_path), url: `https://crates.io/api/v1/crates/${name}/${version}/download` });
    }
  }
  return [...crates.values()];
}

function frontendPackages() {
  const { packages } = json(join(root, "app/package-lock.json"));
  // Svelte is installed as a compiler but the compiled app also uses its runtime.
  const runtime = /(?:^|\/)node_modules\/(svelte|esm-env|devalue)$/;
  return Object.entries(packages).filter(([key, p]) => key && (!p.dev || runtime.test(key))).map(([key, p]) => {
    const dir = join(root, "app", key);
    const { name, version, license } = json(join(dir, "package.json"));
    if (version !== p.version || license !== p.license || !key.endsWith("node_modules/" + name) ||
        !p.resolved?.startsWith("https://registry.npmjs.org/")) {
      throw new Error("Run npm ci in app to refresh " + key);
    }
    return { id: name + "@" + version, license, dir, url: p.resolved };
  });
}

// These crates omit the workspace license from their published archives.
// Recheck the upstream text when the packaging or pinned revision changes.
const upstream = new Map([
  ["7b1abfd750a2cacaea71d6a56ecfb83cb7de560b", "objc2 project"],
  ["b4167b582b2f75f9a1be75495c41b765344fd03c", "objc2 project"],
  ["d7d2fa23ceaa5e6096c923b081040e5d81b3b9df", "objc2 project"],
  ["8d214f5477365ffcbcbb7de058c86ed9a518efb7", "objc2 project"],
  ["8852b424193ca41602281b3d7540d7c8ed51e49a", "objc2 project"],
  ["cc80e4a0a90d499b677fdf7743699b4b3a43a989", "dlopen2 and dlopen2_derive"],
  ["edc2caf886175ccaebe86078c9cfe1ae2a187328", "WebView2 Rust bindings"],
  ["dffa41a8a46d3f5565eefbff2de57d38d399f158", "WebView2 Rust bindings"],
]);

// Identical upstream terms supplied by another package in the locked graph.
const shared = new Map([
  ["defmt@0.3.101", ["defmt@1.2.0", "LICENSE-MIT"]],
  ["libappindicator-sys@0.10.0", ["libappindicator@0.10.0", "LICENSE-MIT"]],
  ["alloc-stdlib@0.3.0", ["alloc-no-stdlib@3.0.0", "LICENSE"]],
  ["selectors@0.41.0", ["cssparser@0.38.0", "LICENSE"]],
  ["@tauri-apps/plugin-dialog@2.9.0", ["tauri-plugin-dialog@2.9.0", "LICENSE_MIT"]],
]);

function documents({ dir, license }) {
  const files = [];
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (!/^(?:licen[cs]e|copying|copyright|notice|unlicense|thirdpartynotices|third_party|\.licenses)(?:$|[-_.])/i.test(file.name)) continue;
    if (/^third_party$/i.test(file.name) && file.isDirectory()) continue;
    if (file.isDirectory()) {
      for (const name of readdirSync(join(dir, file.name))) files.push(file.name + "/" + name);
    } else files.push(file.name);
  }
  // Additional notices attached to vendored source rather than the crate root.
  for (const subdir of ["src", "third_party", "aws-lc/third_party"]) {
    const path = join(dir, subdir);
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const file of readdirSync(path, { recursive: true })) {
      if (/(^|[/\\])(?:LICENSE|LICENCE|NOTICE|COPYING|COPYRIGHT)(?:$|[-.](?:txt|md|[A-Z-]+)$)/.test(file)) {
        files.push(subdir + "/" + file.replaceAll("\\", "/"));
      }
    }
  }
  // For dual-licensed crates choose MIT when supplied separately.
  if (license.includes("MIT") && !license.includes("AND") && files.some(f => /^LICENSE[-_]MIT(\.md|\.txt)?$/i.test(f))) {
    return files.filter(f => !/^LICENSE[-_]APACHE(?:-2\.0|\.md|\.txt)?$/i.test(f)).sort();
  }
  return files.sort();
}

// Fold line wraps and the http/https spelling of the two license URLs only.
const normalized = text => text.trim().replace(/\s+/g, " ")
  .replace(/http:\/\/(?=www\.apache\.org\/licenses\/|mozilla\.org\/MPL\/2\.0\/)/g, "https://");

function sharedTerms(prefix) {
  const mit = prefix.match(/## MIT License\n+([\s\S]+?)\n## /)?.[1];
  const apache = prefix.match(/Apache License\s+Version 2\.0[\s\S]+?END OF TERMS AND CONDITIONS/)?.[0];
  if (!mit || !apache) throw new Error("Missing shared MIT or Apache license");
  const appendix = read(join(root, "crates/oxbow-core/templates/license/apache-2.0.txt")).split("APPENDIX:")[1];
  const terms = new RegExp(normalized(mit).split(" ").map(RegExp.escape).join("\\s+"), "g");
  const conditions = normalized(apache);
  return text => {
    // Keep custom terms, attributions, and any surrounding third-party notices.
    const short = text.replace(terms, "See the MIT License above.");
    return short.replace(/(Apache License\s+Version 2\.0[\s\S]*?END OF TERMS AND CONDITIONS)(?:\s*APPENDIX:([\s\S]*?limitations under the License\.))?/g,
      (full, body, example) => {
        if (normalized(body) !== conditions) return full;
        const ref = "See Apache License 2.0 under Material Theme above.";
        if (!example || normalized(example).replaceAll("{", "[").replaceAll("}", "]") === normalized(appendix)) return ref;
        return ref + "\n\nAPPENDIX:" + example;
      });
  };
}

export function generate(prefix, packages) {
  const compact = sharedTerms(prefix);
  const index = [], texts = new Map();
  const byId = new Map(packages.map(p => [p.id, p]));
  for (const id of [...byId.keys()].sort()) {
    const pkg = byId.get(id);
    if (!pkg.license || !pkg.url) throw new Error("Missing license or source for " + id);
    const names = documents(pkg);
    const files = names.map(file => join(pkg.dir, file));
    const sections = [];
    if (shared.has(id)) {
      const [source, file] = shared.get(id);
      if (!byId.has(source)) throw new Error(`Review ${id}: missing shared license from ${source}`);
      files.push(join(byId.get(source).dir, file));
    } else if (!names.some(f => /^(?:licen[cs]e|copying|unlicense)(?!\.spdx|-third-party)[^/]*$/i.test(f))) {
      const vcs = join(pkg.dir, ".cargo_vcs_info.json");
      const section = existsSync(vcs) && upstream.get(json(vcs).git.sha1);
      if (!section) throw new Error("Review missing license text for " + id);
      sections.push(section);
    }
    if (id.startsWith("webview2-com-sys@")) {
      const loader = readFileSync(join(pkg.dir, "x64/WebView2LoaderStatic.lib"));
      if (hash("sha256", loader) !== "89c6b872783b8f6c3cedbff618adb42082d455c615453ae10cfc753f1e8f25d8") {
        throw new Error("Review the Microsoft license for the new WebView2 loader");
      }
      sections.push("Microsoft WebView2 Loader");
    }
    for (const section of sections) {
      if (!prefix.includes("\n## " + section + "\n")) throw new Error("Missing notice: " + section);
    }
    index.push(`${id}  [${pkg.license}]  ${pkg.url}` + sections.map(s => "  See " + s + ".").join(""));
    for (const file of files) {
      const text = read(file).replace(/[ \t]+$/gm, "").trim();
      if (!text || /[\0\uFFFD]/.test(text)) throw new Error("Invalid notice: " + file);
      const body = compact(text);
      const key = normalized(body);
      if (!texts.has(key)) texts.set(key, { body, ids: new Set() });
      texts.get(key).ids.add(id);
    }
  }
  const groups = [...texts.values()].map(({ body, ids }) => [...ids].join(", ") + "\n\n" + body);
  return prefix.trimEnd() + `

## Dependency sources and notices

Generated by scripts/third-party-notices.mjs. Packages cover all desktop targets.
The index gives declared licenses and archive URLs. Some packages or features
only apply to certain builds. Identical notices appear once for all listed packages.

For MPL-2.0 components, the corresponding source code is available under the
Mozilla Public License 2.0 at the archive links below. The license is reproduced
below and is also available at https://www.mozilla.org/MPL/2.0/.

${index.join("\n")}

## Package license texts

${groups.join("\n\n--------------------\n\n")}
`;
}

export function verifyGlslExclusion(dist) {
  // C++ still references source.glsl. Only the empty registration from omitShikiGlsl is expected.
  let placeholder = false;
  for (const file of readdirSync(dist, { recursive: true })) {
    if (!/\.m?js$/.test(file)) continue;
    const code = read(join(dist, file));
    if (/\b(?:keyword|storage|support|invalid)\.[\w.-]+\.glsl\b/.test(code)) {
      throw new Error("Unexpected Shiki GLSL rules in " + file);
    }
    if (/scopeName["']?\s*:\s*["'`]source\.glsl["'`]\s*,\s*["']?patterns["']?\s*:\s*\[\s*\]/.test(code)) placeholder = true;
  }
  if (!placeholder) throw new Error("Missing empty GLSL scope in the built frontend. Check omitShikiGlsl.");
}

if (import.meta.main && process.argv[2] === "--check-bundle") {
  verifyGlslExclusion(join(root, "app/dist"));
} else if (import.meta.main) {
  const mode = process.argv[2];
  if (!["--write", "--check"].includes(mode)) throw new Error("Use --write, --check or --check-bundle");
  const next = generate(read(manual), [...rustPackages(), ...frontendPackages()]);
  if (!existsSync(output) || read(output) !== next) {
    if (mode === "--check") throw new Error("Missing or stale bundled notices. Run node scripts/third-party-notices.mjs --write");
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, next);
  }
}
