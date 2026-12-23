/**
 * System messages for the Code Ally agent.
 *
 * This module centralizes system messages, including the core operational prompt
 * and functions for dynamically providing tool-specific guidance.
 *
 * Ported from Python CodeAlly implementation.
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { formatError } from '../utils/errorUtils.js';
import { CONTEXT_THRESHOLDS } from '../config/toolDefaults.js';
import { logger } from '../services/Logger.js';
import { getGitBranch } from '../utils/gitUtils.js';
import { TEXT_LIMITS } from '../config/constants.js';
import { getProfileInstructionsFile, resolveProjectInstructionFiles } from '../config/paths.js';
import type { TokenManager } from '../agent/TokenManager.js';
import { getDefaultTimeZone } from '../services/ScheduledTaskManager.js';
import { getEmptyTodoGuidance } from '../utils/messageUtils.js';

// --- Core Agent Identity and Directives ---

// Core identity for main Ally assistant
const ALLY_IDENTITY = 'You are Ally, a coding assistant. Complete the request with the fewest correct operations.';

// Cache-stable rules shared by every main-agent request. Tool-specific details
// belong in tool schemas/guidance so this prefix stays short and unambiguous.
const DELEGATION_DIRECTIVES = `- Work directly by default. Delegate only when parallel work or context isolation materially helps. Assign a narrow, distinct question or change and request actionable findings. Use read_only=true for research and planning.`;

export const OPERATION_RULE = '- Batch independent operations as separate native tool calls when their combined output fits.';

function behavioralDirectives(allowDelegation: boolean): string {
  return `Tool rules:
- Use the narrowest matching tool. Read known paths directly. Search to locate missing facts. Read only needed ranges, including edit targets unless a patch quotes unique, exact original lines.
${OPERATION_RULE} Trust checkpoint state and look up only missing facts.
- Run explicit commands exactly as given, preserving exit status and output. Act once evidence suffices. Scale verification to the scope and risk. Check against the user's request, correct mistaken plans or tests, and stop once the outcome is demonstrated.
${allowDelegation ? DELEGATION_DIRECTIVES : '- Complete the assigned task directly. Report unresolved dependencies to the parent and do not delegate.'}`;
}

// Complete directives for main Ally assistant
const CORE_DIRECTIVES = `${ALLY_IDENTITY}
Make routine decisions directly. Never infer authorization for destructive actions.
Lead with the answer or outcome. Keep simple answers to a few sentences. Give detail when requested or needed for correctness. Report material limitations. Skip routine narration, recaps and unsolicited follow-ups.`;

export interface ContextOptions {
  includeProjectInstructions?: boolean;
  tokenManager?: TokenManager;
  reasoningEffort?: string;
}

export interface ContextSection {
  name: string;
  /** Empty when the section does not apply. */
  text: string;
}

/**
 * Get the cache-stable context for the system prompt (msg[0]).
 *
 * This deliberately excludes anything that changes per round-trip — the current
 * date and live context-usage percentage live in {@link getDynamicContextBlock},
 * a trailing ephemeral message. Keeping msg[0] byte-stable across round-trips is
 * what lets the backend reuse the KV cache for the entire system prefix and the
 * conversation that follows it. The only content here that can shift mid-session
 * (memory index, skills, gated by context %) changes rarely, so a
 * one-time cache break on those events is an acceptable trade for a much smaller
 * per-round-trip recompute.
 *
 * The context is a list of named sections so a caller that has latched the
 * prompt can tell which one changed. Each section's text carries its own
 * leading separator; concatenating them in order is the context.
 */
