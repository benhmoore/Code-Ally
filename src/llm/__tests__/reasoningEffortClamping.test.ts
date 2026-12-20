import { describe, expect, it } from 'vitest';
import { OllamaClient } from '../OllamaClient.js';
import { OpenAICompatClient } from '../OpenAICompatClient.js';
import { OpenAIResponsesClient } from '../OpenAIResponsesClient.js';
import { clampEffort } from '../../config/reasoningEffort.js';

const base = { endpoint: 'http://host', contextSize: 8192, maxTokens: 100 };
const options = { stream: false, signal: new AbortController().signal };
const messages = [{ role: 'user' as const, content: 'hi' }];
const payload = (client: { previewRequest(m: typeof messages, o: typeof options): unknown }) =>
  (client.previewRequest(messages, options) as { payload: Record<string, any> }).payload;

describe('clampEffort', () => {
  it('passes levels at or below the ceiling and lowers the rest', () => {
    expect(clampEffort('low', 'high')).toBe('low');
    expect(clampEffort('high', 'high')).toBe('high');
    expect(clampEffort('xhigh', 'high')).toBe('high');
    expect(clampEffort('max', 'high')).toBe('high');
    expect(clampEffort('max', 'xhigh')).toBe('xhigh');
    expect(clampEffort(undefined, 'high')).toBeUndefined();
  });
});

describe('reasoning effort per transport', () => {
  it.each(['xhigh', 'max'])('Ollama clamps %s to high for graded think and reasoning_effort models', effort => {
    expect(payload(new OllamaClient({ ...base, modelName: 'qwen4:35b', reasoningEffort: effort })).think).toBe('high');
    expect(payload(new OllamaClient({ ...base, modelName: 'gpt-oss:20b', reasoningEffort: effort })).reasoning_effort).toBe('high');
  });

  it('Ollama leaves low, medium and high untouched and sends think=true without an effort', () => {
    for (const effort of ['low', 'medium', 'high'])
      expect(payload(new OllamaClient({ ...base, modelName: 'qwen4:35b', reasoningEffort: effort })).think).toBe(effort);
    expect(payload(new OllamaClient({ ...base, modelName: 'qwen4:35b' })).think).toBe(true);
  });

  it.each(['xhigh', 'max'])('OpenAI-compatible clamps %s to high', effort => {
    expect(payload(new OpenAICompatClient({ ...base, modelName: 'gpt-oss:20b', reasoningEffort: effort })).reasoning_effort).toBe('high');
    expect(payload(new OpenAICompatClient({ ...base, modelName: 'qwen4-35b', reasoningEffort: effort })).reasoning_effort).toBe('high');
  });

  it('OpenAI-compatible omits the field when no effort is set', () => {
    expect(payload(new OpenAICompatClient({ ...base, modelName: 'gpt-oss:20b' })).reasoning_effort).toBeUndefined();
  });

  it('Responses passes xhigh through, lowers max to xhigh and keeps lower levels', () => {
    const effort = (value?: string) =>
      payload(new OpenAIResponsesClient({ ...base, endpoint: 'https://api.openai.com', modelName: 'gpt-5.4', reasoningEffort: value, apiKey: 'k' })).reasoning?.effort;
    expect(effort('xhigh')).toBe('xhigh');
    expect(effort('max')).toBe('xhigh');
    expect(effort('medium')).toBe('medium');
    expect(effort(undefined)).toBeUndefined();
  });
});
