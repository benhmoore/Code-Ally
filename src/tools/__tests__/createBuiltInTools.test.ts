import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { createBuiltInTools } from '../createBuiltInTools.js';
import { ToolManager } from '../ToolManager.js';

describe('createBuiltInTools', () => {
  it('is the canonical ordered runtime catalog', () => {
    const tools = createBuiltInTools(new ActivityStream(), DEFAULT_CONFIG);

    expect(tools.map(tool => tool.name)).toEqual([
      'bash', 'bash-output', 'kill-shell', 'terminal', 'cancel-agent', 'wait', 'watch',
      'complete-objective', 'objective-state', 'block-objective', 'reconcile-effect', 'read', 'read-checkpoint', 'read-history', 'write',
      'apply-patch', 'glob', 'grep', 'ls', 'tool-search', 'tree', 'agent',
      'list-models', 'send-message', 'cleanup-call', 'todo-write', 'sessions',
      'lint', 'format', 'stage-changes', 'ask-user-question', 'web-fetch', 'web-search',
      'skill', 'memory', 'scheduled-tasks', 'enter-plan-mode', 'exit-plan-mode',
      'write-plan', 'mcp-setup',
    ]);
  });

  it('produces the expected interactive Ally schema surface', () => {
    const manager = new ToolManager(createBuiltInTools(new ActivityStream(), DEFAULT_CONFIG));
    const definitions = manager.getFunctionDefinitions(
      ['complete-objective', 'objective-state', 'block-objective', 'reconcile-effect'],
    );

    expect(definitions).toHaveLength(36);
    expect(definitions.map(definition => definition.function.name)).toContain('web-search');
    expect(definitions.map(definition => definition.function.name)).toContain('memory');
    expect(definitions.map(definition => definition.function.name)).toContain('apply-patch');
    expect(definitions.map(definition => definition.function.name)).not.toContain('edit');
    expect(definitions.map(definition => definition.function.name)).not.toContain('line-edit');

    const bashDescription = definitions.find(definition => definition.function.name === 'bash')
      ?.function.description;
    expect(bashDescription).toContain('Do not create, delete, overwrite, or rewrite project source files');
  });

  it('lets the main assistant and task delegates reach search validation directly', async () => {
    const manager = new ToolManager(createBuiltInTools(new ActivityStream(), DEFAULT_CONFIG));
    for (const name of ['ally', 'task']) {
      const result = await manager.executeTool('web-search', { query: '' }, 'search-' + name, false, undefined, false, false, name);
      expect(result.error).toContain('query parameter');
    }
  });

  it('keeps todo calls minimal by deriving display text internally', () => {
    const manager = new ToolManager(createBuiltInTools(new ActivityStream(), DEFAULT_CONFIG));
    const definition = manager.getFunctionDefinitions()
      .find(item => item.function.name === 'todo-write');
    const item = (definition?.function.parameters.properties as any)?.todos?.items;

    expect(item?.required).toEqual(['content', 'status']);
    expect(item?.properties).not.toHaveProperty('activeForm');
  });
});