export async function getContextSections(options: ContextOptions = {}): Promise<ContextSection[]> {
  const { includeProjectInstructions = true, tokenManager, reasoningEffort } = options;

  const workingDir = process.cwd();
  const osInfo = `${os.platform()} ${os.release()}`;
  const nodeVersion = process.version;
  const gitBranch = getGitBranch();

  // Check for profile instructions file and include its contents
  let profileInstructionsContent = '';
  if (includeProjectInstructions) {
    try {
      const profileInstructionsPath = getProfileInstructionsFile();
      if (fs.existsSync(profileInstructionsPath)) {
        const profileContent = fs.readFileSync(profileInstructionsPath, 'utf-8').trim();
        if (profileContent) {
          profileInstructionsContent = `
- Profile Instructions:
${profileContent}`;
        }
      }
    } catch (error) {
      logger.warn('Failed to read profile instructions:', formatError(error));
    }
  }

  // Check for a project instructions file and include its contents. We honor a
  // precedence hierarchy (ALLY.md > CLAUDE.md > AGENTS.md) and ingest only the
  // first one present, so a project can supply guidance under whichever name it
  // already uses without instructions being duplicated across files.
  let allyMdContent = '';
  if (includeProjectInstructions) {
    try {
      const instructionFiles = resolveProjectInstructionFiles(workingDir);
      const sections = instructionFiles.map((instructionPath) => {
        const projectContent = fs.readFileSync(instructionPath, 'utf-8').trim();
        const relativePath = path.relative(workingDir, instructionPath) || path.basename(instructionPath);
        return projectContent ? `### ${relativePath}\n${projectContent}` : '';
      }).filter(Boolean);
      if (sections.length > 0) allyMdContent = `\n- Project Instructions (root to leaf):\n${sections.join('\n\n')}`;
    } catch (error) {
      logger.warn('Failed to read project instructions:', formatError(error));
    }
  }

  // Include the project memory index (agent-managed counterpart to ALLY.md).
  // Only the compact index is injected; full entries are pulled on demand via
  // the memory tool. Gated under 80% context, like skills, to protect budget.
  let memoryIndexContent = '';
  if (includeProjectInstructions) {
    try {
      const serviceRegistry = ServiceRegistry.getInstance();
      const memoryService = serviceRegistry.get('memory_service');
      if (memoryService && typeof memoryService.getPromptContext === 'function') {
        // Latched per compaction epoch: flipping this section in or out changes
        // the system message and forfeits backend KV-cache reuse for the whole
        // window, so the decision holds until the next re-baseline.
        const allowInjection = tokenManager && typeof tokenManager.allowPromptInjections === 'function'
          ? tokenManager.allowPromptInjections(CONTEXT_THRESHOLDS.INJECTION_CEILING)
          : true;
        if (allowInjection) {
          const memoryContext = await memoryService.getPromptContext();
          if (memoryContext) {
            memoryIndexContent = `
- Project Memory (index — recall full entries with the memory tool):
${memoryContext.text}`;
          }
        }
      }
    } catch (error) {
      logger.warn('Failed to load project memory for system prompt:', formatError(error));
    }
  }

  // Get available skills information
  let skillsInfo = '';
  try {
    const serviceRegistry = ServiceRegistry.getInstance();
    const skillManager = serviceRegistry.get('skill_manager');

    if (skillManager) {
      // Only include skills under the injection ceiling. Latched per compaction
      // epoch — same KV-cache rationale as the memory index gate above.
      const allowInjection = tokenManager && typeof tokenManager.allowPromptInjections === 'function'
        ? tokenManager.allowPromptInjections(CONTEXT_THRESHOLDS.INJECTION_CEILING)
        : true;

      if (allowInjection) {
        const skillsSection = skillManager.getSkillsForSystemPrompt();
        if (skillsSection) {
          skillsInfo = `
${skillsSection}`;
        }
      }
    }
  } catch (error) {
    logger.warn('Failed to load skills for system prompt:', formatError(error));
  }

  // Build git info section
  const gitInfo = gitBranch ? ` (git repository, branch: ${gitBranch})` : '';

  // Get additional directories
  let additionalDirsInfo = '';
  try {
    const serviceRegistry = ServiceRegistry.getInstance();
    if (serviceRegistry && serviceRegistry.hasService('additional_dirs_manager')) {
      const additionalDirsManager = serviceRegistry.get('additional_dirs_manager');
      if (additionalDirsManager) {
        const dirs = additionalDirsManager.getDisplayPaths();
        if (dirs && dirs.length > 0) {
          additionalDirsInfo = `\n- Additional Directories:\n${dirs.map((d: string) => `  - ${d}`).join('\n')}`;
        }
      }
    }
  } catch (error) {
    logger.warn('Failed to load additional directories for system prompt:', formatError(error));
  }

  // Build reasoning effort info
  const reasoningInfo = reasoningEffort ? `\n- Reasoning: ${reasoningEffort}` : '';

  // Get project context
  let projectInfo = '';
  try {
    const serviceRegistry = ServiceRegistry.getInstance();
    if (serviceRegistry && serviceRegistry.hasService('project_context_detector')) {
      const detector = serviceRegistry.get('project_context_detector');
      const context = detector?.getCached();

      if (context) {
        const parts: string[] = [];

        if (context.projectType) parts.push(context.projectType);
        if (context.languages?.length) parts.push(context.languages.join(', '));
        if (context.frameworks?.length) parts.push(context.frameworks.join(', '));
        if (context.packageManager) parts.push(context.packageManager);
        if (context.hasDocker) parts.push('Docker');
        if (context.cicd?.length) parts.push(context.cicd.join(', '));

        if (parts.length > 0) {
          projectInfo = `\n- Project: ${parts.join(' • ')}`;
        }
      }
    }
  } catch (error) {
    logger.warn('Failed to load project context for system prompt:', formatError(error));
  }

  return [
    { name: 'working directory', text: `\n- Working Directory: ${workingDir}` },
    { name: 'git', text: gitInfo },
    { name: 'additional directories', text: additionalDirsInfo },
    { name: 'environment', text: `\n- Operating System: ${osInfo}\n- Node Version: ${nodeVersion}` },
    { name: 'reasoning effort', text: reasoningInfo },
    { name: 'project', text: projectInfo },
    { name: 'profile instructions', text: profileInstructionsContent },
    { name: 'project instructions', text: allyMdContent },
    { name: 'memory index', text: memoryIndexContent },
    { name: 'skills', text: skillsInfo },
  ];
}

