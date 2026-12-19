/** Application preferences and navigation. Live conversation subscriptions belong to surfaces. */
import React, { createContext, useContext, useState, useCallback } from 'react';
import { useStdout } from 'ink';
import type { Message, Config } from '@shared/index.js';
import type { ConversationViewStore, ConversationViewSnapshot } from '@services/ConversationViewStore.js';

export type CompactionNotice = ConversationViewSnapshot['compactionNotices'][number];
export type StatusMessage = ConversationViewSnapshot['statusMessages'][number];

export interface RewindNotice {
  id: string;
  timestamp: number;
  targetMessageIndex: number;
  restoredFiles?: string[];
  failedRestorations?: string[];
}

export interface AppState {
  config: Config;
  rewindNotices: RewindNotice[];
  staticRemountKey: number;
  activeSubAgents: string[];
  activeAgentId: string;
}

export interface AppActions {
  addMessage: (message: Message) => void;
  updateConfig: (config: Partial<Config>) => void;
  setContextUsage: (percentage: number) => void;
  addRewindNotice: (notice: RewindNotice) => void;
  clearRewindNotices: () => void;
  forceStaticRemount: () => void;
  /** Repaint the owner's current projection without replacing conversation state. */
  repaintConversationSurface: () => void;
  addSubAgent: (agentName: string) => void;
  removeSubAgent: (agentName: string) => void;
  setActiveAgentId: (agentId: string) => void;
}

export interface AppContextValue {
  state: AppState;
  actions: AppActions;
}
export const AppContext = createContext<AppContextValue | null>(null);

export interface AppProviderProps {
  conversationStore: Pick<ConversationViewStore,
    'addDisplayMessage' | 'setContextUsage'>;
  initialConfig: Config;
  children: React.ReactNode;
}


export function clearTerminalPreservingInk(write: (data: string) => void): void {
  write('\x1B[2J\x1B[3J\x1B[H');
}

/** Keep UI preferences and navigation local; the session owns conversation state. */
export const AppProvider: React.FC<AppProviderProps> = ({ initialConfig, conversationStore, children }) => {
  const { write: writeToStdout } = useStdout();
  const [config, setConfig] = useState(initialConfig);
  const [rewindNotices, setRewindNotices] = useState<RewindNotice[]>([]);
  const [staticRemountKey, setStaticRemountKey] = useState(0);
  const [activeSubAgents, setActiveSubAgents] = useState<string[]>([]);
  const [activeAgentId, setActiveAgentId] = useState('main');

  const updateConfig = useCallback((updates: Partial<Config>) => {
    setConfig(previous => ({ ...previous, ...updates }));
  }, []);
  const addRewindNotice = useCallback((notice: RewindNotice) => {
    setRewindNotices(previous => [...previous, notice].slice(-100));
  }, []);
  const clearRewindNotices = useCallback(() => setRewindNotices([]), []);
  const forceStaticRemount = useCallback(() => setStaticRemountKey(previous => previous + 1), []);
  const repaintConversationSurface = useCallback(() => {
    // Clear before remounting Static so the replacement projection is not erased.
    clearTerminalPreservingInk(writeToStdout);
    setStaticRemountKey(previous => previous + 1);
  }, [writeToStdout]);
  const addSubAgent = useCallback((name: string) => {
    setActiveSubAgents(previous => previous.includes(name) ? previous : [...previous, name]);
  }, []);
  const removeSubAgent = useCallback((name: string) => {
    setActiveSubAgents(previous => previous.filter(candidate => candidate !== name));
  }, []);

  const state: AppState = React.useMemo(() => ({
    config,
    rewindNotices, staticRemountKey, activeSubAgents, activeAgentId,
  }), [config, rewindNotices, staticRemountKey, activeSubAgents, activeAgentId]);
  const actions: AppActions = React.useMemo(() => ({
    addMessage: conversationStore.addDisplayMessage,
    setContextUsage: conversationStore.setContextUsage,
    updateConfig, addRewindNotice, clearRewindNotices, forceStaticRemount,
    repaintConversationSurface, addSubAgent, removeSubAgent, setActiveAgentId,
  }), [conversationStore, updateConfig, addRewindNotice, clearRewindNotices, forceStaticRemount,
    repaintConversationSurface, addSubAgent, removeSubAgent]);
  const value = React.useMemo(() => ({ state, actions }), [state, actions]);
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

export function useAppContext(): AppContextValue {
  const context = useContext(AppContext);
  if (!context) throw new Error('useAppContext must be used within AppProvider');
  return context;
}
