/**
 * useModalState - Manage all modal and selector state
 *
 * Architecture
 * ------------
 * The single source of truth is a STACK of discriminated-union modal entries
 * (see `ModalEntry` and `modalReducer`). At most one *exclusive* modal can be
 * open at a time, with two deliberate *layered* exceptions:
 *   - `rewindOptions` layers on top of `rewind`
 *   - `undo` layers on top of `undoFileList`
 *
 * Because every "open" routes through the reducer (which replaces the stack for
 * exclusive modals), it is structurally impossible for two unrelated modals to
 * be set at once. That eliminates the class of bug where closing the visible
 * modal revealed a stale lower-priority one. Per-modal transient sub-state
 * (such as a selection index) lives *inside* its stack entry, so closing a modal
 * is guaranteed to clean up its sub-state.
 *
 * The reducer is a pure function and is unit-tested in isolation
 * (useModalState.reducer.test.ts). The hook below is a thin facade that derives
 * a flat API (`modelSelectRequest`, `setModelSelectRequest`, …) from the stack.
 *
 * What the agent asks is not here: requests queue in dialogs/requestInbox.ts and
 * cover whatever surface is open.
 *
 * Surfaces managed: model selector, setup/project
 * wizards, rewind selector + options, undo prompt + file list, session selector,
 * prompt library selector, message selector, prompt add wizard, library clear
 * confirmation, command menus, connections and MCP servers.
 */

import { useReducer, useState, useCallback } from 'react';
import { ModelOption } from '../components/ModelSelector.js';
import type { SelectorLoadState } from '../components/SelectorLoadStatus.js';
import type { CommandMenuName, SessionInfo, Message, PromptInfo } from '@shared/index.js';
import type { FileChangeStats } from '../components/RewindOptionsSelector.js';
import type { PatchMetadata, UndoPreview, UndoFileEntry } from '@services/PatchManager.js';

/**
 * Model select request
 */
export interface ModelSelectRequest {
  requestId: string;
  models: ModelOption[];
  currentModel?: string;
  modelType?: 'ally' | 'service';
  typeName?: string;
}

/**
 * Rewind request
 */
export interface RewindRequest {
  requestId: string;
  /** Canonical agent-transcript snapshot used by display, preview, and apply. */
  targets: Message[] | null;
  selectedIndex: number;
}

/**
 * Rewind options request
 */
export interface RewindOptionsRequest {
  selectedIndex: number;
  targetMessage: Message;
  fileChanges: FileChangeStats;
  previewData?: UndoPreview[];
}

/**
 * Undo request
 */
export interface UndoRequest {
  requestId: string;
  count: number;
  patches: Array<Pick<PatchMetadata, 'patch_number' | 'file_path'>>;
  previewData: UndoPreview[];
}

/**
 * Undo file list request
 */
export interface UndoFileListRequest {
  requestId: string;
  fileList: UndoFileEntry[];
  selectedIndex: number;
}

/**
 * Session select request
 */
export interface SessionSelectRequest {
  loadState?: SelectorLoadState;
  requestId: string;
  sessions: SessionInfo[];
  selectedIndex: number;
}

/**
 * Library select request
 */
export interface LibrarySelectRequest {
  loadState?: SelectorLoadState;
  requestId: string;
  prompts: PromptInfo[];
  selectedIndex: number;
}

/**
 * Message select request (for prompt creation from previous messages)
 */
export interface MessageSelectRequest {
  requestId: string;
  messages: Message[];
  selectedIndex: number;
}

/**
 * Prompt add request (wizard for creating/editing prompts)
 */
export interface PromptAddRequest {
  requestId: string;
  promptId?: string; // If present, this is an edit operation
  title: string;
  content: string;
  tags: string;
  focusedField: 'title' | 'content' | 'tags';
}

/**
 * Library clear confirmation request
 */
export interface LibraryClearConfirmRequest {
  requestId: string;
  promptCount: number;
  selectedIndex: number;
}

// ===========================================================================
// Modal stack model (internal source of truth)
// ===========================================================================

/**
 * A single open modal. Each entry owns its transient UI sub-state so that
 * closing the modal (removing the entry) cleans it up by construction.
 */
export type CommandMenuRequest =
  | { menu: CommandMenuName }
  | { menu: 'confirm'; description: string; accept: () => Promise<void> };

