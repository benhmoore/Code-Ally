import OpenAI from 'openai';
import { isOpenAIEndpoint } from '../config/providers.js';

export function apiBase(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/, '');
  return /\/v1$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

export function openAIClient(endpoint: string, key: string | null | undefined, timeout: number): OpenAI {
  const official = isOpenAIEndpoint(endpoint);
  const apiKey = key || (official && process.env.OPENAI_API_KEY?.trim());
  if (!apiKey) throw new Error(official
    ? 'Enter an API key or set OPENAI_API_KEY'
    : 'Enter an API key for this custom Responses endpoint');
  return new OpenAI({
    baseURL: apiBase(endpoint),
    apiKey,
    adminAPIKey: null,
    ...(!official && { organization: null, project: null }),
    maxRetries: 0,
    timeout,
  });
}
