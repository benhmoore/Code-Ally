/** Provider-aware startup validation. */

import type { Config } from '../types/index.js';
import { connectionReport, validateProvider, type ProviderModel } from '../llm/ProviderAdapter.js';
import { logger } from '../services/Logger.js';

export function needsSetup(config: Pick<Config, 'model' | 'endpoint'>): boolean {
  return !config.model || !config.endpoint;
}

export interface StartupValidationResult {
  ok: boolean;
  providerConnected: boolean;
  /** It answered, though with an error. */
  reached?: boolean;
  modelStatus: 'found' | 'missing' | 'unknown';
  discoverySupported: boolean;
  availableModels?: ProviderModel[];
  error?: string;
  similarModels?: string[];
}

export async function runStartupValidation(config: Config, signal?: AbortSignal): Promise<StartupValidationResult> {
  const result = await validateProvider(config, signal);
  signal?.throwIfAborted();
  const providerName = config.provider ?? 'ollama';

  if (!result.connected) {
    const problem = connectionReport(config.endpoint, result);
    logger.warn(problem);
    return {
      ok: false,
      providerConnected: false,
      modelStatus: 'unknown',
      reached: result.reached,
      discoverySupported: result.discoverySupported,
      error: problem,
    };
  }

  if (result.modelStatus === 'missing') {
    const prefix = config.model?.split(':')[0] ?? '';
    const similarModels = result.models
      .map((model) => model.name)
      .filter((name) => prefix && name.includes(prefix))
      .slice(0, 3);
    logger.warn(`Model '${config.model}' was not reported by ${providerName}`);
    return {
      ok: false,
      providerConnected: true,
      modelStatus: 'missing',
      discoverySupported: true,
      availableModels: result.models,
      similarModels,
    };
  }

  return {
    ok: true,
    providerConnected: true,
    modelStatus: result.modelStatus,
    discoverySupported: result.discoverySupported,
  };
}
