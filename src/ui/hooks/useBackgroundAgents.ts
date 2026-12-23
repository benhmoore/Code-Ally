/**
 * useBackgroundAgents Hook
 *
 * Provides the live list of background agents for the fleet view below the
 * prompt. List membership changes are infrequent (driven by AGENT_START /
 * AGENT_END / AGENT_BACKGROUND_COMPLETE), so re-rendering on those events is
 * cheap. Elapsed time and token counts are refreshed by a single shared 1s
 * tick read directly from each agent's manager task — never routed through
 * AppContext, so the conversation transcript is never re-rendered by it.
 */

import { useState, useEffect } from 'react';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { BackgroundAgentStatus } from '@services/BackgroundAgentManager.js';
import { useActivityStreamContext } from '../contexts/ActivityContext.js';
import { ActivityEventType } from '@shared/index.js';
import { POLLING_INTERVALS } from '@config/constants.js';
import type { BackgroundAgentTask } from '@services/BackgroundAgentManager.js';
import type { ToolCallState } from '@shared/index.js';
import { formatDisplayName } from '@utils/format.js';
import { AWAITING_USER } from '@utils/toolStatus.js';

export interface BackgroundAgentInfo {
  id: string;
  agentType: string;
  taskPrompt: string;
  description?: string;
  status: BackgroundAgentStatus;
  startTime: number;
  endTime: number | null;
  /** Live estimated token count for the agent's conversation */
  tokens: number;
  /** Model serving the agent, including a failover backup */
  model?: string;
  /** What a running agent is doing now */
  activity?: string;
  /** Why a failed agent stopped */
  error?: string | null;
  /** Stop was requested but the run has not settled */
  stopping?: boolean;
  subAgent: BackgroundAgentTask['subAgent'];
  completedView: BackgroundAgentTask['completedView'];
  completedModel: BackgroundAgentTask['completedModel'];
  inputQueue: BackgroundAgentTask['inputQueue'];
}

/** Describe the newest unfinished tool call, or the model's own work between calls. */
export function describeAgentActivity(calls: readonly ToolCallState[], isCompacting = false): string {
  if (isCompacting) return 'Compacting conversation';
  if (calls.some(call => call.status === 'awaiting_user')) return AWAITING_USER;
  const call = calls.findLast(item => ['pending', 'validating', 'executing'].includes(item.status));
  if (!call) return 'Thinking';
  const args = call.arguments ?? {};
  const target = [args.command, args.file_path, args.pattern, args.query, args.url, args.path]
    .find(value => typeof value === 'string' && value.trim());
  return formatDisplayName(call.toolName) + (target ? ' ' + target : '');
}

function readActivity(task: BackgroundAgentTask): string | undefined {
  if (task.status !== 'running') return undefined;
  // A pooled agent can still hold an earlier task's finished calls; only live ones are read.
  const view = task.subAgent?.getConversationView?.().getSnapshot();
  return view && describeAgentActivity(view.activeToolCalls, view.isCompacting);
}

function readAgents(): BackgroundAgentInfo[] {
  const registry = ServiceRegistry.getInstance();
  const manager = registry.get('background_agent_manager');
  if (!manager) return [];

  return manager.listTasks()
    .map((task) => ({
      id: task.id,
      agentType: task.agentType,
      taskPrompt: task.taskPrompt,
      description: task.description,
      status: task.status,
      startTime: task.startTime,
      endTime: task.endTime,
      tokens: task.completedTokens ?? task.subAgent?.getTokenManager?.()?.getCurrentTokenCount?.() ?? 0,
      // A settled task's pooled agent may already be running something else.
      model: task.completedModel ?? (task.status === 'running'
        ? task.routedModel ?? task.subAgent?.getModelClient?.()?.modelName : undefined),
      activity: readActivity(task),
      error: task.error,
      stopping: task.status === 'running' && task.cancellationRequested,
      subAgent: task.subAgent,
      completedView: task.completedView,
      completedModel: task.completedModel,
      inputQueue: task.inputQueue,
    }));
}

/**
 * Returns the current list of background agents, refreshed live.
 */
export function useBackgroundAgents(): BackgroundAgentInfo[] {
  const [agents, setAgents] = useState<BackgroundAgentInfo[]>(() => readAgents());
  const activityStream = useActivityStreamContext();
  const hasRunningAgents = agents.some(agent => agent.status === 'running');

  useEffect(() => {
    const refresh = () => setAgents(readAgents());

    // Membership/status changes — small delay lets the manager settle first.
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const onChange = () => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(refresh, 50);
    };
    const unsubStart = activityStream.subscribe(ActivityEventType.AGENT_START, onChange);
    const unsubEnd = activityStream.subscribe(ActivityEventType.AGENT_END, onChange);
    const unsubComplete = activityStream.subscribe(ActivityEventType.AGENT_BACKGROUND_COMPLETE, onChange);
    // A command can outlive the agent that started it, and is told of on the stream of that agent.
    const unsubExit = activityStream.observeTree(({ type }) => {
      if (type === ActivityEventType.BACKGROUND_PROCESS_EXIT) onChange();
    });

    // Shared 1s tick for live elapsed + token counts.
    const interval = hasRunningAgents ? setInterval(refresh, POLLING_INTERVALS.STATUS_FAST) : undefined;

    refresh();
    return () => {
      unsubStart();
      unsubEnd();
      unsubComplete();
      unsubExit();
      clearInterval(interval);
      clearTimeout(refreshTimer);
    };
  }, [activityStream, hasRunningAgents]);

  return agents;
}
