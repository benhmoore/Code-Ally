/** Stopping a request mid-reply is an ordinary outcome in every client, never an error. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ActivityEventType } from '../../types/index.js';
import { AnthropicClient } from '../AnthropicClient.js';
import { OllamaClient } from '../OllamaClient.js';
import { OpenAICompatClient } from '../OpenAICompatClient.js';
import { OpenAIResponsesClient } from '../OpenAIResponsesClient.js';

let server: Server | undefined;
afterEach(() => { server?.closeAllConnections(); server?.close(); });

const sse = (...events: object[]) => events
  .map(event => `event: ${(event as { type?: string }).type ?? 'message'}\ndata: ${JSON.stringify(event)}\n\n`).join('');
const TEXT = 'The cause is';
const clients = [
  { name: 'Ollama', Client: OllamaClient, body: JSON.stringify({ message: { content: TEXT } }) + '\n' },
  { name: 'OpenAI-compatible', Client: OpenAICompatClient, body: sse({ choices: [{ delta: { content: TEXT } }] }) },
  { name: 'Anthropic', Client: AnthropicClient, body: sse(
    { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: TEXT } },
  ) },
  { name: 'OpenAI Responses', Client: OpenAIResponsesClient, body: sse(
    { type: 'response.created', sequence_number: 0, response: { id: 'r', object: 'response', output: [] } },
    { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { id: 'i', type: 'message', role: 'assistant', content: [] } },
    { type: 'response.content_part.added', sequence_number: 2, item_id: 'i', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', sequence_number: 3, item_id: 'i', output_index: 0, content_index: 0, delta: TEXT, logprobs: [] },
  ) },
];

it.each(clients)('$name', async ({ Client, body }) => {
  server = createServer((request, response) => {
    if (request.method === 'GET') { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': Client === OllamaClient ? 'application/x-ndjson' : 'text/event-stream' });
    response.write(body); // and never finishes
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const activityStream = new ActivityStream();
  const client = new Client({
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    modelName: 'test', contextSize: 8192, maxTokens: 100, apiKey: 'test', activityStream,
  } as any);
  const owner = new AbortController();
  const seen: string[] = [];
  activityStream.subscribe(ActivityEventType.ASSISTANT_CHUNK, event => { seen.push(event.data.chunk); owner.abort(); });

  const response = await client.send([{ id: 'u', role: 'user', content: 'Why?' }], { stream: true, signal: owner.signal } as any);
  expect(response).toMatchObject({ interrupted: true });
  expect(seen).toEqual([TEXT]);
  await client.close?.();
});
