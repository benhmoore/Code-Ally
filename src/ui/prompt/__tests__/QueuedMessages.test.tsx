import React from 'react';
import { expect, it } from 'vitest';
import type { PendingConversationInput } from '@services/ConversationInputQueue.js';
import { mount, Owner } from '../../components/__tests__/helpers/keys.js';
import { QueuedMessages } from '../QueuedMessages.js';

const queued = (count: number, status?: PendingConversationInput['status']) =>
  Array.from({ length: count }, (_, index) => ({ id: `${index}`, text: `message\n${index + 1}`, ...(status && { status }) }));

async function lines(inputs: PendingConversationInput[], { rows = 34, columns = 100, promptEmpty = true } = {}) {
  const press = mount(<><Owner scope="composer"/><QueuedMessages inputs={inputs} promptEmpty={promptEmpty}/></>, { columns, rows });
  await press();
  return press.frame().split('\n').map(line => line.trim()).filter(Boolean);
}

it('lists what waits, one row each', async () => {
  expect(await lines(queued(2))).toEqual([expect.stringMatching(/^2 queued messages\s+↑ select · alt\+↑ edits the last$/), '↳ message 1', '↳ message 2']);
  expect(await lines(queued(1))).toEqual([expect.stringMatching(/^1 queued message /), '↳ message 1']);
  expect(await lines([])).toEqual([]);
});

it('says that it is paused, and what sends it', async () => {
  const [header] = await lines(queued(2, 'paused'));
  expect(header).toMatch(/^2 queued messages · paused\s+enter sends · ↑ select · alt\+↑ edits the last$/);
  // The keys are about what is written then.
  expect((await lines(queued(2, 'paused'), { promptEmpty: false }))[0]).toBe('2 queued messages · paused');
});

it('keeps both sending and selection discoverable on a narrow screen', async () => {
  const [header] = await lines(queued(2, 'paused'), { rows: 16, columns: 44 });
  expect(header).toMatch(/^2 paused\s+enter sends · ↑ select$/);
  const press = mount(<><Owner scope="queued"/>
    <QueuedMessages inputs={queued(3, 'paused')} promptEmpty selectedId="1"/></>, { rows: 12, columns: 40 });
  await press();
  expect(press.frame()).toContain('ctrl+c drop · enter edit · esc');
});

it('says when messages were never sent', async () => {
  expect((await lines(queued(2, 'not_sent')))[0]).toMatch(/^2 messages not sent/);
});

it('counts what does not fit', async () => {
  expect((await lines(queued(7))).at(-1)).toBe('↓ 3 more');
  const short = await lines(queued(7), { rows: 16, columns: 44 });
  expect(short).toHaveLength(4);
  expect(short.at(-1)).toBe('↓ 5 more');
  expect(await lines(queued(7), { rows: 12, columns: 40 })).toHaveLength(1);
});

it('scrolls the selected message into view and shows how to cancel it', async () => {
  const press = mount(<><Owner scope="queued"/>
    <QueuedMessages inputs={queued(7)} promptEmpty selectedId="5"/></>);
  await press();
  expect(press.frame()).toContain('ctrl+c cancel');
  expect(press.frame()).toContain('> message 6');
  expect(press.frame()).toContain('↑ 2 more · ↓ 1 more');
});
