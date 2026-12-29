import { describe, expect, it } from 'vitest';
import {
  createRuntimeCoreToolDefinitions,
  createRuntimeCoreToolDefinitionsForContext,
  describeToolProfile,
  normalizeProviderToolDefinitions,
  ROOT_TOOL_CONTEXT,
} from '../runtimeToolProfiles.js';

describe('runtime tool profiles', () => {
  it('captures the real interactive Ally core surface with stable metadata', () => {
    const definitions = createRuntimeCoreToolDefinitions();
    const profile = describeToolProfile(definitions);

    expect(profile.count).toBe(9);
    expect(profile.names).toContain('memory');
    expect(profile.names).toContain('read');
    expect(profile.names).toContain('tool-search');
    expect(profile.names).not.toContain('ask-user-question');
    expect(profile.names).not.toContain('write-agent');
    expect(profile.names).not.toContain('bash-output');
    expect(profile.names).not.toContain('line-edit');
    expect(profile.names).not.toContain('edit');
    expect(profile.names).toContain('apply-patch');
    expect(profile.names).not.toContain('agent-ask');
    expect(profile.names).not.toContain('cleanup-call');
    expect(profile.characters).toBeGreaterThan(6_000);
    expect(profile.estimatedTokens).toBeGreaterThan(1_500);
    // Includes about 160 tokens for retrying a rejected patch by sending only its corrected hunks.
    expect(profile.estimatedTokens).toBeLessThan(2_600);
    expect(profile.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('normalizes chat and Responses tool shapes from captured requests', () => {
    const parameters = { type: 'object', properties: {} };
    const definitions = normalizeProviderToolDefinitions([
      { type: 'function', function: { name: 'chat-tool', description: 'Chat', parameters } },
      { type: 'function', name: 'responses-tool', description: 'Responses', parameters },
    ]);

    expect(definitions.map(item => item.function.name)).toEqual(['chat-tool', 'responses-tool']);
    expect(definitions[1]?.function.parameters).toEqual(parameters);
  });

  it('activates intent-specific schemas without changing the canonical catalog', () => {
    const definitions = createRuntimeCoreToolDefinitionsForContext({
      ...ROOT_TOOL_CONTEXT,
      latestUserText: 'What did we decide in the last session?',
    }, undefined, ['sessions']);
    expect(definitions.map(item => item.function.name)).toContain('sessions');
    expect(definitions).toHaveLength(10);
  });
});
