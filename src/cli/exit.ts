/** Every way out of Ally: at the end of a run, on a signal, and after an error. */
import { inspect } from 'node:util';
import { getActiveProfile } from '../config/paths.js';
import { logger } from '../services/Logger.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { shutdownApplication } from '../services/shutdownApplication.js';
import { homePath } from '../utils/pathUtils.js';
import { writeDebugExport } from '../utils/debugExport.js';
import { formatError } from '../utils/errorUtils.js';
import { redactSensitiveText } from '../utils/redaction.js';
import { UserError } from '../utils/UserError.js';
import { canWrite, isScreenClaimed, reassertScreen, releaseScreen, writeTerminal } from './terminal.js';

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
/** How long an exit waits for SessionEnd hooks, and for the terminal to take the last output. */
const HOOK_BUDGET_MS = 2000;
const DRAIN_BUDGET_MS = 100;

let ending: Promise<void> | undefined;
let requestedCode = 0;
/** What to print last. */
let farewell: string | undefined;

/** Close everything and leave. A later request can still turn success into failure. */
export function endProcess(code = 0): Promise<void> {
  if (code !== 0) requestedCode = code;
  return ending ??= closeAndExit();
}

async function closeAndExit(): Promise<void> {
  const registry = ServiceRegistry.getInstance();
  leaveScreen();

  const hooks = registry.get('hook_runner');
  if (hooks?.hasHooks('SessionEnd')) {
    // Leaving is not negotiable, so its verdict is ignored.
    await Promise.race([
      hooks.run('SessionEnd', { reason: 'other' }).catch((error: unknown) => logger.warn('[CLI] SessionEnd hook failed:', error)),
      new Promise(resolve => { setTimeout(resolve, HOOK_BUDGET_MS); }),
    ]);
  }

  const failures = await shutdownApplication(registry);
  if (failures.length && requestedCode === 0) requestedCode = 1;
  for (const failure of failures) logger.error(failure.message, failure.cause);
  if (farewell) writeTerminal(`${farewell}\n`);

  // The output is a pipe in a script, and its reader needs the last event whole.
  if (canWrite() && !process.stdout.write('')) {
    await new Promise<void>(resolve => {
      process.stdout.once('drain', resolve);
      setTimeout(resolve, DRAIN_BUDGET_MS);
    });
  }
  process.exit(requestedCode);
}

/** Give the terminal back, so that what is printed next stays on it. */
function leaveScreen(): void {
  if (!isScreenClaimed()) return;
  farewell = resumeHint(ServiceRegistry.getInstance());
  releaseScreen();
}

/** How to get back to the conversation, if anything was said in it. */
function resumeHint(registry: ServiceRegistry): string | undefined {
  const session = registry.get('session_manager')?.getCurrentSession();
  const said = registry.get('agent')?.getMessages().some(({ role }) => role === 'user');
  if (!session || !said) return undefined;
  const profile = getActiveProfile();
  return `Resume with: ally ${profile === 'default' ? '' : `--profile ${profile} `}--resume ${session}`;
}

/** Say in one line what went wrong. Returns the exit code for it. */
function reportError(error: unknown): number {
  if (error instanceof UserError) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  const details = inspect(error);
  const [message] = redactSensitiveText(formatError(error)).split('\n');
  let log = '';
  try {
    const recent = logger.getAllLogs().map(entry => `${new Date(entry.timestamp).toISOString()} ${entry.message}`);
    log = `. Details: ${homePath(writeDebugExport('error', [details, ...recent].join('\n')))}`;
  } catch { /* The folder cannot be written, which must not hide the error itself. */ }
  process.stderr.write(`Ally stopped: ${message}${log}\n`);
  if (logger.isDebugEnabled()) process.stderr.write(`${details}\n`);
  return 1;
}

export function fail(error: unknown): Promise<void> {
  leaveScreen();
  return endProcess(reportError(error));
}

export function installErrorHandlers(): void {
  process.on('uncaughtException', error => { void fail(error); });
  process.on('unhandledRejection', reason => { void fail(reason); });
  process.on('exit', releaseScreen);
  process.on('SIGCONT', reassertScreen);
}

/** Once there is something to close. Until then a signal ends Ally as it ends any program. */
export function installSignalHandlers(): void {
  for (const [signal, code] of Object.entries(SIGNAL_EXIT_CODES)) {
    process.on(signal, () => {
      logger.info(`[CLI] Received ${signal}, shutting down`);
      void endProcess(code);
    });
  }
}
