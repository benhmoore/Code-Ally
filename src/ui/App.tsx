/**
 * App - Root React component for Code Ally UI
 *
 * This is the main entry point for the Ink-based terminal UI. It sets up
 * the context providers, manages global state, and coordinates the overall
 * application structure.
 */

import React, { useMemo, useState } from 'react';
import { ActivityStream } from '../services/ActivityStream.js';
import { ActivityProvider, useActivityStreamContext } from './contexts/ActivityContext.js';
import { AppProvider, useAppContext } from './contexts/AppContext.js';
import { TerminalProvider } from './contexts/TerminalContext.js';
import type { Config } from '../types/index.js';
import type { SurfaceRequest } from '../types/surface.js';
import { BottomAlignedLayout } from './components/BottomAlignedLayout.js';
import { useProviderDiagnostics } from './hooks/useProviderDiagnostics.js';
import { useTerminalRows } from './hooks/useTerminalRows.js';
import { usePermissionMode } from './hooks/usePermissionPolicy.js';
import { DialogHost } from './dialogs/DialogHost.js';
import { SurfaceView } from './dialogs/SurfaceView.js';
import type { SurfaceContext } from './surfaces/context.js';
import { useDialogController } from './dialogs/DialogController.js';
import { isWaiting } from './dialogs/requestInbox.js';
import { KeyRouter, useKeys } from './keys/KeyRouter.js';
import { useInterruptKey } from './hooks/useInterruptKey.js';
import { interruptTurn } from './utils/interruptTurn.js';
import { DraftComposer } from './prompt/Composer.js';
import { QueuedMessages } from './prompt/QueuedMessages.js';
import { PeerList } from './prompt/PeerList.js';
import { usePrompt } from './prompt/usePrompt.js';
import { AgentFleetView } from './components/AgentFleetView.js';
import { ConversationPane } from './components/ConversationPane.js';
import { ConversationStatus, IdleStatus } from './components/ConversationStatus.js';
import { Agent } from '../agent/Agent.js';
import { isSubmittedPrompt } from '../services/conversationBounds.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { useServiceInitialization } from './hooks/useServiceInitialization.js';
import { resumeSavedSession, useSessionResume } from './hooks/useSessionResume.js';
import { useActivitySubscriptions } from './hooks/useActivitySubscriptions.js';
import { useConversationKeys } from './hooks/useConversationKeys.js';
import { useFleetNavigation } from './hooks/useFleetNavigation.js';
import { useAgentDiagnostics } from './hooks/useAgentDiagnostics.js';
import { useSelectionCopy } from './hooks/useSelectionCopy.js';
import { useOpening } from './hooks/useOpening.js';
import { useTaskWake } from './hooks/useTaskWake.js';
import { useAgentRun } from './hooks/useAgentRun.js';
import { useAgentRouting, type AgentRouting } from './hooks/useAgentRouting.js';
import { useConversationSelector, selectThinking, selectActivity, shallowEqual, type ConversationSnapshot } from './hooks/useConversationSelector.js';
import { Footer } from './shell/Footer.js';
import { NoticeLine } from './shell/NoticeLine.js';
import { useNotices } from './shell/notices.js';
import { ThemeProvider } from './theme/ThemeProvider.js';
import { PointerProvider, shouldTrackPointer } from './contexts/PointerContext.js';
import { TerminalImagesContext } from './contexts/TerminalImagesContext.js';
import type { TerminalImages } from '../services/TerminalImages.js';
import type { TerminalInputStream } from '@utils/terminalInput.js';

export interface AppProps {
  /** Initial configuration */
  config: Config;

  /** Activity stream instance */
  activityStream?: ActivityStream;

  /** Terminal input with mouse and cursor reports split off; enables clicks */
  terminalInput?: TerminalInputStream;

  /** Image previews; enabled once the terminal reports that it can draw them */
  terminalImages?: TerminalImages;

  /** Agent instance */
  agent: Agent;

  /** Session to resume (session ID, 'interactive' for selector, or null) */
  resumeSession?: string | 'interactive' | null;

  /** False when the terminal or the user wants no color */
  color?: boolean;

  /** Force show setup wizard (e.g., from --init flag) */
  showSetupWizard?: boolean;

  /** Number of connected MCP servers */
  activeMcpCount?: number;

  /** Total number of configured MCP servers */
  totalMcpCount?: number;

  /** Called once startup services and any direct session resume are ready. */
  onInteractiveReady?: () => void;

