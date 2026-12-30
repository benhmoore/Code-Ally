import React from 'react';
import { Text } from 'ink';
import chalk from 'chalk';
import { BottomAlignedLayout } from '../../components/BottomAlignedLayout.js';
import { stripAnsi } from '@utils/terminalText.js';
import { ThemeProvider } from '../../theme/ThemeProvider.js';
import { deriveWidths, TerminalContext } from '../../contexts/TerminalContext.js';
import { describe, expect, it, vi } from 'vitest';
import { PermissionChoice, SensitivityTier } from '@agent/TrustManager.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ActivityEventType as E, type ActivityEvent } from '@shared/index.js';
import { KEY, mount, renderToString, settle } from '../../components/__tests__/helpers/keys.js';
import { Field, Prompt } from '../../components/__tests__/helpers/prompt.js';
import { ActivityProvider } from '../../contexts/ActivityContext.js';
import { useKeys } from '../../keys/KeyRouter.js';
import { useDialogController, type DialogController } from '../DialogController.js';
import { DialogHost } from '../DialogHost.js';
import type { BackgroundAgentInfo } from '../../hooks/useBackgroundAgents.js';
import type { AgentRequest } from '../requestInbox.js';
import { ARMING_PAUSE_MS, useArmed } from '../useArmed.js';

vi.mock('../../../utils/terminal.js', async original => ({
  ...await original<typeof import('../../../utils/terminal.js')>(), sendTerminalNotification: vi.fn(),
}));

const ANSWERS = [E.PERMISSION_RESPONSE, E.PLAN_APPROVAL_RESPONSE, E.TOOL_FORM_RESPONSE, E.TOOL_FORM_CANCEL];
const armed = () => settle(ARMING_PAUSE_MS + 50);

function Settings({ onClose }: { onClose: () => void }) {
  useKeys('surface', action => {
    if (action !== 'back') return false;
    onClose();
    return true;
  });
  return <>
    <Text>SETTINGS</Text>
    <Field/>
  </>;
}

function setup({ surface = false, notice, agents }: { surface?: boolean; notice?: string; agents?: object[] } = {}) {
  const stream = new ActivityStream();
  const answers: ActivityEvent[] = [];
  for (const type of ANSWERS) stream.subscribe(type, event => { answers.push(event as ActivityEvent); });
  const onSubmit = vi.fn();
  const onInstruct = vi.fn();
  const onClose = vi.fn();
  function Shell() {
    const dialogs = useDialogController(onInstruct);
    return <DialogHost dialogs={dialogs} agents={agents as BackgroundAgentInfo[]} status={<Text>STATUS</Text>} notice={notice && <Text>{notice}</Text>} surface={surface && <Settings onClose={onClose}/>}>
      <Prompt onSubmit={onSubmit}/>
    </DialogHost>;
  }
  const press = mount(<ActivityProvider activityStream={stream}><Shell/></ActivityProvider>);
  const emit = (type: E, data: Record<string, unknown>) =>
    stream.emit({ id: `${type}-${String(data.requestId)}`, type, timestamp: 0, data } as ActivityEvent);
  return {
    press, answers, onSubmit, onInstruct, onClose, emit,
    permission: (requestId: string, extra = {}) => emit(E.PERMISSION_REQUEST, {
      requestId, toolName: 'write', path: `/work/${requestId}.txt`, sensitivity: SensitivityTier.SENSITIVE,
      options: [PermissionChoice.ALLOW, PermissionChoice.DENY, PermissionChoice.INSTRUCT], ...extra,
    }),
    plan: (requestId: string) => emit(E.PLAN_APPROVAL_REQUEST, { requestId, planFilePath: '/work/plan.md', planContent: '# The plan' }),
    form: (requestId: string) => emit(E.TOOL_FORM_REQUEST, {
      requestId, toolName: 'ask-user-question',
      schema: { title: 'Question', fields: [{ name: 'why', label: 'Why', type: 'string', required: true }] },
    }),
  };
}

