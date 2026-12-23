import React from 'react';
import { Text } from 'ink';
import { describe, expect, it, vi } from 'vitest';
import { ActivityStream } from '@services/ActivityStream.js';
import { ActivityEventType } from '@shared/index.js';
import { ModalHost } from '../ModalHost.js';
import { useModalState, type ModalState } from '../../hooks/useModalState.js';
import { KEY } from './helpers/keys.js';
import { mount as mountSurface } from './mountMenu.js';

vi.mock('../RewindSelector.js', () => ({ RewindSelector: () => <Text>REWIND</Text> }));
vi.mock('../RewindOptionsSelector.js', () => ({ RewindOptionsSelector: () => <Text>REWIND OPTIONS</Text> }));
vi.mock('../UndoFileList.js', () => ({ UndoFileList: () => <Text>UNDO FILE LIST</Text> }));
vi.mock('../UndoPrompt.js', () => ({ UndoPrompt: () => <Text>UNDO CONFIRM</Text> }));
vi.mock('../SessionSelector.js', () => ({
  SessionSelector: ({ selectedIndex }: { selectedIndex: number }) => <Text>SESSION {selectedIndex}</Text>,
}));

function mount() {
  let modal!: ModalState;
  const stream = new ActivityStream();
  const reportError = vi.fn();
  function Harness() {
    modal = useModalState();
    return <>
      <Text>APP</Text>
      <ModalHost modal={modal} activityStream={stream} reportError={reportError}/>
    </>;
  }
  const press = mountSurface(<Harness/>);
  const see = (text: string) => vi.waitFor(() => expect(press.frame()).toContain(text));
  return { get modal() { return modal; }, stream, press, see, reportError };
}
const sessions = ['a', 'b', 'c'].map(session_id => ({ session_id })) as never;

describe('modal host', () => {
  it('gives the rewind options the keys while they cover the list', async () => {
    const ui = mount();
    await ui.see('APP');
    const cancelled = vi.fn();
    ui.stream.subscribe(ActivityEventType.REWIND_RESPONSE, cancelled);
    const message = { role: 'user' as const, content: 'target', timestamp: 1 };
    ui.modal.setRewindRequest({ requestId: 'rewind', selectedIndex: 0, targets: [message] });
    await ui.see('REWIND');
    ui.modal.setRewindOptionsRequest({ selectedIndex: 0, targetMessage: message, fileChanges: { fileCount: 0, files: [] } });
    await ui.see('REWIND OPTIONS');
    // The list below must not hear the Escape that belongs to the options.
    await ui.press(KEY.escape);
    expect(cancelled).not.toHaveBeenCalled();
    ui.modal.setRewindOptionsRequest(undefined);
    await vi.waitFor(() => expect(ui.press.frame()).not.toContain('OPTIONS'));
    await ui.press(KEY.escape);
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it('keeps undo confirmation above its file list and restores the list when dismissed', async () => {
    const ui = mount();
    await ui.see('APP');
    ui.modal.setUndoFileListRequest({ requestId: 'files', selectedIndex: 0, fileList: [] });
    await ui.see('UNDO FILE LIST');
    ui.modal.setUndoRequest({ requestId: 'confirm', count: 1, patches: [], previewData: [] });
    await ui.see('UNDO CONFIRM');
    expect(ui.press.frame()).not.toContain('UNDO FILE LIST');
    ui.modal.setUndoRequest(undefined);
    await ui.see('UNDO FILE LIST');
  });

  it('moves the selection, answers with it, and shows nothing once closed', async () => {
    const ui = mount();
    await ui.see('APP');
    const answered = vi.fn();
    ui.stream.subscribe(ActivityEventType.SESSION_SELECT_RESPONSE, answered);
    ui.modal.setSessionSelectRequest({ requestId: 'session', sessions, selectedIndex: 0 });
    await ui.see('SESSION 0');
    await ui.press(KEY.down, KEY.down, KEY.enter);
    expect(ui.press.frame()).toContain('SESSION 2');
    expect(answered.mock.calls[0]![0].data).toMatchObject({ requestId: 'session', sessionId: 'c', cancelled: false });
    // The activity handler closes the request; the host only answers it.
    ui.modal.setSessionSelectRequest(undefined);
    await vi.waitFor(() => expect(ui.press.frame()).not.toContain('SESSION'));
    expect(ui.reportError).not.toHaveBeenCalled();
  });
});
