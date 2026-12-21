import test from 'node:test';
import { assertMcpTools, listMcpTools } from './tauri-mcp.mjs';

test('the installed Tauri MCP server preserves all tool and parameter descriptions', async () => {
  assertMcpTools(await listMcpTools());
});