it.each([['dark', 100, 30], ['light', 36, 10]] as const)('keeps the composer on the terminal background on %s terminals', (background, columns, rows) => {
  const level = chalk.level;
  try {
    chalk.level = 3;
    const frame = renderToString(
      <ThemeProvider setting={background}>
        <TerminalContext.Provider value={deriveWidths(columns, rows)}>
          <BottomAlignedLayout historyKey={0} footer={
            <DialogHost dialogs={{ requests: [], open: vi.fn(), close: vi.fn(), next: vi.fn(), answer: vi.fn() }} status={<Text>Status</Text>}>
              <Prompt text="Draft"/>
              <Text>Metrics</Text>
            </DialogHost>
          }>{null}</BottomAlignedLayout>
        </TerminalContext.Provider>
      </ThemeProvider>, { columns });
    expect(frame).not.toContain('\x1b[48;');
    const lines = stripAnsi(frame).split('\n');
    expect(lines).toHaveLength(rows);
    expect(lines.at(-1)).toContain('Metrics');
    if (rows >= 14) {
      const rule = ' ' + '─'.repeat(columns - 2);
      expect(lines.slice(-4, -1).map(line => line.trimEnd())).toEqual([rule, '  > Draft', rule]);
    } else {
      expect(lines.at(-2)).toContain('  > Draft');
      expect(frame).not.toContain('─');
    }
  } finally {
    chalk.level = level;
  }
});