  /** One-off notices from session startup, shown with the header. */
  startupNotices?: string[];
  validateProviderOnStartup?: boolean;
}

const selectHasPrompts = (view: ConversationSnapshot) => view.messages.some(isSubmittedPrompt);
const SETUP: SurfaceRequest = { kind: 'setup' };
const SESSIONS: SurfaceRequest = { kind: 'sessions' };

/**
 * Inner app component that uses contexts
 *
 * This component is wrapped by providers and has access to all context values.
 * It subscribes to activity events and updates the app state accordingly.
 * Memoized to prevent unnecessary re-renders when children update.
 */
type AppContentProps = Omit<AppProps, 'config' | 'activityStream' | 'agent' | 'color'> & AgentRouting;

const AppContentComponent: React.FC<AppContentProps> = ({
  foregroundAgent,
  foregroundAgentId,
  primaryAgent,
  selectForegroundConversation,
  returnToPrimaryConversation,
  resumeSession,
  showSetupWizard,
  activeMcpCount,
  totalMcpCount,
  onInteractiveReady,
  startupNotices,
  terminalInput,
  terminalImages,
  validateProviderOnStartup,
}) => {
  const { state, actions } = useAppContext();
  const activityStream = useActivityStreamContext();
  const connectionState = useProviderDiagnostics(validateProviderOnStartup === true, state.config, activityStream);

  // Initialize services (command history, completion provider, command handler)
  const { commandHistory, completionProvider, commandHandler, shouldShowSetupWizard } = useServiceInitialization(
    actions,
    showSetupWizard
  );

  const foregroundStream = foregroundAgentId === 'main' ? activityStream : foregroundAgent.getActivityStream();
  const { notice, notify } = useNotices(useMemo(() => [activityStream, foregroundStream], [activityStream, foregroundStream]));
  const fleet = useFleetNavigation({
    activeAgentId: state.activeAgentId, primaryAgent, foregroundAgent, foregroundAgentId,
    selectForegroundConversation, returnToPrimaryConversation, actions, notify,
  });
  const { backgroundAgents, selectedTask, completedChild, isChildSelected, conversationSource, conversationControls, returnToMain } = fleet;
  const queue = selectedTask?.inputQueue ?? foregroundAgent.getInputQueue();
  const pendingInput = React.useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  const permission = usePermissionMode(state.config, actions, notify);

  // Handle session resumption on mount
  const { sessionLoaded } = useSessionResume(
    resumeSession === 'interactive' ? null : resumeSession,
    primaryAgent,
    actions
  );

  useActivitySubscriptions(state.config, actions, primaryAgent);

  // The answer is for the agent that asked, whichever conversation is in view.
  const dialogs = useDialogController((instruction, agentId) => prompt.instruct(instruction, agentId));
  const { open: openSurface } = dialogs;
  const resume = React.useCallback((id: string) => resumeSavedSession(id, primaryAgent, actions), [primaryAgent, actions]);
  const report = React.useCallback((content: string) =>
    actions.addMessage({ role: 'assistant', content, metadata: { isCommandResponse: true } }), [actions]);
  const prompt = usePrompt({
    conversationId: state.activeAgentId, primaryAgent, foregroundAgent, foregroundAgentId, activityStream,
    commands: commandHandler, history: commandHistory, open: openSurface, resume, notify,
  });
  const dialogOpen = dialogs.requests.length > 0 || dialogs.surface !== undefined;

  // Auto-wake the idle main agent when a watched task completes.
  const primaryThinking = useConversationSelector(primaryAgent.getSession(), selectThinking);
  useTaskWake({ isThinking: primaryThinking, activeAgentId: state.activeAgentId, transcriptViewKey: state.transcriptViewKey,
    submit: prompt.wake, allowPeerWake: prompt.isEmpty && !dialogOpen });

  const displayed = useConversationSelector(conversationSource, selectActivity, shallowEqual);

  // An agent in view stops alone, unless a request is in front, which can be from any of them.
  const interrupt = () => interruptTurn(foregroundAgent, isChildSelected && !dialogs.requests.length ? undefined : activityStream);
  const hasPrompts = useConversationSelector(primaryAgent.getSession(), selectHasPrompts);
  const isRunning = () => !completedChild && foregroundAgent.getSession().isRunning();
  const { rewindArmed, selected } = useConversationKeys({
    isRunning, interrupt,
    leave: isChildSelected ? returnToMain : undefined,
    rewind: hasPrompts ? () => openSurface({ kind: 'rewind' }) : undefined,
    background: fleet.handleBackgroundCommand,
    pending: prompt.isEmpty && !fleet.fleetFocused && !dialogOpen ? pendingInput : [],
    cancel: id => queue.remove(id),
    recall: id => {
      const text = queue.remove(id, 'edit')?.text;
      if (!text) return;
      fleet.handleExitFleet();
      // Nobody is left to send it to here, and the main prompt can hold a draft.
      prompt.drafts.append(completedChild ? 'main' : state.activeAgentId, text);
      if (completedChild) returnToMain();
    },
  });

  const exitArmed = useInterruptKey({
    request: dialogs.requests.length > 0,
    surface: dialogs.surface !== undefined,
    draft: !prompt.isEmpty,
    settling: displayed.isCancelling,
    isRunning,
    interrupt,
    clearDraft: () => {
      queue.discardEdit();
      prompt.drafts.replace(state.activeAgentId, '');
    },
  });

  useOpening({
    surface: shouldShowSetupWizard ? SETUP : resumeSession === 'interactive' ? SESSIONS : undefined,
    isCovered: dialogs.surface !== undefined,
    isLoaded: sessionLoaded && commandHandler !== null && completionProvider !== null,
    open: openSurface,
    onReady: onInteractiveReady,
  });

  const surfaceContext: SurfaceContext = {
    registry: ServiceRegistry.getInstance(),
    agent: primaryAgent,
    actions,
    child: isChildSelected,
    insert: text => prompt.drafts.insert(text),
    resume,
  };

  const diagnosticAgent = !completedChild && foregroundAgentId === state.activeAgentId ? foregroundAgent : undefined;
  const diagnostics = useAgentDiagnostics(diagnosticAgent,
    completedChild ? selectedTask?.tokens : undefined);

  const { isDebugMode } = diagnostics;
  const terminalRows = useTerminalRows();

  // Create debug-enhanced config when debug mode is active
  const effectiveConfig = useMemo(() => {
    if (!isDebugMode) {
      return state.config;
    }

    // Override debug-related settings when in debug mode
    return {
      ...state.config,
      show_tool_parameters_in_chat: true,
      show_full_tool_output: true,
      show_thinking_in_chat: true,
    };
  }, [isDebugMode, state.config]);

  const run = useAgentRun(selectedTask);
  const displayedModel = isChildSelected
    ? selectedTask?.model
    : state.config.model;
  const statusIndicator = completedChild ? null : (
    <ConversationStatus
      ownerId={`${foregroundAgentId}:${foregroundAgent.getInstanceId()}`}
      source={conversationSource}
      hidden={dialogs.requests[0] !== undefined && isWaiting(dialogs.requests[0])}
      asked={dialogs.requests.length > 0}
      activityStream={isChildSelected ? foregroundAgent.getActivityStream() : undefined}
      child={isChildSelected}
      hasDraft={!prompt.isEmpty}
    />
  );

  // Presentation state works for frozen agent transcripts as well as live sessions.
  const [detailsFor, setDetailsFor] = useState<typeof conversationSource | null>(null);
  const handleToggleToolOutput = React.useCallback(() => {
    setDetailsFor(previous => previous === conversationSource ? null : conversationSource);
  }, [conversationSource]);
  useKeys('app', action => {
    if (action !== 'details') return false;
    handleToggleToolOutput();
    return true;
  });

  // Without reporting, the terminal scrolls its own history over the prompt.
  const pointerTracking = shouldTrackPointer(effectiveConfig.mouse_support, dialogOpen || fleet.fleetFocused);
  const onSelect = useSelectionCopy(notify);

  // Images belong to the alternate screen, which Ink leaves once the tree has unmounted.
  React.useEffect(() => () => terminalImages?.dispose(), [terminalImages]);

  return (
    <PointerProvider input={terminalInput} tracking={pointerTracking}>
    <TerminalImagesContext.Provider value={effectiveConfig.show_image_previews && terminalImages ? terminalImages : null}>
    <BottomAlignedLayout
      historyKey={state.activeAgentId}
      mouseInput={pointerTracking ? terminalInput : undefined}
      onSelect={onSelect}
      footer={
      <>

      <DialogHost
        dialogs={dialogs}
        status={statusIndicator}
        notice={notice && <NoticeLine notice={notice}/>}
        surface={dialogs.surface && (
          <SurfaceView key={dialogs.surface.id} request={dialogs.surface.request} context={surfaceContext}
            config={effectiveConfig} open={openSurface} close={dialogs.close} notify={notify} report={report}/>
        )}
        agents={backgroundAgents}
        modelClient={foregroundAgent.getModelClient()}
        config={effectiveConfig}
        permissionMode={permission.effectiveMode}
        requestedPermissionMode={state.config.permission_mode}
        onPermissionModeCycle={() => permission.cycle(true)}
      >
        {(terminalRows >= 14 || isChildSelected) && !Object.values(displayed).some(Boolean) && (
          <IdleStatus source={conversationSource} child={isChildSelected} noModel={!displayedModel}
            outcome={selectedTask?.status === 'running' ? undefined : selectedTask?.status}/>
        )}
        <PeerList service={ServiceRegistry.getInstance().get('peer_service')}/>
        <QueuedMessages inputs={pendingInput} selectedId={selected?.id} promptEmpty={prompt.isEmpty}/>
        <DraftComposer
          key={state.activeAgentId}
          drafts={prompt.drafts}
          conversationId={state.activeAgentId}
          // Whoever writes has left the list of agents.
          onWrite={fleet.handleExitFleet}
          onSubmit={prompt.submit}
          onEmptySubmit={() => foregroundAgent.getSession().resumePending()}
          onOpenFleet={fleet.handleEnterFleet}
          history={commandHistory ?? undefined}
          completions={completionProvider ?? undefined}
          agent={foregroundAgent}
          child={isChildSelected}
          finished={completedChild}
          queuedPreview={selected?.text}
          focused={!fleet.fleetFocused && !selected}
          permissionMode={permission.effectiveMode}
        />
        {/* Reachable with ↓ from an empty prompt */}
        <AgentFleetView
          agents={backgroundAgents}
          selectedIndex={fleet.fleetSelectedIndex}
          focused={fleet.fleetFocused}
          manageable={prompt.isEmpty}
          activeAgentId={state.activeAgentId}
          onOptionPress={fleet.handleEnterAgent}
          maxVisible={Math.max(1, Math.min(8, Math.floor(terminalRows / 4)))}
          showDetails={terminalRows >= 16}
        />
        <Footer
          requestedMode={state.config.permission_mode}
          onModeCycle={() => permission.cycle()}
          armed={exitArmed ? 'exit' : rewindArmed ? 'rewind' : undefined}
          notice={notice}
          source={conversationSource}
          model={displayedModel}
          child={isChildSelected}
          diagnostics={diagnostics}
        />
      </DialogHost>
      </>
    }>
      <ConversationPane
        source={conversationSource}
        expandTools={detailsFor === conversationSource}
        onToggleToolCall={conversationControls?.toggleToolCallExpanded}
        transcriptViewKey={state.transcriptViewKey}
        connectionState={connectionState}
        config={effectiveConfig}
        activeMcpCount={activeMcpCount}
        totalMcpCount={totalMcpCount}
        startupNotices={startupNotices}
        run={run}
      />

    </BottomAlignedLayout>
    </TerminalImagesContext.Provider>
    </PointerProvider>
  );
};

