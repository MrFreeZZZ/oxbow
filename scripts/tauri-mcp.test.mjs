import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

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