export type ModalEntry =
  | { kind: 'commandMenu'; request: CommandMenuRequest }
  | { kind: 'model'; request: ModelSelectRequest; selectedIndex: number; loading: boolean }
  | { kind: 'setupWizard' }
  | { kind: 'connections'; add?: boolean; slot?: 'ally' | 'service' | 'vision' }
  | { kind: 'mcp'; add?: boolean }
  | { kind: 'projectWizard' }
  | { kind: 'session'; request: SessionSelectRequest }
  | { kind: 'library'; request: LibrarySelectRequest }
  | { kind: 'message'; request: MessageSelectRequest }
  | { kind: 'promptAdd'; request: PromptAddRequest }
  | { kind: 'libraryClearConfirm'; request: LibraryClearConfirmRequest }
  | { kind: 'rewind'; request: RewindRequest }
  | { kind: 'rewindOptions'; request: RewindOptionsRequest }
  | { kind: 'undoFileList'; request: UndoFileListRequest }
  | { kind: 'undo'; request: UndoRequest; selectedIndex: number };

export type ModalKind = ModalEntry['kind'];

/** Structural operations on the stack. */
export type ModalAction =
  | { type: 'openExclusive'; entry: ModalEntry } // replace the whole stack with this one modal
  | { type: 'upsert'; entry: ModalEntry } // update in place if open (keeping layers), else open exclusively
  | { type: 'pushLayer'; entry: ModalEntry } // ensure a single instance of this kind sits on top, keeping the rest
  | { type: 'close'; kind: ModalKind } // remove every entry of this kind
  | { type: 'patch'; kind: ModalKind; patch: Record<string, unknown> } // shallow-merge into the entry of this kind;

const findEntry = <K extends ModalKind>(stack: ModalEntry[], kind: K): Extract<ModalEntry, { kind: K }> | undefined =>
  stack.find(e => e.kind === kind) as Extract<ModalEntry, { kind: K }> | undefined;

/**
 * Pure modal-stack reducer. Exported for unit testing.
 */
export function modalReducer(stack: ModalEntry[], action: ModalAction): ModalEntry[] {
  switch (action.type) {
    case 'openExclusive':
      return [action.entry];

    case 'upsert':
      return stack.some(e => e.kind === action.entry.kind)
        ? stack.map(e => (e.kind === action.entry.kind ? action.entry : e))
        : [action.entry];

    case 'pushLayer':
      return [...stack.filter(e => e.kind !== action.entry.kind), action.entry];

    case 'close':
      return stack.filter(e => e.kind !== action.kind);

    case 'patch':
      return stack.map(e => (e.kind === action.kind ? ({ ...e, ...action.patch } as ModalEntry) : e));

    default:
      return stack;
  }
}

/**
 * All modal state
 */
export interface ModalState {
  /** Top stack entry; layered undo and rewind options own input while visible. */
  activeModal?: ModalEntry;
  // Model selector
  modelSelectRequest?: ModelSelectRequest;
  modelSelectedIndex: number;
  modelSelectLoading: boolean;
  setModelSelectRequest: (request?: ModelSelectRequest) => void;
  setModelSelectedIndex: (index: number) => void;
  setModelSelectLoading: (loading: boolean) => void;

  // Setup wizard
  setupWizardOpen: boolean;
  setSetupWizardOpen: (open: boolean) => void;

  // Project wizard
  setCommandMenu: (request?: CommandMenuRequest) => void;
  setConnectionsOpen: (open: boolean, add?: boolean, slot?: 'ally' | 'service' | 'vision') => void;
  setMcpOpen: (open: boolean, add?: boolean) => void;
  projectWizardOpen: boolean;
  setProjectWizardOpen: (open: boolean) => void;


  // Rewind selector
  rewindRequest?: RewindRequest;
  setRewindRequest: (request?: RewindRequest) => void;

  // Rewind options selector
  rewindOptionsRequest?: RewindOptionsRequest;
  setRewindOptionsRequest: (request?: RewindOptionsRequest) => void;

  // Input prefill (from rewind)
  inputPrefillText?: string;
  setInputPrefillText: (text?: string) => void;

  // Prompt prefill tracking (from library)
  promptPrefilled: boolean;
  setPromptPrefilled: (prefilled: boolean) => void;

