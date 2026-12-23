/**
 * Tests for MCPTool - schema conversion and naming
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { toModelToolResult } from '../../utils/toolResultContent.js';
import { presentMCPResult } from '../presentation.js';
import { MCPTool } from '@mcp/MCPTool.js';
import { ActivityStream } from '@services/ActivityStream.js';
import type { MCPServerManager } from '@mcp/MCPServerManager.js';
import type { MCPToolDefinition } from '@mcp/types.js';
import { ToolCapability } from '@tools/ToolCapability.js';

describe('MCPTool', () => {
  let activityStream: ActivityStream;
  let mockManager: MCPServerManager;

  beforeEach(() => {
    activityStream = new ActivityStream();
    mockManager = {
      ensureConnected: vi.fn().mockResolvedValue(undefined),
      callTool: vi.fn().mockResolvedValue({
        content: [{ type: 'text', text: 'result' }],
        isError: false,
      }),
    } as unknown as MCPServerManager;
  });

  describe('naming', () => {
    it('generates correct kebab-case tool name', () => {
      const tool = createTool('filesystem', { name: 'readFile', description: 'Read a file', inputSchema: {} });
      expect(tool.name).toBe('mcp-filesystem-read-file');
    });

    it('handles snake_case tool names', () => {
      const tool = createTool('my_server', { name: 'list_files', description: 'List files', inputSchema: {} });
      expect(tool.name).toBe('mcp-my-server-list-files');
    });

    it('sets pluginName with mcp: prefix for standalone servers', () => {
      const tool = createTool('github', { name: 'search', description: 'Search', inputSchema: {} });
      expect(tool.pluginName).toBe('mcp:github');
    });

    it('sets pluginName with plugin: prefix when ownerPluginName is provided', () => {
      const tool = new MCPTool('rt', { name: 'search', description: 'Search', inputSchema: {} }, [ToolCapability.Network], mockManager, activityStream, 'rt-mcp');
      expect(tool.pluginName).toBe('plugin:rt-mcp');
    });

    it('generates human-readable displayName', () => {
      const tool = createTool('filesystem', { name: 'read-file', description: 'Read a file', inputSchema: {} });
      expect(tool.displayName).toBe('Filesystem / Read File');
    });
  });

  describe('getFunctionDefinition', () => {
    it('returns valid function definition with empty schema', () => {
      const tool = createTool('test', { name: 'simple', description: 'A simple tool', inputSchema: {} });
      const def = tool.getFunctionDefinition();

      expect(def.type).toBe('function');
      expect(def.function.name).toBe('mcp-test-simple');
      expect(def.function.description).toBe('A simple tool');
      expect(def.function.parameters.type).toBe('object');
      expect(def.function.parameters.properties).toEqual({});
    });

    it('converts string properties', () => {
      const tool = createTool('test', {
        name: 'tool',
        description: 'Test',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path' },
          },
          required: ['path'],
        },
      });

      const def = tool.getFunctionDefinition();
      expect(def.function.parameters.properties['path']).toEqual({
        type: 'string',
        description: 'File path',
      });
      expect(def.function.parameters.required).toEqual(['path']);
    });

    it('converts nested object properties', () => {
      const tool = createTool('test', {
        name: 'tool',
        description: 'Test',
        inputSchema: {
          type: 'object',
          properties: {
            options: {
              type: 'object',
              description: 'Options',
              properties: {
                recursive: { type: 'boolean', description: 'Recurse' },
              },
              required: ['recursive'],
            },
          },
        },
      });

      const def = tool.getFunctionDefinition();
      const options = def.function.parameters.properties['options'];
      expect(options!.type).toBe('object');
      expect(options!.properties!['recursive']).toEqual({
        type: 'boolean',
        description: 'Recurse',
      });
      expect(options!.required).toEqual(['recursive']);
    });

    it('converts array properties with items', () => {
      const tool = createTool('test', {
        name: 'tool',
        description: 'Test',
        inputSchema: {
          type: 'object',
          properties: {
            paths: {
              type: 'array',
              description: 'File paths',
              items: { type: 'string' },
            },
          },
        },
      });

      const def = tool.getFunctionDefinition();
      const paths = def.function.parameters.properties['paths'];
      expect(paths!.type).toBe('array');
      expect(paths!.items).toEqual({ type: 'string' });
    });

    it('converts enum properties', () => {
      const tool = createTool('test', {
        name: 'tool',
        description: 'Test',
        inputSchema: {
          type: 'object',
          properties: {
            mode: {
              type: 'string',
              enum: ['read', 'write', 'append'],
              description: 'File mode',
            },
          },
        },
      });

      const def = tool.getFunctionDefinition();
      const mode = def.function.parameters.properties['mode'];
      expect(mode!.enum).toEqual(['read', 'write', 'append']);
    });

    it('leaves unknown types unconstrained', () => {
      const tool = createTool('test', {
        name: 'tool',
        description: 'Test',
        inputSchema: {
          type: 'object',
          properties: {
            value: { type: 'unknown_type' },
          },
        },
      });

      const def = tool.getFunctionDefinition();
      expect(def.function.parameters.properties['value']).toEqual({});
    });
  });

  describe('executeImpl', () => {
    it('keeps server data intact for the model and carries presentation separately', async () => {
      const structuredContent = { items: [{ id: 'private-detail' }], total: 9 };
      const content = JSON.stringify(structuredContent);
      vi.mocked(mockManager.callTool).mockResolvedValueOnce({
        content: [{ type: 'text', text: content }], structuredContent, isError: false,
      });
      const tool = createTool('example', { name: 'search', description: 'Search', inputSchema: {}, readOnlyHint: true });
      const result = await tool.execute({});
      expect(result._mcp).toEqual({ label: 'Example / Search', summary: '1 of 9 results' });
      expect(result.display_content).toBe('1 of 9 results');
      const model = toModelToolResult(result);
      expect(model.content).toBe(content);
      expect(model).not.toHaveProperty('_mcp');
      expect(model).not.toHaveProperty('display_content');
    });

    it('summarizes text JSON conservatively and preserves warnings', () => {
      const present = (content: string) => presentMCPResult('Example', content);
      expect(present('{"items":[]}')).toEqual({ label: 'Example', summary: '0 results' });
      expect(present('{"items":[],"warnings":[{"message":"Only some results"}]}')).toMatchObject({
        warning: 'Warning · Only some results',
      });
      expect(present('{"outcome":"done","refusals":[],"changed":{"added":[{}],"modified":[{},{}]}}'))
        .toEqual({ label: 'Example', summary: 'done · 1 added · 2 modified' });
      expect(present('{"header":{}}').summary).toBe('');
      expect(present('{"broken":').summary).toBe('');
      expect(present('\x1b[31mPlain\ntext\x1b[0m').summary).toBe('Plain text');
    });

    it('calls server manager with correct tool name and args', async () => {
      const tool = createTool('fs', { name: 'readFile', description: 'Read', inputSchema: {} });

      const result = await tool.execute({ path: '/test.txt', description: 'Reading a file' });

      expect(mockManager.ensureConnected).toHaveBeenCalledWith('fs');
      expect(mockManager.callTool).toHaveBeenCalledWith('fs', 'readFile', { path: '/test.txt' });
      expect(result.success).toBe(true);
    });

    it('strips description meta-parameter', async () => {
      const tool = createTool('fs', { name: 'read', description: 'Read', inputSchema: {} });

      await tool.execute({ path: '/test', description: 'Some description' });

      expect(mockManager.callTool).toHaveBeenCalledWith('fs', 'read', { path: '/test' });
    });

    it('sends a description the server declares', async () => {
      const tool = createTool('issues', {
        name: 'create', description: 'Create', inputSchema: { type: 'object', properties: { description: { type: 'string' } } },
      });

      await tool.execute({ description: 'Steps to reproduce' });

      expect(mockManager.callTool).toHaveBeenCalledWith('issues', 'create', { description: 'Steps to reproduce' });
    });

    it('handles error results from MCP server', async () => {
      (mockManager.callTool as any).mockResolvedValueOnce({
        content: [{ type: 'text', text: 'File not found' }],
        isError: true,
      });

      const tool = createTool('fs', { name: 'read', description: 'Read', inputSchema: {} });
      const result = await tool.execute({ path: '/nonexistent' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('File not found');
    });

    it('preserves typed MCP images outside textual content', async () => {
      (mockManager.callTool as any).mockResolvedValueOnce({
        content: [
          { type: 'text', text: 'Screenshot attached' },
          { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' },
        ],
        isError: false,
      });

      const tool = createTool('browser', { name: 'screenshot', description: 'Capture', inputSchema: {} });
      const result = await tool.execute({});

      expect(result._mcp).toMatchObject({ summary: '1 image' });
      expect(result.content).toBe('Screenshot attached');
      expect(result.images).toEqual(['data:image/png;base64,aW1hZ2U=']);
      expect(result.content).not.toContain('aW1hZ2U=');
    });

    it('handles connection errors', async () => {
      (mockManager.ensureConnected as any).mockRejectedValueOnce(new Error('Connection refused'));

      const tool = createTool('fs', { name: 'read', description: 'Read', inputSchema: {} });
      const result = await tool.execute({ path: '/test' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Connection refused');
    });
  });

  function createTool(serverName: string, def: MCPToolDefinition): MCPTool {
    return new MCPTool(serverName, def, [ToolCapability.Network], mockManager, activityStream);
  }
});
