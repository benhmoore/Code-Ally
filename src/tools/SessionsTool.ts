/**
 * SessionsTool - Analyze past conversation sessions
 *
 * Provides an agent-based tool for analyzing session history under ~/.ally/projects/<key>/sessions/.
 * The agent has read-only access to session files and can search, analyze, and synthesize
 * findings about past conversations.
 *
 * Key features:
 * - Agent-based exploration of session history
 * - Read-only access (Read, Grep, Glob tools)
 * - Operates in the project's sessions directory (under ~/.ally)
 * - Excludes current active session
 * - Returns synthesized findings about session history
 */

import { BaseTool } from './BaseTool.js';
import { ToolCapability } from './ToolCapability.js';
import { ToolResult, FunctionDefinition, ActivityEventType } from '../types/index.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { Agent, AgentConfig } from '../agent/Agent.js';
import { logger } from '../services/Logger.js';
import { formatError } from '../utils/errorUtils.js';
import { appendAgentResponseSuffix, resolveSubstantiveResponse } from '../utils/delegationUtils.js';
import { FORMATTING } from '../config/constants.js';
import { getProjectSessionsDir } from '../config/paths.js';
import { ReadScope } from '../security/ReadScope.js';
import { PooledAgent } from '../services/AgentPoolService.js';
import { getThoroughnessDuration } from '../config/thoroughness.js';
import { createAgentPersistenceReminder } from '../utils/messageUtils.js';
import * as path from 'path';
import * as fs from 'fs/promises';

// Read-only tools for session analysis
const SESSION_ANALYSIS_TOOLS = ['read', 'glob', 'grep'];

// System prompt for session analysis agent
const sessionAnalysisPrompt = (sessionsDir: string): string => `You are a specialized session analysis assistant. Your role is to analyze past conversation sessions to answer questions about conversation history, find relevant discussions, and provide insights.

**Your Environment:**
- The sessions of this project are in ${sessionsDir}. You can read nothing else, so give this path to glob and grep.
- Each session is a JSON file, <session>.json, with this structure:
  {
    "id": "session_...",
    "working_dir": "/path/to/project",
    "created_at": "...",
    "updated_at": "...",
    "metadata": { "title": "..." },
    "todos": [...],
    "messages": [...],
    "transcript_segments": [{ "hash": "...", "message_count": 64 }],
    "transcript_tail": [
      { "role": "user", "content": "..." },
      { "role": "assistant", "content": "..." }
    ]
  }
- The conversation is the messages of the segments in their order, then "transcript_tail". The messages of a segment are in <session>/transcript-segments/<hash>.json.
- "messages" is what the model was last given. A summary may stand in it for older messages.

**Your Capabilities:**
- Read session files (read) - view complete conversation history
- Search across sessions (grep) - find specific topics, keywords, or patterns, also in the segments
- Find session files (glob) - locate sessions by name pattern

**Your Approach:**
1. Use glob to find relevant session files (e.g., "session_*.json")
2. Use grep to search for keywords or topics across sessions
3. Use read to examine specific session contents in detail
4. Synthesize findings into clear, actionable answers

**Important Guidelines:**
- You have READ-ONLY access - you cannot modify sessions
- Focus on answering the user's specific question
- Provide session IDs and timestamps when referencing conversations
- Include relevant excerpts from conversations when helpful
- If no relevant sessions found, clearly state this
- Be thorough but efficient with tool usage

Analyze session history systematically and provide comprehensive results.`;

export class SessionsTool extends BaseTool {
  readonly name = 'sessions';
  readonly description =
    'Analyze past conversation sessions. Searches and analyzes this project\'s session history. Use when you need to find previous discussions, review past work, or understand conversation history.';
  readonly capabilities = [ToolCapability.FsRead] as const;
  readonly shouldCollapse = true; // Collapse after completion
  readonly persistAgent = true; // Keep agent alive in pool for follow-up questions
  // visibleInChat defaults to true from BaseTool

  private activeDelegations: Map<string, any> = new Map();

  constructor(activityStream: ActivityStream) {
    super(activityStream);

    // Listen for global interrupt events
    this.activityStream.subscribe(ActivityEventType.INTERRUPT_ALL, () => {
      this.interruptAll();
    });
  }

