/**
 * Builds the services of a run. Each phase takes what the ones before it built
 * and adds its own, and their order matters: a service is registered before
 * anything that asks the registry for it is made.
 */
import { Agent, type AgentConfig } from '../agent/Agent.js';
import { createCommandRegistry } from '../agent/commands/builtInCommands.js';
import { TrustManager } from '../agent/TrustManager.js';
import { AGENT_CONFIG } from '../config/constants.js';
import { isHeadlessRun, openHeadlessSession, type HeadlessSessionHandle } from '../headless/index.js';
import { HookRunner } from '../hooks/index.js';
import { createModelClient } from '../llm/createModelClient.js';
import { MessageHistory } from '../llm/MessageHistory.js';
import type { ModelClient } from '../llm/ModelClient.js';
import { MarketplaceManager } from '../marketplace/MarketplaceManager.js';
import { PluginLifecycle } from '../marketplace/PluginLifecycle.js';
import { PluginManager } from '../marketplace/PluginManager.js';
import { MCPServerManager } from '../mcp/MCPServerManager.js';
import { PermissionManager } from '../security/PermissionManager.js';
import { policyFromFlags, type RunAuthorizationPolicy } from '../security/RunAuthorizationPolicy.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { AdditionalDirectoriesManager } from '../services/AdditionalDirectoriesManager.js';
import { AgentMessagingService } from '../services/AgentMessagingService.js';
import { AgentPoolService } from '../services/AgentPoolService.js';
import { AutoToolCleanupService } from '../services/AutoToolCleanupService.js';
import { BackgroundAgentManager } from '../services/BackgroundAgentManager.js';
import { BackgroundTaskRegistry } from '../services/BackgroundTaskRegistry.js';
import { BashProcessManager } from '../services/BashProcessManager.js';
import type { ConfigManager } from '../services/ConfigManager.js';
import { ContextBudgetService } from '../services/ContextBudgetService.js';
import { FileInteractionTracker } from '../services/FileInteractionTracker.js';
import { FocusManager } from '../services/FocusManager.js';
import { FormManager } from '../services/FormManager.js';
import { IdleTaskCoordinator } from '../services/IdleTaskCoordinator.js';
import { IntegrationStore } from '../services/IntegrationStore.js';
import { logger } from '../services/Logger.js';
import { MemoryService } from '../services/MemoryService.js';
import { ModelPriceService } from '../services/ModelPriceService.js';
import { PatchManager } from '../services/PatchManager.js';
import { PathResolver } from '../services/PathResolver.js';
import { PermissionPolicyService } from '../services/PermissionPolicyService.js';
import { PlanModeManager } from '../services/PlanModeManager.js';
import { ProjectContextDetector } from '../services/ProjectContextDetector.js';
import { PromptLibraryManager } from '../services/PromptLibraryManager.js';
import { ReadCache } from '../services/ReadCache.js';
import { ReadStateManager } from '../services/ReadStateManager.js';
import { RunPolicyManager } from '../services/RunPolicyManager.js';
import { RunSupervisor } from '../services/RunSupervisor.js';
import { presetPolicy, ScheduledTaskManager, type ScheduledTask } from '../services/ScheduledTaskManager.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { SessionContext } from '../services/SessionContext.js';
import type { SessionManager } from '../services/SessionManager.js';
import { SessionTitleGenerator } from '../services/SessionTitleGenerator.js';
import { SkillManager } from '../services/SkillManager.js';
import { TerminalSessions } from '../services/TerminalSessions.js';
import { TodoManager } from '../services/TodoManager.js';
import { ToolActivationRegistry } from '../services/ToolActivationRegistry.js';
import { ToolCallHistory } from '../services/ToolCallHistory.js';
import { ToolResultPersistence } from '../services/ToolResultPersistence.js';
import { createBuiltInTools } from '../tools/createBuiltInTools.js';
import { STRUCTURED_OUTPUT_TOOL, StructuredOutputTool } from '../tools/StructuredOutputTool.js';
import { ToolManager } from '../tools/ToolManager.js';
import type { Config, ParameterSchema } from '../types/index.js';
import { UserError } from '../utils/UserError.js';
import type { CLIOptions } from './arguments.js';

const MAX_TOOL_CALLS_KEPT = 100;
const MAX_BACKGROUND_COMMANDS = 10;

/** What was decided before any of the services exist. */
export interface Launch {
  options: CLIOptions;
  configManager: ConfigManager;
  config: Config;
  sessionManager: SessionManager;
  /** A session id, 'interactive' to have one chosen, or null for a new session. */
  resumed: string | null;
  /** What the final answer has to look like. */
  answerSchema?: ParameterSchema;
}

