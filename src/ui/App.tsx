/**
 * App - Root React component for Code Ally UI
 *
 * This is the main entry point for the Ink-based terminal UI. It sets up
 * the context providers, manages global state, and coordinates the overall
 * application structure.
 */

import React, { useEffect, useRef, useMemo, useState } from 'react';
import { Box, useApp } from 'ink';
import { ActivityStream } from '../services/ActivityStream.js';
import { ActivityProvider, useActivityStreamContext } from './contexts/ActivityContext.js';
import { AppProvider, useAppContext } from './contexts/AppContext.js';
import { TerminalProvider } from './contexts/TerminalContext.js';
import type { Config } from '../types/index.js';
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
import { Composer } from './prompt/Composer.js';
import { edit, EMPTY_EDITOR, type EditorState } from './prompt/editor.js';
import { QueuedMessages } from './prompt/QueuedMessages.js';
import { createSubmitter } from './prompt/submit.js';
import { AgentFleetView, agentFleetLabel } from './components/AgentFleetView.js';
import { ConversationPane } from './components/ConversationPane.js';
import { ConversationStatus, IdleStatus } from './components/ConversationStatus.js';
import { Agent } from '../agent/Agent.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { childRoute, primaryRoute } from '../services/ConversationRoute.js';
import { useServiceInitialization } from './hooks/useServiceInitialization.js';
import { resumeSavedSession, useSessionResume } from './hooks/useSessionResume.js';
import { useActivitySubscriptions } from './hooks/useActivitySubscriptions.js';
import { useConversationKeys } from './hooks/useConversationKeys.js';
import { useFleetNavigation } from './hooks/useFleetNavigation.js';
import { useAgentDiagnostics } from './hooks/useAgentDiagnostics.js';
import { useSelectionCopy } from './hooks/useSelectionCopy.js';
import { useTaskWake } from './hooks/useTaskWake.js';
import { useAgentRouting, type AgentRouting } from './hooks/useAgentRouting.js';
import { useConversationSelector, selectThinking, selectActivity, shallowEqual } from './hooks/useConversationSelector.js';
import { SyntaxHighlighter } from '../services/SyntaxHighlighter.js';
import { clearMarkdownCache } from './transcript/markdown/blocks.js';
import { AmbientHints, hint } from './keys/KeyHints.js';
import { Footer } from './shell/Footer.js';
import { NoticeLine } from './shell/NoticeLine.js';
import { useNotices } from './shell/notices.js';
import { formatDisplayName } from './theme/format.js';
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

  /** Profile color */
  accent?: string;

  /** False when the terminal or the user wants no color */
  color?: boolean;

  /** Force show setup wizard (e.g., from --init flag) */
  showSetupWizard?: boolean;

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
  const connectionState = useProviderDiagnostics(validateProviderOnStartup === true, state.config, activityStream);

  // Initialize services (command history, completion provider, command handler)
  const { commandHistory, completionProvider, commandHandler, shouldShowSetupWizard } = useServiceInitialization(
    actions,
    showSetupWizard
  );

  // Each conversation has a draft of its own, with its own undo.
  const [drafts, setDrafts] = useState<Record<string, EditorState>>({});
  const draft = drafts[state.activeAgentId] ?? EMPTY_EDITOR;
  const changeDraft = React.useCallback((id: string, change: (current: EditorState) => EditorState) =>
    setDrafts(current => ({ ...current, [id]: change(current[id] ?? EMPTY_EDITOR) })), []);
  // Sets apart what was put in the prompt until it is edited.
  const [insertedText, setInsertedText] = useState<string>();
  const insert = React.useCallback((text: string) => {
    changeDraft('main', current => edit(current, { type: 'replace', text }));
    setInsertedText(text);
  }, [changeDraft]);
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
    resumeSession === 'interactive' ? null : resumeSession,
    primaryAgent,
    actions
  );

  useActivitySubscriptions(state, actions, primaryAgent);

  const agents = ServiceRegistry.getInstance().get('background_agent_manager');
  const mainRoute = useMemo(() => primaryRoute(primaryAgent, activityStream), [primaryAgent, activityStream]);
  // Captured per submission, so navigation cannot redirect one that is under way.
  const route = useMemo(() => foregroundAgentId === 'main' ? mainRoute : childRoute(foregroundAgent, foregroundAgentId, agents),
    [mainRoute, foregroundAgent, foregroundAgentId, agents]);

  // The answer is for the agent that asked, whichever conversation is in view.
  const dialogs = useDialogController((instruction, agentId) => {
    const task = agents?.listTasks().find(({ subAgent }) => subAgent.getInstanceId() === agentId);
    if (task) void submitter.instruct(instruction, childRoute(task.subAgent, task.id, agents));
    else if (!agentId || agentId === primaryAgent.getInstanceId()) void submitter.instruct(instruction, mainRoute);
    else notify('Instruction not sent: the agent that asked has finished', { failed: true });
  });
  const { open: openSurface } = dialogs;
  const resume = React.useCallback((id: string) => resumeSavedSession(id, primaryAgent, actions), [primaryAgent, actions]);
  const report = React.useCallback((content: string) =>
    actions.addMessage({ role: 'assistant', content, metadata: { isCommandResponse: true } }), [actions]);
  const { exit } = useApp();
  const terminal = useMemo(() => ({ open: openSurface, insert, resume, exit: () => exit() }), [openSurface, insert, resume, exit]);

  const submitter = useMemo(() => createSubmitter({
    registry: ServiceRegistry.getInstance(), commands: commandHandler, history: commandHistory ?? undefined, terminal, notify,
  }), [commandHandler, commandHistory, terminal, notify]);
  const dialogOpen = dialogs.requests.length > 0 || dialogs.surface !== undefined;

  // Auto-wake the idle main agent when a watched task completes.
  const primaryThinking = useConversationSelector(primaryAgent.getSession(), selectThinking);
  useTaskWake({ isThinking: primaryThinking, activeAgentId: state.activeAgentId, submit: text => void submitter.wake(text, mainRoute) });

  const displayed = useConversationSelector(conversationSource, selectActivity, shallowEqual);

  const promptEmpty = draft.text === '';
  // An agent in view stops alone, unless a request is in front, which can be from any of them.
  const interrupt = () => interruptTurn(foregroundAgent, isChildSelected && !dialogs.requests.length ? undefined : activityStream);
  const isRunning = () => !completedChild && foregroundAgent.getSession().isRunning();
  useConversationKeys({
    isRunning, interrupt, promptEmpty,
    finished: completedChild,
    leave: isChildSelected ? returnToMain : undefined,
    rewind: () => openSurface({ kind: 'rewind' }),
    background: fleet.handleBackgroundCommand,
    recall: () => {
      const last = promptEmpty ? queue.getSnapshot().at(-1) : undefined;
      const text = last && queue.remove(last.id)?.text;
      if (!text) return;
      fleet.handleExitFleet();
      // Nobody is left to send it to here, and the main prompt can hold a draft.
      const target = completedChild ? 'main' : state.activeAgentId;
      changeDraft(target, current => edit(current, { type: 'replace', text: [current.text, text].filter(Boolean).join('\n') }));
      if (completedChild) returnToMain();
    },
  });

  const exitArmed = useInterruptKey({
    request: dialogs.requests.length > 0,
    surface: dialogs.surface !== undefined,
    draft: !promptEmpty,
    settling: displayed.isCancelling,
    isRunning,
    interrupt,
    // Undo brings it back.
    clearDraft: () => changeDraft(state.activeAgentId, current => edit(current, { type: 'replace', text: '' })),
  });

  const openingSurface = shouldShowSetupWizard ? 'setup' : resumeSession === 'interactive' ? 'sessions' : undefined;
  const openingSurfaceShown = useRef(false);
  const readySignalled = useRef(false);
  const servicesReady = sessionLoaded && commandHandler !== null && completionProvider !== null;
  // Whoever waits for it types a prompt next, which has to wait for what the
  // session opens with. Before the effect that opens that, so it is not taken
  // for closed while it is still to be drawn.
  useEffect(() => {
    if (readySignalled.current || !servicesReady || (openingSurface && (!openingSurfaceShown.current || dialogs.surface))) return;
    readySignalled.current = true;
    onInteractiveReady?.();
  }, [servicesReady, openingSurface, dialogs.surface, onInteractiveReady]);
  useEffect(() => {
    if (!openingSurface) return;
    openSurface({ kind: openingSurface });
    openingSurfaceShown.current = true;
  }, [openingSurface, openSurface]);

  const surfaceContext: SurfaceContext = {
    registry: ServiceRegistry.getInstance(),
    agent: primaryAgent,
    actions,
    child: isChildSelected,
    insert,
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

  const displayedAgentName = isChildSelected
    ? formatDisplayName(selectedTask?.agentType ?? 'agent') : 'ally';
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
        modelClient={foregroundAgent.getModelClient()}
        permissionMode={permission.effectiveMode}
        requestedPermissionMode={state.config.permission_mode}
        onPermissionModeCycle={() => permission.cycle(true)}
      >
        {terminalRows >= 14 && !Object.values(displayed).some(Boolean) && (
          <IdleStatus outcome={selectedTask?.status === 'running' ? undefined : selectedTask?.status} noModel={!displayedModel}
            agentName={isChildSelected ? selectedTask ? agentFleetLabel(selectedTask) : displayedAgentName : undefined}/>
        )}
        <QueuedMessages inputs={pendingInput} promptEmpty={promptEmpty}/>
        {completedChild && <Box paddingLeft={1}><AmbientHints hints={[hint('composer', 'interrupt', 'back to main')]}/></Box>}
        <Composer
          key={state.activeAgentId}
          draft={draft}
          onDraftChange={next => {
            // Whoever writes has left the list of agents.
            fleet.handleExitFleet();
            changeDraft(state.activeAgentId, () => next);
          }}
          onSubmit={(intent, prompt) => submitter.submit(intent, prompt, route) !== undefined}
          onEmptySubmit={() => foregroundAgent.getSession().resumePending()}
          onOpenFleet={fleet.handleEnterFleet}
          history={commandHistory ?? undefined}
          completions={completionProvider ?? undefined}
          agent={foregroundAgent}
          child={isChildSelected}
          finished={completedChild}
          focused={!fleet.fleetFocused}
          permissionMode={permission.effectiveMode}
          inserted={!promptEmpty && draft.text === insertedText}
        />
        {/* Reachable with ↓ from an empty prompt */}
        <AgentFleetView
          agents={backgroundAgents}
          selectedIndex={fleet.fleetSelectedIndex}
          focused={fleet.fleetFocused}
          manageable={promptEmpty}
          activeAgentId={state.activeAgentId}
          onOptionPress={fleet.handleEnterAgent}
          maxVisible={Math.max(1, Math.min(4, Math.floor(terminalRows / 8)))}
          showDetails={terminalRows >= 16}
        />
        <Footer
          requestedMode={state.config.permission_mode}
          onModeCycle={() => permission.cycle()}
          exitArmed={exitArmed}
          notice={notice}
          source={conversationSource}
          model={displayedModel}
          agentName={isChildSelected ? displayedAgentName : undefined}
          diagnostics={diagnostics}
        />
      </DialogHost>
      </>
    }>
      <ConversationPane
        source={conversationSource}
        expandTools={detailsFor === conversationSource}
        onToggleToolCall={conversationControls?.toggleToolCallExpanded}
        rewindNotices={isChildSelected ? [] : state.rewindNotices}
        staticRemountKey={state.staticRemountKey}
        connectionState={connectionState}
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