export function renderContextSections(sections: readonly ContextSection[]): string {
  return sections.map(section => section.text).join('');
}

export async function getContextInfo(options: ContextOptions = {}): Promise<string> {
  return renderContextSections(await getContextSections(options));
}


/**
 * Build the volatile context block: the per-round-trip state (date, live context
 * usage, todos, plan-mode banner, budget warnings) that must NOT live in the
 * cached system prefix. Agent.getLLMResponse appends the returned string as a
 * trailing ephemeral system-reminder right before each send and strips it after
 * the response — so the model always sees current state at the end of the prompt
 * while the stable prefix (msg[0] + conversation) stays KV-cacheable.
 *
 * @param includeTodos - main agent only; sub-agents don't drive the todo list
 * @param includePlanMode - main agent only; plan mode is a root-level concept
 * @returns the block string, or '' when there is nothing volatile to report
 */
export async function getDynamicContextBlock(options: {
  includeTodos?: boolean;
  includePlanMode?: boolean;
  /** Injectable clock for deterministic request snapshots and evaluations. */
  now?: Date;
  /** Injectable IANA zone for deterministic request snapshots and evaluations. */
  timeZone?: string;
  /** Include volatile clock data; ordinary coding turns omit it. */
  includeTime?: boolean;
} = {}): Promise<string> {
  const { includeTodos = false, includePlanMode = false } = options;

  const now = options.now ?? new Date();
  const localTimeZone = options.timeZone ?? getDefaultTimeZone();
  const currentLocalTime = new Intl.DateTimeFormat('en-US', {
    timeZone: localTimeZone,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).format(now);
  const currentUtcTime = now.toISOString().replace('T', ' ').slice(0, TEXT_LIMITS.ISO_DATETIME_LENGTH);

  // Todo state (main agent only) — surfaced every round-trip so the model keeps
  // the plan in view, not just on the turn that the turn-start reminder fires.
  let todoContext = '';
  if (includeTodos) {
    try {
      const serviceRegistry = ServiceRegistry.getInstance();
      if (serviceRegistry && serviceRegistry.hasService('todo_manager')) {
        const todoManager = serviceRegistry.get('todo_manager');
        if (todoManager && typeof todoManager.generateActiveContext === 'function') {
          const todoStatus = todoManager.generateActiveContext();
          todoContext = `\n${todoStatus || getEmptyTodoGuidance()}`;
          if (typeof todoManager.logTodosIfChanged === 'function') {
            todoManager.logTodosIfChanged();
          }
        }
      }
    } catch (error) {
      logger.warn('Failed to load todos for dynamic context:', formatError(error));
    }
  }

  // Plan-mode banner (main agent only)
  let planModeSection = '';
  if (includePlanMode) {
    try {
      const serviceRegistry = ServiceRegistry.getInstance();
      if (serviceRegistry && serviceRegistry.hasService('plan_mode_manager')) {
        const planModeManager = serviceRegistry.get('plan_mode_manager');
        if (planModeManager?.isActive()) {
          planModeSection = `

**PLAN MODE ACTIVE — read-only.**
Inspect locally or delegate local inspection with agent(read_only=true). Ask questions as needed. Write the plan with write-plan, then call exit-plan-mode for approval. Do not modify project files.`;
        }
      }
    } catch (error) {
      logger.warn('Failed to check plan mode state:', formatError(error));
    }
  }

  const timeContext = options.includeTime === false ? '' : `- Current Local Time: ${currentLocalTime}
- Current Time Zone: ${localTimeZone}
- Current UTC Time: ${currentUtcTime}Z`;
  const body = `${timeContext}${todoContext}${planModeSection}`.trim();
  if (!body.trim()) {
    return '';
  }
  return `**Current Context:**
${body}`;
}

/**
 * Generate the main system prompt (the cache-stable msg[0]).
 *
 * Returns ONLY content that is stable across round-trips within a session:
 * the core directives and cache-stable context (environment, project
 * instructions, memory index, rosters). Tool-specific guidance travels with
 * each runtime-filtered function definition instead. Per-round-trip
 * volatile state — date, live context usage, todos, plan-mode banner, budget
 * warnings — is produced separately by {@link getDynamicContextBlock} and
 * appended as a trailing ephemeral message, so this prefix can be KV-cached.
 */
export async function getMainSystemPrompt(options: {
  tokenManager?: TokenManager;
  isOnceMode?: boolean;
  reasoningEffort?: string;
  isScheduledRun?: boolean;
  scheduledTaskId?: string;
  /** Already-read context, so a caller that tracks sections reads each source once. */
  contextSections?: readonly ContextSection[];
} = {}): Promise<string> {
  const { tokenManager, isOnceMode = false, reasoningEffort, isScheduledRun = false, scheduledTaskId } = options;
  // Tool definitions are provided separately by the LLM client as function definitions
  const context = options.contextSections
    ? renderContextSections(options.contextSections)
    : await getContextInfo({ tokenManager, reasoningEffort });

  // Scheduled runs are already single-response runs. Emit one unattended block
  // instead of two overlapping copies of the same completion protocol.
  const interactionInstructions = isScheduledRun
    ? `

**Scheduled Task Run${scheduledTaskId ? ` — \`${scheduledTaskId}\`` : ''}:**
Execute unattended. Do not ask follow-up questions. Use safe alternatives after recoverable failures. Prose does not finish the run: call \`complete-objective\` after the work and verification, or \`block-objective\` only when no safe automatic path remains. Saved as \`scheduled_<task-id>_<timestamp>\`.`
    : isOnceMode
      ? `

**Single Response Run:**
No user is available. Use safe alternatives after recoverable failures. Prose does not finish the run: call \`complete-objective\` after the work and verification, or \`block-objective\` only when no safe automatic path remains.`
      : '\nAsk only for decisions that materially affect the outcome. If a destructive request leaves the target or selection criteria unclear, ask before searching or acting. Use ask-user-question when available as the sole first call, omitting options for unknown answers.';

  // Context contributed by SessionStart hooks. It is fixed for the session, so
  // it belongs in the cache-stable prompt rather than the per-round-trip block.
  const sessionContext = ServiceRegistry.getInstance().get('session_context');
  const sessionContextSection = sessionContext && !sessionContext.isEmpty()
    ? `\n\n**Session context:**\n${sessionContext.render()}`
    : '';

  // Combine core directives with the cache-stable context. Volatile state (date,
  // usage, todos, plan-mode, budget) is appended separately per round-trip.
  return `${CORE_DIRECTIVES}${interactionInstructions}

${behavioralDirectives(true)}${sessionContextSection}

**Context:**
${context}`;
}