interface Foundation extends Launch {
  registry: ServiceRegistry;
  activityStream: ActivityStream;
  runPolicy: RunPolicyManager;
  /** From `--allowed-tools` and `--disallowed-tools`. */
  authorization?: RunAuthorizationPolicy;
  scheduledTask?: ScheduledTask;
}

interface WithModels extends Foundation {
  modelClient: ModelClient;
}

interface Count {
  active: number;
  total: number;
}

interface WithTools extends WithModels {
  toolManager: ToolManager;
  plugins: Count;
  mcpServers: Count;
}

interface WithPermissions extends WithTools {
  trustManager: TrustManager;
  permissionManager: PermissionManager;
}

export interface Application extends WithPermissions {
  /** The session of a script, which is opened before its first message. */
  headlessSession: HeadlessSessionHandle | null;
  /** Messages of the hooks at the start, for the start screen. */
  notices: string[];
  agent: Agent;
}

export async function bootstrap(launch: Launch): Promise<Application> {
  const foundation = await buildFoundation(launch);
  await buildWorkingState(foundation);
  const withModels = await buildModels(foundation);
  await buildBackgroundWork(withModels);
  await buildProjectKnowledge(withModels);
  const withTools = await buildTools(withModels);
  const withPermissions = buildPermissions(withTools);
  await buildAgentPool(withPermissions);
  // Opened before the first hook, so SessionStart reports the same id as every
  // wire event that follows it.
  const headlessSession = isHeadlessRun(launch.options) ? await openHeadlessSession(launch.options, launch.sessionManager) : null;
  const notices = await startHooks(withPermissions);
  return { ...withPermissions, headlessSession, notices, agent: buildAgent(withPermissions) };
}

/** What the run may do, and the stream that everything reports to. */
async function buildFoundation(launch: Launch): Promise<Foundation> {
  const { options, config, configManager, sessionManager } = launch;
  const registry = ServiceRegistry.getInstance();
  registry.registerInstance('config_manager', configManager);
  registry.registerInstance('session_manager', sessionManager);

  const memory = new MemoryService();
  await memory.initialize();
  registry.registerInstance('memory_service', memory);

  const activityStream = new ActivityStream();
  registry.registerInstance('activity_stream', activityStream);
  // Session cost: every MODEL_USAGE in the stream tree (delegates included) is counted once.
  sessionManager.trackUsage(activityStream);

  // One authority for every surface. A run without a terminal can never ask.
  const headless = isHeadlessRun(options) || options.scheduledTask !== undefined;
  const runPolicy = new RunPolicyManager({
    interaction: headless ? 'none' : 'human',
    execution: headless ? 'headless' : 'terminal',
    completion: headless || options.durableObjective ? 'durable_objective' : 'chat',
    authorizationPresetId: options.scheduledTask !== undefined ? 'scheduled'
      : config.permission_mode === 'allow-all' ? 'auto-confirm'
        : headless ? 'deny-by-default' : 'interactive',
  });
  registry.registerInstance('run_policy_manager', runPolicy);
  const supervisor = new RunSupervisor();
  await supervisor.initialize();
  registry.registerInstance('run_supervisor', supervisor);

  // Before the task is looked up: a mistyped id must not hide that the
  // combination of options is refused.
  const authorization = policyFromFlags(options);
  const scheduledTasks = new ScheduledTaskManager(activityStream);
  await scheduledTasks.initialize();
  registry.registerInstance('scheduled_task_manager', scheduledTasks);
  const scheduledTask = options.scheduledTask === undefined ? undefined
    : await scheduledTasks.getTask(options.scheduledTask) ?? undefined;
  if (options.scheduledTask !== undefined && !scheduledTask) {
    throw new UserError(`No scheduled task "${options.scheduledTask}" in this project`);
  }
  return { ...launch, registry, activityStream, runPolicy, authorization, scheduledTask };
}