/**
 * Memoized AppContent - prevents re-renders unless props actually change.
 *
 * Uses React's default shallow prop comparison. A previous hand-written
 * comparator omitted the MCP count props, which silently froze those
 * header values when they changed at runtime; since every prop here is a
 * primitive or stable ref, the default comparison is both correct and safe.
 */
const AppContent = React.memo(AppContentComponent);

/** The colors follow the settings as they change. */
function ConfiguredTheme(props: Omit<React.ComponentProps<typeof ThemeProvider>, 'setting'>) {
  return <ThemeProvider setting={useAppContext().state.config.theme} {...props}/>;
}

/**
 * Root App Component
 *
 * Sets up all context providers and renders the main application.
 * This is the entry point for the Ink application.
 */
export const App: React.FC<AppProps> = ({ config, activityStream, agent, color, ...props }) => {
  const [stream] = useState(() => activityStream ?? new ActivityStream());
  const routing = useAgentRouting(agent);
  return (
    <TerminalProvider>
      <ActivityProvider activityStream={stream}>
        <AppProvider initialConfig={config} conversationStore={routing.primaryAgent.getSession()}>
          <KeyRouter>
            <ConfiguredTheme color={color} input={props.terminalInput}>
              <AppContent {...props} {...routing}/>
            </ConfiguredTheme>
          </KeyRouter>
        </AppProvider>
      </ActivityProvider>
    </TerminalProvider>
  );
};
