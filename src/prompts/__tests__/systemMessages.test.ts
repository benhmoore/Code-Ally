import { describe, expect, it, vi } from 'vitest';
import { getAgentSystemPrompt, getDynamicContextBlock, getMainSystemPrompt } from '../systemMessages.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';

describe('systemMessages', () => {
  it.each(['quick', 'medium', 'very thorough', 'uncapped'])('keeps delegated task guidance executable at %s thoroughness', async (thoroughness) => {
    const prompt = await getAgentSystemPrompt({
      agentSystemPrompt: 'Explore the requested code.',
      taskPrompt: 'Locate the request handler.',
      thoroughness,
    });
    expect(prompt).toContain('do not delegate');
    expect(prompt).not.toContain('**Delegation**');
    expect(prompt).not.toContain('explore()');
    expect(prompt).not.toContain('delegate details');
    expect(prompt).toContain('Thoroughness: ' + thoroughness);
  });

  it('keeps interactive and unattended guidance distinct through named options', async () => {
    const interactive = await getMainSystemPrompt();
    const unattended = await getMainSystemPrompt({ isOnceMode: true, reasoningEffort: 'high' });
    expect(interactive).not.toContain('Single Response Run');
    expect(unattended).toContain('Single Response Run');
    expect(unattended).not.toContain('Scheduled Task Run');
    expect(unattended).toContain('- Reasoning: high');
  });

  it('keeps specialized identity, task, and reasoning in their own fields', async () => {
    const prompt = await getAgentSystemPrompt({
      agentSystemPrompt: 'Review correctness without editing.',
      taskPrompt: 'Inspect transaction isolation.',
      reasoningEffort: 'medium',
    });
    expect(prompt).toContain('**Primary Identity:**\nReview correctness without editing.');
    expect(prompt).toContain('**Current Task:**\nInspect transaction isolation.');
    expect(prompt).toContain('- Reasoning: medium');
    expect(prompt).toContain('**Return to parent**');
  });

  it('adds unattended scheduled run guidance without task-specific behavior', async () => {
    const prompt = await getMainSystemPrompt({
      isOnceMode: true,
      isScheduledRun: true,
      scheduledTaskId: 'sched-123',
    });

    expect(prompt).toContain('Scheduled Task Run');
    expect(prompt).toContain('sched-123');
    expect(prompt).toContain('Do not ask follow-up questions');
    expect(prompt).toContain('scheduled_<task-id>_<timestamp>');
    expect(prompt).not.toContain('Single Response Run');
    expect(prompt).not.toContain('Hello World');
    expect(prompt).not.toContain('alert()');
  });

  it('uses the ablation-selected stable prompt prefix', async () => {
    const prompt = await getMainSystemPrompt({ reasoningEffort: 'low' });

    expect(prompt.startsWith(`You are Ally, a coding assistant. Complete the request with the fewest correct operations.

Tool rules:
- Choose the narrowest tool that directly matches the operation.
- Read edit targets first unless a patch includes unique, exact unchanged context.
- When scope is unknown, search or list first; when the target is known, read only the required ranges.
- Batch related reads only when their combined output will fit the available budget. Do not reread whole files merely to orient.
- After a checkpoint, trust its carried state and query only a specific missing fact needed by the next action.
- Once evidence supports the next edit or verification, act and use build/test feedback for narrow follow-up.
- Treat self-authored plans, contracts, and tests as fallible interpretations of the original request. Resolve conflicts against the user's requirements, correcting generated documents and tests together with the implementation. Passing tests alone does not prove the request is satisfied.
- Use agent for self-contained work. Set read_only=true for research, analysis and planning. Ask for compact conclusions, exact symbols or locations, or an independently verifiable change.
- Never ask a delegate to dump whole files or large tool outputs.
- For different independent operations, emit separate native tool calls in one response.
- Do not call unrelated tools or describe a tool call instead of making it.`)).toBe(true);
  });

  it('renders volatile context deterministically with an injected clock and zone', async () => {
    const context = await getDynamicContextBlock({
      now: new Date('2026-08-17T14:08:36.000Z'),
      timeZone: 'America/Chicago',
    });

    expect(context).toBe(`**Current Context:**
- Current Local Time: Monday, August 17, 2026 at 9:08:36 AM CDT
- Current Time Zone: America/Chicago
- Current UTC Time: 2026-08-17 14:08:36Z`);
  });

  it('omits an otherwise-empty volatile block on ordinary coding turns', async () => {
    await expect(getDynamicContextBlock({ includeTime: false })).resolves.toBe('');
  });

  it('renders only the current todo state in volatile context', async () => {
    let todoContext: string | null = null;
    const registrySpy = vi.spyOn(ServiceRegistry, 'getInstance').mockReturnValue({
      hasService: (name: string) => name === 'todo_manager',
      get: (name: string) => name === 'todo_manager'
        ? {
            generateActiveContext: () => todoContext,
            logTodosIfChanged: vi.fn(),
          }
        : null,
    } as any);

    try {
      const empty = await getDynamicContextBlock({ includeTodos: true, includeTime: false });
      expect(empty).toContain('Todo list empty');

      todoContext = 'Current task: Build parser (1/3 completed)';
      const active = await getDynamicContextBlock({ includeTodos: true, includeTime: false });
      expect(active).toContain(todoContext);
      expect(active).not.toContain('Todo list empty');
    } finally {
      registrySpy.mockRestore();
    }
  });
  it('keeps the cached system prompt byte-stable while todos, plan mode and background tasks change', async () => {
    // Prompt-cache prefix: these states belong to the volatile block, never the system message.
    const state = { todos: null as string | null, plan: false, tasks: [] as unknown[] };
    const registrySpy = vi.spyOn(ServiceRegistry, 'getInstance').mockReturnValue({
      hasService: () => false,
      getSkillManager: () => null,
      get: (name: string) => ({
        todo_manager: { generateActiveContext: () => state.todos, logTodosIfChanged: vi.fn() },
        plan_mode_manager: { isActive: () => state.plan, hasPlan: () => false },
        background_task_registry: { list: () => state.tasks },
      } as Record<string, unknown>)[name] ?? null,
    } as any);
    try {
      const baseline = await getMainSystemPrompt({ reasoningEffort: 'high' });
      state.todos = 'Current task: Build parser (1/3 completed)';
      state.plan = true;
      state.tasks = [{ kind: 'shell', status: 'running' }];
      expect(await getMainSystemPrompt({ reasoningEffort: 'high' })).toBe(baseline);
    } finally {
      registrySpy.mockRestore();
    }
  });
});

