import React from 'react';
import { expect, it } from 'vitest';
import { stripAnsi } from '@utils/terminalText.js';
import type { ToolCallTreeNode } from '@shared/index.js';
import { renderToString } from '../../components/__tests__/helpers/keys.js';
import { AgentState } from '../../components/AgentState.js';
import { GLYPHS, MOTION } from '../../theme/glyphs.js';
import { GroupView } from '../GroupView.js';
import { groupOf } from './helpers/groupOf.js';

it('moves the scan from the summary to the executing child when opened', () => {
  const call: ToolCallTreeNode = { id: 'a', toolName: 'grep', arguments: {}, status: 'executing', startTime: Date.now() };
  const group = groupOf([call, { ...call, id: 'b', status: 'success' }]);
  const draw = (open: boolean) => stripAnsi(renderToString(<GroupView group={group} open={open} width={60}/>));
  expect(MOTION.scan).toContain(draw(false)[0]);
  const expanded = draw(true);
  expect(expanded[0]).toBe(GLYPHS.waiting);
  expect([...expanded].filter(c => MOTION.scan.includes(c))).toHaveLength(1);
});

it('distinguishes stopping agents from running and completed agents', () => {
  expect(MOTION.stop).toContain(stripAnsi(renderToString(<AgentState status="running" stopping/>)));
  expect(stripAnsi(renderToString(<AgentState status="done" stopping/>))).toBe(GLYPHS.done);
});
