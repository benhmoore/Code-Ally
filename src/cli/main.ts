/** From the command line to a conversation, an answer, or the upkeep of what is saved. */
import chalk from 'chalk';
import { setActiveProfile } from '../config/paths.js';
import { isHeadlessRun } from '../headless/HeadlessSession.js';
import { resolveStructuredOutputSchema } from '../headless/jsonSchemaOption.js';
import { ConfigManager } from '../services/ConfigManager.js';
import { logger } from '../services/Logger.js';
import { ProfileManager } from '../services/ProfileManager.js';
import { SessionManager } from '../services/SessionManager.js';
import { SyntaxHighlighter } from '../services/SyntaxHighlighter.js';
import { UserError } from '../utils/UserError.js';
import { parseArguments, type CLIOptions, type Invocation } from './arguments.js';
import { resolveColorSupport } from './colorSupport.js';
import { fail, installErrorHandlers, installSignalHandlers } from './exit.js';
import { runConfigMaintenance } from './maintenance/config.js';
import { runProfileMaintenance } from './maintenance/profile.js';
import { runScheduler } from './maintenance/scheduler.js';
import { runSessionMaintenance } from './maintenance/session.js';
import { confirm, guardOutput, hasTerminal } from './terminal.js';
import { needsSetup } from './validation.js';

export async function main(argv: readonly string[]): Promise<void> {
  guardOutput();
  installErrorHandlers();
  try {
    const invocation = parseArguments(argv);
    if (invocation) await run(invocation);
  } catch (error) {
    await fail(error);
  }
}

async function run({ options, scheduler }: Invocation): Promise<void> {
  logger.configure(options);
  const { color, level } = resolveColorSupport(process.env, chalk.level, process.stdout.isTTY === true);
  chalk.level = level;
  SyntaxHighlighter.setColorEnabled(color);
  // A schema that cannot be kept to is refused now, not halfway through a turn.
  const answerSchema = resolveStructuredOutputSchema(options);

  const profiles = new ProfileManager();
  await profiles.initialize();
  if (await runProfileMaintenance(options, profiles, color)) return;
  // The paths of every service depend on it.
  const accent = await activateProfile(profiles, options.profile);

  if (scheduler) return runScheduler(scheduler);

  const configManager = new ConfigManager();
  await configManager.initialize();
  if (await runConfigMaintenance(options, configManager)) return;

  const sessionManager = new SessionManager({ createsSessions: options.session !== false });
  await sessionManager.initialize();
  if (await runSessionMaintenance(options, sessionManager)) return;

  const headless = isHeadlessRun(options);
  if (!headless && !hasTerminal()) throw new UserError('Ally needs a terminal. Use --once for scripts.');
  const resumed = await sessionToResume(options, sessionManager);
  if (resumed === 'declined') return;

  configManager.applyRuntimeOverrides(overridesFrom(options));
  const config = configManager.getConfig();
  const setupNeeded = needsSetup(config);
  if (headless && setupNeeded) throw new UserError('No model is set. Run ally --init in a terminal first, or name one with --model.');

  installSignalHandlers();
  const { bootstrap } = await import('./bootstrap.js');
  const application = await bootstrap({ options, configManager, config, sessionManager, resumed, answerSchema });
  if (headless) {
    const { runHeadless } = await import('./headless.js');
    await runHeadless(application);
  } else {
    const { runInteractive } = await import('./interactive.js');
    await runInteractive(application, { accent, color, setup: options.init || setupNeeded });
  }
}

/** Returns the color of the profile. */
async function activateProfile(profiles: ProfileManager, name = 'default'): Promise<string> {
  if (!await profiles.profileExists(name)) {
    const names = (await profiles.listProfiles()).map(profile => profile.name);
    throw new UserError(`No profile "${name}". There is ${names.join(', ')}.`);
  }
  setActiveProfile(name);
  return profiles.getProfileColor(name);
}

/** A session id, 'interactive' to have one chosen, or null for a new session. */
async function sessionToResume(options: CLIOptions, sessions: SessionManager): Promise<string | null> {
  const { resume, session } = options;
  if (isHeadlessRun(options)) {
    if (resume === true) throw new UserError('--resume needs the id of a session here, as none can be chosen');
    if (resume !== undefined && !await sessions.sessionExists(resume)) {
      throw new UserError(`No session "${resume}". Use --session ${resume} to start it.`);
    }
    return resume ?? null;
  }
  if (resume === true) return 'interactive';
  const name = resume ?? (session || undefined);
  if (name === undefined || await sessions.sessionExists(name)) return name ?? null;
  // Asked for by an id, it should be there. By a name, it can be a new one.
  if (resume !== undefined && !await confirm(`No session "${name}" in this project. Start it?`)) return 'declined';
  await sessions.createSession(name);
  sessions.setCurrentSession(name);
  return name;
}

function overridesFrom(options: CLIOptions): Parameters<ConfigManager['applyRuntimeOverrides']>[0] {
  const { autoConfirm, scheduledTask } = options;
  const permissionMode = options.permissionMode ?? (autoConfirm === undefined ? undefined : autoConfirm ? 'allow-all' : 'manual');
  return Object.fromEntries(Object.entries({
    model: options.model,
    provider: options.provider,
    endpoint: options.endpoint,
    temperature: options.temperature,
    context_size: options.contextSize,
    max_tokens: options.maxTokens,
    reasoning_effort: options.reasoningEffort,
    // A scheduled run has the permissions stored with its task, whatever the profile allows.
    permission_mode: scheduledTask ? 'manual' : permissionMode,
  }).filter(([, value]) => value !== undefined));
}
