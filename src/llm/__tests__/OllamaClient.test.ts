/**
 * Tests for OllamaClient
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { API_TIMEOUTS } from '../../config/constants.js';
import { OllamaClient } from '../OllamaClient.js';
import type { Message } from '@shared/index.js';
import { ActivityEventType } from '@shared/index.js';
import { ActivityStream } from '@services/ActivityStream.js';

// Mock fetch globally
const mockFetch = vi.fn();
global.fetch = mockFetch as any;

describe('OllamaClient', () => {
  let client: OllamaClient;

  beforeEach(() => {
    client = new OllamaClient({
      endpoint: 'http://localhost:11434',
      modelName: 'qwen2.5-coder:32b',
      temperature: 0.3,
      contextSize: 16384,
      maxTokens: 5000,
    });

    // Reset mocks
    vi.clearAllMocks();
  });

  describe('Initialization', () => {
    it('should initialize with correct configuration', () => {
      expect(client.modelName).toBe('qwen2.5-coder:32b');
      expect(client.endpoint).toBe('http://localhost:11434');
    });

    it('should use default model if not provided', () => {
      const defaultClient = new OllamaClient({
        endpoint: 'http://localhost:11434',
        modelName: null,
        temperature: 0.3,
        contextSize: 16384,
        maxTokens: 5000,
      });

      // When modelName is null, it defaults to empty string
      expect(defaultClient.modelName).toBe('');
    });
  });

  describe('Non-streaming responses', () => {
    it('reports token counts without assigning a price to a local model', async () => {
      const stream = new ActivityStream();
      const usage = vi.fn();
      stream.subscribe(ActivityEventType.MODEL_USAGE, event => usage(event.data));
      mockFetch.mockResolvedValueOnce(Response.json({
        message: { role: 'assistant', content: 'ok' }, prompt_eval_count: 42, eval_count: 2,
      }));
      await client.send([{ role: 'user', content: 'test' }], {
        stream: false, signal: new AbortController().signal, activityStream: stream,
      });
      expect(usage).toHaveBeenCalledExactlyOnceWith({
        provider: 'ollama', model: client.modelName, inputTokens: 42, outputTokens: 2,
      });
    });

    it('preserves the provider stop reason for output-limit recovery', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { role: 'assistant', content: '', thinking: 'unfinished reasoning' },
          done_reason: 'length',
        }),
      });

      const result = await client.send(
        [{ role: 'user', content: 'Continue' }],
        { stream: false, signal: new AbortController().signal },
      );

      expect(result.finishReason).toBe('length');
      expect(result.thinking).toBe('unfinished reasoning');
    });

    it('should send messages and receive a response', async () => {
      const mockResponse = {
        message: {
          role: 'assistant',
          content: 'Hello! How can I help you?',
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const messages: Message[] = [{ role: 'user', content: 'Hello' }];

      const result = await client.send(messages, { stream: false, signal: new AbortController().signal });

      expect(result.role).toBe('assistant');
      expect(result.content).toBe('Hello! How can I help you?');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('should handle responses with thinking', async () => {
      const mockResponse = {
        message: {
          role: 'assistant',
          content: 'Let me help.',
          thinking: 'First I need to understand the request...',
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const messages: Message[] = [{ role: 'user', content: 'Help me' }];

      const result = await client.send(messages, { stream: false, signal: new AbortController().signal });

      expect(result.thinking).toBe('First I need to understand the request...');
    });

    it('routes thinking events to the per-request stream, not the construction stream', async () => {
      // The model client is shared across agents. A sub-agent passes its scoped
      // stream per request so its reasoning stays isolated from the main conversation.
      const rootStream = new ActivityStream();
      const scopedStream = rootStream.createScoped('agent-1');
      const rootThoughts: unknown[] = [];
      const scopedThoughts: unknown[] = [];
      rootStream.subscribe(ActivityEventType.THOUGHT_COMPLETE, (e) => rootThoughts.push(e));
      scopedStream.subscribe(ActivityEventType.THOUGHT_COMPLETE, (e) => scopedThoughts.push(e));

      const scopedClient = new OllamaClient({
        endpoint: 'http://localhost:11434',
        modelName: 'qwen2.5-coder:32b',
        temperature: 0.3,
        contextSize: 16384,
        maxTokens: 5000,
        activityStream: rootStream,
      });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { role: 'assistant', content: 'Done.', thinking: 'Reasoning about the task...' },
        }),
      });

      await scopedClient.send([{ role: 'user', content: 'Help me' }], {
        stream: false,
        signal: new AbortController().signal,
        activityStream: scopedStream,
      });

      expect(scopedThoughts.length).toBe(1);
      expect(rootThoughts.length).toBe(0);
    });

    it('should handle tool calls', async () => {
      const mockResponse = {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call-123',
              type: 'function',
              function: {
                name: 'bash',
                arguments: { command: 'ls -la' },
              },
            },
          ],
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const messages: Message[] = [{ role: 'user', content: 'List files' }];

      const result = await client.send(messages, { stream: false, signal: new AbortController().signal });

      expect(result.tool_calls).toHaveLength(1);
      expect(result.tool_calls![0]!.function.name).toBe('bash');
      expect(result.tool_calls![0]!.function.arguments).toEqual({ command: 'ls -la' });
    });

    it('should include function definitions in request', async () => {
      const mockResponse = {
        message: {
          role: 'assistant',
          content: 'Response',
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];
      const functions = [
        {
          type: 'function' as const,
          function: {
            name: 'bash',
            description: 'Execute bash commands',
            parameters: {
              type: 'object' as const,
              properties: {
                command: { type: 'string' as const },
              },
            },
          },
        },
      ];

      await client.send(messages, { functions, stream: false, signal: new AbortController().signal });

      const callArgs = mockFetch.mock.calls[0];
      const payload = JSON.parse(callArgs![1].body);

      expect(payload.tools).toEqual(functions);
      expect(payload.tool_choice).toBe('auto');
    });
  });

  describe('Error handling', () => {
    it('should handle network errors with retry', async () => {
      const rootStream = new ActivityStream();
      const scopedStream = rootStream.createScoped('agent-1');
      const rootResets: unknown[] = [];
      const scopedResets: any[] = [];
      rootStream.subscribe(ActivityEventType.MODEL_STREAM_RESET, event => rootResets.push(event));
      scopedStream.subscribe(ActivityEventType.MODEL_STREAM_RESET, event => scopedResets.push(event));
      client = new OllamaClient({
        endpoint: 'http://localhost:11434',
        modelName: 'qwen2.5-coder:32b',
        temperature: 0.3,
        contextSize: 16384,
        maxTokens: 5000,
        activityStream: rootStream,
      });
      mockFetch
        .mockRejectedValueOnce(new TypeError('Network error'))
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            message: { role: 'assistant', content: 'Success' },
          }),
        });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const result = await client.send(messages, {
        stream: false,
        signal: new AbortController().signal,
        activityStream: scopedStream,
      });

      expect(result.content).toBe('Success');
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(rootResets).toEqual([]);
      expect(scopedResets).toHaveLength(1);
      expect(scopedResets[0]).toMatchObject({
        parentId: 'agent-1',
        data: { reason: 'Connection failed', attempt: 1 },
      });
    });

    it('should handle HTTP errors', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: async () => 'Model not found',
      });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const result = await client.send(messages, { stream: false, signal: new AbortController().signal });

      expect(result.error).toBe(true);
      expect(result.content).toContain('HTTP 404');
    });

    it('does not retry deterministic Ollama validation errors', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => JSON.stringify({
          error: 'system message must be at the beginning',
        }),
      });

      const result = await client.send(
        [{ role: 'user', content: 'Test' }],
        { stream: false, signal: new AbortController().signal }
      );

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(result.error).toBe(true);
      expect(result.content).toContain('HTTP 500: system message must be at the beginning');
    });

    it('does not misclassify an unrelated failure on a multimodal request', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => JSON.stringify({
          error: 'system message must be at the beginning',
        }),
      });

      const messages: Message[] = [
        { role: 'user', content: 'Inspect this', images: ['data:image/png;base64,aW1hZ2U='] },
      ];
      const result = await client.send(
        messages,
        { stream: false, signal: new AbortController().signal },
      );

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(result.error).toBe(true);
      expect(messages[0]?.images).toEqual(['data:image/png;base64,aW1hZ2U=']);
    });

    it('retries an explicit image rejection without mutating conversation history', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: 'model does not support images' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ message: { role: 'assistant', content: 'Recovered' } }),
        });
      const messages: Message[] = [
        { role: 'user', content: 'Inspect this', images: ['data:image/png;base64,aW1hZ2U='] },
      ];

      const result = await client.send(
        messages,
        { stream: false, signal: new AbortController().signal },
      );

      expect(result.content).toBe('Recovered');
      expect(mockFetch).toHaveBeenCalledTimes(2);
      const firstPayload = JSON.parse(mockFetch.mock.calls[0]![1].body);
      const fallbackPayload = JSON.parse(mockFetch.mock.calls[1]![1].body);
      expect(firstPayload.messages[0].images).toEqual(['aW1hZ2U=']);
      expect(fallbackPayload.messages[0].images).toBeUndefined();
      expect(fallbackPayload.messages[0].content).toContain('does not support image input');
      expect(messages[0]?.images).toEqual(['data:image/png;base64,aW1hZ2U=']);
    });

    it('should handle JSON parse errors with retry', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => {
            throw new SyntaxError('Invalid JSON');
          },
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            message: { role: 'assistant', content: 'Success' },
          }),
        });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const result = await client.send(messages, { stream: false, signal: new AbortController().signal });

      expect(result.content).toBe('Success');
    });

    it('says what the server answered and what to do about it', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: async () => 'Not found',
      });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const result = await client.send(messages, { stream: false, signal: new AbortController().signal });

      expect(result).toEqual({ role: 'assistant', error: true,
        content: `${client.endpoint} answered with HTTP 404: Not found. Choose a model that the server has with /model.` });
    });
  });

  describe('Cancellation', () => {
    it('should cancel ongoing request', async () => {
      mockFetch.mockImplementation(
        (_url: string, options: any) =>
          new Promise((resolve, reject) => {
            const signal = options?.signal;

            // Listen for abort signal
            if (signal) {
              signal.addEventListener('abort', () => {
                reject(new DOMException('The operation was aborted.', 'AbortError'));
              });
            }

            setTimeout(() => {
              resolve({
                ok: true,
                json: async () => ({
                  message: { role: 'assistant', content: 'Done' },
                }),
              });
            }, 1000);
          })
      );

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const ac = new AbortController();
      const promise = client.send(messages, { stream: false, signal: ac.signal });

      // Cancel after a short delay by aborting the owner's signal
      setTimeout(() => ac.abort(), 50);

      const result = await promise;

      expect(result.interrupted).toBe(true);
      // Content is empty when cancelled to not pollute conversation history
      expect(result.content).toBe('');
    });

    it('should isolate cancellation to the owner that aborts its own signal', async () => {
      // Each request resolves slowly, but rejects immediately if its own signal aborts.
      mockFetch.mockImplementation(
        (_url: string, options: any) =>
          new Promise((resolve, reject) => {
            const signal = options?.signal;

            if (signal) {
              signal.addEventListener('abort', () => {
                reject(new DOMException('The operation was aborted.', 'AbortError'));
              });
            }

            setTimeout(() => {
              resolve({
                ok: true,
                json: async () => ({
                  message: { role: 'assistant', content: 'Done' },
                }),
              });
            }, 1000);
          })
      );

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      // Two concurrent requests, each owning its own AbortController.
      const ac1 = new AbortController();
      const ac2 = new AbortController();

      const promise1 = client.send(messages, { stream: false, signal: ac1.signal });
      const promise2 = client.send(messages, { stream: false, signal: ac2.signal });

      // Abort only the first owner's signal.
      setTimeout(() => ac1.abort(), 50);

      const [result1, result2] = await Promise.all([promise1, promise2]);

      // First was cancelled...
      expect(result1.interrupted).toBe(true);
      expect(result1.content).toBe('');

      // ...while the second completed normally, unaffected.
      expect(result2.interrupted).toBeFalsy();
      expect(result2.content).toBe('Done');
    });
  });

  describe('Ollama record framing', () => {
    const send = (...pieces: Uint8Array[]) => {
      mockFetch.mockResolvedValueOnce(new Response(new ReadableStream({
        start(controller) {
          for (const piece of pieces) controller.enqueue(piece);
          controller.close();
        },
      })));
      return client.send([{ role: 'user', content: 'test' }], { stream: true, signal: new AbortController().signal });
    };
    const bytes = (text: string) => new TextEncoder().encode(text);
    const first = JSON.stringify({ message: { content: '界' }, done: false }) + '\r\n';
    const last = JSON.stringify({ message: { content: '👩‍💻' }, done: true, done_reason: 'stop' });

    it('produces the same result at every byte split including inside Unicode', async () => {
      const data = bytes(first + last);
      for (let split = 1; split < data.length; split++) {
        expect(await send(data.slice(0, split), data.slice(split))).toMatchObject({
          content: '界👩‍💻', finishReason: 'stop',
        });
      }
    });

    it.each(['', '{', 'garbage\n' + last, '{"error":"backend failed"}\n', '{"error":"backend failed"}'])(
      'reports incomplete or broken streams as partial through EOF (%j)', async suffix => {
        expect(await send(bytes(first + suffix))).toMatchObject({ error: true, partial: true, content: '界' });
      }
    );

    it('retains distinct ids sharing an index and passes flat calls to shared repair', async () => {
      const calls = [
        { id: 'a', function: { index: 0, name: 'read', arguments: { path: 'a' } } },
        { id: 'b', function: { index: 0, name: 'read', arguments: { path: 'b' } } },
        { id: 'c', name: 'read', arguments: { path: 'c' } },
      ];
      const records = [calls.slice(0, 1), calls].map((tool_calls, i) =>
        JSON.stringify({ message: { tool_calls }, done: i === 1 }));
      const result = await send(bytes(records.join('\n')));
      expect(result.tool_calls?.map(call => call.function.arguments)).toEqual([{ path: 'a' }, { path: 'b' }, { path: 'c' }]);
    });

    it('aborts a stalled fetch and retries even when another reader holds the body open', async () => {
      vi.useFakeTimers();
      const owner = new AbortController();
      const stalled = new Response(new ReadableStream<Uint8Array>());
      const observer = stalled.clone();
      mockFetch.mockResolvedValueOnce(stalled).mockResolvedValueOnce(new Response(last));
      try {
        const result = client.send([{ role: 'user', content: 'test' }], { stream: true, signal: owner.signal });
        await vi.advanceTimersByTimeAsync(API_TIMEOUTS.LLM_STREAM_PROGRESS + 2000);
        expect(mockFetch.mock.calls[0]![1].signal.aborted).toBe(true);
        expect(owner.signal.aborted).toBe(false);
        expect(mockFetch).toHaveBeenCalledTimes(2);
        await expect(result).resolves.toMatchObject({ content: '👩‍💻' });
      } finally {
        owner.abort();
        await observer.body?.cancel();
        vi.useRealTimers();
      }
    });

    it('isolates bad UTF-8 at record boundaries even when the transport coalesces packets', async () => {
      const bad = Uint8Array.of(0xff, 10);
      const complete = bytes(last + '\n');
      expect(await send(new Uint8Array([...complete, ...bad]))).toMatchObject({ content: '👩‍💻' });
      expect(await send(new Uint8Array([...bytes(first), ...bad]))).toMatchObject({ error: true, partial: true, content: '界' });
    });

    it.each([[], 'wrong', { content: {} }, { thinking: true }, { tool_calls: {} }].map(value => [value]))(
      'rejects malformed message fields in both modes (%j)', async message => {
        const record = { done: true, message };
        expect(await send(bytes(first + JSON.stringify(record)))).toMatchObject({ error: true, partial: true, content: '界' });
        mockFetch.mockResolvedValueOnce(Response.json(record));
        expect(await client.send([{ role: 'user', content: 'test' }], {
          stream: false, signal: new AbortController().signal,
        })).toMatchObject({ error: true });
      }
    );

    it('stops consuming at the done record regardless of packet boundaries', async () => {
      const extra = bytes(first);
      for (const parts of [[bytes(last + '\n' + first.trim())], [bytes(last + '\n'), extra]]) {
        expect((await send(...parts)).content).toBe('👩‍💻');
      }
    });
  });

  describe('Tool call validation', () => {
    it('accumulates distinct tool calls emitted in separate stream chunks', async () => {
      const chunks = [
        {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{
              type: 'function',
              function: { index: 0, name: 'grep', arguments: { pattern: 'reasoningRequestFields' } },
            }],
          },
          done: false,
        },
        {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{
              type: 'function',
              function: { index: 1, name: 'bash', arguments: { command: 'npm test' } },
            }],
          },
          done: true,
        },
      ].map(chunk => JSON.stringify(chunk)).join('\n');

      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: vi.fn()
              .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode(`${chunks}\n`) })
              .mockResolvedValueOnce({ done: true, value: undefined }),
          }),
        },
      });

      const result = await client.send(
        [{ role: 'user', content: 'Run both operations' }],
        { stream: true, signal: new AbortController().signal }
      );

      expect(result.tool_calls?.map(call => call.function.name)).toEqual(['grep', 'bash']);
    });

    it('should validate and repair tool calls', async () => {
      const mockResponse = {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              // Missing id
              type: 'function',
              function: {
                name: 'bash',
                arguments: { command: 'ls' },
              },
            },
          ],
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const result = await client.send(messages, { stream: false, signal: new AbortController().signal });

      // Should have generated a unique id (always regenerated to prevent duplicates)
      expect(result.tool_calls).toBeDefined();
      expect(result.tool_calls![0]!.id).toMatch(/^call-\d+-0-[a-z0-9]+$/);
    });

    it('should parse string arguments in tool calls', async () => {
      const mockResponse = {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call-123',
              type: 'function',
              function: {
                name: 'bash',
                arguments: '{"command": "ls"}', // String instead of object
              },
            },
          ],
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const result = await client.send(messages, { stream: false, signal: new AbortController().signal });

      expect(result.tool_calls![0]!.function.arguments).toEqual({ command: 'ls' });
    });

    it('should return error response on validation failure for continuation', async () => {
      // Response has invalid tool call (missing function name)
      const invalidResponse = {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call-123',
              type: 'function',
              function: {
                // Missing name - will fail validation
                arguments: { command: 'ls' },
              },
            },
          ],
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => invalidResponse,
      });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const result = await client.send(messages, { stream: false, signal: new AbortController().signal });

      // Should return error response with validation failure flag (for Agent-level continuation)
      expect(result.error).toBe(true);
      expect(result.tool_call_validation_failed).toBe(true);
      expect(result.validation_errors).toBeDefined();
      expect(result.validation_errors!.length).toBeGreaterThan(0);
      expect(result.tool_calls).toBeDefined(); // Malformed calls included
      expect(mockFetch).toHaveBeenCalledTimes(1); // No retry - Agent handles continuation
    });

    it('should return error response on streaming validation failure for continuation', async () => {
      // Streaming response has invalid tool call
      const invalidStreamChunk = JSON.stringify({
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call-123',
              type: 'function',
              function: {
                // Missing name - will fail validation
                arguments: { command: 'ls' },
              },
            },
          ],
        },
        done: true,
      });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: vi
              .fn()
              .mockResolvedValueOnce({
                done: false,
                value: new TextEncoder().encode(invalidStreamChunk),
              })
              .mockResolvedValueOnce({ done: true, value: undefined }),
          }),
        },
      });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const result = await client.send(messages, { stream: true, signal: new AbortController().signal });

      // Should return error response with validation failure flag (for Agent-level continuation)
      expect(result.error).toBe(true);
      expect(result.tool_call_validation_failed).toBe(true);
      expect(result.validation_errors).toBeDefined();
      expect(result.validation_errors!.length).toBeGreaterThan(0);
      expect(result.tool_calls).toBeDefined(); // Malformed calls included
      expect(mockFetch).toHaveBeenCalledTimes(1); // No retry - Agent handles continuation
    });

    it('should generate unique IDs even when LLM provides duplicate IDs', async () => {
      // LLMs can reuse IDs across responses (e.g., functions.glob:4 twice)
      // We must always generate unique IDs to prevent duplicates

      // First response with LLM-provided ID
      const response1 = {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'functions.glob:4', // LLM's ID
              type: 'function',
              function: {
                name: 'glob',
                arguments: { pattern: '**/*.ts' },
              },
            },
          ],
        },
      };

      // Second response with SAME LLM-provided ID (this was causing crashes)
      const response2 = {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'functions.glob:4', // Same ID - would cause duplicate error
              type: 'function',
              function: {
                name: 'glob',
                arguments: { pattern: '**/*.yaml' },
              },
            },
          ],
        },
      };

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => response1,
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => response2,
        });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const result1 = await client.send(messages, { stream: false, signal: new AbortController().signal });
      const result2 = await client.send(messages, { stream: false, signal: new AbortController().signal });

      // Both should have generated unique IDs
      expect(result1.tool_calls).toBeDefined();
      expect(result2.tool_calls).toBeDefined();
      expect(result1.tool_calls![0]!.id).toMatch(/^call-\d+-0-[a-z0-9]+$/);
      expect(result2.tool_calls![0]!.id).toMatch(/^call-\d+-0-[a-z0-9]+$/);

      // IDs must be different (the fix prevents duplicates)
      expect(result1.tool_calls![0]!.id).not.toBe(result2.tool_calls![0]!.id);
    });

    it('should generate unique IDs for multiple tool calls in same response', async () => {
      const response = {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'functions.glob:1',
              type: 'function',
              function: { name: 'glob', arguments: { pattern: '**/*.ts' } },
            },
            {
              id: 'functions.glob:2',
              type: 'function',
              function: { name: 'glob', arguments: { pattern: '**/*.yaml' } },
            },
            {
              id: 'functions.glob:3',
              type: 'function',
              function: { name: 'glob', arguments: { pattern: '**/*.json' } },
            },
          ],
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => response,
      });

      const result = await client.send([{ role: 'user', content: 'Test' }], { stream: false, signal: new AbortController().signal });

      expect(result.tool_calls).toHaveLength(3);

      // Each should have a unique ID with correct index
      const ids = result.tool_calls!.map(tc => tc.id);
      const uniqueIds = new Set(ids);
      expect(uniqueIds.size).toBe(3); // All unique

      // IDs should include their index
      expect(ids[0]).toMatch(/^call-\d+-0-[a-z0-9]+$/);
      expect(ids[1]).toMatch(/^call-\d+-1-[a-z0-9]+$/);
      expect(ids[2]).toMatch(/^call-\d+-2-[a-z0-9]+$/);
    });

  });

  describe('Streaming line buffering', () => {
    it('classifies an owner abort during a pending read as interruption, not a partial transport error', async () => {
      const controller = new AbortController();
      const encoder = new TextEncoder();
      const cancel = vi.fn(async () => {
        throw new DOMException('This operation was aborted', 'AbortError');
      });
      let reads = 0;
      let markSecondReadStarted!: () => void;
      const secondReadStarted = new Promise<void>(resolve => {
        markSecondReadStarted = resolve;
      });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: () => {
              if (reads++ === 0) {
                return Promise.resolve({
                  done: false,
                  value: encoder.encode('{"message":{"content":"Partial answer"},"done":false}\n'),
                });
              }
              markSecondReadStarted();
              return new Promise((_resolve, reject) => {
                controller.signal.addEventListener(
                  'abort',
                  () => reject(new DOMException('This operation was aborted', 'AbortError')),
                  { once: true },
                );
              });
            },
            cancel,
          }),
        },
      });

      const pending = client.send(
        [{ role: 'user', content: 'Test' }],
        { stream: true, signal: controller.signal },
      );
      await secondReadStarted;
      controller.abort();
      const result = await pending;

      expect(result).toMatchObject({
        content: 'Partial answer',
        interrupted: true,
      });
      expect(result.error).toBeUndefined();
      expect(result.partial).toBeUndefined();
      expect(cancel).not.toHaveBeenCalled();
    });

    it('should handle JSON objects split across network chunks', async () => {
      // Simulate a large JSON object split across two network chunks
      // This was a bug where TCP packet boundaries caused incomplete JSON
      const fullJson = JSON.stringify({
        message: {
          role: 'assistant',
          content: 'This is a response with a lot of content that spans multiple network packets',
          tool_calls: [
            {
              id: 'call-123',
              type: 'function',
              function: {
                name: 'bash',
                arguments: { command: 'echo "hello world"' },
              },
            },
          ],
        },
        done: true,
      });

      // Split the JSON in the middle of a string (simulating TCP packet boundary)
      const splitPoint = Math.floor(fullJson.length / 2);
      const chunk1 = fullJson.substring(0, splitPoint);
      const chunk2 = fullJson.substring(splitPoint) + '\n';

      let readCount = 0;
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: vi.fn().mockImplementation(() => {
              readCount++;
              if (readCount === 1) {
                // First chunk - incomplete JSON (no newline)
                return Promise.resolve({
                  done: false,
                  value: new TextEncoder().encode(chunk1),
                });
              } else if (readCount === 2) {
                // Second chunk - completes the JSON (with newline)
                return Promise.resolve({
                  done: false,
                  value: new TextEncoder().encode(chunk2),
                });
              } else {
                return Promise.resolve({ done: true, value: undefined });
              }
            }),
          }),
        },
      });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const result = await client.send(messages, { stream: true, signal: new AbortController().signal });

      // Should successfully parse the complete JSON despite being split
      expect(result.error).toBeUndefined();
      expect(result.content).toBe('This is a response with a lot of content that spans multiple network packets');
      expect(result.tool_calls).toBeDefined();
      expect(result.tool_calls).toHaveLength(1);
      expect(result.tool_calls![0]!.function.name).toBe('bash');
    });

    it('should handle multiple complete JSON objects in one chunk', async () => {
      // Ollama sends newline-delimited JSON (NDJSON format)
      const chunk1 = JSON.stringify({ message: { content: 'Hello ' }, done: false }) + '\n';
      const chunk2 = JSON.stringify({ message: { content: 'World!' }, done: true }) + '\n';
      const combinedChunk = chunk1 + chunk2;

      let readCount = 0;
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: vi.fn().mockImplementation(() => {
              readCount++;
              if (readCount === 1) {
                return Promise.resolve({
                  done: false,
                  value: new TextEncoder().encode(combinedChunk),
                });
              } else {
                return Promise.resolve({ done: true, value: undefined });
              }
            }),
          }),
        },
      });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const result = await client.send(messages, { stream: true, signal: new AbortController().signal });

      // Should accumulate content from both JSON objects
      expect(result.content).toBe('Hello World!');
    });

    it('should handle final JSON without trailing newline', async () => {
      // Some servers might not send a trailing newline for the last chunk
      const jsonWithoutNewline = JSON.stringify({
        message: { content: 'Final response' },
        done: true,
      });

      let readCount = 0;
      mockFetch.mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: vi.fn().mockImplementation(() => {
              readCount++;
              if (readCount === 1) {
                return Promise.resolve({
                  done: false,
                  value: new TextEncoder().encode(jsonWithoutNewline),
                });
              } else {
                return Promise.resolve({ done: true, value: undefined });
              }
            }),
          }),
        },
      });

      const messages: Message[] = [{ role: 'user', content: 'Test' }];

      const result = await client.send(messages, { stream: true, signal: new AbortController().signal });

      // Should parse the final buffer after stream ends
      expect(result.content).toBe('Final response');
    });
  });

  describe('Payload preparation', () => {
    it('uses the same native projection for previews and actual sends without mutating stored history', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ message: { role: 'assistant', content: 'done' } }) });
      const messages: Message[] = [
        { role: 'assistant', content: '', thinking: 'Keep actual reasoning', id: 'internal', timestamp: 123,
          metadata: { tool_context: { call: { thinking: 'Keep actual reasoning' } } },
          tool_calls: [{ id: 'call', type: 'function', function: { name: 'read', arguments: { file_path: 'a.ts' } } }] },
        { role: 'tool', name: 'read', tool_call_id: 'call', content: 'source', is_error: false },
      ];
      const before = structuredClone(messages);
      const options = { stream: false, signal: new AbortController().signal };
      const preview = client.previewRequest(messages, options);
      await client.send(messages, options);
      const payload = JSON.parse(mockFetch.mock.calls[0]![1].body);
      expect(payload).toEqual(preview.payload);
      expect(payload.messages[0]).toEqual({ role: 'assistant', content: '', thinking: 'Keep actual reasoning', tool_calls: messages[0]!.tool_calls });
      expect(payload.messages[1]).toEqual({ role: 'tool', tool_name: 'read', tool_call_id: 'call', content: 'source' });
      expect(messages).toEqual(before);
    });

    it('should prepare payload with correct structure', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { role: 'assistant', content: 'Test' },
        }),
      });

      const messages: Message[] = [{ role: 'user', content: 'Hello' }];

      await client.send(messages, { stream: false, signal: new AbortController().signal });

      const callArgs = mockFetch.mock.calls[0];
      const payload = JSON.parse(callArgs![1].body);

      expect(payload.model).toBe('qwen2.5-coder:32b');
      expect(payload.messages).toEqual(messages);
      expect(payload.stream).toBe(false);
      expect(payload.options).toEqual({
        temperature: 0.3,
        num_ctx: 16384,
        num_predict: 5000,
      });
    });

    it('preserves the model temperature default when no override is configured', async () => {
      const modelDefaultClient = new OllamaClient({
        endpoint: 'http://localhost:11434',
        modelName: 'llama3.2',
        contextSize: 16384,
        maxTokens: 5000,
      });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ message: { role: 'assistant', content: 'Test' } }),
      });

      await modelDefaultClient.send([{ role: 'user', content: 'Hello' }], {
        stream: false,
        signal: new AbortController().signal,
      });

      const payload = JSON.parse(mockFetch.mock.calls[0]![1].body);
      expect(payload.options).not.toHaveProperty('temperature');
    });

    it.each(['qwen3.8:27b-mlx', 'muse-glimmer:30b-mlx'])(
      'sends graded reasoning effort through think for %s',
      async modelName => {
        const reasoningClient = new OllamaClient({
          endpoint: 'http://localhost:11434',
          modelName,
          contextSize: 16384,
          maxTokens: 5000,
          reasoningEffort: 'low',
        });
        mockFetch.mockResolvedValueOnce({
          ok: true,
          json: async () => ({ message: { role: 'assistant', content: 'Test' } }),
        });

        await reasoningClient.send([{ role: 'user', content: 'Hello' }], {
          stream: false,
          signal: new AbortController().signal,
        });

        const payload = JSON.parse(mockFetch.mock.calls[0]![1].body);
        expect(payload.think).toBe('low');
        expect(payload).not.toHaveProperty('reasoning_effort');
      },
    );

    it.each([false, undefined, 'true'])('rejects unconfirmed decisions with done=%j', async done => {
      mockFetch.mockResolvedValueOnce(Response.json({ done, message: { content: '{"decision":"allow"}' } }));
      const result = await client.send([{ role: 'user', content: 'Review' }], {
        signal: new AbortController().signal,
        responseSchema: { name: 'review', strict: true, schema: { type: 'object' } },
      });
      expect(result).toMatchObject({ error: true, partial: true });
    });

    it('preserves surrounding text for strict schema validation', async () => {
      const content = 'Ask first.\n```json\n{"decision":"allow"}\n```';
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ done: true, message: { role: 'assistant', content } }),
      });
      const result = await client.send([{ role: 'user', content: 'Review' }], {
        stream: false,
        signal: new AbortController().signal,
        responseSchema: { name: 'review', strict: true, schema: { type: 'object' } },
      });
      expect(result.content).toBe(content);
    });

    it('disables model-declared reasoning for constrained schema output', async () => {
      const reasoningClient = new OllamaClient({
        endpoint: 'http://localhost:11434',
        modelName: 'qwen3.8:27b-mlx',
        contextSize: 16384,
        maxTokens: 5000,
        reasoningEffort: 'high',
      });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ done: true, message: { role: 'assistant', content: 'model to=user<|message|>```json\n{"ok":true}\n```' } }),
      });

      const result = await reasoningClient.send([{ role: 'user', content: 'Return JSON' }], {
        stream: false,
        signal: new AbortController().signal,
        responseSchema: {
          name: 'result',
          schema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
          },
        },
      });

      const payload = JSON.parse(mockFetch.mock.calls[0]![1].body);
      expect(payload.think).toBe(false);
      expect(payload.messages[0].role).toBe('system');
      expect(payload.messages[0].content).toContain('Use the exact property names');
      expect(payload.messages[0].content).toContain('"required":["ok"]');
      expect(payload.format).toEqual({
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
      });
      expect(result.content).toBe('{"ok":true}');
    });

    it('keeps boolean think for model templates without graded reasoning', async () => {
      const reasoningClient = new OllamaClient({
        endpoint: 'http://localhost:11434',
        modelName: 'deepseek-r1:32b',
        contextSize: 16384,
        maxTokens: 5000,
        reasoningEffort: 'high',
      });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ message: { role: 'assistant', content: 'Test' } }),
      });

      await reasoningClient.send([{ role: 'user', content: 'Hello' }], {
        stream: false,
        signal: new AbortController().signal,
      });

      expect(JSON.parse(mockFetch.mock.calls[0]![1].body).think).toBe(true);
    });

    it('sends late system reminders as user continuations without mutating history', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { role: 'assistant', content: 'Test' },
        }),
      });

      const reminder: Message = {
        role: 'system',
        content: '<system-reminder>Current context</system-reminder>',
        metadata: { ephemeral: true },
      };
      const messages: Message[] = [
        { role: 'system', content: 'Stable instructions' },
        { role: 'user', content: 'Hello' },
        reminder,
      ];

      await client.send(messages, { stream: false, signal: new AbortController().signal });

      const payload = JSON.parse(mockFetch.mock.calls[0]![1].body);
      expect(payload.messages.map((message: Message) => message.role)).toEqual([
        'system',
        'user',
        'user',
      ]);
      expect(payload.messages[2].content).toBe(reminder.content);
      expect(reminder.role).toBe('system');
    });

    it('should include keep_alive at the top level if provided', async () => {
      const clientWithKeepAlive = new OllamaClient({
        endpoint: 'http://localhost:11434',
        modelName: 'qwen2.5-coder:32b',
        temperature: 0.3,
        contextSize: 16384,
        maxTokens: 5000,
        keepAlive: 600,
      });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { role: 'assistant', content: 'Test' },
        }),
      });

      const messages: Message[] = [{ role: 'user', content: 'Hello' }];

      await clientWithKeepAlive.send(messages, { stream: false, signal: new AbortController().signal });

      const callArgs = mockFetch.mock.calls[0];
      const payload = JSON.parse(callArgs![1].body);

      // Ollama reads keep_alive as a top-level field of /api/chat, not under options.
      expect(payload.keep_alive).toBe(600);
      expect(payload.options.keep_alive).toBeUndefined();
    });
  });
});