/** What the conversation keeps track of. */
async function buildWorkingState({ registry, activityStream, runPolicy, sessionManager }: Foundation): Promise<void> {
  registry.registerInstance('todo_manager', new TodoManager(activityStream));
  registry.registerInstance('plan_mode_manager', new PlanModeManager(activityStream, runPolicy));
  const prompts = new PromptLibraryManager();
  await prompts.initialize();
  registry.registerInstance('prompt_library_manager', prompts);
  registry.registerInstance('tool_call_history', new ToolCallHistory(MAX_TOOL_CALLS_KEPT));

  registry.registerInstance('path_resolver', new PathResolver());
  registry.registerInstance('focus_manager', new FocusManager());
  registry.registerInstance('additional_dirs_manager', new AdditionalDirectoriesManager());
  registry.registerInstance('read_state_manager', new ReadStateManager());
  registry.registerInstance('read_cache', new ReadCache());
  registry.registerInstance('context_budget', new ContextBudgetService());
  registry.registerInstance('tool_activation_registry', new ToolActivationRegistry());
  registry.registerInstance('file_interaction_tracker', new FileInteractionTracker());

  const getSessionId = () => sessionManager.getCurrentSession();
  registry.registerInstance('tool_result_persistence', new ToolResultPersistence(getSessionId));
  const patches = new PatchManager({ getSessionId });
  await patches.initialize();
  registry.registerInstance('patch_manager', patches);
}

/** The model that answers, and the background model with the work it does while nobody waits. */
async function buildModels(foundation: Foundation): Promise<WithModels> {
  const { registry, config, activityStream, sessionManager } = foundation;
  const modelClient = await createModelClient({ config, activityStream });
  registry.registerInstance('model_client', modelClient);
  const backgroundClient = await createModelClient({ config, slot: 'service', activityStream });
  registry.registerInstance('service_model_client', backgroundClient);

  const prices = new ModelPriceService();
  registry.registerInstance('model_prices', prices);
  // Nothing at the start waits for them.
  void prices.configure(config);
  registry.registerInstance('message_history', new MessageHistory({ maxTokens: config.context_size }));

  const titles = new SessionTitleGenerator(backgroundClient, sessionManager, config.enable_session_title_generation);
  registry.registerInstance('session_title_generator', titles);
  const toolCleanup = new AutoToolCleanupService(backgroundClient, sessionManager);
  registry.registerInstance('auto_tool_cleanup', toolCleanup);
  const idleTasks = new IdleTaskCoordinator(titles, toolCleanup, sessionManager);
  await idleTasks.initialize();
  registry.registerInstance('idle_task_coordinator', idleTasks);
  return { ...foundation, modelClient };
}

/** Commands and agents that run beside the conversation. Agents share them, so they are found in the root registry. */
async function buildBackgroundWork({ registry, activityStream }: WithModels): Promise<void> {
  const commands = new BashProcessManager(MAX_BACKGROUND_COMMANDS);
  registry.registerInstance('bash_process_manager', commands);
  registry.registerInstance('terminal_sessions', new TerminalSessions());
  const agents = new BackgroundAgentManager();
  registry.registerInstance('background_agent_manager', agents);
  registry.registerInstance('agent_messaging', new AgentMessagingService(
    () => registry.get('agent'), () => registry.get('agent_pool'), agents, activityStream,
  ));
  const tasks = new BackgroundTaskRegistry(agents, commands, activityStream);
  registry.registerInstance('background_task_registry', tasks);
  registry.registerCleanup('background-task-registry', () => tasks.shutdown());
}

async function buildProjectKnowledge({ registry }: WithModels): Promise<void> {
  const project = new ProjectContextDetector(process.cwd());
  await project.initialize();
  registry.registerInstance('project_context_detector', project);
  const integrations = new IntegrationStore();
  await integrations.initialize();
  registry.registerInstance('integration_store', integrations);
  const skills = new SkillManager();
  await skills.initialize();
  registry.registerInstance('skill_manager', skills);
}

/** The tools and commands of Ally, of plugins and of MCP servers. */
async function buildTools(context: WithModels): Promise<WithTools> {
  const { registry, activityStream, config, options, answerSchema, runPolicy } = context;
  const builtIn = createBuiltInTools(activityStream, config);
  if (answerSchema) builtIn.push(new StructuredOutputTool(activityStream, answerSchema));
  registry.registerInstance('command_registry', createCommandRegistry());

  const marketplaces = new MarketplaceManager();
  await marketplaces.initialize();
  registry.registerInstance('marketplace_manager', marketplaces);
  const plugins = new PluginManager(marketplaces);
  await plugins.initialize();
  registry.registerInstance('plugin_manager', plugins);

  const servers = new MCPServerManager(activityStream);
  registry.registerInstance('mcp_server_manager', servers);
  // Those of the user first: a plugin cannot take the name of one.
  await servers.loadConfig(process.cwd());
  const lifecycle = new PluginLifecycle(registry, options.settings);
  registry.registerInstance('plugin_lifecycle', lifecycle);
  await lifecycle.load();

  const toolManager = new ToolManager([...builtIn, ...await servers.startAutoStartServers()]);
  registry.registerInstance('tool_manager', toolManager);
  const forms = new FormManager(activityStream, runPolicy);
  registry.registerInstance('form_manager', forms);
  toolManager.setFormManager(forms);
  return {
    ...context,
    toolManager,
    plugins: { active: plugins.getEnabledPlugins().length, total: plugins.getInstalledPlugins().length },
    mcpServers: { active: servers.getConnectedServers().length, total: servers.getConfiguredServers().length },
  };
}

