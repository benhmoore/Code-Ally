import { describe, expect, it } from 'vitest';
import { resolvePromptStabilityMode } from '../promptStability.js';

describe('resolvePromptStabilityMode', () => {
  it('auto follows the transport capability; explicit values win', () => {
    expect(resolvePromptStabilityMode(undefined, true)).toBe('stable');
    expect(resolvePromptStabilityMode('auto', true)).toBe('stable');
    expect(resolvePromptStabilityMode('auto', false)).toBe('adaptive');
    expect(resolvePromptStabilityMode('auto', undefined)).toBe('adaptive');
    expect(resolvePromptStabilityMode('stable', false)).toBe('stable');
    expect(resolvePromptStabilityMode('adaptive', true)).toBe('adaptive');
  });
});