describe('what is shown', () => {
  it('shows one thing at a time and gives back what a request covered, text included', async () => {
    const ui = setup({ surface: true });
    await ui.press('half a va');
    expect(ui.press.frame()).toContain('half a va');
    ui.permission('one');
    await armed();
    expect(ui.press.frame()).toContain('one.txt');
    expect(ui.press.frame()).not.toContain('SETTINGS');
    await ui.press(KEY.escape);
    expect(ui.answers).toHaveLength(1);
    expect(ui.onClose).not.toHaveBeenCalled();
    expect(ui.press.frame()).toContain('SETTINGS');
    await ui.press('lue');
    expect(ui.press.frame()).toContain('half a value');
    expect(ui.press.frame()).not.toContain('Type a message');
  });

  it('shows a notice over what covers the composer, in a row that is there without it', async () => {
    const plain = setup({ surface: true });
    const noticed = setup({ surface: true, notice: 'NOTICE' });
    await settle();
    expect(plain.press.frame().split('\n')[0]).toBe('');
    expect(noticed.press.frame()).toBe('NOTICE' + plain.press.frame());
    noticed.permission('one');
    await settle();
    expect(noticed.press.frame()).toMatch(/^NOTICE\n/);
  });

  it('leaves the notice to the composer when nothing covers it', async () => {
    const ui = setup({ notice: 'NOTICE' });
    await settle();
    expect(ui.press.frame()).not.toContain('NOTICE');
  });

  it('answers a permission, a plan and a question that arrive together, each once and in turn', async () => {
    const ui = setup();
    ui.permission('one');
    ui.plan('two');
    ui.form('three');
    await armed();
    expect(ui.press.frame()).toContain('3 waiting · tab next');
    await ui.press(KEY.enter);
    expect(ui.press.frame()).toContain('Plan ready for review');
    await armed();
    await ui.press(KEY.enter);
    expect(ui.press.frame()).toContain('Why');
    await armed();
    await ui.press('because', KEY.enter);
    expect(ui.answers.map(event => [event.type, event.data.requestId])).toEqual([
      [E.PERMISSION_RESPONSE, 'one'], [E.PLAN_APPROVAL_RESPONSE, 'two'], [E.TOOL_FORM_RESPONSE, 'three'],
    ]);
    expect(ui.answers[0]!.data.choice).toBe(PermissionChoice.ALLOW);
    expect(ui.answers[1]!.data.choice).toBe('approve');
    expect(ui.answers[2]!.data.data).toEqual({ why: 'because' });
    expect(ui.press.frame()).toContain('Type a message');
  });

  it('keeps the text typed into one request while looking at another', async () => {
    const ui = setup();
    ui.permission('one');
    ui.permission('two');
    await armed();
    await ui.press(KEY.down, KEY.down, 'use a test');
    expect(ui.press.frame()).toContain('use a test');
    await ui.press(KEY.tab);
    expect(ui.press.frame()).toContain('two.txt');
    expect(ui.press.frame()).not.toContain('use a test');
    await ui.press(KEY.tab);
    expect(ui.press.frame()).toContain('one.txt');
    await armed();
    await ui.press(KEY.enter);
    expect(ui.onInstruct).toHaveBeenCalledExactlyOnceWith('use a test', undefined);
    expect(ui.answers).toHaveLength(1);
    expect(ui.answers[0]!.data).toMatchObject({ requestId: 'one', choice: PermissionChoice.INSTRUCT });
  });

  it.each([E.PERMISSION_DISMISSED, E.PLAN_APPROVAL_DISMISSED, E.TOOL_FORM_DISMISSED])(
    'closes a withdrawn request without answering it (%s)', async type => {
      const ui = setup();
      if (type === E.PERMISSION_DISMISSED) ui.permission('one');
      else if (type === E.PLAN_APPROVAL_DISMISSED) ui.plan('one');
      else ui.form('one');
      await settle();
      expect(ui.press.frame()).not.toContain('Type a message');
      ui.emit(type, { requestId: 'one' });
      await settle();
      expect(ui.press.frame()).toContain('Type a message');
      expect(ui.answers).toEqual([]);
    });

  it('sends one answer, however often it is given before the next frame', async () => {
    const stream = new ActivityStream();
    const answers = vi.fn();
    stream.subscribe(E.PLAN_APPROVAL_RESPONSE, answers);
    let dialogs!: DialogController;
    function Harness() {
      dialogs = useDialogController(() => {});
      return null;
    }
    mount(<ActivityProvider activityStream={stream}><Harness/></ActivityProvider>);
    await settle();
    stream.emit({ id: 'one', type: E.PLAN_APPROVAL_REQUEST, timestamp: 0, data: { requestId: 'one', planFilePath: '/p', planContent: '#' } });
    await vi.waitFor(() => expect(dialogs.requests).toHaveLength(1));
    const request = dialogs.requests[0] as Extract<AgentRequest, { kind: 'plan' }>;
    dialogs.answer(request, { choice: 'approve' });
    dialogs.answer(request, { choice: 'reject' });
    expect(answers).toHaveBeenCalledOnce();
    expect(answers.mock.calls[0]![0].data).toMatchObject({ requestId: 'one', choice: 'approve' });
  });

  it.each(['permission', 'plan'] as const)('takes words typed on the first row as the answer, not as nothing (%s)', async kind => {
    const ui = setup();
    ui[kind]('one');
    await armed();
    await ui.press(' ', 'no, ', KEY.paste('use a\ttest'), KEY.enter);
    expect(ui.answers).toHaveLength(1);
    expect(ui.answers[0]!.data).toMatchObject(kind === 'plan'
      ? { choice: 'feedback', feedback: 'no, use a    test' }
      : { choice: PermissionChoice.INSTRUCT });
    if (kind === 'permission') expect(ui.onInstruct).toHaveBeenCalledExactlyOnceWith('no, use a    test', undefined);
  });

  it('never approves with a key that is not Enter', async () => {
    const ui = setup();
    ui.permission('one');
    await armed();
    await ui.press(' ', 'y', KEY.enter);
    expect(ui.answers.map(event => event.data.choice)).toEqual([PermissionChoice.INSTRUCT]);
  });

  it.each([['permission', PermissionChoice.DENY], ['plan', 'reject']] as const)('goes back with Escape from the words to the options, and asks before they are lost (%s)', async (kind, left) => {
    const ui = setup();
    ui[kind]('one');
    await armed();
    await ui.press('do it differently', KEY.escape);
    expect(ui.answers).toEqual([]);
    expect(ui.press.frame()).toContain('do it differently');
    await ui.press(KEY.escape);
    expect(ui.press.frame()).toContain('Discard what you entered?');
    await ui.press(KEY.enter);
    expect(ui.press.frame()).toContain('do it differently');
    await ui.press(KEY.escape, KEY.down, KEY.enter);
    expect(ui.answers.map(event => event.data.choice)).toEqual([left]);
  });

  it.each(['permission', 'plan'] as const)('says what Enter waits for on the row that takes words (%s)', async kind => {
    const ui = setup();
    ui[kind]('one');
    await armed();
    await ui.press(...Array.from({ length: 5 }, () => KEY.down), KEY.enter);
    expect(ui.press.frame()).toContain('Type your answer to continue');
    expect(ui.answers).toEqual([]);
  });

  it('names the agent that asks', async () => {
    const ui = setup({ agents: [{ subAgent: { getInstanceId: () => 'child-1' }, id: 'child-1', agentType: 'writer', taskPrompt: 'Write', description: 'Fixture writing child', status: 'running' }] });
    ui.permission('one', { delegated: true, agentId: 'child-1' });
    await armed();
    expect(ui.press.frame()).toContain('Fixture writing child');
    const unknown = setup();
    unknown.permission('one', { delegated: true, agentId: 'gone' });
    await armed();
    expect(unknown.press.frame()).toContain('Another agent');
  });

  it('tells an agent apart from Ally, and gives it the answer in words', async () => {
    const ui = setup();
    ui.permission('one', { delegated: true, agentId: 'child-1' });
    await armed();
    expect(ui.press.frame()).toContain('Tell the agent what to do instead…');
    await ui.press(KEY.up, 'use another name', KEY.enter);
    expect(ui.onInstruct).toHaveBeenCalledExactlyOnceWith('use another name', 'child-1');
  });
});

