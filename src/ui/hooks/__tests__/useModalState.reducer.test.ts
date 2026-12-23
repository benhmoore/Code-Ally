/**
 * Unit tests for the pure modal-stack reducer.
 *
 * These lock in the structural guarantees of the modal system:
 *   - mutual exclusion of exclusive modals (no stale modal can hide underneath)
 *   - intentional layering of rewind→rewindOptions and undoFileList→undo
 */

import { describe, it, expect } from 'vitest';
import { modalReducer, ModalAction, ModalEntry, ModalKind } from '../useModalState.js';

/** Fold a sequence of actions over the empty stack. */
const run = (...actions: ModalAction[]): ModalEntry[] => actions.reduce(modalReducer, [] as ModalEntry[]);

const kinds = (stack: ModalEntry[]): ModalKind[] => stack.map(e => e.kind);
const find = <K extends ModalKind>(stack: ModalEntry[], kind: K) =>
  stack.find(e => e.kind === kind) as Extract<ModalEntry, { kind: K }> | undefined;

const modelReq = (requestId = 'm1'): any => ({ requestId, models: [] });

describe('modalReducer — mutual exclusion', () => {
  it('replaces an open exclusive modal when another opens (no stale modal underneath)', () => {
    const stack = run(
      { type: 'upsert', entry: { kind: 'session', request: { requestId: 's1', sessions: [], selectedIndex: 0 } } },
      { type: 'openExclusive', entry: { kind: 'model', request: modelReq(), selectedIndex: 0, loading: false } }
    );
    expect(kinds(stack)).toEqual(['model']);
  });

  it('upsert updates in place when the same kind is already open', () => {
    const stack = run(
      { type: 'upsert', entry: { kind: 'session', request: { requestId: 's1', sessions: [], selectedIndex: 0 } } },
      { type: 'upsert', entry: { kind: 'session', request: { requestId: 's1', sessions: [], selectedIndex: 3 } } }
    );
    expect(kinds(stack)).toEqual(['session']);
    expect(find(stack, 'session')!.request.selectedIndex).toBe(3);
  });

  it('upsert of a new kind clears any other exclusive modal', () => {
    const stack = run(
      { type: 'upsert', entry: { kind: 'library', request: { requestId: 'l1', prompts: [], selectedIndex: 0 } } },
      { type: 'upsert', entry: { kind: 'session', request: { requestId: 's1', sessions: [], selectedIndex: 0 } } }
    );
    expect(kinds(stack)).toEqual(['session']);
  });
});

describe('modalReducer — sub-state', () => {
  it('patches only the entry of that kind, and closing it removes the state', () => {
    let stack = run({ type: 'openExclusive', entry: { kind: 'model', request: modelReq(), selectedIndex: 0, loading: false } });
    stack = modalReducer(stack, { type: 'patch', kind: 'undo', patch: { selectedIndex: 1 } });
    expect(find(stack, 'model')!.selectedIndex).toBe(0);
    stack = modalReducer(stack, { type: 'patch', kind: 'model', patch: { selectedIndex: 2, loading: true } });
    expect(find(stack, 'model')).toMatchObject({ selectedIndex: 2, loading: true });
    expect(modalReducer(stack, { type: 'close', kind: 'model' })).toEqual([]);
  });
});

describe('modalReducer — layered pairs', () => {
  it('rewindOptions layers on rewind; both resolve; closing options keeps rewind', () => {
    const opened = run(
      { type: 'upsert', entry: { kind: 'rewind', request: { requestId: 'r1', targets: [], selectedIndex: 2 } } },
      {
        type: 'pushLayer',
        entry: {
          kind: 'rewindOptions',
          request: { selectedIndex: 2, targetMessage: {} as any, fileChanges: {} as any },
        },
      }
    );
    expect(kinds(opened)).toEqual(['rewind', 'rewindOptions']);
    // rewind must still resolve while options is on top (callback reads its requestId)
    expect(find(opened, 'rewind')!.request.requestId).toBe('r1');

    const afterCancel = modalReducer(opened, { type: 'close', kind: 'rewindOptions' });
    expect(kinds(afterCancel)).toEqual(['rewind']);
  });

  it('undo layers on undoFileList; UNDO_FILE_BACK (close undo) restores file list', () => {
    const opened = run(
      { type: 'upsert', entry: { kind: 'undoFileList', request: { requestId: 'u1', fileList: [], selectedIndex: 0 } } },
      { type: 'pushLayer', entry: { kind: 'undo', request: { requestId: 'ur1', count: 1, patches: [], previewData: [] }, selectedIndex: 0 } }
    );
    expect(kinds(opened)).toEqual(['undoFileList', 'undo']);

    const afterBack = modalReducer(opened, { type: 'close', kind: 'undo' });
    expect(kinds(afterBack)).toEqual(['undoFileList']);
    expect(find(afterBack, 'undoFileList')!.request.requestId).toBe('u1');
  });

  it('UNDO_CONFIRM flow: close undo then reopen file list updates in place', () => {
    let stack = run(
      { type: 'upsert', entry: { kind: 'undoFileList', request: { requestId: 'u1', fileList: [], selectedIndex: 0 } } },
      { type: 'pushLayer', entry: { kind: 'undo', request: { requestId: 'ur1', count: 1, patches: [], previewData: [] }, selectedIndex: 0 } }
    );
    stack = modalReducer(stack, { type: 'close', kind: 'undo' });
    stack = modalReducer(stack, { type: 'upsert', entry: { kind: 'undoFileList', request: { requestId: 'u2', fileList: [{}], selectedIndex: 0 } } });
    expect(kinds(stack)).toEqual(['undoFileList']);
    expect(find(stack, 'undoFileList')!.request.requestId).toBe('u2');
  });
});
