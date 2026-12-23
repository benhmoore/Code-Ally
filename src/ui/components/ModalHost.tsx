/** Render the surface the user opened, with one keyboard owner. */
import type { CommandHandler } from '@agent/CommandHandler.js';
import { CommandMenu } from './CommandMenu.js';
import { ConnectionManager } from './ConnectionManager.js';
import React from 'react';
import { ActivityEventType } from '@shared/index.js';
import type { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { useModalActivation, type ModalChoice } from '../hooks/useModalActivation.js';
import type { ModalEntry, ModalState } from '../hooks/useModalState.js';
import { useRewindPreview } from '../hooks/useRewindPreview.js';
import { useSelectionKeys, type ListSelection } from '../keys/useSelectionKeys.js';
import { SetupWizardView } from './SetupWizardView.js';
import { ProjectWizardView } from './ProjectWizardView.js';
import { SessionSelector } from './SessionSelector.js';
import { PromptLibrarySelector } from './PromptLibrarySelector.js';
import { MessageSelector } from './MessageSelector.js';
import { PromptAddWizard } from './PromptAddWizard.js';
import { McpManager } from './McpManager.js';
import { ModelSelector } from './ModelSelector.js';
import { RewindSelector } from './RewindSelector.js';
import { RewindOptionsSelector } from './RewindOptionsSelector.js';
import { UndoFileList } from './UndoFileList.js';
import { UndoPrompt } from './UndoPrompt.js';
import { LibraryClearConfirmation } from './LibraryClearConfirmation.js';

interface ModalHostProps {
  commandHandler?: CommandHandler | null;
  runCommand?: (input: string) => Promise<void>;
  isChildSelected?: boolean;
  modal: ModalState;
  activityStream: ActivityStream;
  reportError: (message: string) => void;
}

interface Presentation {
  content: React.ReactNode;
  selection?: ListSelection;
}

const press = (navigate: (index: number) => void, choice: ModalChoice) => (index: number) => {
  navigate(index);
  choice.activate(index);
};
function select(
  content: React.ReactNode,
  count: number,
  selectedIndex: number,
  navigate: (index: number) => void,
  choice: ModalChoice,
  extras: Pick<ListSelection, 'createNew' | 'pageSize' | 'retry'> = {}
): Presentation {
  return {
    content,
    selection: { count, selectedIndex, navigate, activate: choice.activate, cancel: choice.cancel, ...extras },
  };
}

/** Wizards own their editors; choice dialogs share selection input without an editor. */
export function ModalHost({
  commandHandler, runCommand, isChildSelected,
  modal,
  activityStream,
  reportError,
}: ModalHostProps) {
  const rewind = useRewindPreview(
    modal.rewindRequest,
    ServiceRegistry.getInstance().get('patch_manager') ?? undefined,
    modal.setRewindOptionsRequest,
    reportError
  );
  const activation = useModalActivation({ activityStream, modal, onRewindSelect: rewind.select });
  const entry = modal.activeModal;
  const emit = (type: ActivityEventType, data: Record<string, unknown> = {}, id = `${type}_${Date.now()}`) => {
    try {
      activityStream.emit({ id, type, timestamp: Date.now(), data });
    } catch (error) {
      reportError(`Unable to answer dialog: ${String(error)}`);
    }
  };
  const presentation = (entry: ModalEntry): Presentation => {
    switch (entry.kind) {
      case 'commandMenu':
        return {
          content: (
            <CommandMenu key={entry.request.menu} request={entry.request} registry={ServiceRegistry.getInstance()}
              handler={commandHandler} child={isChildSelected} runCommand={runCommand}
              onClose={() => modal.setCommandMenu()} />
          ),
        };
      case 'connections':
        return {
          content: (
            <ConnectionManager add={entry.add} slot={entry.slot} registry={ServiceRegistry.getInstance()}
              onClose={() => modal.setConnectionsOpen(false)} />
          ),
        };
      case 'mcp':
        return {
          content: <McpManager add={entry.add} registry={ServiceRegistry.getInstance()} onClose={() => modal.setMcpOpen(false)} />,
        };
      case 'setupWizard':
        return {
          content: (
            <SetupWizardView
              onComplete={() => emit(ActivityEventType.SETUP_WIZARD_COMPLETE)}
              onSkip={() => emit(ActivityEventType.SETUP_WIZARD_SKIP)}
            />
          ),
        };
      case 'projectWizard':
        return {
          content: (
            <ProjectWizardView
              onComplete={() => emit(ActivityEventType.PROJECT_WIZARD_COMPLETE)}
              onSkip={() => emit(ActivityEventType.PROJECT_WIZARD_SKIP)}
            />
          ),
        };
      case 'session': {
        const navigate = (selectedIndex: number) => modal.setSessionSelectRequest({ ...entry.request, selectedIndex });
        const retry = () =>
          emit(ActivityEventType.SESSION_SELECT_REQUEST, { requestId: `session_retry_${Date.now()}` });
        return select(
          <SessionSelector
            {...entry.request}
            visible
            onRetry={retry}
            onOptionPress={press(navigate, activation.session)}
          />,
          entry.request.loadState ? 0 : entry.request.sessions.length,
          entry.request.selectedIndex,
          navigate,
          activation.session,
          { pageSize: 5, retry: entry.request.loadState?.kind === 'error' ? retry : undefined }
        );
      }
      case 'library': {
        const navigate = (selectedIndex: number) => modal.setLibrarySelectRequest({ ...entry.request, selectedIndex });
        const retry = () =>
          emit(ActivityEventType.LIBRARY_SELECT_REQUEST, { requestId: `library_retry_${Date.now()}` });
        return select(
          <PromptLibrarySelector
            {...entry.request}
            visible
            onRetry={retry}
            onOptionPress={press(navigate, activation.library)}
          />,
          entry.request.loadState ? 0 : entry.request.prompts.length,
          entry.request.selectedIndex,
          navigate,
          activation.library,
          { pageSize: 5, retry: entry.request.loadState?.kind === 'error' ? retry : undefined }
        );
      }
      case 'message': {
        const navigate = (selectedIndex: number) => modal.setMessageSelectRequest({ ...entry.request, selectedIndex });
        return select(
          <MessageSelector {...entry.request} visible onOptionPress={press(navigate, activation.message)} />,
          entry.request.messages.length,
          entry.request.selectedIndex,
          navigate,
          activation.message,
          { createNew: activation.message.createNew, pageSize: 5 }
        );
      }
      case 'promptAdd': {
        const request = entry.request;
        return {
          content: (
            <PromptAddWizard
              {...request}
              onFieldChange={(field, value) => modal.setPromptAddRequest({ ...request, [field]: value })}
              onFieldFocus={focusedField => modal.setPromptAddRequest({ ...request, focusedField })}
              onSubmit={() => {
                if (!request.title.trim() || !request.content.trim()) return;
                emit(ActivityEventType.PROMPT_ADD_RESPONSE, {
                  requestId: request.requestId,
                  promptId: request.promptId,
                  title: request.title.trim(),
                  content: request.content.trim(),
                  tags: request.tags.trim(),
                  cancelled: false,
                });
              }}
              onCancel={() =>
                emit(ActivityEventType.PROMPT_ADD_RESPONSE, { requestId: request.requestId, cancelled: true })
              }
            />
          ),
        };
      }
      case 'model':
        return select(
          <ModelSelector
            {...entry.request}
            selectedIndex={entry.selectedIndex}
            visible
            loading={entry.loading}
            onOptionPress={press(modal.setModelSelectedIndex, activation.model)}
          />,
          entry.request.models.length,
          entry.selectedIndex,
          modal.setModelSelectedIndex,
          activation.model,
          { pageSize: 5 }
        );
      case 'rewindOptions':
        return {
          content: (
            <RewindOptionsSelector
              {...entry.request}
              visible
              onConfirm={choice => {
                if (choice === 'cancel') {
                  modal.setRewindOptionsRequest(undefined);
                  return;
                }
                if (modal.rewindRequest)
                  emit(ActivityEventType.REWIND_RESPONSE, {
                    requestId: modal.rewindRequest.requestId,
                    selectedIndex: entry.request.selectedIndex,
                    cancelled: false,
                    options: { restoreFiles: choice === 'conversation-and-files' },
                  });
                modal.setRewindOptionsRequest(undefined);
                modal.setRewindRequest(undefined);
              }}
            />
          ),
        };
      case 'rewind': {
        const navigate = (selectedIndex: number) => modal.setRewindRequest({ ...entry.request, selectedIndex });
        return select(
          <RewindSelector
            messages={entry.request.targets ?? []}
            selectedIndex={entry.request.selectedIndex}
            visible
            patches={rewind.patches}
            patchesLoadState={rewind.patchesLoadState}
            onOptionPress={press(navigate, activation.rewind)}
          />,
          entry.request.targets?.length ?? 0,
          entry.request.selectedIndex,
          navigate,
          activation.rewind,
          { pageSize: 5 }
        );
      }
      case 'undoFileList': {
        const navigate = (selectedIndex: number) => modal.setUndoFileListRequest({ ...entry.request, selectedIndex });
        return select(
          <UndoFileList request={entry.request} visible onOptionPress={press(navigate, activation.undoFileList)} />,
          entry.request.fileList.length,
          entry.request.selectedIndex,
          navigate,
          activation.undoFileList
        );
      }
      case 'libraryClearConfirm': {
        const navigate = (selectedIndex: number) =>
          modal.setLibraryClearConfirmRequest({ ...entry.request, selectedIndex });
        return select(
          <LibraryClearConfirmation
            promptCount={entry.request.promptCount}
            selectedIndex={entry.request.selectedIndex}
            visible
            onOptionPress={press(navigate, activation.libraryClearConfirm)}
          />,
          2,
          entry.request.selectedIndex,
          navigate,
          activation.libraryClearConfirm
        );
      }
      case 'undo':
        return select(
          <UndoPrompt
            request={entry.request}
            selectedIndex={entry.selectedIndex}
            visible
            onOptionPress={press(modal.setUndoSelectedIndex, activation.undo)}
          />,
          2,
          entry.selectedIndex,
          modal.setUndoSelectedIndex,
          activation.undo
        );
    }
  };
  const view = entry && presentation(entry);
  useSelectionKeys(view?.selection);
  return view?.content;
}
