/**
 * Tests for MCPServerSpec — the single source of truth for authoring configs.
 */

import { describe, it, expect } from 'vitest';
import {
  parseServerObject,
  parseImportPayload,
  parseKeyValuePairs,
  parseServerText,
  validateConfig,
} from '@mcp/MCPServerSpec.js';

describe('parseServerObject', () => {
  it('parses a standard stdio server (command/args/env)', () => {
    const result = parseServerObject({
      command: 'npx',
      args: ['-y', 'chrome-devtools-mcp@latest'],
      env: { TOKEN: 'x' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.transport).toBe('stdio');
    expect(result.config.command).toBe('npx');
    expect(result.config.args).toEqual(['-y', 'chrome-devtools-mcp@latest']);
    expect(result.config.env).toEqual({ TOKEN: 'x' });
  });

  it('infers http transport from a url', () => {
    const result = parseServerObject({ url: 'https://example.com/mcp' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.transport).toBe('http');
    expect(result.config.url).toBe('https://example.com/mcp');
  });

  it('infers Streamable HTTP from a URL regardless of its path', () => {
    const result = parseServerObject({ url: 'https://example.com/sse' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.transport).toBe('http');
  });

  it('normalizes type aliases (streamable-http -> http)', () => {
    const result = parseServerObject({ type: 'streamable-http', url: 'https://x.test/mcp' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.transport).toBe('http');
  });

  it('rejects the legacy SSE transport', () => {
    const result = parseServerObject({ type: 'sse', url: 'https://x.test/stream' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toContain('A server of type "sse" cannot be used. The types are stdio and http');
  });

  it('accepts string booleans from JSON-ish input', () => {
    const result = parseServerObject({ command: 'node', args: ['s.js'], autoStart: 'true', enabled: 'false' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.autoStart).toBe(true);
    expect(result.config.enabled).toBe(false);
  });

  it('rejects a launcher command with no args (the bare-npx bug)', () => {
    const result = parseServerObject({ command: 'npx' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toMatch(/only launches other programs/);
  });

  it('allows a direct binary with no args', () => {
    const result = parseServerObject({ command: '/usr/local/bin/my-mcp-server' });
    expect(result.ok).toBe(true);
  });

  it('rejects an unknown transport', () => {
    const result = parseServerObject({ type: 'carrier-pigeon', command: 'x' });
    expect(result.ok).toBe(false);
  });

  it('rejects malformed field types', () => {
    expect(parseServerObject({ command: 'node', args: 'not-an-array' }).ok).toBe(false);
    expect(parseServerObject({ command: 'node', args: ['s'], env: { K: 1 } }).ok).toBe(false);
  });

  it('rejects an invalid url for http transport', () => {
    const result = parseServerObject({ type: 'http', url: 'not a url' });
    expect(result.ok).toBe(false);
  });

  it('rejects non-object input', () => {
    expect(parseServerObject('nope').ok).toBe(false);
    expect(parseServerObject(null).ok).toBe(false);
    expect(parseServerObject(['a']).ok).toBe(false);
  });
});

describe('parseKeyValuePairs', () => {
  it('parses args (comma list), env, and booleans — the case that used to drop args', () => {
    const result = parseKeyValuePairs([
      'command=npx',
      'args=-y,chrome-devtools-mcp@latest',
      'autoStart=true',
      'requiresConfirmation=false',
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.command).toBe('npx');
    expect(result.config.args).toEqual(['-y', 'chrome-devtools-mcp@latest']);
    expect(result.config.autoStart).toBe(true);
    expect(result.config.requiresConfirmation).toBe(false);
  });

  it('parses env=NAME=VALUE and supports repetition', () => {
    const result = parseKeyValuePairs(['command=node', 'args=s.js', 'env=A=1', 'env=B=2']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.env).toEqual({ A: '1', B: '2' });
  });

  it('appends across repeated args tokens', () => {
    const result = parseKeyValuePairs(['command=node', 'args=a,b', 'args=c']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.args).toEqual(['a', 'b', 'c']);
  });

  it('reports unknown keys instead of silently dropping them', () => {
    const result = parseKeyValuePairs(['command=node', 'args=s.js', 'frobnicate=yes']);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toMatch(/unknown option/i);
    expect(result.errors.join(' ')).toMatch(/frobnicate/);
  });

  it('reports tokens missing an = sign', () => {
    const result = parseKeyValuePairs(['command=node', 'args=s.js', 'bareword']);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toMatch(/key=value/i);
  });
});

describe('parseServerText', () => {
  it.each([
    ['https://host.test/mcp', { transport: 'http', url: 'https://host.test/mcp' }],
    ['npx -y @scope/server', { transport: 'stdio', command: 'npx', args: ['-y', '@scope/server'] }],
    ['A=1 B="x y" ./serve', { transport: 'stdio', command: './serve', args: [], env: { A: '1', B: 'x y' } }],
    ['command=npx args=-y,@scope/server', { transport: 'stdio', command: 'npx', args: ['-y', '@scope/server'] }],
    ['{"command": "serve"}', { transport: 'stdio', command: 'serve' }],
    ['{"mcpServers": {"docs": {"command": "serve"}}}', { transport: 'stdio', command: 'serve' }],
  ])('reads %s', (text, config) => expect(parseServerText(text)).toMatchObject({ ok: true, config }));

  it.each([
    ['{"foo":1}', 'Enter a URL or the command that starts the server'],
    ['{"mcpServers": {"a": {"command": "x"}, "b": {"command": "y"}}}', expect.stringMatching(/^There are 2 servers in it/)],
    ['https://host.test/mcp --header x', '"https://host.test/mcp --header x" is not a URL'],
    ['htps://host.test/mcp', 'The URL must start with http:// or https://, not htps:'],
    ['A=1', 'Enter a URL or the command that starts the server'],
    ['node "a b', 'A " is not closed'],
    ['{broken', expect.stringMatching(/^That is not valid JSON/)],
  ])('says in the words of whoever typed %s what is wrong', (text, error) =>
    expect(parseServerText(text)).toMatchObject({ ok: false, errors: [error] }));
});

describe('parseImportPayload', () => {
  it('imports the standard mcpServers wrapper', () => {
    const result = parseImportPayload({
      mcpServers: {
        chrome: { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] },
        remote: { url: 'https://x.test/mcp' },
      },
    });
    expect(Object.keys(result.servers).sort()).toEqual(['chrome', 'remote']);
    expect(result.servers.chrome!.transport).toBe('stdio');
    expect(result.servers.remote!.transport).toBe('http');
    expect(Object.keys(result.errors)).toHaveLength(0);
  });

  it('imports the native servers wrapper', () => {
    const result = parseImportPayload({
      servers: { x: { command: 'node', args: ['s.js'] } },
    });
    expect(Object.keys(result.servers)).toEqual(['x']);
  });

  it('imports a bare single server using the fallback name', () => {
    const result = parseImportPayload({ command: 'node', args: ['s.js'] }, 'myserver');
    expect(Object.keys(result.servers)).toEqual(['myserver']);
  });

  it('requires a name for a bare server when none is given', () => {
    const result = parseImportPayload({ command: 'node', args: ['s.js'] });
    expect(Object.keys(result.servers)).toHaveLength(0);
    expect(result.errors._).toBeDefined();
  });

  it('collects per-server errors while keeping valid servers', () => {
    const result = parseImportPayload({
      mcpServers: {
        good: { command: 'npx', args: ['-y', 'pkg'] },
        bad: { command: 'npx' },
      },
    });
    expect(Object.keys(result.servers)).toEqual(['good']);
    expect(result.errors.bad).toBeDefined();
  });
});

describe('validateConfig', () => {
  it('passes a sound stdio config', () => {
    expect(validateConfig({ transport: 'stdio', command: 'npx', args: ['-y', 'pkg'] }).errors).toHaveLength(0);
  });

  it('flags stdio without a command', () => {
    expect(validateConfig({ transport: 'stdio' }).errors.length).toBeGreaterThan(0);
  });

  it('flags http without a url', () => {
    expect(validateConfig({ transport: 'http' }).errors.length).toBeGreaterThan(0);
  });

  it('warns when url is set on a stdio config', () => {
    const { warnings } = validateConfig({ transport: 'stdio', command: 'srv', url: 'https://x.test' });
    expect(warnings.length).toBeGreaterThan(0);
  });
});