  // Undo prompt
  undoRequest?: UndoRequest;
  undoSelectedIndex: number;
  setUndoRequest: (request?: UndoRequest) => void;
  setUndoSelectedIndex: (index: number) => void;

  // Undo file list
  undoFileListRequest?: UndoFileListRequest;
  setUndoFileListRequest: (request?: UndoFileListRequest) => void;

  // Session selector
  sessionSelectRequest?: SessionSelectRequest;
  setSessionSelectRequest: (request?: SessionSelectRequest) => void;

  // Library selector
  librarySelectRequest?: LibrarySelectRequest;
  setLibrarySelectRequest: (request?: LibrarySelectRequest) => void;

  // Message selector (for prompt creation)
  messageSelectRequest?: MessageSelectRequest;
  setMessageSelectRequest: (request?: MessageSelectRequest) => void;

  // Prompt add wizard
  promptAddRequest?: PromptAddRequest;
  setPromptAddRequest: (request?: PromptAddRequest) => void;

  // Library clear confirmation
  libraryClearConfirmRequest?: LibraryClearConfirmRequest;
  setLibraryClearConfirmRequest: (request?: LibraryClearConfirmRequest) => void;

  /** Whether any modal or selector is open. */
  hasOpenModal: boolean;

}

/**
 * Manage all modal and selector state
 *
 * @returns Modal state and setters
 *
 * @example
 * ```tsx
 * const modal = useModalState();
 *
 * modal.setSetupWizardOpen(true);
 * modal.setSetupWizardOpen(false);
 * ```
 */
