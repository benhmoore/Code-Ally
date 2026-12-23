import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { KEY, mount, Owner } from '../../components/__tests__/helpers/keys.js';
import { ActivityProvider } from '../../contexts/ActivityContext.js';
import { EMPTY_CONVERSATION, frozenConversation } from '../../hooks/useConversationSelector.js';
import { KeyScope } from '../../keys/KeyRouter.js';
import { Prompt } from '../../components/__tests__/helpers/prompt.js';
import { Footer, type FooterProps } from '../Footer.js';

const source = frozenConversation(EMPTY_CONVERSATION);
const diagnostics = { isDebugMode: false, currentFocus: null, debugStats: { heapMB: 0, tokensUsed: 0, tokensTotal: 0 } } as unknown as FooterProps['diagnostics'];

afterEach(() => { ServiceRegistry.getInstance()['_services'].delete('plan_mode_manager'); });

function show(props: Partial<FooterProps> = {}, geometry = { columns: 100, rows: 34 }) {
  const onModeCycle = vi.fn();
  const press = mount(
    <ActivityProvider activityStream={new ActivityStream()}>
      <Prompt/>
      <Footer requestedMode="manual" onModeCycle={onModeCycle} exitArmed={false} source={source} model="qwen4:35b-a3b-nvfp4" diagnostics={diagnostics} {...props}/>
    </ActivityProvider>, geometry);
  const lines = () => press.frame().split('\n').slice(press.frame().split('\n').findIndex(line => line.includes('Manual')));
  return { press, onModeCycle, lines };
}

/** Plan mode as its manager announces it. */
function planMode(active: boolean) {
  const listeners = new Set<() => void>();
  ServiceRegistry.getInstance().registerInstance('plan_mode_manager', {
    isActive: () => active,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  } as never);
  return (next: boolean) => { active = next; listeners.forEach(listener => listener()); };
}

it('keeps the mode and the model on one line and drops the shortcut first', async () => {
  const wide = show();
  await wide.press();
  expect(wide.lines()[0]).toMatch(/^ Manual · shift\+tab mode\s+qwen4:35b-a3b-nvfp4\s*$/);
  const narrow = show({}, { columns: 32, rows: 12 });
  await narrow.press();
  expect(narrow.lines().filter(line => line.trim())).toHaveLength(1);
  expect(narrow.lines()[0]).toContain('qwen4:35b-a3b-nvfp4');
  expect(narrow.lines()[0]).not.toContain('shift+tab');
});

it('changes the mode with Shift+Tab, also while something is typed', async () => {
  const { press, onModeCycle } = show();
  await press('a draft', KEY.shiftTab);
  expect(onModeCycle).toHaveBeenCalledOnce();
  expect(press.frame()).toContain('> a draft');
});

it('leaves Shift+Tab to a surface in front', async () => {
  const onModeCycle = vi.fn();
  const press = mount(
    <ActivityProvider activityStream={new ActivityStream()}>
      <KeyScope scope="surface"><Owner scope="surface"/></KeyScope>
      <Prompt/>
      <Footer requestedMode="manual" onModeCycle={onModeCycle} exitArmed={false} source={source} diagnostics={diagnostics}/>
    </ActivityProvider>);
  await press(KEY.shiftTab);
  expect(onModeCycle).not.toHaveBeenCalled();
});

it.each([[100, 34], [44, 16]])('says that plan mode is on, for as long as it is (%ix%i)', async (columns, rows) => {
  const announce = planMode(false);
  const { press } = show({}, { columns, rows });
  await press();
  expect(press.frame()).not.toContain('Plan mode');
  announce(true);
  await press();
  expect(press.frame()).toContain('Plan mode · Manual');
  announce(false);
  await press();
  expect(press.frame()).not.toContain('Plan mode');
});

it('says what just happened in place of the model, and the way out before that', async () => {
  const notice = { text: 'Memory saved to ALLY.md' };
  const noticed = show({ notice });
  await noticed.press();
  expect(noticed.lines()[0]).toContain('Memory saved to ALLY.md');
  expect(noticed.lines()[0]).not.toContain('qwen4');
  const leaving = show({ notice, exitArmed: true });
  await leaving.press();
  expect(leaving.lines()[0]).toContain('ctrl+c again to exit');
  expect(leaving.lines()[0]).not.toContain('Memory saved');
});
