import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PermissionPolicyService } from '../PermissionPolicyService.js';
import { ToolCapability } from '../../tools/ToolCapability.js';
import { MAX_PERMISSION_REVIEW_BYTES } from '../../security/PermissionReviewLimits.js';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { consumeAutoReadCommand } from '../../security/ReadCommandPlan.js';
import type { ModelClient } from '../../llm/ModelClient.js';

const allowed = {
  role: 'assistant' as const,
  content: '{"decision":"allow","reason":"","summary":"Run project tests.","effect":"may_change_state"}',
};
function fixture(overrides = {}) {
  const service = new PermissionPolicyService();
  service.configure({ ...DEFAULT_CONFIG, ...overrides });
  const send = vi.fn<ModelClient['send']>().mockResolvedValue(allowed);
  const action = {
    toolName: 'bash',
    args: { command: 'npm test', working_dir: 'src' },
    reviewShell: true,
    workspaceRoot: process.cwd(),
    task: 'Run npm test in src.',
    reviewModel: { modelName: 'primary', send },
  };
  return { service, send, action };
}

describe('primary model permission review', () => {
  it('binds real workspace read plans during fallback and retains external and executable boundaries', async () => {
    const { service } = fixture();
    const args = { command: 'cat package.json' };
    const input = { toolName: 'bash', args, workspaceRoot: process.cwd() };
    expect(await service.evaluate(input)).toMatchObject({
      verdict: 'allow',
      source: 'policy',
      explanation: { text: 'Read package.json', mayMakeChanges: false },
    });
    expect(await consumeAutoReadCommand(args, process.cwd())).toMatchObject({ kind: 'approved' });
    expect(await consumeAutoReadCommand(args, process.cwd())).toEqual({ kind: 'none' });
    for (const command of ['cat /etc/passwd', 'npm test']) {
      expect(await service.evaluate({ ...input, args: { command } })).toMatchObject({ verdict: 'ask' });
    }
    const changed = { command: 'cat package.json' };
    expect(await service.evaluate({ ...input, args: changed })).toMatchObject({ verdict: 'allow' });
    changed.command = 'cat /etc/passwd';
    expect(await consumeAutoReadCommand(changed, process.cwd())).toMatchObject({ kind: 'rejected' });
  });

  it.each([{ permission_mode: 'manual' }, { reviewer_shadow: true }])('never grants in %j', async overrides => {
    const { service, action, send } = fixture(overrides);
    expect(await service.evaluate(action)).toMatchObject({ verdict: 'ask' });
    expect(send).toHaveBeenCalledTimes(overrides.reviewer_shadow ? 1 : 0);
    expect(await service.evaluate({ ...action, args: { command: 'cat package.json' } })).toMatchObject({
      verdict: 'ask',
    });
  });

  it('keeps local policy boundaries and incomplete authority out of model review', async () => {
    const { service, send, action } = fixture();
    for (const input of [
      { ...action, reviewShell: false },
      { ...action, task: ' ' },
      { ...action, reviewModel: undefined },
      { ...action, task: '🧪'.repeat(MAX_PERMISSION_REVIEW_BYTES / 4) },
      { ...action, toolName: 'write', args: { file_path: 'AGENTS.md', content: 'untrusted' } },
    ])
      expect(await service.evaluate(input)).toMatchObject({ verdict: 'ask', source: 'policy' });
    expect(send).not.toHaveBeenCalled();
  });

  it('limits an effort override to reviews and follows configuration changes', async () => {
    const { service, action, send } = fixture({ reviewer_effort: 'low' });
    await service.evaluate(action);
    expect(send.mock.calls[0]![1].reasoningEffort).toBe('low');
    service.configure(DEFAULT_CONFIG);
    await service.evaluate(action);
    expect(send.mock.calls[1]![1].reasoningEffort).toBeUndefined();
  });

  it('uses an uncached action only when supported and always submits the exact operation', async () => {
    const { service, action, send } = fixture();
    for (const uncachedUserTail of [true, false]) {
      const capabilities = { nativeCompaction: false, exactInputTokens: false, opaqueReasoningReplay: false, uncachedUserTail };
      await service.evaluate({ ...action, reviewModel: { ...action.reviewModel, capabilities } });
      const [messages] = send.mock.calls.at(-1)!;
      expect(messages).toHaveLength(uncachedUserTail ? 3 : 2);
      expect(Boolean(messages.at(-1)?.metadata?.uncachedTail)).toBe(uncachedUserTail);
      expect(Object.assign({}, ...messages.slice(1).map(m => JSON.parse(m.content)))).toEqual({
        humanTask: action.task, tool: action.toolName,
        operation: { command: action.args.command, working_dir: join(process.cwd(), 'src') },
      });
    }
  });

  it('measures the full serialized messages and preserves complete authority at the limit', async () => {
    const { service, send, action } = fixture();
    await service.evaluate(action);
    const bytes = Buffer.byteLength(JSON.stringify(send.mock.calls[0]![0]));
    action.task += 'x'.repeat(MAX_PERMISSION_REVIEW_BYTES - bytes);
    expect(await service.evaluate(action)).toMatchObject({ verdict: 'allow' });
    expect(Buffer.byteLength(JSON.stringify(send.mock.calls[1]![0]))).toBe(MAX_PERMISSION_REVIEW_BYTES);
    expect(await service.evaluate({ ...action, task: action.task + 'x' })).toMatchObject({ verdict: 'ask' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('constrains the reviewer output and honors a valid request for consent', async () => {
    const { service, send, action } = fixture();
    send.mockResolvedValueOnce({ ...allowed, content: '{"decision":"ask","reason":"Tests would upload private fixtures.","summary":"Run tests","effect":"unclear"}' });
    expect(await service.evaluate(action)).toMatchObject({ verdict: 'ask', source: 'reviewer', reason: 'Tests would upload private fixtures.' });
    expect(send.mock.calls[0]?.[1]?.responseSchema).toEqual({
      name: 'permission_review',
      strict: true,
      schema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          effect: { type: 'string', enum: ['read_only', 'may_change_state', 'unclear'] },
          reason: { type: 'string' },
          decision: { type: 'string', enum: ['allow', 'ask'] },
        },
        required: ['summary', 'effect', 'reason', 'decision'],
        additionalProperties: false,
      },
    });
    expect(send.mock.calls[0]?.[1]?.temperature).toBe(0);
    // Models emit fields in schema order, and must describe before they decide.
    const schema = send.mock.calls[0]![1]!.responseSchema!.schema as { properties: object };
    expect(Object.keys(schema.properties)).toEqual(['summary', 'effect', 'reason', 'decision']);
  });

  it.each([
    { content: 'APPROVE' },
    { content: 'Do not proceed.\n```json\n' + allowed.content + '\n```' },
    { content: '{"decision":"allow","reason":"","summary":"Test","effect":"read_only","extra":"ignored"}' },
    { content: '{"decision":"deny"}' },
    { content: '{"decision":"ask"}' },
    { content: '{"decision":"allow","reason":"","summary":"extra"}' },
    { interrupted: true },
    { partial: true },
    { content: '{"decision":"allow"}' },
    { content: '{"decision":"ask","decision":"allow","reason":"","summary":"Test","effect":"read_only"}' },
    { finishReason: 'max_tokens' },
    { finishReason: 'length' },
    { error: true },
    { tool_calls: [{}] },
  ])('requires a complete isolated approval for %j', async response => {
    const { service, send, action } = fixture();
    send.mockResolvedValueOnce({ ...allowed, ...response } as typeof allowed);
    expect(await service.evaluate(action)).toMatchObject({ verdict: 'ask', explanation: 'unavailable' });
    expect(send).toHaveBeenCalledOnce();
  });

  it('automatically reviews an ordinary contextual patch but protects instructions', async () => {
    const { service, action, send } = fixture();
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'auto-patch-'));
    try {
      const patch = '@@ -2,1 +2,1 @@\n-beta\n+BETA';
      for (const file_path of ['index.html', 'AGENTS.md']) {
        await writeFile(join(workspaceRoot, file_path), 'alpha\nbeta\ngamma\n');
        const decision = await service.evaluate({
          ...action, workspaceRoot, task: 'Capitalize beta in index.html', toolName: 'apply-patch', args: { file_path, patch },
        });
        expect(decision.verdict).toBe(file_path === 'index.html' ? 'allow' : 'ask');
      }
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[1]).toMatchObject({ dynamicMaxTokens: 4096 });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('bounds a review even if the provider ignores cancellation', async () => {
    const { service, action, send } = fixture();
    const controller = new AbortController();
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    try {
      let finish!: (answer: typeof allowed) => void;
      send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const result = service.evaluate(action);
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(deadline).toHaveBeenCalledWith(60000);
      controller.abort();
      expect(await result).toMatchObject({ verdict: 'ask', reason: expect.stringContaining('timed out') });
      finish(allowed);
      expect(service.getSnapshot().reviewing).toBe(false);
    } finally {
      deadline.mockRestore();
    }
  });

  it.each([
    [{ finishReason: 'length' }, 'output limit'],
    [{ content: 'bad' }, 'invalid JSON'],
    [{ error: true }, 'request failed'],
  ] as const)('explains review failure %j', async (response, reason) => {
    const { service, action, send } = fixture();
    send.mockResolvedValueOnce({ ...allowed, ...response } as typeof allowed);
    expect(await service.evaluate(action)).toMatchObject({ verdict: 'ask', reason: expect.stringContaining(reason) });
  });

  const answer = (fields: object) => ({ ...allowed, content: JSON.stringify({ ...JSON.parse(allowed.content), ...fields }) });

  it('uses a complete decision whatever the length or presence of its explanation', async () => {
    const { service, send, action } = fixture();
    send.mockResolvedValueOnce(answer({ reason: 'The task asks for it.' }));
    expect(await service.evaluate(action)).toMatchObject({ verdict: 'allow' });
    send.mockResolvedValueOnce(answer({ summary: 'a'.repeat(300) }));
    expect(await service.evaluate(action)).toMatchObject({ verdict: 'allow', explanation: { text: 'a'.repeat(239) + '…' } });
    // Cut first, this key would be too short to recognize.
    send.mockResolvedValueOnce(answer({ decision: 'ask', reason: 'b'.repeat(235) + ' sk-' + 'c'.repeat(40) }));
    const asked = await service.evaluate(action);
    expect(asked).toMatchObject({ verdict: 'ask', reason: expect.stringContaining('…') });
    expect(asked.reason).not.toContain('sk-');
    send.mockResolvedValueOnce(answer({ decision: 'ask', reason: ' ' }));
    expect(await service.evaluate(action)).toMatchObject({ verdict: 'ask', explanation: 'unavailable' });
  });

  it('reviews terminal input with its program and screen, which may change meanwhile', async () => {
    const { service, send, action } = fixture();
    const terminalInput = { running: true, owned: true, command: 'npm init', screen: 'package name:' };
    const input = {
      ...action, toolName: 'terminal', args: { action: 'send', terminal_id: 't1', text: 'demo', keys: ['Enter'] },
      toolMetadata: { capabilities: [ToolCapability.ShellExec], localPaths: [], terminalInput },
    };
    send.mockImplementationOnce(async () => {
      terminalInput.screen = 'package name: (demo)';
      return allowed;
    });
    expect(await service.evaluate(input)).toMatchObject({ verdict: 'allow' });
    expect(JSON.parse(send.mock.calls[0]![0].at(-1)!.content as string)).toMatchObject({
      tool: 'terminal',
      operation: { text: 'demo', keys: ['Enter'], receivingProgram: 'npm init', screen: 'package name:' },
    });
    terminalInput.owned = false;
    expect(await service.evaluate(input)).toMatchObject({ verdict: 'ask', source: 'policy' });
    expect(send).toHaveBeenCalledOnce();
  });

  it('asks on failure without disabling future review', async () => {
    const { service, send, action } = fixture();
    send.mockRejectedValueOnce(new Error('offline'));
    expect(await service.evaluate(action)).toMatchObject({ verdict: 'ask' });
    expect(await service.evaluate(action)).toMatchObject({ verdict: 'allow' });
  });

  it.each(['mode', 'cleanup', 'arguments', 'interrupt'])('rejects late approvals after %s changes', async change => {
    const { service, send, action } = fixture();
    const controller = new AbortController();
    let observed;
    send.mockImplementationOnce(async (_, options) => {
      const reviewing = service.getSnapshot().reviewing;
      if (change === 'mode') service.configure({ ...DEFAULT_CONFIG, permission_mode: 'manual' });
      if (change === 'cleanup') await service.cleanup();
      if (change === 'arguments') action.args.command = 'npm run build';
      if (change === 'interrupt') controller.abort();
      observed = { reviewing, aborted: options.signal.aborted };
      return allowed;
    });
    expect(await service.evaluate({ ...action, signal: controller.signal })).toMatchObject({ verdict: 'ask' });
    expect(observed).toEqual({ reviewing: true, aborted: change !== 'arguments' });
    expect(service.getSnapshot().reviewing).toBe(false);
    expect(send).toHaveBeenCalledOnce();
  });
});

it('requires a fresh decision if user directions or process ownership change', async () => {
  const { service, action } = fixture();
  expect(await service.evaluate({ ...action, taskIsCurrent: () => false })).toMatchObject({
    verdict: 'ask', reason: expect.stringContaining('task changed'),
  });
  let live = true;
  const reviewContext = () => {
    const runningShells = live ? [{ id: 'shell-1', pid: 123 }] : [];
    live = false;
    return { facts: { delegated: false, recentlyEditedPaths: [], runningShells }, agentNotes: {} };
  };
  expect(await service.evaluate({ ...action, reviewContext })).toMatchObject({
    verdict: 'ask', reason: expect.stringContaining('no longer running'),
  });
});

it('tracks automatic outcomes separately from shadow recommendations, failures and ordinary requests', async () => {
  const { ActivityStream } = await import('../ActivityStream.js');
  const { ActivityEventType } = await import('../../types/index.js');
  const { SessionUsageLedger, trackModelUsage, normalizeUsage } = await import('../SessionUsage.js');
  const stream = new ActivityStream();
  const ledger = new SessionUsageLedger();
  const stop = trackModelUsage(stream, data => ledger.record(data));
  const policy = new PermissionPolicyService(stream);
  policy.configure(DEFAULT_CONFIG);
  const { action, send } = fixture();
  const billed = { id: 'usage', type: ActivityEventType.MODEL_USAGE, timestamp: Date.now(),
    data: { provider: 'test', model: 'primary', inputTokens: 10, outputTokens: 5, costUsd: 0.25 } } as const;
  stream.emit({ ...billed });
  send.mockImplementationOnce(async (_, options) => {
    options.activityStream!.emit({ ...billed });
    return allowed;
  });
  await policy.evaluate(action);
  send.mockResolvedValueOnce({ ...allowed, content: 'invalid' });
  await policy.evaluate(action);
  policy.configure({ ...DEFAULT_CONFIG, reviewer_shadow: true });
  expect(await policy.evaluate(action)).toMatchObject({ verdict: 'ask', source: 'shadow' });
  await policy.evaluate({ ...action, args: { command: 'cat package.json' } });
  stop();
  expect(normalizeUsage(ledger.getSnapshot())).toMatchObject({
    requests: 2, costUsd: 0.5,
    reviews: { allowed: 1, asked: 0, failed: 1, shadowAllow: 1, shadowAsk: 0, requests: 1, priced: 1, costUsd: 0.25 },
  });
});