describe('context sections', () => {
  it('render to exactly the text getContextInfo has always produced', async () => {
    const { getContextInfo, getContextSections, renderContextSections } = await import('../systemMessages.js');
    for (const options of [{}, { reasoningEffort: 'high' }, { includeProjectInstructions: false, reasoningEffort: 'low' }]) {
      const sections = await getContextSections(options);
      expect(renderContextSections(sections)).toBe(await getContextInfo(options));
    }
    const sections = await getContextSections({ reasoningEffort: 'high' });
    const text = renderContextSections(sections);
    expect(text.startsWith(`\n- Working Directory: ${process.cwd()}`)).toBe(true);
    expect(text).toMatch(/\n- Operating System: .+\n- Node Version: v[\d.]+\n- Reasoning: high/);
    expect(new Set(sections.map(section => section.name)).size).toBe(sections.length);
  });

  it('keep the byte layout of every section for representative inputs', async () => {
    const { renderContextSections } = await import('../systemMessages.js');
    expect(renderContextSections([
      { name: 'working directory', text: '\n- Working Directory: /w' },
      { name: 'git', text: ' (git repository, branch: b)' },
      { name: 'additional directories', text: '\n- Additional Directories:\n  - /a' },
      { name: 'environment', text: '\n- Operating System: os\n- Node Version: v1' },
      { name: 'reasoning effort', text: '' },
    ])).toBe('\n- Working Directory: /w (git repository, branch: b)\n- Additional Directories:\n  - /a\n- Operating System: os\n- Node Version: v1');
  });
});
