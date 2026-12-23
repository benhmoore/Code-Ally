/** Provider-aware startup validation. */

import type { Config } from '../types/index.js';
import { connectionReport, validateProvider, type ProviderValidation } from '../llm/ProviderAdapter.js';
import { logger } from '../services/Logger.js';

export function needsSetup(config: Pick<Config, 'model' | 'endpoint'>): boolean {
  return !config.model || !config.endpoint;
}

/** Ask the server of the model in use whether it is there and has that model. */
export async function runStartupValidation(
  config: Config, signal?: AbortSignal,
): Promise<Pick<ProviderValidation, 'connected' | 'reached' | 'modelStatus' | 'error'>> {
  const { connected, reached, modelStatus, error } = await validateProvider(config, signal);
  signal?.throwIfAborted();
  const problem = connected ? undefined : connectionReport(config.endpoint, { error, reached });
  if (problem) logger.warn(problem);
  else if (modelStatus === 'missing') logger.warn(`Model '${config.model}' was not reported by ${config.provider ?? 'ollama'}`);
  return { connected, reached, modelStatus, error: problem };
}