function buildPermissions(context: WithTools): WithPermissions {
  const { registry, activityStream, config, runPolicy, authorization, scheduledTask } = context;
  const policy = new PermissionPolicyService();
  registry.registerInstance('permission_policy', policy);
  policy.configure(config);
  runPolicy.setTerminalAutoAllow(config.permission_mode === 'allow-all');

  const trustManager = new TrustManager(config.permission_mode, activityStream);
  trustManager.setPermissionPolicy(policy);
  trustManager.setRunPolicyManager(runPolicy);
  if (scheduledTask) {
    // Derived from the code on every run, so an edited store, or one written by
    // an older version, cannot widen them.
    trustManager.setScheduledPermissionPolicy(presetPolicy(scheduledTask.policy_preset));
  } else if (authorization) {
    trustManager.setRunAuthorizationPolicy(authorization);
  }
  registry.registerInstance('trust_manager', trustManager);
  const permissionManager = new PermissionManager(trustManager);
  registry.registerInstance('permission_manager', permissionManager);
  return { ...context, trustManager, permissionManager };
}

async function buildAgentPool(
  { registry, modelClient, toolManager, activityStream, configManager, permissionManager, options }: WithPermissions,
): Promise<void> {
  const pool = new AgentPoolService(modelClient, toolManager, activityStream, configManager, permissionManager, {
    maxPoolSize: AGENT_CONFIG.AGENT_POOL_SIZE_WITH_NESTING,
    verbose: options.debug ?? false,
  });
  await pool.initialize();
  registry.registerInstance('agent_pool', pool);
}

/** Once plugins and servers are in place and before the agent is made, so that what SessionStart adds is in the first system prompt. */
async function startHooks({ registry, sessionManager, resumed, options }: WithPermissions): Promise<string[]> {
  const context = new SessionContext();
  registry.registerInstance('session_context', context);
  // Also without any hooks, so that a caller can ask for them without checking.
  const hooks = new HookRunner(await registry.getRequired('plugin_lifecycle').loadHooks(), {
    sessionId: () => sessionManager.getCurrentSession(),
    cwd: process.cwd(),
    projectDir: process.cwd(),
  });
  registry.registerInstance('hook_runner', hooks);
  if (!hooks.hasHooks('SessionStart')) return [];

  const verdict = await hooks.run('SessionStart', { source: resumed ? 'resume' : 'startup' });
  if (verdict.kind === 'block') {
    logger.warn(`[CLI] SessionStart hook from ${verdict.source} reported: ${verdict.reason}`);
    return [];
  }
  for (const entry of verdict.additionalContext) context.add(entry);
  if (!isHeadlessRun(options)) return verdict.systemMessages;
  // Standard output is for the answer alone.
  for (const message of verdict.systemMessages) process.stderr.write(`${message}\n`);
  return [];
}

function buildAgent(
  { registry, config, options, answerSchema, modelClient, toolManager, activityStream, configManager, permissionManager }: WithPermissions,
): Agent {
  const agentConfig: AgentConfig = {
    config,
    agentType: 'ally',
    isScheduledRun: options.scheduledTask !== undefined,
    isOnceMode: isHeadlessRun(options),
    scheduledTaskId: options.scheduledTask,
    // The turn cannot end before the answer has been recorded.
    ...(answerSchema && {
      requirements: {
        required_tools_all: [STRUCTURED_OUTPUT_TOOL],
        reminder_message: `Record your final answer with the ${STRUCTURED_OUTPUT_TOOL} tool before ending your turn.`,
      },
    }),
    _resourceOwnership: { modelClient: 'borrowed', activityStream: 'borrowed' },
  };
  const agent = new Agent(modelClient, toolManager, activityStream, agentConfig, configManager, permissionManager);
  registry.registerInstance('agent', agent);
  registry.registerInstance('token_manager', agent.getTokenManager());
  return agent;
}
