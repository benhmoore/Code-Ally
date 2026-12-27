/**
 * Builds the services of a run. Each phase takes what the ones before it built
 * and adds its own, and their order matters: a service is registered before
 * anything that asks the registry for it is made.
 */
import { Agent, type AgentConfig } from '../agent/Agent.js';
import { createCommandRegistry } from '../agent/commands/builtInCommands.js';
import { TrustManager } from '../agent/TrustManager.js';
import { AGENT_CONFIG } from '../config/constants.js';
import { isHeadlessRun, openHeadlessSession, type HeadlessSessionHandle } from '../headless/HeadlessSession.js';
import { HookRunner } from '../hooks/HookRunner.js';
import { loadHooksConfig } from '../hooks/HooksConfigLoader.js';
import { createModelClient } from '../llm/createModelClient.js';
import type { ModelClient } from '../llm/ModelClient.js';
import { MCPServerManager } from '../mcp/MCPServerManager.js';
import { PermissionManager } from '../security/PermissionManager.js';
import { policyFromFlags } from '../security/RunAuthorizationPolicy.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { AdditionalDirectoriesManager } from '../services/AdditionalDirectoriesManager.js';
import { PeerService } from '../services/PeerService.js';
import { peerPanel } from '../agent/commands/PeerCommands.js';
import { AgentMessagingService } from '../services/AgentMessagingService.js';
import { AgentPoolService } from '../services/AgentPoolService.js';
import { AutoToolCleanupService } from '../services/AutoToolCleanupService.js';
import { BackgroundAgentManager } from '../services/BackgroundAgentManager.js';
import { BackgroundTaskRegistry } from '../services/BackgroundTaskRegistry.js';
import { BashProcessManager } from '../services/BashProcessManager.js';
import type { ConfigManager } from '../services/ConfigManager.js';
import { ContextBudgetService } from '../services/ContextBudgetService.js';
import { FileInteractionTracker } from '../services/FileInteractionTracker.js';
import { FormManager } from '../services/FormManager.js';
import { IdleTaskCoordinator } from '../services/IdleTaskCoordinator.js';
import { IntegrationStore } from '../services/IntegrationStore.js';
import { logger } from '../services/Logger.js';
import { MemoryService } from '../services/MemoryService.js';
import { ModelPriceService } from '../services/ModelPriceService.js';
import { PatchManager } from '../services/PatchManager.js';
import { PermissionPolicyService } from '../services/PermissionPolicyService.js';
import { PlanModeManager } from '../services/PlanModeManager.js';
import { ProjectContextDetector } from '../services/ProjectContextDetector.js';
import { ReadCache } from '../services/ReadCache.js';
import { ReadStateManager } from '../services/ReadStateManager.js';
import { RunPolicyManager } from '../services/RunPolicyManager.js';
import { RunSupervisor } from '../services/RunSupervisor.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { UsageHistory } from '../services/UsageHistory.js';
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
}

interface WithModels extends Foundation {
  modelClient: ModelClient;
}

interface WithTools extends WithModels {
  toolManager: ToolManager;
  mcpServers: { active: number; total: number };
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
  const agent = buildAgent(withPermissions);
  const peers = withPermissions.registry.get('peer_service');
  if (peers && !isHeadlessRun(launch.options)) await peerPanel(peers).initialize();
  return { ...withPermissions, headlessSession, notices, agent };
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
  const history = new UsageHistory();
  registry.registerInstance('usage_history', history);
  if (options.session !== false) await history.start(activityStream);

  // One authority for every surface. A run without a terminal can never ask.
  const headless = isHeadlessRun(options);
  const runPolicy = new RunPolicyManager({
    interaction: headless ? 'none' : 'human',
    execution: headless ? 'headless' : 'terminal',
    completion: headless || options.untilComplete ? 'reported' : 'chat',
    authorizationPresetId: config.permission_mode === 'allow-all' ? 'allow-all'
      : headless ? 'deny-by-default' : 'interactive',
  });
  registry.registerInstance('run_policy_manager', runPolicy);
  registry.registerInstance('run_supervisor', new RunSupervisor());

  return { ...launch, registry, activityStream, runPolicy };
}

/** What the conversation keeps track of. */
async function buildWorkingState({ registry, activityStream, runPolicy, sessionManager }: Foundation): Promise<void> {
  registry.registerInstance('todo_manager', new TodoManager(activityStream));
  registry.registerInstance('plan_mode_manager', new PlanModeManager(activityStream, runPolicy));
  registry.registerInstance('tool_call_history', new ToolCallHistory(MAX_TOOL_CALLS_KEPT));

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
async function buildBackgroundWork({ registry, activityStream, options, sessionManager }: WithModels): Promise<void> {
  const commands = new BashProcessManager(MAX_BACKGROUND_COMMANDS);
  registry.registerInstance('bash_process_manager', commands);
  registry.registerInstance('terminal_sessions', new TerminalSessions());
  const agents = new BackgroundAgentManager();
  registry.registerInstance('background_agent_manager', agents);
  const peers = isHeadlessRun(options) ? undefined : new PeerService(() => sessionManager.getCurrentSession(), undefined,
    () => ({ busy: registry.get('agent')?.isProcessing() ?? false, title: sessionManager.getCurrentTitle() }));
  peers?.onRecord(record => registry.get('agent')?.recordPeer(record));
  if (peers) registry.registerInstance('peer_service', peers);
  registry.registerInstance('agent_messaging', new AgentMessagingService(
    () => registry.get('agent'), () => registry.get('agent_pool'), agents, activityStream, peers,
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

/** The commands, and the tools of Ally and of MCP servers. */
async function buildTools(context: WithModels): Promise<WithTools> {
  const { registry, activityStream, config, answerSchema, runPolicy } = context;
  const builtIn = createBuiltInTools(activityStream, config);
  if (answerSchema) builtIn.push(new StructuredOutputTool(activityStream, answerSchema));
  registry.registerInstance('command_registry', createCommandRegistry());

  const servers = new MCPServerManager(activityStream);
  registry.registerInstance('mcp_server_manager', servers);
  await servers.loadConfig(process.cwd());

  const toolManager = new ToolManager([...builtIn, ...await servers.startAutoStartServers()]);
  registry.registerInstance('tool_manager', toolManager);
  const forms = new FormManager(activityStream, runPolicy);
  registry.registerInstance('form_manager', forms);
  toolManager.setFormManager(forms);
  return {
    ...context,
    toolManager,
    mcpServers: { active: servers.getConnectedServers().length, total: servers.getConfiguredServers().length },
  };
}

function buildPermissions(context: WithTools): WithPermissions {
  const { registry, activityStream, config, options, runPolicy } = context;
  const policy = new PermissionPolicyService(activityStream);
  registry.registerInstance('permission_policy', policy);
  policy.configure(config);
  runPolicy.setTerminalAutoAllow(config.permission_mode === 'allow-all');

  const trustManager = new TrustManager(config.permission_mode, activityStream);
  trustManager.setPermissionPolicy(policy);
  trustManager.setRunPolicyManager(runPolicy);
  trustManager.setRunAuthorizationPolicy(policyFromFlags(options));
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

/** Once the servers are in place and before the agent is made, so that what SessionStart adds is in the first system prompt. */
async function startHooks({ registry, configManager, sessionManager, resumed, options }: WithPermissions): Promise<string[]> {
  const context = new SessionContext();
  registry.registerInstance('session_context', context);
  // Also without any hooks, so that a caller can ask for them without checking.
  const hooks = new HookRunner(await loadHooksConfig({ configManager, settingsFile: options.settings }), {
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
    isOnceMode: isHeadlessRun(options),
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