export const useModalState = (): ModalState => {
  // Single source of truth for which modal(s) are open.
  const [stack, dispatch] = useReducer(modalReducer, [] as ModalEntry[]);

  // Non-modal state that legitimately coexists with any modal.
  const [inputPrefillText, setInputPrefillText] = useState<string | undefined>(undefined);
  const [promptPrefilled, setPromptPrefilled] = useState(false);

  // --- Derived entries -----------------------------------------------------
  const model = findEntry(stack, 'model');
  const rewind = findEntry(stack, 'rewind');
  const rewindOptions = findEntry(stack, 'rewindOptions');
  const undo = findEntry(stack, 'undo');
  const undoFileList = findEntry(stack, 'undoFileList');
  const session = findEntry(stack, 'session');
  const library = findEntry(stack, 'library');
  const message = findEntry(stack, 'message');
  const promptAdd = findEntry(stack, 'promptAdd');
  const libraryClearConfirm = findEntry(stack, 'libraryClearConfirm');

  // --- Facade setters (stable; only dispatch) ------------------------------

  // Model selector
  const setModelSelectRequest = useCallback((request?: ModelSelectRequest) => {
    if (request) {
      dispatch({ type: 'openExclusive', entry: { kind: 'model', request, selectedIndex: 0, loading: false } });
    } else {
      dispatch({ type: 'close', kind: 'model' });
    }
  }, []);
  const setModelSelectedIndex = useCallback(
    (index: number) => dispatch({ type: 'patch', kind: 'model', patch: { selectedIndex: index } }),
    []
  );
  const setModelSelectLoading = useCallback(
    (loading: boolean) => dispatch({ type: 'patch', kind: 'model', patch: { loading } }),
    []
  );

  // Wizards
  const setSetupWizardOpen = useCallback((open: boolean) => {
    dispatch(open ? { type: 'openExclusive', entry: { kind: 'setupWizard' } } : { type: 'close', kind: 'setupWizard' });
  }, []);
  const setProjectWizardOpen = useCallback((open: boolean) => {
    dispatch(
      open ? { type: 'openExclusive', entry: { kind: 'projectWizard' } } : { type: 'close', kind: 'projectWizard' }
    );
  }, []);
  // Rewind selector (base layer) + options (layered on top)
  const setRewindRequest = useCallback((request?: RewindRequest) => {
    dispatch(request ? { type: 'upsert', entry: { kind: 'rewind', request } } : { type: 'close', kind: 'rewind' });
  }, []);
  const setRewindOptionsRequest = useCallback((request?: RewindOptionsRequest) => {
    dispatch(
      request
        ? { type: 'pushLayer', entry: { kind: 'rewindOptions', request } }
        : { type: 'close', kind: 'rewindOptions' }
    );
  }, []);

  // Undo file list (base layer) + undo prompt (layered on top)
  const setUndoFileListRequest = useCallback((request?: UndoFileListRequest) => {
    dispatch(
      request ? { type: 'upsert', entry: { kind: 'undoFileList', request } } : { type: 'close', kind: 'undoFileList' }
    );
  }, []);
  const setUndoRequest = useCallback((request?: UndoRequest) => {
    dispatch(
      request
        ? { type: 'pushLayer', entry: { kind: 'undo', request, selectedIndex: 0 } }
        : { type: 'close', kind: 'undo' }
    );
  }, []);
  const setUndoSelectedIndex = useCallback(
    (index: number) => dispatch({ type: 'patch', kind: 'undo', patch: { selectedIndex: index } }),
    []
  );

  // Selectors / wizards (exclusive)
  const setSessionSelectRequest = useCallback((request?: SessionSelectRequest) => {
    dispatch(request ? { type: 'upsert', entry: { kind: 'session', request } } : { type: 'close', kind: 'session' });
  }, []);
  const setLibrarySelectRequest = useCallback((request?: LibrarySelectRequest) => {
    dispatch(request ? { type: 'upsert', entry: { kind: 'library', request } } : { type: 'close', kind: 'library' });
  }, []);
  const setMessageSelectRequest = useCallback((request?: MessageSelectRequest) => {
    dispatch(request ? { type: 'upsert', entry: { kind: 'message', request } } : { type: 'close', kind: 'message' });
  }, []);
  const setPromptAddRequest = useCallback((request?: PromptAddRequest) => {
    dispatch(request ? { type: 'upsert', entry: { kind: 'promptAdd', request } } : { type: 'close', kind: 'promptAdd' });
  }, []);
  const setLibraryClearConfirmRequest = useCallback((request?: LibraryClearConfirmRequest) => {
    dispatch(
      request
        ? { type: 'upsert', entry: { kind: 'libraryClearConfirm', request } }
        : { type: 'close', kind: 'libraryClearConfirm' }
    );
  }, []);

  return {
    activeModal: stack.at(-1),
    setCommandMenu: request => dispatch(request
      ? { type: 'openExclusive', entry: { kind: 'commandMenu', request } }
      : { type: 'close', kind: 'commandMenu' }),
    setConnectionsOpen: (open, add, slot) =>
      dispatch(open ? { type: 'openExclusive', entry: { kind: 'connections', add, slot } } : { type: 'close', kind: 'connections' }),
    setMcpOpen: (open, add) =>
      dispatch(open ? { type: 'openExclusive', entry: { kind: 'mcp', add } } : { type: 'close', kind: 'mcp' }),
    hasOpenModal: stack.length > 0,

    // Model selector
    modelSelectRequest: model?.request,
    modelSelectedIndex: model?.selectedIndex ?? 0,
    modelSelectLoading: model?.loading ?? false,
    setModelSelectRequest,
    setModelSelectedIndex,
    setModelSelectLoading,

    // Setup wizard
    setupWizardOpen: !!findEntry(stack, 'setupWizard'),
    setSetupWizardOpen,

    // Project wizard
    projectWizardOpen: !!findEntry(stack, 'projectWizard'),
    setProjectWizardOpen,


    // Rewind selector
    rewindRequest: rewind?.request,
    setRewindRequest,

    // Rewind options selector
    rewindOptionsRequest: rewindOptions?.request,
    setRewindOptionsRequest,

    // Input prefill
    inputPrefillText,
    setInputPrefillText,
    promptPrefilled,
    setPromptPrefilled,

    // Undo prompt
    undoRequest: undo?.request,
    undoSelectedIndex: undo?.selectedIndex ?? 0,
    setUndoRequest,
    setUndoSelectedIndex,

    // Undo file list
    undoFileListRequest: undoFileList?.request,
    setUndoFileListRequest,

    // Session selector
    sessionSelectRequest: session?.request,
    setSessionSelectRequest,

    // Library selector
    librarySelectRequest: library?.request,
    setLibrarySelectRequest,

    // Message selector
    messageSelectRequest: message?.request,
    setMessageSelectRequest,

    // Prompt add wizard
    promptAddRequest: promptAdd?.request,
    setPromptAddRequest,

    // Library clear confirmation
    libraryClearConfirmRequest: libraryClearConfirm?.request,
    setLibraryClearConfirmRequest,
  };
};
