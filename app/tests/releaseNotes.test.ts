import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { marked } from "marked";
import { compile } from "svelte/compiler";
import * as runtime from "svelte/internal/server";
import { render } from "svelte/server";

const source = readFileSync(new URL("../src/lib/ReleaseNotes.svelte", import.meta.url), "utf8");
const module = compile(source, { generate: "server" }).js.code
  .replace(/^import .*;\n/gm, "").replace("export default function", "return function");
const Component = Function("$", "marked", module)(runtime, marked);
function notes(body: string) {
  return render(Component, { props: { body, version: "2026.11.3", open: () => {} } }).body.replace(/<!--.*?-->/g, "");
}

const base = "https://github.com/MrFreeZZZ/oxbow";
const zip = base + "/releases/download/v2026.11.3/Oxbow_2026.11.3_darwin-aarch64.zip";

test("release notes render the Download table with compact package labels", () => {
  const html = notes(`## Oxbow 2026.11.3

### Download

| Platform | Package |
| --- | --- |
| macOS (Apple Silicon) | [ZIP](${zip}) |
| Windows x64 | [Setup (EXE)](${zip.replace("darwin-aarch64.zip", "windows-x86_64-setup.exe")}) |`);
  assert.match(html, /<h2[^>]*>Oxbow 2026.11.3<\/h2>/);
  assert.match(html, /<h3[^>]*>Download<\/h3>/);
  assert.match(html, /<th\b[^>]*>Platform<\/th>/);
  assert.equal(html.match(/<td\b/g)?.length, 4);
  assert.equal(html.match(/<button\b/g)?.length, 2);
  assert.match(html, /data-tooltip="Oxbow_2026\.11\.3_darwin-aarch64\.zip"/);
  assert.match(html, /aria-label="ZIP for macOS \(Apple Silicon\)"/);
  assert.match(html, />Setup \(EXE\)<\/button>/);
  assert.doesNotMatch(html.replace(/<[^>]*>/g, ""), /https:|\[ZIP\]|\| ---/);
});

test("release notes preserve inline formatting, nested lists, line breaks and literal code", () => {
  const html = notes("**Open** *History*  \nnext\n\n- Run `git status`\n  1. Check changes\n\n```sh\n<example>\n```");
  for (const tag of ["strong", "em", "br", "ul", "ol", "li", "pre", "code"]) assert.match(html, new RegExp("<" + tag + "\\b"));
  assert.match(html, />git status<\/code>/);
  assert.match(html, /&lt;example/);
});

test("release notes never inject HTML or load images, and only open Oxbow links", () => {
  const html = notes('<img src="https://example.com/x" onerror="alert(1)">\n\n![image](https://example.com/x)\n\n<script>alert(1)</script>');
  assert.doesNotMatch(html, /<(img|script|iframe)\b/i);
  assert.match(html, /image/);
  assert.match(notes(`[PR](${base}/pull/241)`), /<button\b/);
  for (const url of ["javascript:alert(1)", "file:///tmp/test", "https://github.com/fork/oxbow", base + ".evil",
    base + "/../other", base + "/%2e%2e/other", zip.replace("v2026", "v2025"),
    zip.replace("Oxbow_2026", "Oxbow_2025"), zip + "?redirect=1"]) {
    const link = notes(`[Package](${url})`);
    assert.doesNotMatch(link, /<(button|a)\b/, url);
    assert.match(link, /Package/);
  }
});
