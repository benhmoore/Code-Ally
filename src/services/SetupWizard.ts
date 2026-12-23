/** Essential first-run connection settings; optional integrations use their own commands. */
import type { PermissionMode } from '../security/PermissionMode.js';
import { ConfigManager } from './ConfigManager.js';
import { API_TIMEOUTS, CONTEXT_SIZES } from '../config/constants.js';
import type { ProviderModel, CapabilityState } from '../llm/ProviderAdapter.js';
import { connectionProblem } from '../utils/errorUtils.js';
import { getModelProvider, type ModelProvider } from '../config/providers.js';
import { joined } from '../utils/format.js';

export interface SetupConfig {
  provider: ModelProvider;
  endpoint: string;
  api_key: string | null;
  model: string;
  context_size: number;
  permission_mode: PermissionMode;
}

export class SetupWizard {
  constructor(private readonly configManager: ConfigManager) {}

  /** Read advertised tool support without loading a local model or generating tokens. */
  async inspectModel(
    config: SetupConfig,
    advertised: ProviderModel | undefined,
    signal: AbortSignal
  ): Promise<{ tools: CapabilityState; note?: string }> {
    if (advertised?.capabilities) return { tools: advertised.capabilities.tools };
    if (getModelProvider(config.provider).transport !== 'ollama') {
      return {
        tools: 'unknown',
        note: 'The server does not say whether this model supports tools. Ally needs one that does.',
      };
    }
    try {
      const response = await fetch(`${config.endpoint.replace(/\/+$/, '')}/api/show`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.api_key ? { Authorization: `Bearer ${config.api_key}` } : {}),
        },
        body: JSON.stringify({ model: config.model }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(API_TIMEOUTS.OLLAMA_ENDPOINT_VALIDATION)]),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const value: unknown = await response.json();
      const capabilities = (value as { capabilities?: unknown })?.capabilities;
      if (Array.isArray(capabilities)) return { tools: capabilities.includes('tools') ? 'supported' : 'unsupported' };
      return {
        tools: 'unknown',
        note: 'The server does not say whether this model supports tools. Ally needs one that does.',
      };
    } catch (error) {
      if (signal.aborted) throw error;
      return {
        tools: 'unknown',
        note: `Ally could not find out whether this model supports tools: ${connectionProblem(error)}.`,
      };
    }
  }

  async applySetupConfig(config: SetupConfig): Promise<void> {
    const previous = this.configManager.getConfig();
    await this.configManager.setValues({
      ...config,
      ...(config.provider !== previous.provider && !previous.model_connections?.service ? { service_model: null } : {}),
      setup_completed: true,
    });
  }

  getContextSizeOptions(savedSize?: number): Array<{ value: number; label: string }> {
    const options: Array<{ value: number; label: string }> = [
      { value: CONTEXT_SIZES.MEDIUM, label: joined('32K', 'Recommended starting point') },
      { value: CONTEXT_SIZES.LARGE, label: joined('64K', 'More working context') },
      { value: CONTEXT_SIZES.XLARGE, label: joined('128K', 'Requires more memory') },
      { value: CONTEXT_SIZES.XXLARGE, label: joined('256K', 'Requires more memory') },
      { value: CONTEXT_SIZES.XXXLARGE, label: joined('512K', 'Requires model support and more memory') },
    ];
    if (savedSize && !options.some(option => option.value === savedSize))
      options.push({ value: savedSize, label: joined(`${savedSize.toLocaleString()} tokens`, 'Saved setting') });
    return options;
  }
}