  /**
   * Provide custom function definition
   */
  getFunctionDefinition(): FunctionDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            task: {
              type: 'string',
              description: 'Question or task for analyzing session history. Be specific about what you want to find or understand.',
            },
          },
          required: ['task'],
        },
      },
    };
  }

  protected async executeImpl(args: any): Promise<ToolResult> {
    this.captureParams(args);

    const task = args.task;

    // Validate task parameter
    if (!task || typeof task !== 'string') {
      return this.formatErrorResponse(
        'task parameter is required and must be a string',
        'validation_error',
        'Example: sessions(task="Find discussions about authentication")'
      );
    }

    // Execute session analysis - pass currentCallId to avoid race conditions
    const callId = this.currentCallId;
    if (!callId) {
      return this.formatErrorResponse(
        'Internal error: callId not set',
        'system_error'
      );
    }

    return await this.executeSessionAnalysis(task, callId);
  }

  /**
   * Execute session analysis with delegated agent
   *
   * @param task - The analysis task to execute
   * @param callId - Unique call identifier for tracking
   */
  private async executeSessionAnalysis(
    task: string,
    callId: string
  ): Promise<ToolResult> {
    logger.debug('[SESSIONS_TOOL] Starting session analysis, callId:', callId);
    const startTime = Date.now();

    try {
      // Get sessions directory path (stored globally under ~/.ally, keyed by project)
      const sessionsDir = getProjectSessionsDir();

      // Check if sessions directory exists
      try {
        await fs.access(sessionsDir);
      } catch {
        return this.formatErrorResponse(
          'No sessions directory found. Session history is not available.',
          'validation_error',
          'Sessions are stored per project under ~/.ally/projects/<project>/sessions/'
        );
      }

      // Get current session to exclude it
      const registry = ServiceRegistry.getInstance();
      const sessionManager = registry.get('session_manager');
      const currentSessionId = sessionManager?.getCurrentSession();

      // Get required services
      const mainModelClient = registry.get('model_client');
      const toolManager = registry.get('tool_manager');
      const configManager = registry.get('config_manager');
      const permissionManager = registry.get('permission_manager');

      // Enforce strict service availability
      if (!mainModelClient) {
        throw new Error('SessionsTool requires model_client to be registered');
      }
      if (!toolManager) {
        throw new Error('SessionsTool requires tool_manager to be registered');
      }
      if (!configManager) {
        throw new Error('SessionsTool requires config_manager to be registered');
      }
      if (!permissionManager) {
        throw new Error('SessionsTool requires permission_manager to be registered');
      }

      const config = configManager.getConfig();
      if (!config) {
        throw new Error('ConfigManager.getConfig() returned null/undefined');
      }

      // System prompt will be generated dynamically in sendMessage()

      // Emit session analysis start event
      this.emitEvent({
        id: callId,
        type: ActivityEventType.AGENT_START,
        timestamp: Date.now(),
        data: {
          agentName: 'sessions',
          taskPrompt: task,
        },
      });

      // The current session is in view already. Its transcript has a folder of its own beside the file.
      const readScope = await ReadScope.create(sessionsDir, currentSessionId
        ? [path.join(sessionsDir, `${currentSessionId}.json`), path.join(sessionsDir, currentSessionId)] : []);

      // Get parent agent for activity monitoring coordination
      const parentAgent = registry.get('agent') ?? undefined;

      // Create agent configuration limited to the sessions directory
      // System prompt will be generated dynamically in sendMessage()
      const agentConfig: AgentConfig = {
        isDelegatedAgent: true,
        agentType: 'sessions',
        agentDepth: 1,
        verbose: false,
        baseAgentPrompt: sessionAnalysisPrompt(sessionsDir),
        taskPrompt: task,
        config: config,
        parentAgent: parentAgent, // Enable activity monitoring coordination
        readScope,
        // An agent keeps the scope it began with, so another session needs another agent.
        _poolKey: JSON.stringify(['sessions', sessionsDir, currentSessionId]),
        allowedTools: SESSION_ANALYSIS_TOOLS, // Restrict to read-only tools
      };

      // Always use pooled agent for persistence
      let analysisAgent: Agent;
      let pooledAgent: PooledAgent | null = null;
      let agentId: string | null = null;

      // Use AgentPoolService for persistent agent
      const agentPoolService = registry.get('agent_pool');

      if (!agentPoolService) {
        // Graceful fallback: AgentPoolService not available
        logger.debug('[SESSIONS_TOOL] AgentPoolService not available, falling back to ephemeral agent');
        analysisAgent = new Agent(
          mainModelClient,
          toolManager,
          this.activityStream,
          agentConfig,
          configManager,
          permissionManager
        );
      } else {
        // Acquire agent from pool
        logger.debug('[SESSIONS_TOOL] Acquiring agent from pool for session analysis');
        pooledAgent = await agentPoolService.acquire(agentConfig, toolManager);
        analysisAgent = pooledAgent.agent;
        agentId = pooledAgent.agentId;
        logger.debug('[SESSIONS_TOOL] Acquired pooled agent:', agentId);
      }

      // Track active delegation
      this.activeDelegations.set(callId, {
        agent: analysisAgent,
        task,
        startTime: Date.now(),
      });

      try {
        // Execute session analysis
        logger.debug('[SESSIONS_TOOL] Sending task to analysis agent...');
        // Pass fresh execution context to prevent stale state in pooled agents
        const maxDuration = getThoroughnessDuration('quick');
        const thoroughness = 'quick';
        const response = await analysisAgent.sendMessage(`Execute this session analysis task: ${task}`, {
          parentCallId: callId,
          agentMessage: { messageId: callId, sender: 'parent' },
          maxDuration,
          thoroughness,
        });
        logger.debug('[SESSIONS_TOOL] Analysis agent response received, length:', response?.length || 0);

        // Ensure we have a substantial response
        const finalResponse = resolveSubstantiveResponse(analysisAgent, response, {
          context: '[SESSIONS_TOOL]',
          label: 'Session analysis findings:',
          fallback: 'Session analysis completed but no summary was provided.',
        });

        const duration = (Date.now() - startTime) / 1000;

        // Emit session analysis end event
        this.emitEvent({
          id: callId,
          type: ActivityEventType.AGENT_END,
          timestamp: Date.now(),
          data: {
            agentName: 'sessions',
            result: finalResponse,
            duration,
          },
        });

        // Append note that user cannot see this
        const result = appendAgentResponseSuffix(finalResponse);

        // Build response with agent_id (always returned since agents always persist)
        const successResponse: Record<string, any> = {
          content: result,
          display_content: '',
          duration_seconds: Math.round(duration * Math.pow(10, FORMATTING.DURATION_DECIMAL_PLACES)) / Math.pow(10, FORMATTING.DURATION_DECIMAL_PLACES),
        };

        // Always include agent_id when available (with explicit persistence flags)
        if (agentId) {
          successResponse.agent_id = agentId;
          // PERSIST: false - Ephemeral: Coaching about send-message for follow-ups
          // Cleaned up after turn since agent should integrate advice, not need constant reminding
          const reminder = createAgentPersistenceReminder(agentId);
          Object.assign(successResponse, reminder);
        }

        return this.formatSuccessResponse(successResponse);
      } finally {
        // Clean up delegation tracking
        logger.debug('[SESSIONS_TOOL] Cleaning up analysis agent...');
        this.activeDelegations.delete(callId);

        // Handle agent lifecycle based on persistAgent flag
        if (this.persistAgent && pooledAgent) {
          logger.debug('[SESSIONS_TOOL] Releasing agent back to pool');
          pooledAgent.release();
        } else {
          // Don't persist: full cleanup (stops monitoring + closes resources)
          await analysisAgent.cleanup();
        }
      }
    } catch (error) {
      return this.formatErrorResponse(
        `Session analysis failed: ${formatError(error)}`,
        'execution_error'
      );
    }
  }

  /**
   * Interrupt all active session analysis sessions
   */
  interruptAll(): void {
    logger.debug('[SESSIONS_TOOL] Interrupting', this.activeDelegations.size, 'active session analysis');
    for (const [callId, delegation] of this.activeDelegations.entries()) {
      const agent = delegation.agent;
      if (agent && typeof agent.interrupt === 'function') {
        logger.debug('[SESSIONS_TOOL] Interrupting session analysis:', callId);
        agent.interrupt();
      }
    }
  }
}
