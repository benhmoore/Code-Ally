import { describe, expect, it, vi } from 'vitest';
import {
  clearTerminalPreservingInk,
} from '../AppContext.js';
describe('AppContext terminal clearing', () => {
  it('routes the clear sequence through Ink-aware output', () => {
    const write = vi.fn();
    clearTerminalPreservingInk(write);
    expect(write).toHaveBeenCalledWith('\x1B[2J\x1B[3J\x1B[H');
  });
});
