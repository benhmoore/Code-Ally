/**
 * One asynchronous delegation lifecycle owns execution, queued messages, pool
 * release, immutable inspection state and exactly-once completion publication.
 * Launch returns after admission; only an explicit wait joins the child run.
 */

import { agentArrival, agentTaskEnd, BackgroundAgentManager, BackgroundAgentStatus, type BackgroundAgentTask } from '../services/BackgroundAgentManager.js';
import { agentProgress } from '../services/agentProgress.js';
import { Agent } from '../agent/Agent.js';
import { PooledAgent } from '../services/AgentPoolService.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { ActivityEventType } from '../types/index.js';
import { PERMISSION_MESSAGES } from '../config/constants.js';
import { describeError } from '../utils/errorUtils.js';
import type { AgentMessagingService } from '../services/AgentMessagingService.js';
import { logger } from '../services/Logger.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';

export interface FleetDelegationParams {
  manager: BackgroundAgentManager;
  activityStream: ActivityStream;
  agentType: string;
  taskPrompt: string;
  /** Optional concise label for navigation in the agent fleet. */
  description?: string;
  callId: string;
  subAgent: Agent;
  parentAgent?: Agent;
  agentId?: string | null;
  messaging?: AgentMessagingService;
  publishCompletion?: boolean;
  pooledAgent: PooledAgent | null;
  /** Execute the agent and return its final response text. */
  run: () => Promise<string>;
  /** Release the agent + finalize delegation. Called exactly once when settled. */
  cleanup: () => Promise<void> | void;
  /** Extra AGENT_END data for completion (e.g. contextUsage). */
  buildEndData?: (result: string, durationSec: number) => Record<string, any>;
}

export interface FleetDelegationOutcome { taskId: string; }

