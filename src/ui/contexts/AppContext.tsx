/** Application preferences and navigation. Live conversation subscriptions belong to surfaces. */
import React, { createContext, useContext, useState, useCallback } from 'react';
import type { Message, Config } from '@shared/index.js';
import type { UndoneFile } from '@services/UndoCoordinator.js';
import type { ConversationViewStore, ConversationViewSnapshot } from '@services/ConversationViewStore.js';

export type CompactionNotice = ConversationViewSnapshot['compactionNotices'][number];
export type StatusMessage = ConversationViewSnapshot['statusMessages'][number];

export interface RewindNotice {
  id: string;
  timestamp: number;
  targetMessageIndex: number;
  undoneFiles: readonly UndoneFile[];
  failedRestorations: readonly string[];
}

export interface AppState {
  config: Config;
  rewindNotices: RewindNotice[];
  /** Changes when the transcript view must start over: see `resetTranscriptView`. */
  transcriptViewKey: number;
  activeAgentId: string;
}

export interface AppActions {
  addMessage: (message: Message) => void;
  updateConfig: (config: Partial<Config>) => void;
  setContextUsage: (percentage: number) => void;
  addRewindNotice: (notice: RewindNotice) => void;
  clearRewindNotices: () => void;
  /** Show another conversation, or this one after its history was replaced: scrolled to its end, nothing selected. */
  resetTranscriptView: () => void;
  setActiveAgentId: (agentId: string) => void;
}

export interface AppContextValue {
  state: AppState;
  actions: AppActions;
}
const AppContext = createContext<AppContextValue | null>(null);

export interface AppProviderProps {
  conversationStore: Pick<ConversationViewStore,
    'addDisplayMessage' | 'setContextUsage'>;
  initialConfig: Config;
  children: React.ReactNode;
}

/** Keep UI preferences and navigation local; the session owns conversation state. */
export const AppProvider: React.FC<AppProviderProps> = ({ initialConfig, conversationStore, children }) => {
  const [config, setConfig] = useState(initialConfig);
  const [rewindNotices, setRewindNotices] = useState<RewindNotice[]>([]);
  const [transcriptViewKey, setTranscriptViewKey] = useState(0);
  const [activeAgentId, setActiveAgentId] = useState('main');

  const updateConfig = useCallback((updates: Partial<Config>) => {
    setConfig(previous => ({ ...previous, ...updates }));
  }, []);
  const addRewindNotice = useCallback((notice: RewindNotice) => {
    setRewindNotices(previous => [...previous, notice].slice(-100));
  }, []);
  const clearRewindNotices = useCallback(() => setRewindNotices([]), []);
  const resetTranscriptView = useCallback(() => setTranscriptViewKey(previous => previous + 1), []);

  const state: AppState = React.useMemo(() => ({
    config, rewindNotices, transcriptViewKey, activeAgentId,
  }), [config, rewindNotices, transcriptViewKey, activeAgentId]);
  const actions: AppActions = React.useMemo(() => ({
    addMessage: conversationStore.addDisplayMessage,
    setContextUsage: conversationStore.setContextUsage,
    updateConfig, addRewindNotice, clearRewindNotices, resetTranscriptView, setActiveAgentId,
  }), [conversationStore, updateConfig, addRewindNotice, clearRewindNotices, resetTranscriptView]);
  const value = React.useMemo(() => ({ state, actions }), [state, actions]);
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

export function useAppContext(): AppContextValue {
  const context = useContext(AppContext);
  if (!context) throw new Error('useAppContext must be used within AppProvider');
  return context;
}
