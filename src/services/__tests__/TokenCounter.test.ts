import { countTokens } from '@anthropic-ai/tokenizer';
import { describe, expect, it, vi } from 'vitest';
import { TokenCounter } from '../TokenCounter.js';

describe('TokenCounter', () => {
  it('preserves the official tokenizer count', () => {
    const counter = new TokenCounter();
    const samples = [
      'hello world',
      'const answer = 42;',
      'Ｆｕｌｌ－ｗｉｄｔｈ text is normalized',
      JSON.stringify({ tool: 'read', path: '/tmp/example.ts' }),
    ];

    for (const sample of samples) {
      expect(counter.count(sample)).toBe(countTokens(sample));
    }
  });

  it('constructs one tokenizer across repeated field-level counts', () => {
    const tokenizer = {
      encode: vi.fn((text: string) => new Uint32Array(text.length)),
    };
    const factory = vi.fn(() => tokenizer as any);
    const counter = new TokenCounter(factory);

    expect(counter.count('one')).toBe(3);
    expect(counter.count('two')).toBe(3);
    expect(counter.count('three')).toBe(5);
    expect(factory).toHaveBeenCalledOnce();
    expect(tokenizer.encode).toHaveBeenCalledTimes(3);
  });
});
