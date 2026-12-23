import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as paths from '@config/paths.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { FormManager } from '@services/FormManager.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ToolManager } from '@tools/ToolManager.js';
import { McpSetupTool } from '@tools/McpSetupTool.js';
import { classifyAutoAction } from '../../security/AutoActionPolicy.js';
import { ActivityEventType, type FormRequest } from '@shared/index.js';
import { MCPCredentialStore } from '../MCPCredentialStore.js';
import { MCPServerManager } from '../MCPServerManager.js';
import { runServerAction } from '../serverActions.js';

const version = '2026-07-28';

async function body(request: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of request) text += chunk;
  return text;
}

/** One origin serving an MCP endpoint and, optionally, its authorization server. */
class FakeServer {
  auth: 'none' | 'oauth' | { header: string; value: string } = 'none';
  registration = true;
  scopes = 'read';
  toolScope?: string;
  accessTokens = new Map<string, string>();
  refreshToken?: string;
  registrations: any[] = [];
  authorizations: URL[] = [];
  tokenRequests: URLSearchParams[] = [];
  origin = '';
  private codes = new Map<string, string>();
  private count = 0;
  private server!: Server;

  async start(): Promise<void> {
    this.server = createServer(async (request, response) => {
      const url = new URL(request.url!, this.origin);
      const json = (status: number, value: unknown, headers = {}) =>
        response.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(value));
      if (url.pathname === '/mcp') return this.mcp(request, json);
      if (this.auth !== 'oauth') return json(404, {});
      switch (url.pathname) {
        case '/.well-known/oauth-protected-resource':
          return json(200, { resource: `${this.origin}/mcp`, authorization_servers: [this.origin], scopes_supported: ['read'] });
        case '/.well-known/oauth-authorization-server':
          return json(200, {
            issuer: this.origin,
            authorization_endpoint: `${this.origin}/authorize`,
            token_endpoint: `${this.origin}/token`,
            ...(this.registration && { registration_endpoint: `${this.origin}/register` }),
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
          });
        case '/register': {
          const client = { ...JSON.parse(await body(request)), client_id: `client-${++this.count}` };
          this.registrations.push(client);
          return json(201, client);
        }
        case '/authorize': {
          this.authorizations.push(url);
          const code = `code-${++this.count}`;
          this.codes.set(code, url.searchParams.get('scope') ?? '');
          const target = new URL(url.searchParams.get('redirect_uri')!);
          target.searchParams.set('code', code);
          target.searchParams.set('state', url.searchParams.get('state')!);
          return response.writeHead(302, { Location: target.href }).end();
        }
        case '/token': {
          const form = new URLSearchParams(await body(request));
          this.tokenRequests.push(form);
          let scope: string | undefined;
          if (form.get('grant_type') === 'refresh_token') {
            if (form.get('refresh_token') !== this.refreshToken) return json(400, { error: 'invalid_grant' });
            scope = this.scopes;
          } else {
            scope = this.codes.get(form.get('code')!);
            if (scope === undefined || !form.get('code_verifier')) return json(400, { error: 'invalid_grant' });
          }
          this.scopes = scope;
          const access = `access-${++this.count}`;
          this.accessTokens.set(access, scope);
          this.refreshToken = `refresh-${this.count}`; // single use
          return json(200, { access_token: access, refresh_token: this.refreshToken, token_type: 'Bearer', scope });
        }
        default:
          return json(404, {});
      }
    });
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  private async mcp(request: IncomingMessage, json: (status: number, value: unknown, headers?: object) => void) {
    const message = JSON.parse((await body(request)) || '{}');
    const granted = this.accessTokens.get((request.headers.authorization ?? '').replace('Bearer ', ''));
    if (this.auth === 'oauth') {
      if (granted === undefined) {
        return json(401, {}, {
          'WWW-Authenticate': `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource"`,
        });
      }
      if (message.method === 'tools/call' && this.toolScope && !granted.split(' ').includes(this.toolScope)) {
        return json(403, {}, { 'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${this.toolScope}"` });
      }
    } else if (this.auth !== 'none' && request.headers[this.auth.header.toLowerCase()] !== this.auth.value) {
      return json(401, {});
    }
    const common = { resultType: 'complete', ttlMs: 0, cacheScope: 'private' };
    const result = message.method === 'server/discover'
      ? { ...common, supportedVersions: [version], capabilities: { tools: {} } }
      : message.method === 'tools/list'
        ? { ...common, tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }
        : { resultType: 'complete', content: [{ type: 'text', text: 'hello' }] };
    json(200, { jsonrpc: '2.0', id: message.id, result });
  }
}

describe('MCP setup', () => {
  const server = new FakeServer();
  let dir: string;
  let stream: ActivityStream;
  let store: MCPCredentialStore;
  let manager: MCPServerManager;
  let tools: ToolManager;
  let setup: McpSetupTool;
  let openUrl: ReturnType<typeof vi.fn<(url: string) => Promise<void>>>;
  let interactive: boolean;
  const configFile = () => join(dir, 'mcp-config.json');
  const saved = async () => JSON.parse(await readFile(configFile(), 'utf8')).servers;
  const registry = {
    get: (key: string) =>
      ({
        mcp_server_manager: manager,
        tool_manager: tools,
        run_policy_manager: { isPermissionPromptAvailable: () => interactive },
      })[key] ?? null,
  } as unknown as ServiceRegistry;
  const run = (args: object, signal?: AbortSignal) =>
    setup.execute(args, 'call', signal, false, false, { registryScope: registry } as any);
  const restart = () => {
    manager = new MCPServerManager(stream, { credentials: store, openUrl });
    return manager.loadConfig();
  };

  beforeEach(async () => {
    Object.assign(server, new FakeServer());
    await server.start();
    dir = await mkdtemp(join(tmpdir(), 'ally-mcp-setup-'));
    vi.spyOn(paths, 'getMCPConfigFile').mockImplementation(configFile);
    stream = new ActivityStream();
    store = new MCPCredentialStore(join(dir, 'key'));
    openUrl = vi.fn(async (url: string) => void (await fetch(url)));
    interactive = true;
    manager = new MCPServerManager(stream, { credentials: store, openUrl });
    tools = new ToolManager([]);
    setup = new McpSetupTool(stream);
    setup.setFormManager(new FormManager(stream));
  });

  afterEach(async () => {
    await manager.cleanup();
    server.stop();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  const answerForm = (values: Record<string, string>) => {
    const requests: FormRequest[] = [];
    stream.subscribe(ActivityEventType.TOOL_FORM_REQUEST, event => {
      const request = event.data as unknown as FormRequest;
      requests.push(request);
      stream.emit({
        id: 'answer',
        type: ActivityEventType.TOOL_FORM_RESPONSE,
        timestamp: Date.now(),
        data: { requestId: request.requestId, data: values },
      });
    });
    return requests;
  };

  it('connects an open server, registers its tools and saves conservative defaults', async () => {
    const result = await run({ url: `${server.origin}/mcp`, name: 'demo' });
    expect(result).toMatchObject({ success: true });
    expect(tools.getTool('mcp-demo-echo')?.requiresConfirmation()).toBe(true);
    expect(openUrl).not.toHaveBeenCalled();
    expect(await saved()).toEqual({
      demo: { transport: 'http', url: `${server.origin}/mcp`, enabled: true, requiresConfirmation: true, autoStart: false },
    });
    expect(await run({ url: `${server.origin}/mcp`, name: 'demo' })).toMatchObject({ success: false });
  });

  it('leaves nothing behind when the URL is not an MCP endpoint', async () => {
    const result = await run({ url: `${server.origin}/docs`, name: 'demo' });
    expect(result).toMatchObject({ success: false });
    expect(result.suggestion).toContain('web-fetch');
    expect(manager.getConfiguredServers()).toEqual([]);
    await expect(readFile(configFile())).rejects.toThrow();
    expect(tools.getAllTools()).toEqual([]);
  });

  it('collects an API key privately and stores it encrypted', async () => {
    server.auth = { header: 'Authorization', value: 'Bearer top-secret' };
    const requests = answerForm({ 'header:Authorization': 'top-secret' });
    const result = await run({ url: `${server.origin}/mcp`, name: 'demo', secret_headers: ['Authorization'] });
    expect(result).toMatchObject({ success: true });
    expect(requests[0]!.schema.fields).toMatchObject([{ secret: true }]);
    expect(JSON.stringify(result)).not.toContain('top-secret');
    const credentials = join(dir, 'mcp-credentials.json');
    expect(await readFile(configFile(), 'utf8') + await readFile(credentials, 'utf8')).not.toContain('top-secret');
    expect((await stat(credentials)).mode & 0o777).toBe(0o600);

    await manager.cleanup();
    await restart();
    await expect(manager.startServer('demo')).resolves.toHaveLength(1);
    const { url } = manager.getServerConfig('demo')!;
    expect(await store.get('demo', { transport: 'http', url: 'https://other.test/mcp' })).toEqual({});
    await manager.removeServerConfig('demo');
    expect(await store.get('demo', { transport: 'http', url })).toEqual({});
  });

  it('passes private environment values to a local server', async () => {
    answerForm({ 'env:DEMO_KEY': 'env-secret' });
    const script = `
      import { createInterface } from 'node:readline';
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        const result = method === 'server/discover'
          ? { supportedVersions: ['${version}'], capabilities: { tools: {} }, ttlMs: 0, cacheScope: 'private' }
          : { tools: [{ name: process.env.DEMO_KEY === 'env-secret' ? 'ok' : 'missing', inputSchema: { type: 'object' } }], ttlMs: 0, cacheScope: 'private' };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...result } }) + '\\n');
      }`;
    const result = await run({
      command: process.execPath, args: ['--input-type=module', '-e', script], name: 'local', secret_env: ['DEMO_KEY'],
    });
    expect(result, result.error).toMatchObject({ success: true });
    expect(tools.getTool('mcp-local-ok')).toBeDefined();
    expect(await readFile(configFile(), 'utf8')).not.toMatch(/"env"/);
  });

  it('reports a rejected API key and forgets it', async () => {
    server.auth = { header: 'Authorization', value: 'Bearer right' };
    answerForm({ 'header:Authorization': 'wrong' });
    const args = { url: `${server.origin}/mcp`, name: 'demo', secret_headers: ['Authorization'] };
    expect((await run(args)).error).toContain('rejected the configured credentials');
    expect(await store.get('demo', { transport: 'http', url: args.url })).toEqual({});
  });

  it('signs in with OAuth, then reconnects and refreshes without a browser', async () => {
    server.auth = 'oauth';
    const result = await run({ url: `${server.origin}/mcp`, name: 'demo' });
    expect(result, result.error).toMatchObject({ success: true });
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(server.authorizations[0]!.searchParams.get('code_challenge_method')).toBe('S256');
    expect(server.registrations[0].redirect_uris[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    await manager.cleanup();
    await restart();
    await manager.startServer('demo');
    expect(server.tokenRequests).toHaveLength(1);

    // Refresh tokens are single use, so parallel calls must share one refresh.
    server.accessTokens.clear();
    await Promise.all([1, 2, 3].map(() => manager.callTool('demo', 'echo', {})));
    expect(server.tokenRequests.filter(form => form.get('grant_type') === 'refresh_token')).toHaveLength(1);
    expect(openUrl).toHaveBeenCalledTimes(1);
  });

  it('asks for a new sign-in instead of opening a browser in the background', async () => {
    server.auth = 'oauth';
    await run({ url: `${server.origin}/mcp`, name: 'demo' });
    server.accessTokens.clear();
    server.refreshToken = undefined;
    await expect(manager.callTool('demo', 'echo', {})).rejects.toThrow('/mcp start demo');
    expect(openUrl).toHaveBeenCalledTimes(1);
    await runServerAction(registry, 'start', 'demo');
    expect(openUrl).toHaveBeenCalledTimes(2);
    await expect(manager.callTool('demo', 'echo', {})).resolves.toMatchObject({ isError: false });
  });

  it('requests additional scope on the next sign-in when a tool needs it', async () => {
    server.auth = 'oauth';
    await run({ url: `${server.origin}/mcp`, name: 'demo' });
    server.toolScope = 'write';
    await expect(manager.callTool('demo', 'echo', {})).rejects.toThrow('/mcp start demo');
    await runServerAction(registry, 'start', 'demo');
    expect(server.authorizations.at(-1)!.searchParams.get('scope')!.split(' ').sort()).toEqual(['read', 'write']);
    await expect(manager.callTool('demo', 'echo', {})).resolves.toMatchObject({ isError: false });
  });

  it('uses a pre-registered client when the server has no dynamic registration', async () => {
    server.auth = 'oauth';
    server.registration = false;
    const args = { url: `${server.origin}/mcp`, name: 'demo' };
    expect((await run(args)).error).toContain('dynamic client registration');
    answerForm({ oauth: 'client-secret' });
    const result = await run({ ...args, oauth_client_id: 'known', oauth_client_secret: true });
    expect(result, result.error).toMatchObject({ success: true });
    expect(server.authorizations[0]!.searchParams.get('client_id')).toBe('known');
    expect(server.tokenRequests[0]!.get('client_secret')).toBe('client-secret');
    expect((await saved()).demo.oauth).toEqual({ clientId: 'known' });
  });

  it('never opens a browser when nobody is present', async () => {
    server.auth = 'oauth';
    interactive = false;
    expect((await run({ url: `${server.origin}/mcp`, name: 'demo' })).error).toContain('requires authentication');
    expect(openUrl).not.toHaveBeenCalled();
    expect(server.registrations).toEqual([]);
  });

  it('ignores a forged callback and can be cancelled while waiting', async () => {
    server.auth = 'oauth';
    let forged: Promise<Response> | undefined;
    openUrl.mockImplementation(async url => {
      forged = fetch(`${new URL(url).searchParams.get('redirect_uri')}?code=stolen&state=wrong`);
    });
    const pending = run({ url: `${server.origin}/mcp`, name: 'demo' });
    await vi.waitFor(() => expect(forged).toBeDefined());
    expect((await forged!).status).toBe(404);
    expect(server.tokenRequests).toEqual([]);
    await runServerAction(registry, 'stop', 'demo');
    expect((await pending).error).toContain('canceled');
    expect(manager.getConfiguredServers()).toEqual([]);
  });

  it('always reaches the user for review in Auto mode', async () => {
    for (const args of [{ url: 'https://mcp.example.com/mcp' }, { command: 'npx', args: ['-y', '@scope/server'] }]) {
      const decision = await classifyAutoAction({
        toolName: setup.name,
        args,
        workspaceRoot: dir,
        toolMetadata: { capabilities: setup.capabilitiesFor(args), localPaths: [] },
      });
      expect(decision.kind).toBe('ask');
      expect(setup.requiresConfirmation(args)).toBe(true);
    }
    expect(setup.getShellCommand({ command: 'npx', args: ['-y', 'a b'] })).toBe("npx -y 'a b'");
  });

  it.each([
    [{}, 'either url or command'],
    [{ url: 'https://a.test', command: 'npx' }, 'either url or command'],
    [{ url: 'http://mcp.example.com/mcp' }, 'https'],
    [{ url: 'https://user:pass@example.com/mcp' }, 'credentials'],
    [{ url: 'https://a.test', secret_headers: ['Bad Header'] }, 'Invalid header'],
    [{ command: 'npx' }, 'only launches other programs'],
  ])('rejects %j', (args, message) => {
    expect(setup.validateArgs(args)?.error).toContain(message);
  });
});
