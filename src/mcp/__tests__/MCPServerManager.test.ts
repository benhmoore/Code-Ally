import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ToolManager } from '@tools/ToolManager.js';
import { runServerAction } from '@mcp/serverActions.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { MCPServerManager } from '@mcp/MCPServerManager.js';
import type { MCPTool } from '@mcp/MCPTool.js';
import { MCPServerStatus } from '@mcp/types.js';

const version = '2026-07-28';
const endpoint = 'https://mcp.example.test/rpc';
const discoverResult = {
  resultType: 'complete',
  supportedVersions: [version],
  capabilities: { tools: {} },
  ttlMs: 0,
  cacheScope: 'private',
};

describe('MCP protocol', () => {
  let manager: MCPServerManager;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ally-mcp-'));
    manager = new MCPServerManager(new ActivityStream(), { configPath: join(dir, 'mcp-config.json') });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('discovers paginated tools and calls them over Streamable HTTP', async () => {
    const methods: string[] = [];
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      const headers = new Headers(init?.headers);
      expect(init?.method).toBe('POST');
      expect(headers.get('Authorization')).toBe('Bearer test-token');
      expect(headers.get('MCP-Protocol-Version')).toBe(version);
      expect(headers.get('Mcp-Method')).toBe(request.method);
      expect(headers.has('Mcp-Session-Id')).toBe(false);
      expect(request.params._meta['io.modelcontextprotocol/protocolVersion']).toBe(version);
      methods.push(request.method);

      let result;
      switch (request.method) {
        case 'server/discover':
          result = discoverResult;
          break;
        case 'tools/list': {
          const name = request.params.cursor ? 'second' : 'echo';
          result = {
            resultType: 'complete',
            tools: [{
              name,
              ...(name === 'echo' && { annotations: { readOnlyHint: true } }),
              inputSchema: {
                type: 'object',
                properties: { message: { type: 'string', 'x-mcp-header': 'Message' } },
              },
            }],
            ttlMs: 0,
            cacheScope: 'private',
            nextCursor: request.params.cursor ? undefined : 'next',
          };
          break;
        }
        case 'tools/call':
          expect(headers.get('Mcp-Name')).toBe('echo');
          expect(headers.get('Mcp-Param-Message')).toBe('hello');
          expect(request.params.arguments).toEqual({ message: 'hello' });
          result = { resultType: 'complete', content: [], structuredContent: { message: 'hello' } };
          break;
        default:
          throw new Error(`Unexpected MCP request: ${request.method}`);
      }
      return Response.json({ jsonrpc: '2.0', id: request.id, result });
    });
    vi.stubGlobal('fetch', fetch);
    await manager.addServerConfig('remote', { transport: 'http', url: endpoint, headers: { Authorization: 'Bearer test-token' } });

    try {
      const tools = await manager.startServer('remote');
      expect(tools.map(tool => tool.name)).toEqual(['mcp-remote-echo', 'mcp-remote-second']);
      expect(tools.map(tool => (tool as MCPTool).readOnlyHint)).toEqual([true, false]);
      expect(fetch.mock.calls.every(([input]) => String(input) === endpoint)).toBe(true);
      await expect(tools[0]!.execute({ message: 'hello' })).resolves.toMatchObject({
        success: true,
        content: '{"message":"hello"}',
      });
      expect(methods).toEqual(['server/discover', 'tools/list', 'tools/list', 'tools/call']);
    } finally {
      await manager.stopServer('remote');
    }
  });

  it('replaces registered tools on restart and publishes status changes', async () => {
    const tools = new ToolManager([]);
    const registry = {
      get: (key: string) => ({ mcp_server_manager: manager, tool_manager: tools })[key] ?? null,
    } as unknown as ServiceRegistry;
    const changes: string[] = [];
    const unsubscribe = manager.subscribeStatus(() => changes.push(manager.getServerStatus('changing').status));
    await manager.addServerConfig('changing', { transport: 'http', url: endpoint });
    let name = 'before';
    vi.stubGlobal('fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      const { id, method } = JSON.parse(String(init?.body));
      const result = method === 'server/discover' ? discoverResult : {
        resultType: 'complete', tools: [{ name, inputSchema: { type: 'object' } }], ttlMs: 0, cacheScope: 'private',
      };
      return Response.json({ jsonrpc: '2.0', id, result });
    });
    try {
      await runServerAction(registry, 'start', 'changing');
      expect(tools.getTool('mcp-changing-before')).toBeDefined();
      name = 'after';
      await runServerAction(registry, 'restart', 'changing');
      expect(tools.getAllTools().map(tool => tool.name)).toEqual(['mcp-changing-after']);
      await runServerAction(registry, 'stop', 'changing');
      expect(tools.getAllTools()).toEqual([]);
      expect(changes).toEqual(['connecting', 'connected', 'disconnected', 'connecting', 'connected', 'disconnected']);
    } finally {
      unsubscribe();
      await manager.stopServer('changing');
    }
  });

  it('rejects a legacy-only server without sending initialize', async () => {
    const methods: string[] = [];
    vi.stubGlobal('fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      methods.push(request.method);
      return Response.json({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32601, message: 'Method not found' },
      });
    });
    await manager.addServerConfig('legacy', { transport: 'http', url: endpoint });

    await expect(manager.startServer('legacy')).rejects.toThrow(version);
    expect(methods).toEqual(['server/discover']);
    expect(manager.getServerStatus('legacy').status).toBe(MCPServerStatus.ERROR);
    expect(manager.getConnectedServers()).not.toContain('legacy');
  });

  it('connects to a modern stdio server and calls a tool', async () => {
    const script = `
      import { createInterface } from 'node:readline';
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (params?._meta?.['io.modelcontextprotocol/protocolVersion'] !== '${version}') {
          throw new Error('Missing MCP protocol version');
        }
        let result;
        switch (method) {
          case 'server/discover':
            result = ${JSON.stringify(discoverResult)};
            break;
          case 'tools/list':
            result = {
              tools: [{ name: 'greet', inputSchema: { type: 'object' } }],
              ttlMs: 0, cacheScope: 'private'
            };
            break;
          case 'tools/call':
            result = { content: [{ type: 'text', text: 'hello' }] };
            break;
          default:
            throw new Error('Unexpected request: ' + method);
        }
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id, result: { resultType: 'complete', ...result }
        }) + '\\n');
      }
    `;
    await manager.addServerConfig('local', {
      transport: 'stdio', command: process.execPath, args: ['--input-type=module', '-e', script],
    });

    try {
      const tools = await manager.startServer('local');
      expect(tools.map(tool => tool.name)).toEqual(['mcp-local-greet']);
      await expect(manager.callTool('local', 'greet', {})).resolves.toMatchObject({
        content: [{ type: 'text', text: 'hello' }],
      });
    } finally {
      await manager.stopServer('local');
    }
  });
});
