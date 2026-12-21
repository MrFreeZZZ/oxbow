import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertMcpTools } from './tauri-mcp.mjs';

const readConfig = (name) => JSON.parse(readFileSync(new URL(`../app/src-tauri/${name}`, import.meta.url)));

test('the local MCP overlay uses a separate identity and preserves the base CSP', () => {
  const base = readConfig('tauri.conf.json');
  const local = readConfig('tauri.mcp-test.conf.json');
  assert.notEqual(local.identifier, base.identifier);
  assert.equal(base.app.withGlobalTauri, undefined);
  assert.deepEqual(local.app.security.capabilities[1].permissions, ['mcp-bridge:default']);
  const { 'script-src': scripts, ...policy } = local.app.security.csp;
  assert.deepEqual(policy, Object.fromEntries(base.app.security.csp.split(';').map(directive => directive.trim().split(/ (.*)/s, 2))));
  assert.equal(scripts[0], "'self'");
  assert(scripts.length > 1 && scripts.slice(1).every(script => /^'sha256-[A-Za-z0-9+/]{43}='$/u.test(script)));
});

test('the MCP server is locked separately from the app and matches the bridge version', () => {
  const server = '@hypothesi/tauri-mcp-server';
  const key = `node_modules/${server}`;
  const manifest = JSON.parse(readFileSync(new URL('./tauri-mcp/package.json', import.meta.url)));
  const lock = JSON.parse(readFileSync(new URL('./tauri-mcp/package-lock.json', import.meta.url)));
  const appLock = JSON.parse(readFileSync(new URL('../app/package-lock.json', import.meta.url)));
  const cargo = readFileSync(new URL('../app/src-tauri/Cargo.toml', import.meta.url), 'utf8');
  const version = manifest.devDependencies[server];
  assert.equal(version, cargo.match(/^tauri-plugin-mcp-bridge = \{ version = "=([^"]+)"/m)?.[1]);
  assert.equal(lock.packages[key].version, version);
  assert.match(lock.packages[key].integrity, /^sha512-/u);
  assert.equal(appLock.packages[key], undefined);
});

test('the MCP preflight requires the pinned server and its entry file', (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'oxbow-mcp-preflight-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'scripts/tauri-mcp.mjs');
  const dependency = join(root, 'scripts/tauri-mcp');
  const installed = join(dependency, 'node_modules/@hypothesi/tauri-mcp-server');
  const config = join(root, 'app/src-tauri');
  mkdirSync(installed, { recursive: true });
  mkdirSync(config, { recursive: true });
  copyFileSync(new URL('./tauri-mcp.mjs', import.meta.url), script);
  copyFileSync(new URL('../app/src-tauri/tauri.mcp-test.conf.json', import.meta.url), join(config, 'tauri.mcp-test.conf.json'));
  writeFileSync(join(dependency, 'package.json'), JSON.stringify({
    devDependencies: { '@hypothesi/tauri-mcp-server': '1.2.3' },
  }));
  const preflight = () => spawnSync(process.execPath, [script, 'require-server'], { encoding: 'utf8' });
  const unavailable = () => {
    const result = preflight();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /npm ci --prefix scripts\/tauri-mcp/u);
  };
  unavailable(); // Missing installation.
  mkdirSync(join(installed, 'dist'));
  writeFileSync(join(installed, 'dist/index.js'), 'throw new Error("Preflight should not launch the server");');
  const manifest = join(installed, 'package.json');
  writeFileSync(manifest, JSON.stringify({ version: '1.2.2' }));
  unavailable(); // Stale installation despite an existing entry.
  writeFileSync(manifest, JSON.stringify({ version: '1.2.3' }));
  const current = preflight();
  assert.equal(current.status, 0, current.stderr);
  rmSync(join(installed, 'dist/index.js'));
  unavailable(); // Correct package version with a missing entry.
});

test('the MCP contract ignores tool order but detects missing parameter descriptions', () => {
  const tools = JSON.parse(readFileSync(new URL('./tauri-mcp/tools.json', import.meta.url)));
  assert.equal(tools.length, 19);
  assertMcpTools(tools.reverse());
  const session = tools.find(tool => tool.name === 'driver_session');
  assert.ok(session.inputSchema.properties.action.description);
  delete session.inputSchema.properties.action.description;
  assert.throws(() => assertMcpTools(tools), assert.AssertionError);
});
