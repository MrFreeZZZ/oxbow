import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const mcpConfig = join(root, 'app/src-tauri/tauri.mcp-test.conf.json');
const config = JSON.parse(readFileSync(mcpConfig));
export const mcpTestIdentifier = config.identifier;
const mcpDirectory = join(root, 'scripts/tauri-mcp');
const mcpPackage = '@hypothesi/tauri-mcp-server';
const host = '127.0.0.1';
const port = 9223;

export function requireMcpServer() {
  const { devDependencies } = JSON.parse(readFileSync(join(mcpDirectory, 'package.json')));
  const version = devDependencies[mcpPackage];
  const installed = join(mcpDirectory, 'node_modules', mcpPackage);
  const entry = join(installed, 'dist/index.js');
  try {
    const manifest = JSON.parse(readFileSync(join(installed, 'package.json')));
    if (manifest.version !== version) throw new Error(`Found MCP server ${manifest.version}, expected ${version}.`);
    if (!statSync(entry).isFile()) throw new Error(`The MCP server entry is not a file: ${entry}`);
  } catch (cause) {
    throw new Error('Install the pinned local MCP server with npm ci --prefix scripts/tauri-mcp.', { cause });
  }
  return entry;
}

async function bridgeListening() {
  const socket = connect({ host, port });
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(1000) });
    return true;
  } catch (error) {
    if (error.code !== 'ECONNREFUSED') throw error;
    return false;
  } finally {
    socket.destroy();
  }
}

export async function assertMcpPortAvailable() {
  if (await bridgeListening()) throw new Error(`Close the test app already listening on port ${port} before checking another.`);
}

async function withMcpServer(mcpServer, run) {
  const server = spawn(process.execPath, [mcpServer], {
    stdio: ['pipe', 'pipe', 'inherit'], timeout: 45_000,
  });
  await once(server, 'spawn');
  const closed = once(server, 'close');
  const stream = createInterface({ input: server.stdout });
  let inputError;
  server.stdin.on('error', error => {
    inputError = error;
    stream.close();
  });
  const lines = stream[Symbol.asyncIterator]();
  let id = 0;
  const send = (payload) => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);

  async function request(method, params) {
    const requestId = ++id;
    send({ id: requestId, method, params });
    for (;;) {
      const { done, value } = await lines.next();
      if (inputError) throw inputError;
      if (done) throw new Error(`Tauri MCP server stopped during ${method}`);
      const response = JSON.parse(value);
      if (response.id !== requestId) continue;
      if (response.error) throw new Error(response.error.message);
      return response.result;
    }
  }

  try {
    await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'oxbow-local-qa', version: '1' } });
    send({ method: 'notifications/initialized' });
    return await run(request);
  } finally {
    stream.close();
    server.stdin.end();
    server.kill();
    const force = setTimeout(() => server.kill('SIGKILL'), 2_000);
    try { await closed; } finally { clearTimeout(force); }
  }
}

export function listMcpTools() {
  return withMcpServer(requireMcpServer(), async request => {
    const tools = [];
    let cursor;
    do {
      const page = await request('tools/list', { cursor });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  });
}

// Keep the known-good schemas independent of the installed server, including parameter descriptions.
export function assertMcpTools(tools) {
  const expected = JSON.parse(readFileSync(join(mcpDirectory, 'tools.json')));
  const byName = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  assert.deepEqual(tools.toSorted(byName), expected.sort(byName));
}

export async function checkTauriMcp({ identifier = mcpTestIdentifier, version, screenshot, expectWelcome = false } = {}) {
  const mcpServer = requireMcpServer();
  const deadline = Date.now() + 15_000;
  while (!(await bridgeListening())) {
    if (Date.now() >= deadline) throw new Error(`Tauri MCP bridge did not start at ${host}:${port}`);
    await delay(250);
  }

  return withMcpServer(mcpServer, async request => {
    async function tool(name, args) {
      const result = await request('tools/call', { name, arguments: args });
      const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
      if (result.isError) throw new Error(`${name}: ${text}`);
      return text;
    }

    await tool('driver_session', { action: 'start', host, port });
    const state = JSON.parse(await tool('ipc_get_backend_state', { appIdentifier: identifier }));
    assert.equal(state.app.identifier, identifier);
    if (version) assert.equal(state.app.version, version);
    const window = { appIdentifier: identifier, windowId: 'main' };
    // Welcome renders its buttons before the asynchronous recent list has loaded.
    const ready = expectWelcome ? { type: 'text', value: 'No repositories yet' } : { type: 'selector', value: 'button' };
    await tool('webview_wait_for', { ...window, ...ready, timeout: 8000 });
    const snapshot = await tool('webview_dom_snapshot', { ...window, type: 'accessibility' });
    assert.match(snapshot, /\bbutton\b/i, 'Oxbow did not render any buttons');
    if (expectWelcome) assert.match(snapshot, /No repositories yet/u, 'Smoke launch did not open a clean Welcome screen');
    if (screenshot) {
      await tool('webview_screenshot', { ...window, format: 'png', filePath: screenshot, allowScreenCapture: false });
      assert.equal(readFileSync(screenshot).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    }
    await tool('driver_session', { action: 'stop', appIdentifier: port });
    console.log(`Tauri MCP: ${state.app.name} ${state.app.version}, DOM verified${screenshot ? `, screenshot: ${screenshot}` : ''}`);
  });
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const [command, screenshot] = process.argv.slice(2);
  if (command === 'require-server') {
    requireMcpServer();
  } else if (command === 'check') {
    await checkTauriMcp({ screenshot: screenshot && resolve(screenshot) });
  } else if (command === 'build') {
    requireMcpServer();
    await assertMcpPortAvailable();
    const mac = process.platform === 'darwin';
    const target = join(root, 'target/tauri-mcp');
    const cli = join(root, 'app/node_modules/@tauri-apps/cli/tauri.js');
    const args = ['build', '--ci', '--debug', '--features', 'tauri-mcp-test', '--config', mcpConfig];
    args.push(...(mac ? ['--bundles', 'app'] : ['--no-bundle']));
    const env = { ...process.env, CARGO_TARGET_DIR: target, ...(mac ? { APPLE_SIGNING_IDENTITY: '-' } : {}) };
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: join(root, 'app'), env, stdio: 'inherit' });
    if (result.status !== 0) throw result.error ?? new Error(`Local test build failed (${result.status})`);
    await assertMcpPortAvailable();
    const binary = join(target, 'debug', mac ? `bundle/macos/${config.productName}.app/Contents/MacOS/oxbow` : `oxbow${process.platform === 'win32' ? '.exe' : ''}`);
    const profile = mkdtempSync(join(tmpdir(), 'oxbow-mcp-smoke-'));
    try {
      const app = spawn(binary, { stdio: 'ignore', env: { ...process.env, OXBOW_MCP_SMOKE_PROFILE: profile } });
      const closed = new Promise((resolve) => app.once('close', resolve));
      try {
        await once(app, 'spawn');
        await checkTauriMcp({ screenshot: join(target, 'smoke.png'), expectWelcome: true });
      } finally {
        app.kill();
        await closed;
      }
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  } else {
    throw new Error('Usage: node scripts/tauri-mcp.mjs build | check [screenshot.png] | require-server');
  }
}
