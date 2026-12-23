/**
 * App - Root React component for Code Ally UI
 *
 * This is the main entry point for the Ink-based terminal UI. It sets up
 * the context providers, manages global state, and coordinates the overall
 * application structure.
 */

import React, { useEffect, useRef, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import { ActivityStream } from '../services/ActivityStream.js';
import { ActivityProvider, useActivityStreamContext } from './contexts/ActivityContext.js';
import { AppProvider, useAppContext } from './contexts/AppContext.js';
import { TerminalProvider } from './contexts/TerminalContext.js';
import { ActivityEventType, Config } from '../types/index.js';
import { BottomAlignedLayout } from './components/BottomAlignedLayout.js';
import { useProviderDiagnostics } from './hooks/useProviderDiagnostics.js';
import { useTerminalRows } from './hooks/useTerminalRows.js';
import { PermissionModeStatus } from './components/PermissionModeStatus.js';
import { usePermissionMode } from './hooks/usePermissionPolicy.js';
import { ModalHost } from './components/ModalHost.js';
import { DialogHost } from './dialogs/DialogHost.js';
import { useDialogController } from './dialogs/DialogController.js';
import { isWaiting } from './dialogs/requestInbox.js';
import { KeyRouter, useKeys } from './keys/KeyRouter.js';
import { useInterruptKey } from './hooks/useInterruptKey.js';
import { interruptTurn } from './utils/interruptTurn.js';
import { InputPrompt } from './components/InputPrompt.js';
import { EMPTY_DRAFT, type PromptDraft } from './hooks/usePromptDraft.js';
import { AgentFleetView, agentFleetLabel } from './components/AgentFleetView.js';
import { ConversationPane } from './components/ConversationPane.js';
import { ActiveModel, ConversationStatus, IdleStatus } from './components/ConversationStatus.js';
import { ConversationMetrics, SessionCostMetric } from './components/ConversationMetrics.js';
import { Agent } from '../agent/Agent.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { useServiceInitialization } from './hooks/useServiceInitialization.js';
import { useModalState } from './hooks/useModalState.js';
import { useSessionResume } from './hooks/useSessionResume.js';
import { useInputHandlers } from './hooks/useInputHandlers.js';
import { useActivitySubscriptions } from './hooks/useActivitySubscriptions.js';
import { useTerminalWidth } from './hooks/useTerminalWidth.js';
import { useBackgroundProcesses } from './hooks/useBackgroundProcesses.js';
import { useFleetNavigation } from './hooks/useFleetNavigation.js';
import { useAgentDiagnostics } from './hooks/useAgentDiagnostics.js';
import { useScheduledTaskCount } from './hooks/useScheduledTaskCount.js';
import { useSelectionCopy } from './hooks/useSelectionCopy.js';
import { useTaskWake } from './hooks/useTaskWake.js';
import { useAgentRouting, type AgentRouting } from './hooks/useAgentRouting.js';
import { useConversationSelector, selectThinking, selectActivity, shallowEqual } from './hooks/useConversationSelector.js';
import { SyntaxHighlighter } from '../services/SyntaxHighlighter.js';
import { clearMarkdownCache } from './components/MarkdownText.js';
import { getActiveProfile } from '../config/paths.js';
import { AmbientHints, hint, KeyHints } from './keys/KeyHints.js';
import { NoticeLine } from './shell/NoticeLine.js';
import { useNotices } from './shell/notices.js';
import { plural } from './theme/format.js';
import { ThemeProvider, useTheme } from './theme/ThemeProvider.js';
import { PointerProvider, shouldTrackPointer } from './contexts/PointerContext.js';
import { TerminalImagesContext } from './contexts/TerminalImagesContext.js';
import type { TerminalImages } from '../services/TerminalImages.js';
import type { TerminalInputStream } from '@utils/terminalInput.js';

/** Constant so the memoized status keeps its props. */
const CHILD_STEERING_HINTS = [hint('composer', 'send', 'steer')];
const MAIN_STEERING_HINTS = [...CHILD_STEERING_HINTS, hint('composer', 'queue')];

/**
 * Props for the App component
 */
interface AdvertisedModel {
  name: string;
  size?: number;
  modified_at?: string;
}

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

  /** Profile color */
  accent?: string;

  /** False when the terminal or the user wants no color */
  color?: boolean;

  /** Force show setup wizard (e.g., from --init flag) */
  showSetupWizard?: boolean;

  /** Force show model selector (e.g., when model not found during startup) */
  showModelSelector?: boolean;

  /** Available models from startup validation */
  availableModels?: AdvertisedModel[];

  /** Number of active plugins */
  activePluginCount?: number;

  /** Total number of loaded plugins */
  totalPluginCount?: number;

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

/**
 * Inner app component that uses contexts
 *
 * This component is wrapped by providers and has access to all context values.
 * It subscribes to activity events and updates the app state accordingly.
 * Memoized to prevent unnecessary re-renders when children update.
 */
type AppContentProps = Omit<AppProps, 'config' | 'activityStream' | 'agent' | 'accent' | 'color'> & AgentRouting;

const AppContentComponent: React.FC<AppContentProps> = ({
  foregroundAgent,
  foregroundAgentId,
  primaryAgent,
  selectForegroundConversation,
  returnToPrimaryConversation,
  resumeSession,
  showSetupWizard,
  showModelSelector,
  availableModels,
  activePluginCount,
  totalPluginCount,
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
  const theme = useTheme();
  useProviderDiagnostics(validateProviderOnStartup === true, state.config, activityStream);

  // Initialize services (command history, completion provider, command handler)
  const { commandHistory, completionProvider, commandHandler, shouldShowSetupWizard } = useServiceInitialization(
    primaryAgent,
    actions,
    showSetupWizard
  );

  // Manage all modal and selector state
  const modal = useModalState();
  const [drafts, setDrafts] = React.useState<Record<string, PromptDraft>>({});
  const inputDraft = drafts[state.activeAgentId] ?? EMPTY_DRAFT;
  const setInputDraft = React.useCallback((draft: PromptDraft) => {
    setDrafts(current => ({ ...current, [state.activeAgentId]: draft }));
  }, [state.activeAgentId]);
  const foregroundStream = foregroundAgentId === 'main' ? activityStream : foregroundAgent.getActivityStream();
  const { notice, notify } = useNotices(useMemo(() => [activityStream, foregroundStream], [activityStream, foregroundStream]));
  const fleet = useFleetNavigation({
    activeAgentId: state.activeAgentId, primaryAgent, foregroundAgent, foregroundAgentId,
    selectForegroundConversation, returnToPrimaryConversation, actions, notify,
  });
  const { backgroundAgents, selectedTask, completedChild, isChildSelected, conversationSource, conversationControls,
    returnToMain, handleEnterFleet, handleFleetNavigate, handleExitFleet, handleEnterAgent,
    handleBackgroundCommand, handleKillAgent } = fleet;
  const queue = selectedTask?.inputQueue ?? foregroundAgent.getInputQueue();
  const pendingInput = React.useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  const recallFollowUp = React.useCallback(() => {
    const last = queue.getSnapshot().at(-1);
    return last ? queue.remove(last.id)?.text : undefined;
  }, [queue]);

  // Track background processes for status line
  const backgroundProcessCount = useBackgroundProcesses();
  const scheduledTaskCount = useScheduledTaskCount();

  const permission = usePermissionMode(state.config, actions, notify);

  // Periodic cache maintenance — clear syntax highlighting and markdown parse caches
  // every 5 minutes to prevent unbounded memory growth in long sessions
  useEffect(() => {
    const CACHE_RESET_INTERVAL_MS = 5 * 60 * 1000;
    const interval = setInterval(() => {
      clearMarkdownCache();
      SyntaxHighlighter.getInstance().clearCache();
    }, CACHE_RESET_INTERVAL_MS);
    return () => clearInterval(interval);
  }, []);

  // Handle session resumption on mount
  const { sessionLoaded } = useSessionResume(
    resumeSession,
    primaryAgent,
    actions,
    modal.setSessionSelectRequest
  );

  const interactiveReadySignalled = useRef(false);
  useEffect(() => {
    if (interactiveReadySignalled.current
      || !onInteractiveReady
      || !sessionLoaded
      || !commandHandler
      || !completionProvider
      || shouldShowSetupWizard
      || showModelSelector
      || resumeSession === 'interactive') return;
    interactiveReadySignalled.current = true;
    onInteractiveReady();
  }, [
    commandHandler,
    completionProvider,
    onInteractiveReady,
    resumeSession,
    sessionLoaded,
    shouldShowSetupWizard,
    showModelSelector,
  ]);

  // Subscribe to all activity events
  useActivitySubscriptions(state, actions, modal, primaryAgent, activityStream);

  const conversationRoute = useMemo(() => ({
    id: foregroundAgentId,
    kind: foregroundAgentId === 'main' ? 'primary' as const : 'child' as const,
    agent: foregroundAgent,
    activityStream: foregroundStream,
    isAvailable: () => {
      if (foregroundAgentId === 'main') return true;
      return ServiceRegistry.getInstance()
        .get('background_agent_manager')
        ?.getTask(foregroundAgentId)?.status === 'running';
    },
  }), [foregroundStream, foregroundAgent, foregroundAgentId]);

  // Get input handler functions. The immutable route is captured per submit,
  // so navigation cannot redirect an already-running operation.
  const { handleInput, handleTaskWake, handleInterjection, handleFollowUp, handleBackgroundAndSubmit } = useInputHandlers(
    commandHandler,
    conversationRoute,
    actions,
    (description, accept) => modal.setCommandMenu({ menu: 'confirm', description, accept }),
  );

  const dialogs = useDialogController(handleInterjection);
  const dialogOpen = dialogs.requests.length > 0 || modal.hasOpenModal;

  // Auto-wake the idle main agent when a watched task completes.
  const primaryThinking = useConversationSelector(primaryAgent.getSession(), selectThinking);
  useTaskWake({ isThinking: primaryThinking, activeAgentId: state.activeAgentId, submit: handleTaskWake });

  const displayed = useConversationSelector(conversationSource, selectActivity, shallowEqual);

  // Recall fills the prompt, so it needs an empty one.
  const canRecall = pendingInput.length > 0 && !inputDraft.text && !fleet.fleetFocused;

  const exitArmed = useInterruptKey({
    request: dialogs.requests.length > 0,
    surface: modal.hasOpenModal,
    draft: inputDraft.text.length > 0,
    settling: displayed.isCancelling,
    isRunning: () => foregroundAgent.getSession().isRunning(),
    interrupt: () => interruptTurn(foregroundAgent, activityStream),
    clearDraft: () => {
      setInputDraft(EMPTY_DRAFT);
      modal.setPromptPrefilled(false);
    },
  });

  // Show setup wizard if needed
  const setSetupWizardOpen = modal.setSetupWizardOpen;
  useEffect(() => {
    if (shouldShowSetupWizard) {
      setSetupWizardOpen(true);
    }
  }, [shouldShowSetupWizard, setSetupWizardOpen]);

  // Track whether we've already shown the model selector (to prevent showing it twice)
  const modelSelectorShownRef = useRef(false);

  // Show model selector if model not found during startup (but NOT if setup wizard is open)
  useEffect(() => {
    if (showModelSelector && activityStream && !modal.setupWizardOpen && !modelSelectorShownRef.current) {
      modelSelectorShownRef.current = true;
      const requestId = `model_select_${Date.now()}`;
      const config = state.config;

      // Format available models for the selector
      const models = (availableModels || []).map(m => ({
        name: m.name,
        size: m.size ? `${(m.size / (1024 * 1024 * 1024)).toFixed(2)}GB` : undefined,
        modified: m.modified_at,
      }));

      activityStream.emit({
        id: requestId,
        type: ActivityEventType.MODEL_SELECT_REQUEST,
        timestamp: Date.now(),
        data: {
          requestId,
          models,
          currentModel: config.model,
          modelType: 'ally',
          typeName: 'primary model',
        },
      });
    }
  }, [showModelSelector, activityStream, availableModels, modal.setupWizardOpen, state.config]);


  const diagnosticAgent = !completedChild && foregroundAgentId === state.activeAgentId ? foregroundAgent : undefined;
  const { isDebugMode, debugStats, currentFocus } = useAgentDiagnostics(diagnosticAgent,
    completedChild ? selectedTask?.tokens : undefined);

  // Get full terminal width for elements that should expand (input, footer, modals)
  const terminalWidth = useTerminalWidth();
  const sessionUsage = ServiceRegistry.getInstance().get('session_manager')?.usage;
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

  const displayedAgentName = isChildSelected
    ? selectedTask?.agentType ?? state.activeAgentId : 'ally';
  const displayedModel = isChildSelected
    ? selectedTask?.model
    : state.config.model;
  const statusIndicator = completedChild ? null : (
    <ConversationStatus
      ownerId={`${foregroundAgentId}:${foregroundAgent.getInstanceId()}`}
      source={conversationSource}
      hidden={dialogs.requests[0] !== undefined && isWaiting(dialogs.requests[0])}
      activityStream={isChildSelected ? foregroundAgent.getActivityStream() : undefined}
      hideTodos={isChildSelected}
      steeringHints={isChildSelected ? CHILD_STEERING_HINTS : MAIN_STEERING_HINTS}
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
        surface={modal.hasOpenModal && (
          <ModalHost modal={modal} activityStream={activityStream} commandHandler={commandHandler}
            isChildSelected={isChildSelected} runCommand={handleInput}
            reportError={content => actions.addMessage({ role: 'assistant', content, metadata: { isError: true } })}/>
        )}
        modelClient={foregroundAgent.getModelClient()}
        permissionMode={permission.effectiveMode}
        requestedPermissionMode={state.config.permission_mode}
        onPermissionModeCycle={() => permission.cycle(true)}
      >
        {/* Bottom interaction region */}
        <Box flexDirection="column">
      {completedChild && (
        <Box paddingLeft={1}>
          <AmbientHints hints={[...(canRecall ? [hint('composer', 'recall')] : []), hint('composer', 'interrupt', 'back to main')]}/>
        </Box>
      )}
      {terminalRows >= 16 && pendingInput.length > 0 && (
        <Box flexDirection="column">
          <Box columnGap={2}>
            <Text dimColor wrap="truncate-end">{plural(pendingInput.length, 'queued follow-up')}</Text>
            {canRecall && !completedChild && <AmbientHints hints={[hint('composer', 'recall', 'edit or discard the last')]}/>}
          </Box>
          {pendingInput.slice(terminalRows >= 30 ? -2 : -1).map(input => <Text key={input.id} dimColor wrap="truncate">{input.status === 'not_sent' ? 'Not sent (conversation closed): ' : ''}{input.text}</Text>)}
        </Box>
      )}

          {terminalRows >= 14 && !displayed.isThinking && !displayed.isCompacting && !displayed.isCancelling && (
            <IdleStatus completed={!!completedChild}
              agentName={isChildSelected ? selectedTask ? agentFleetLabel(selectedTask) : displayedAgentName : undefined}/>
          )}

          {/* Input Prompt */}
          <InputPrompt
            key={state.activeAgentId}
            onSubmit={handleInput}
            onBackgroundAndSubmit={handleBackgroundAndSubmit}
            prominent
            onInterjection={handleInterjection}
            conversationReadOnly={completedChild}
            onFollowUp={state.activeAgentId === 'main' ? handleFollowUp : undefined}
            onRecallFollowUp={recallFollowUp}
            commandHistory={commandHistory || undefined}
            completionProvider={completionProvider || undefined}
            permissionMode={permission.effectiveMode}
            activityStream={activityStream}
            agent={foregroundAgent}
            prefillText={modal.inputPrefillText}
            onPrefillConsumed={() => modal.setInputPrefillText(undefined)}
            promptPrefilled={modal.promptPrefilled}
            onPromptPrefilledClear={() => modal.setPromptPrefilled(false)}
            draft={inputDraft}
            onDraftChange={setInputDraft}
            fleetFocused={fleet.fleetFocused}
            fleetCount={backgroundAgents.length}
            fleetSelectedIndex={fleet.fleetSelectedIndex}
            isViewingAgent={state.activeAgentId !== 'main'}
            onEnterFleet={handleEnterFleet}
            onFleetNavigate={handleFleetNavigate}
            onEnterAgent={handleEnterAgent}
            onExitFleet={handleExitFleet}
            onExitAgent={returnToMain}
            onBackgroundCommand={handleBackgroundCommand}
            onKillAgent={handleKillAgent}
          />

          {/* Background agent fleet — reachable with ↓ from an empty prompt */}
          <AgentFleetView
            compact
            agents={backgroundAgents}
            selectedIndex={fleet.fleetSelectedIndex}
            focused={fleet.fleetFocused}
            manageable={!inputDraft.text}
            activeAgentId={state.activeAgentId}
            onOptionPress={handleEnterAgent}
            maxVisible={Math.max(1, Math.min(4, Math.floor(terminalRows / 8)))}
            showDetails={terminalRows >= 16}
          />

          <PermissionModeStatus requestedMode={state.config.permission_mode} onCycle={() => permission.cycle()}>
            {exitArmed ? <Box paddingRight={1}><KeyHints inline hints={[hint('app', 'interrupt', 'again to exit')]}/></Box>
              : notice ? (
              <NoticeLine notice={notice}/>
            ) : terminalRows >= 9 && (
              <Box flexShrink={1} paddingRight={1}>
                <Text dimColor wrap="truncate-end">
                  {isDebugMode && <Text {...theme.info}>debug · </Text>}
                  <ActiveModel source={conversationSource} model={displayedModel}/>
                  {terminalWidth >= 60 && <ConversationMetrics source={conversationSource} kind="rate"/>}
                  {isDebugMode && ` · ${debugStats.heapMB} MB · ${debugStats.tokensUsed.toLocaleString()}${debugStats.tokensTotal ? `/${debugStats.tokensTotal.toLocaleString()}` : ''} tokens`}
                  {currentFocus && <> · focus {currentFocus}</>}
                  <ConversationMetrics source={conversationSource} kind="context"/>
                  {terminalWidth >= 60 && sessionUsage && <SessionCostMetric usage={sessionUsage}/>}
                  {getActiveProfile() !== 'default' && <> · <Text {...theme.accent}>{getActiveProfile()}</Text></>}
                  {backgroundProcessCount > 0 && <> · <Text {...theme.accent}>{backgroundProcessCount} running</Text></>}
                  {scheduledTaskCount > 0 && <> · {scheduledTaskCount} scheduled</>}
                  {displayedAgentName !== 'ally' && <> · <Text {...theme.accent}>{displayedAgentName}</Text></>}
                </Text>
              </Box>
            )}
          </PermissionModeStatus>
        </Box>
      </DialogHost>
      </>
    }>
      <ConversationPane
        source={conversationSource}
        expandTools={detailsFor === conversationSource}
        onToggleToolCall={conversationControls?.toggleToolCallExpanded}
        rewindNotices={isChildSelected ? [] : state.rewindNotices}
        staticRemountKey={state.staticRemountKey}
        config={effectiveConfig}
        activePluginCount={activePluginCount}
        totalPluginCount={totalPluginCount}
        activeMcpCount={activeMcpCount}
        totalMcpCount={totalMcpCount}
        startupNotices={startupNotices}
        currentAgent={displayedAgentName}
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
 * comparator omitted the plugin/MCP count props, which silently froze those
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
 *
 * @example
 * ```tsx
 * import { render } from 'ink';
 * import { App } from './ui/App.js';
 *
 * const config = await configManager.getConfig();
 * const { unmount } = render(<App config={config} />);
 * ```
 */
export const App: React.FC<AppProps> = ({ config, activityStream, agent, accent, color, ...props }) => {
  const [stream] = useState(() => activityStream ?? new ActivityStream());
  const routing = useAgentRouting(agent);
  return (
    <TerminalProvider>
      <ActivityProvider activityStream={stream}>
        <AppProvider initialConfig={config} conversationStore={routing.primaryAgent.getSession()}>
          <KeyRouter>
            <ConfiguredTheme accent={accent} color={color} input={props.terminalInput}>
              <AppContent {...props} {...routing}/>
            </ConfiguredTheme>
          </KeyRouter>
        </AppProvider>
      </ActivityProvider>
    </TerminalProvider>
  );
};

export default App;