export async function runFleetDelegation(p: FleetDelegationParams): Promise<FleetDelegationOutcome> {
  let task: BackgroundAgentTask;
  let admittedTask: BackgroundAgentTask | undefined;
  try {
    task = p.manager.createTask({
      agentType: p.agentType,
      taskPrompt: p.taskPrompt,
      description: p.description,
      subAgent: p.subAgent,
      pooledAgent: p.pooledAgent,
      callId: p.callId,
    });
    task.ownerId = p.parentAgent?.getInstanceId();
    task.isConversationOpen = p.parentAgent?.watchConversation?.();
    task.agentAddress = p.agentId ?? undefined;
    p.manager.addTask(task);
    admittedTask = task;
    task.contextGeneration = p.messaging?.register(p.subAgent, p.agentId ?? task.id, p.parentAgent, !!p.pooledAgent,
      p.agentType === 'message' ? undefined : agentArrival(task).subject);
  } catch (error) {
    try { await p.cleanup(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Delegation admission and cleanup failed', { cause: cleanupError }); }
    if (admittedTask) {
      admittedTask.status = 'error';
      admittedTask.acceptingMessages = false;
      admittedTask.error = describeError(error);
      admittedTask.endTime = Date.now();
      admittedTask.consumed = true;
      p.manager.removeTask(admittedTask.id);
    }
    throw error;
  }

  task.previousMessageId = p.subAgent.getMessages?.().at(-1)?.id;
  // The view forgets its fallback when a turn ends, so record the serving model here.
  const stopRouteTracking = p.subAgent.getActivityStream?.().subscribe(ActivityEventType.STATUS_MESSAGE, event => {
    if (event.data?.route) task.routedModel = event.data.route.model;
  });
  // The call that started this in the parent's conversation, unless it was a message.
  const caller = p.publishCompletion === false ? undefined : p.parentAgent;
  const childView = p.subAgent.getConversationView?.();
  const stopWatchingApprovals = caller && childView?.subscribe(() => caller.getConversationView?.().setTaskWaiting(p.callId,
    childView.getSnapshot().activeToolCalls.some(call => call.status === 'awaiting_user')));
  // Defer execution until the complete settlement promise has been installed.
  const execute = async () => { task.result = await p.run(); };
  const execution = task.inputQueue
    ? task.inputQueue.enqueue(p.taskPrompt, execute)
    : Promise.resolve().then(execute);
  task.promise = Promise.resolve().then(async () => {
    let status: BackgroundAgentStatus = 'done';
    try {
      await execution;
      const outcome = p.subAgent.getTurnSnapshot?.();
      if (outcome?.state === 'failed') {
        status = 'error';
        task.error = outcome.error || 'Agent turn failed';
      } else if (outcome?.state === 'interrupted') {
        status = 'cancelled';
      }
      const content = task.result?.split('\n\nIMPORTANT:')[0]?.trim();
      if (status === 'done' && content === PERMISSION_MESSAGES.USER_FACING_INTERRUPTION) {
        status = 'cancelled';
      }
    } catch (error) {
      task.error = describeError(error);
      status = 'error';
    }
    task.acceptingMessages = false;
    await task.inputQueue?.whenIdle();
    if (task.cancellationRequested) status = 'cancelled';
    // Freeze the completed conversation before a pooled agent can be reused.
    // Pending follow-ups remain visible as unsent and can be recalled by the user.
    task.completedTokens = p.subAgent.getTokenManager?.().getCurrentTokenCount();
    const report = agentProgress(p.subAgent.getMessages?.() ?? [], task.previousMessageId,
      { durationMs: Date.now() - task.startTime, contextTokens: task.completedTokens }).summary;
    const view = p.subAgent.getConversationView?.().getSnapshot();
    if (view) task.completedView = structuredClone(view);
    stopRouteTracking?.();
    stopWatchingApprovals?.();
    task.completedModel = task.routedModel ?? p.subAgent.getModelClient?.().modelName;
    const cleanupFailures: unknown[] = [];
    try { await p.cleanup(); }
    catch (error) {
      cleanupFailures.push(error);
      status = 'error';
      task.error = [task.error, `Delegation cleanup failed: ${describeError(error)}`].filter(Boolean).join('\n');
    }
    if (cleanupFailures.length) {
      task.finalizationError = new AggregateError(cleanupFailures, 'Delegation cleanup failed');
    }
    if (report) {
      if (task.error) task.error += '\n' + report;
      else task.result = [task.result, report].filter(Boolean).join('\n');
    }
    task.status = status;
    task.endTime = Date.now();
    task.inputQueue?.leaveUnsent();
    if (caller) {
      caller.recordTaskEnd?.({ id: task.id, callId: p.callId, startTime: task.startTime }, agentTaskEnd(task));
      p.manager.recordTaskEnd(p.callId, agentTaskEnd(task));
      p.messaging?.publishCompletion(task, caller);
      // Its conversation takes the result when it is open again.
      if (task.isConversationOpen?.() === false) ServiceRegistry.getInstance().get('background_task_registry')?.markWatched(task.id);
    }
    try {
      {
        const duration = (task.endTime - task.startTime) / 1000;
        p.activityStream.emit({
          id: p.callId,
          type: ActivityEventType.AGENT_END,
          timestamp: Date.now(),
          data: {
            agentName: p.agentType,
            result: task.error ?? task.result ?? '',
            duration,
            ...(p.buildEndData?.(task.result ?? '', duration) ?? {}),
            status: task.status,
            error: task.error,
            interrupted: task.status === 'cancelled',
          },
        });
        p.activityStream.emit({
          id: task.id,
          type: ActivityEventType.AGENT_BACKGROUND_COMPLETE,
          timestamp: Date.now(),
          data: { taskId: task.id, agentType: p.agentType, status: task.status, result: task.result, error: task.error },
        });
      }
    } catch (error) {
      task.status = 'error';
      task.error = [task.error, `Delegation publication failed: ${describeError(error)}`].filter(Boolean).join('\n');
      task.finalizationError = new AggregateError([...cleanupFailures, error], 'Delegation finalization failed');
      throw task.finalizationError;
    }
    if (task.finalizationError) throw task.finalizationError;
  });
  // Observe asynchronous rejection without replacing the authoritative promise.
  void task.promise.catch(error => logger.error(`[fleetDelegation] Finalization failed for ${task.id}:`, error));

  return { taskId: task.id };
}

/** Standard message returned to the model when a run is backgrounded. */
export function backgroundedMessage(taskId: string, verb: string): string {
  return (
    `Agent ${verb}: ${taskId}. Running concurrently; its result ` +
    `will be delivered to you automatically when complete — continue with other work.`
  );
}
