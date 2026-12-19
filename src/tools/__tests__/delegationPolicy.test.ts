/**
 * Tests for single-level delegation policy: a sub-agent (depth >= 1) is a leaf and
 * must not see or call other agents.
 */

import { describe, it, expect } from 'vitest';
import { applyLeafDelegationPolicy } from '../../config/constants.js';

describe('single-level delegation policy', () => {
  describe('applyLeafDelegationPolicy', () => {
    it('keeps delegation tools for the root agent (depth 0)', () => {
      expect(applyLeafDelegationPolicy(['read', 'agent', 'sessions'], 0)).toEqual([
        'read',
        'agent',
        'sessions',
      ]);
    });

    it('strips delegation tools for a sub-agent (depth >= 1)', () => {
      expect(applyLeafDelegationPolicy(['read', 'agent', 'sessions', 'bash'], 1)).toEqual([
        'read',
        'bash',
      ]);
    });
  });
});
