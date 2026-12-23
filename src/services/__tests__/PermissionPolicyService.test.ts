import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PermissionPolicyService } from '../PermissionPolicyService.js';
import { MAX_PERMISSION_REVIEW_BYTES } from '../../security/PermissionReviewLimits.js';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { consumeAutoReadCommand } from '../../security/ReadCommandPlan.js';
import type { ModelClient } from '../../llm/ModelClient.js';

const allowed = {
  role: 'assistant' as const,
  content: '{"decision":"allow","summary":"Run project tests.","effect":"may_change_state"}',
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
    send.mockResolvedValueOnce({ ...allowed, content: '{"decision":"ask","summary":"Run tests","effect":"unclear"}' });
    expect(await service.evaluate(action)).toMatchObject({ verdict: 'ask', source: 'reviewer' });
    expect(send.mock.calls[0]?.[1]?.responseSchema).toEqual({
      name: 'permission_review',
      strict: true,
      schema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          effect: { type: 'string', enum: ['read_only', 'may_change_state', 'unclear'] },
          decision: { type: 'string', enum: ['allow', 'ask'] },
        },
        required: ['summary', 'effect', 'decision'],
        additionalProperties: false,
      },
    });
    expect(send.mock.calls[0]?.[1]?.temperature).toBe(0);
    // Models emit fields in schema order, and must describe before they decide.
    const schema = send.mock.calls[0]![1]!.responseSchema!.schema as { properties: object };
    expect(Object.keys(schema.properties)).toEqual(['summary', 'effect', 'decision']);
  });

  it.each([
    { content: 'APPROVE' },
    { content: 'Do not proceed.\n```json\n' + allowed.content + '\n```' },
    { content: '{"decision":"allow","summary":"Test","effect":"read_only","extra":"ignored"}' },
    { content: '{"decision":"deny"}' },
    { content: '{"decision":"ask"}' },
    { content: '{"decision":"allow","summary":"extra"}' },
    { interrupted: true },
    { partial: true },
    { content: '{"decision":"allow"}' },
    { content: '{"decision":"ask","decision":"allow","summary":"Test","effect":"read_only"}' },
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