describe('arming', () => {
  it('does not take Enter or Escape meant for something else, and keeps the text for the composer', async () => {
    const ui = setup();
    ui.permission('one');
    await ui.press('hello', KEY.enter, KEY.escape);
    expect(ui.answers).toEqual([]);
    expect(ui.onSubmit).not.toHaveBeenCalled();
    expect(ui.press.frame()).toContain('one.txt');
    await armed();
    await ui.press(KEY.escape);
    expect(ui.answers[0]!.data.choice).toBe(PermissionChoice.DENY);
    expect(ui.press.frame()).toContain('hello');
    expect(ui.onSubmit).not.toHaveBeenCalled();
  });

  it('sends unarmed text to the open surface, where it was being typed', async () => {
    const ui = setup({ surface: true });
    await ui.press('half ');
    ui.permission('one');
    await ui.press('done');
    await armed();
    await ui.press(KEY.escape);
    expect(ui.press.frame()).toContain('half done');
  });

  it('waits for a pause, not only for time', async () => {
    const ui = setup();
    ui.permission('one');
    for (let i = 0; i < 8; i++) {
      await ui.press('x');
      await settle(ARMING_PAUSE_MS / 5);
    }
    await ui.press(KEY.enter);
    expect(ui.answers).toEqual([]);
    await armed();
    await ui.press(KEY.enter);
    expect(ui.answers).toHaveLength(1);
  });

  it('is armed at once by a key that can only be meant for the request', async () => {
    const ui = setup();
    ui.permission('one');
    await ui.press(KEY.down, KEY.enter);
    expect(ui.answers[0]!.data.choice).toBe(PermissionChoice.DENY);
  });

  it('takes text at once when the user went to the request', async () => {
    const ui = setup();
    ui.permission('one');
    ui.permission('two');
    await armed();
    await ui.press(KEY.tab, 'use another name', KEY.enter);
    expect(ui.onInstruct).toHaveBeenCalledExactlyOnceWith('use another name', undefined);
    expect(ui.answers.map(event => event.data.requestId)).toEqual(['two']);
    // The other one comes back by itself.
    await ui.press(KEY.enter);
    expect(ui.answers).toHaveLength(1);
  });

  it('never renders the next request armed, not even for one frame', async () => {
    const frames: string[] = [];
    function Head({ id }: { id: string }) {
      frames.push(`${id} ${useArmed(id, 'composer').armed}`);
      return null;
    }
    const press = mount(<Head id="one"/>);
    await press(KEY.down);
    expect(frames.at(-1)).toBe('one true');
    press.rerender(<Head id="two"/>);
    await settle();
    press.rerender(<Head id="one"/>);
    await settle();
    expect(frames).not.toContain('two true');
    expect(frames.at(-1)).toBe('one false');
  });

  it('answers with the row that keys arriving together lead to', async () => {
    const ui = setup();
    ui.permission('one');
    await ui.press(KEY.down + KEY.enter);
    expect(ui.answers.map(event => event.data.choice)).toEqual([PermissionChoice.DENY]);
  });

  it('starts over for the request that moves to the front', async () => {
    const ui = setup();
    ui.permission('one');
    ui.permission('two');
    await armed();
    await ui.press(KEY.enter, KEY.enter);
    expect(ui.answers.map(event => event.data.requestId)).toEqual(['one']);
  });
});
