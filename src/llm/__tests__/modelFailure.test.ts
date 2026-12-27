import { describe, expect, it } from 'vitest';
import { createHttpResponseError, RetryBudgetExceededError, RetryDeadlineExceededError } from '../httpTransport.js';
import { brokenReply, explainModelFailure, ModelRequestError } from '../modelFailure.js';

const SERVER = 'http://fixture.invalid:1';
const coded = (code: string, message = 'connect failed') => Object.assign(new Error(message), { code });
const fetchFailed = (cause?: unknown) => new TypeError('fetch failed', { cause });
const START = 'Start the server, or choose another with /config setup.';
const AGAIN = 'Send the message again, or look at the log of the server.';

describe('explainModelFailure', () => {
  it.each([
    ['a server that is down', fetchFailed(coded('ECONNREFUSED')), `Could not reach ${SERVER}: connection refused. ${START}`],
    ['the same after several attempts', new RetryBudgetExceededError(fetchFailed(coded('ECONNREFUSED'))), `Could not reach ${SERVER}: connection refused. ${START}`],
    ['the same out of time', new RetryDeadlineExceededError(1000, new RetryBudgetExceededError(fetchFailed(coded('ENOTFOUND')))), `Could not reach ${SERVER}: no such host. ${START}`],
    ['a cause nobody knows', fetchFailed(new Error('unknown scheme')), `Could not reach ${SERVER}: unknown scheme. ${START}`],
    ['an SDK that could not connect', Object.assign(new Error('Connection error.'), { name: 'APIConnectionError', cause: fetchFailed(coded('ECONNRESET')) }),
      `Could not reach ${SERVER}: the connection was closed. ${START}`],
    ['a server that went quiet', new RetryBudgetExceededError(new Error('Stream progress timeout - no model output received')), `${SERVER} gave no answer in time. ${AGAIN}`],
    ['no time left', new RetryDeadlineExceededError(1000, undefined), `${SERVER} gave no answer in time. ${AGAIN}`],
    ['an answer that is no JSON', new SyntaxError('Unexpected token <'), `${SERVER} gave an answer that Ally could not use: Unexpected token <`],
  ])('explains %s', (_, error, text) => expect(explainModelFailure(error, SERVER)).toBe(text));

  it.each([
    [429, '{"error":"provider limit"}', 'HTTP 429: provider limit. Wait until the limit resets, or choose another model with /model.'],
    [401, '{"error":{"message":"Bad key."}}', 'HTTP 401: Bad key. Check the API key with /connections.'],
    [404, '', 'HTTP 404. Choose a model that the server has with /model.'],
    [500, 'model "a" not found', 'HTTP 500: model "a" not found. Choose a model that the server has with /model.'],
    [502, '<html>\n<title>Bad gateway</title>', `HTTP 502. ${AGAIN}`],
    [400, 'line one\nline two', 'HTTP 400: line one line two. Choose another model with /model, or look at the log of the server.'],
  ])('tells what a server answered with %i and %j', (status, body, text) => {
    const error = createHttpResponseError(status, body);
    expect(explainModelFailure(new RetryDeadlineExceededError(1000, new RetryBudgetExceededError(error)), SERVER)).toBe(`${SERVER} answered with ${text}`);
    // The official SDKs name the status differently.
    expect(explainModelFailure(Object.assign(new Error(`${status} ${body}`), { status }), SERVER)).toBe(`${SERVER} answered with ${text}`);
  });

  it('explains a streamed key limit without showing the account link', () => {
    const error = new Error('Your API key has reached its configured spend limit. Update your limit at https://example.org/key_private?target_org_id=private');
    const text = explainModelFailure(error, 'https://api.openai.com');
    expect(text).toContain('API key reached its spending limit');
    expect(text).toContain('/connections');
    expect(text + brokenReply(error)).not.toMatch(/private|https|could not use/);
  });

  it.each([
    ['api_key_spend_limit_exceeded', 'API key'],
    ['project_spend_limit_exceeded', 'project'],
    ['organization_spend_limit_exceeded', 'organization'],
    ['organization_usage_limit_exceeded', 'quota'],
    ['credit_balance_exhausted', 'credits'],
  ])('uses the specific OpenAI code %s before the broader quota type', (code, detail) => {
    const error = createHttpResponseError(429, JSON.stringify({ error: { code, type: 'insufficient_quota' } }));
    expect(error.retryable).toBe(false);
    expect(explainModelFailure(new Error('wrapped', { cause: error }), 'https://api.openai.com')).toContain(detail);
  });

  it('handles Anthropic billing errors in a stream and over HTTP', () => {
    for (const error of [{ status: 402 }, { error: { error: { type: 'billing_error' } } }]) {
      expect(explainModelFailure(error, 'https://api.anthropic.com')).toMatch(/Anthropic.*billing/);
    }
    expect(explainModelFailure(new Error('Your credit balance is too low'), 'https://api.anthropic.com')).toMatch(/Anthropic.*Add credits/);
  });

  it('keeps keys and a cause that contains itself out of it', () => {
    const key = `sk-${'a'.repeat(24)}`;
    expect(explainModelFailure(createHttpResponseError(401, `Incorrect API key provided: ${key}`), 'http://user:secret@fixture.invalid')).not.toMatch(/sk-a|secret/);
    const cyclic = new Error('around');
    cyclic.cause = cyclic;
    expect(explainModelFailure(cyclic, SERVER)).toBe(`${SERVER} gave an answer that Ally could not use: around`);
    expect(new ModelRequestError(cyclic, SERVER)).toMatchObject({ cause: cyclic });
  });

  it('says why a reply broke off', () => {
    expect(brokenReply(new TypeError('terminated', { cause: coded('UND_ERR_SOCKET', 'other side closed') }))).toBe('the connection was closed');
    expect(brokenReply(new Error('Stream read timeout - no data received'))).toBe('no answer in time');
  });
});