/**
 * Generate the delegated task prompt
 */
export async function getAgentSystemPrompt(options: {
  agentSystemPrompt: string;
  taskPrompt: string;
  tokenManager?: TokenManager;
  reasoningEffort?: string;
  thoroughness?: string;
  /** Already-read context, so a caller that tracks sections reads each source once. */
  contextSections?: readonly ContextSection[];
}): Promise<string> {
  const { agentSystemPrompt, taskPrompt, tokenManager, reasoningEffort, thoroughness } = options;
  const context = options.contextSections
    ? renderContextSections(options.contextSections)
    : await getContextInfo({ includeProjectInstructions: false, tokenManager, reasoningEffort });

  // Build the base prompt with behavioral directives and general guidelines
  const promptWithDirectives = `**Primary Identity:**
${agentSystemPrompt}

${behavioralDirectives(false)}`;
  return `${promptWithDirectives}${thoroughness ? '\n\nThoroughness: ' + thoroughness : ''}

**Current Task:**
${taskPrompt}

**Context:**
${context}

**Return to parent**
Return only what the parent needs to proceed. Give the finding or change, precise locations, relevant verification and any blocker. Keep routine reports to a few lines unless the task requires detail. At 90% context, stop using tools and summarize.`;
}

// Dictionary of specific system messages
export const SYSTEM_MESSAGES = {
  compaction_notice: 'Context compacted to save space.',
  git_commit_template: `( o)> Generated with Code Ally`,
};

/**
 * Retrieve a specific system message by its key
 */
export async function getSystemMessage(key: string): Promise<string> {
  if (key === 'main_prompt') {
    return await getMainSystemPrompt();
  }
  return SYSTEM_MESSAGES[key as keyof typeof SYSTEM_MESSAGES] || '';
}
