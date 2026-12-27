import { afterEach, expect, it, vi } from 'vitest';
import { Agent } from '../Agent.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { ToolManager } from '../../tools/ToolManager.js';
import { MCPTool } from '../../mcp/MCPTool.js';
import type { MCPServerManager } from '../../mcp/MCPServerManager.js';
import { ToolCapability } from '../../tools/ToolCapability.js';
import { ActivityEventType, type Message, type Config } from '../../types/index.js';
import { permissionAuthority } from '../../security/permissionTask.js';
import { prepareMessageImages } from '../../llm/messageImages.js';
import { VisionInspector } from '../VisionInspector.js';

const image = 'data:image/jpeg;base64,aW1hZ2U=';
const config: Config = {
  ...DEFAULT_CONFIG,
  provider: 'openai-compat',
  endpoint: 'http://primary',
  api_key: 'primary-key',
  model: 'glimmer',
  model_connections: {
    primary: 'main',
    allyFallbacks: [],
    serviceFallbacks: [],
    others: [{ name: 'studio', provider: 'openai-compat', endpoint: 'http://studio', api_key: 'studio-key' }],
    vision: { connection: 'studio', model: 'observer' },
  },
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('analyzes a new MCP image once and sends only the observations back to the coding model', async () => {
  const stream = new ActivityStream();
  const notices: string[] = [];
  stream.subscribe(ActivityEventType.STATUS_MESSAGE, e => notices.push(e.data.message));
  const server = {
    ensureConnected: vi.fn(),
    callTool: vi.fn(async () => ({
      content: [
        { type: 'text', text: 'private tool metadata' },
        { type: 'image', mimeType: 'image/jpeg', data: 'aW1hZ2U=' },
      ],
    })),
  };
  const render = new MCPTool(
    'roughform',
    { name: 'render-view', description: 'Render', inputSchema: {} },
    [ToolCapability.RemoteEffect],
    server as unknown as MCPServerManager,
    stream
  );
  const tools = new ToolManager([render]);
  const requests: Message[][] = [];
  const primary = {
    modelName: 'glimmer',
    send: vi.fn(async (messages: Message[]) => {
      requests.push(structuredClone(messages));
      return requests.length === 1
        ? {
            role: 'assistant',
            content: '',
            tool_calls: [{ type: 'function', id: 'render', function: { name: render.name, arguments: {} } }],
          }
        : { role: 'assistant', content: 'Done.' };
    }),
  };
  const fetch = vi.fn(async (_url: string, _opts: RequestInit) =>
    Response.json({
      choices: [{ message: { role: 'assistant', content: 'The monitor faces away.' } }],
    })
  );
  vi.stubGlobal('fetch', fetch);
  const agent = new Agent(primary as any, tools, stream, { config });
  try {
    agent.addMessage({ role: 'user', content: 'private history' });
    await agent.sendMessage('Inspect the layout.');
    expect(fetch).toHaveBeenCalledOnce();
    const [url, opts] = fetch.mock.calls[0]!;
    expect(url).toBe('http://studio/v1/chat/completions');
    expect(JSON.stringify(opts.headers)).toContain('studio-key');
    expect(JSON.stringify(opts)).not.toMatch(/private history|private tool metadata|primary-key/);
    const payload = JSON.parse(String(opts.body));
    expect(payload.model).toBe('observer');
    expect(payload.tools).toBeUndefined();
    expect(payload.messages).toHaveLength(2);
    expect(payload.messages[1].content[0].text).toContain('Inspect the layout.');
    expect(payload.messages[1].content[1].image_url.url).toBe(image);
    expect(notices.some(n => n.includes('observer'))).toBe(true);
    const history = requests.at(-1)!;
    expect(history.some(m => m.metadata?.backgroundTaskResult && m.content.includes('monitor faces away'))).toBe(true);
    expect(permissionAuthority(history)?.humanTask).not.toContain('monitor faces away');
    expect(JSON.stringify(history)).not.toContain(image);
    expect(agent.getMessages().some(m => m.images?.includes(image))).toBe(true);
    expect(JSON.stringify(prepareMessageImages(agent.getMessages()))).not.toContain(image);
    await agent.sendMessage('What next?');
    expect(fetch).toHaveBeenCalledOnce();
  } finally {
    await agent.cleanup();
  }
});

it('never accepts text-only fallback as a successful inspection', async () => {
  const fetch = vi.fn(async () =>
    Response.json({ error: { message: 'The worker does not support image inputs.' } }, { status: 400 })
  );
  vi.stubGlobal('fetch', fetch);
  const inspector = new VisionInspector();
  inspector.enqueue({ role: 'user', content: 'Inspect', images: [image] }, config);
  const status = vi.fn(),
    append = vi.fn();
  await inspector.inspect(config, 'Inspect', new AbortController().signal, status, append);
  expect(fetch).toHaveBeenCalledOnce();
  expect(status).toHaveBeenLastCalledWith(expect.stringContaining('/model vision'), 'warning');
  expect(append.mock.calls[0]?.[0].content).toContain('No visual evidence');
});

it('does not send queued images to a replacement model or after cancellation', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const inspector = new VisionInspector();
  const source: Message = { role: 'user', content: 'Inspect', images: [image] };
  inspector.enqueue(source, config);
  await inspector.inspect(DEFAULT_CONFIG, 'Inspect', new AbortController().signal, vi.fn(), vi.fn());
  inspector.enqueue(source, config);
  await inspector.inspect(config, 'Inspect', AbortSignal.abort(), vi.fn(), vi.fn());
  expect(fetch).not.toHaveBeenCalled();
});
