/** Answers for a script: `--once`, and messages read from standard input. */
import { HeadlessSession } from '../headless/HeadlessSession.js';
import { advertisedToolNames } from '../headless/wire.js';
import type { RunOutcome } from '../services/RunSupervisor.js';
import type { Application } from './bootstrap.js';
import { endProcess } from './exit.js';

const EXIT_CODES: Record<RunOutcome['kind'], number> = {
  completed: 0,
  failed: 1,
  blocked: 2,
  // EX_TEMPFAIL: trying again can help.
  retryable_failure: 75,
  cancelled: 130,
};

export async function runHeadless(application: Application): Promise<void> {
  const { registry, agent, sessionManager, options, headlessSession, modelClient, toolManager, trustManager, answerSchema } = application;
  const session = new HeadlessSession({
    agent,
    sessionManager,
    options,
    session: headlessSession,
    model: modelClient.modelName,
    toolNames: advertisedToolNames(toolManager.getAllTools().map(tool => tool.name), trustManager.getDisallowedToolPatterns()),
  });
  if (answerSchema) {
    registry.registerInstance('structured_output_sink', { set: value => session.setStructuredOutput(value) });
  }
  const outcome = await session.run();
  await endProcess(EXIT_CODES[outcome.kind]);
}
