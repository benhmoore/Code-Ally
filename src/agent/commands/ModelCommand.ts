import { chooseWithDetails, currentTarget, setEffort, setVision } from '@services/ModelConnections.js';
import { discover, groupModels } from '@services/modelCatalog.js';
import { modelEffort, requireConnection, settings, type Target } from '@config/modelConnections.js';
import { MODEL_DEFAULT_EFFORT } from '@config/constants.js';
import { EFFORT_LEVELS, effortLabel, parseEffortInput } from '@config/reasoningEffort.js';
import type { Config } from '@shared/index.js';
/**
 * ModelCommand - Change AI model
 *
 * Handles model selection for the primary and background models.
 * - No args: Shows interactive model selector UI
 * - "service <name>": Sets the background model
 * - "<name>": Sets the primary model
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import { ActivityEventType } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { CommandResult } from '../CommandHandler.js';
import { formatError } from '@utils/errorUtils.js';
import { BYTE_CONVERSIONS, FORMATTING } from '@config/constants.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata } from './types.js';
import { listProviderModels, offeredEfforts } from '@llm/ProviderAdapter.js';
import { createModelConfigCoordinator } from '@services/createModelConfigCoordinator.js';

const USAGE = 'Usage: /model [service|vision] <model> [--connection <name>] [--effort <level|default>]';

export interface ParsedModelArgs {
  error?: string;
  role: 'ally' | 'service' | 'vision';
  model: string;
  connection?: string;
  /** Stored value: a level or "default". */
  effort?: string;
  /** True for `/model [role] effort [value]`, which changes only the current model's effort. */
  effortOnly: boolean;
}

/** Split `/model` arguments; flags may appear anywhere but each needs a value. */
export function parseModelArgs(args: string[]): ParsedModelArgs {
  const rest = [...args];
  const flags: Record<string, string> = {};
  const fail = (error: string): ParsedModelArgs => ({ error, role: 'ally', model: '', effortOnly: false });
  for (const name of ['--connection', '--effort']) {
    const at = rest.indexOf(name);
    if (at < 0) continue;
    const value = rest[at + 1];
    if (!value || value.startsWith('--')) return fail(USAGE);
    flags[name] = value;
    rest.splice(at, 2);
  }
  const parts = rest.join(' ').trim().split(/\s+/).filter(Boolean);
  let role: ParsedModelArgs['role'] = 'ally';
  const first = parts[0]?.toLowerCase();
  if (first === 'service' || first === 'vision') role = parts.shift()!.toLowerCase() as 'service' | 'vision';
  else if (first === 'ally' || first === 'main') parts.shift();
  const effortOnly = parts[0]?.toLowerCase() === 'effort' && parts.length <= 2;
  const parsed: ParsedModelArgs = {
    role,
    model: effortOnly ? '' : parts.join(' '),
    connection: flags['--connection'],
    effortOnly,
  };
  const raw = effortOnly ? parts[1] : flags['--effort'];
  if (effortOnly && flags['--effort']) return fail(USAGE);
  if (raw !== undefined) {
    parsed.effort = parseEffortInput(raw);
    if (!parsed.effort)
      return fail(`Unknown reasoning effort '${raw}'. Use ${[...EFFORT_LEVELS, MODEL_DEFAULT_EFFORT].join(', ')}.`);
  }
  return parsed;
}

export class ModelCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/model',
    description: 'Choose a primary, background, or vision model',
    helpCategory: 'Core',
    subcommands: [
      {
        name: '<model>',
        description: 'Select the primary model',
        args: '[--connection <name>] [--effort <level|default>]',
      },
      { name: 'effort', description: 'Set the reasoning effort of the current model', args: '[level|default]' },
      { name: 'ally', aliases: ['main'], description: 'Choose the primary model', args: '[model] [--effort <level>]' },
      { name: 'vision', description: 'Choose an image analysis model', args: '[model | --reset] [--effort <level>]' },
      { name: 'service', description: 'Choose the background model', args: '[model] [--effort <level>]' },
    ],
    useYellowOutput: true,
  };

  static {
    CommandRegistry.register(ModelCommand.metadata);
  }

  readonly name = ModelCommand.metadata.name;
  readonly description = ModelCommand.metadata.description;
  protected readonly useYellowOutput = ModelCommand.metadata.useYellowOutput ?? false;

  async execute(args: string[], _messages: Message[], serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    const configManager = serviceRegistry.get('config_manager');

    if (!configManager) {
      return this.createError('Configuration manager not available');
    }

    const parsed = parseModelArgs(args);
    if (parsed.error) return this.createError(parsed.error);
    const { role: modelType, model: modelName, effort } = parsed;
    const saved = configManager.getConfig();
    if (parsed.effortOnly || (effort !== undefined && !modelName && !parsed.connection))
      return this.setCurrentEffort(serviceRegistry, modelType, effort);
    // Without saved connections the single endpoint is the only possible target.
    const connection = parsed.connection ?? (effort && !saved.model_connections ? settings(saved).primary : undefined);
    if (connection && !modelName) return this.createError('Specify a model before --connection.');
    if (modelType === 'vision' || connection || saved.model_connections) {
      try {
        if (modelType === 'vision' && modelName === '--reset' && !connection)
          return this.createConfirmation(await setVision(serviceRegistry));
        if (!modelName && serviceRegistry.get('activity_stream'))
          return this.emitActivityEvent(serviceRegistry, ActivityEventType.CONNECTIONS_REQUEST, { slot: modelType });
        const catalog = connection ? [] : groupModels(await discover(saved));
        if (!modelName)
          return this.createResponse(
            catalog.map(([name, sources]) => name + ' · ' + sources.join(', ')).join('\n') || 'No available models.'
          );
        const matches = catalog.find(([name]) => name === modelName)?.[1] ?? [];
        if (!connection && matches.length !== 1)
          return this.createError(
            (matches.length ? 'Available on ' + matches.join(', ') : 'Model not discovered') +
              '. Specify --connection <name> or use /model.'
          );
        const target = { connection: connection ?? matches[0]!, model: modelName };
        const invalid = effort && (await this.invalidEffort(saved, target, effort));
        if (invalid) return this.createError(invalid);
        const result = await chooseWithDetails(serviceRegistry, modelType, target, [], effort);
        return this.createResponse(result.message, result.confirmation);
      } catch (error) {
        return this.createError(formatError(error));
      }
    }

    // Direct model name provided - set it immediately
    if (modelName) {
      const outcome = await createModelConfigCoordinator(serviceRegistry).switchModel(modelName, modelType);
      if (outcome.configUpdate)
        serviceRegistry.get('activity_stream')?.emit({
          id: `config_updated_${Date.now()}`,
          type: ActivityEventType.CONFIG_UPDATED,
          timestamp: Date.now(),
          data: outcome.configUpdate,
        });
      const content = outcome.messages.join('\n');
      if (outcome.status === 'switched') return this.createResponse(content, outcome.confirmation);
      if (outcome.status === 'superseded') return this.createConfirmation('A newer model selection replaced this request.');
      return this.createError(content || 'Model selection unavailable. Run /config setup.');
    }

    // No model name - show interactive selector
    try {
      const configKey = modelType === 'service' ? 'service_model' : 'model';
      const currentModel = configManager.getValue(configKey);
      const config = configManager.getConfig();
      const discovery = await listProviderModels(config);
      const directCommand = `/model${modelType === 'service' ? ' service' : ''} <name>`;
      if (discovery.error) {
        return this.createError(
          `Failed to fetch models from the configured provider (${discovery.error}). Check /config setup or use ${directCommand} to set the exact identifier.`
        );
      }

      if (!discovery.supported) {
        return this.createResponse(
          `This provider does not support model discovery. Use ${directCommand} to set the exact model identifier.`
        );
      }
      const models = [...discovery.models]
        .sort((left, right) => left.name.localeCompare(right.name))
        .map(m => ({
          name: m.name,
          size: m.size ? this.formatSize(m.size) : undefined,
          modified: m.modified,
        }));

      if (models.length === 0) {
        const providerName = config.provider ?? 'ollama';
        return this.createResponse(
          `No models were reported by ${providerName}. Use ${directCommand} to set one directly.`
        );
      }

      // Emit interactive selection request
      const activityStream = serviceRegistry.get('activity_stream');
      if (activityStream) {
        const requestId = `model_select_${Date.now()}`;
        const typeName = modelType === 'service' ? 'background model' : 'primary model';

        activityStream.emit({
          id: requestId,
          type: ActivityEventType.MODEL_SELECT_REQUEST,
          timestamp: Date.now(),
          data: {
            requestId,
            models,
            currentModel,
            modelType, // Pass model type so UI knows which config to update
            typeName, // Display name for UI
          },
        });

        return { handled: true }; // Selection handled via UI
      }

      // Fallback: show list
      const typeName = modelType === 'service' ? 'background model' : 'primary model';
      let output = `Current ${typeName}: ${currentModel || 'not set'}\n\nAvailable models:\n`;
      models.forEach(m => {
        output += `  - ${m.name}${m.size ? ` (${m.size})` : ''}\n`;
      });
      output += `\nUse /model ${modelType === 'service' ? 'service ' : ''}<name> to switch.`;

      return { handled: true, response: output };
    } catch (error) {
      return this.createError(`Error fetching models: ${formatError(error)}`);
    }
  }

  /** Why an effort cannot be used with this model, or undefined when it can. */
  private async invalidEffort(config: Config, target: Target, effort: string): Promise<string | undefined> {
    if (effort === MODEL_DEFAULT_EFFORT) return undefined;
    const entry = requireConnection(config, target.connection);
    const found = (await listProviderModels(entry)).models.find(m => m.name === target.model);
    const offered = await offeredEfforts(entry, target.model, found);
    const where = target.model + ' on ' + target.connection;
    if (!offered.length) return where + ' has no reasoning effort setting. Use default to clear a saved choice.';
    return offered.includes(effort)
      ? undefined
      : where + ' offers ' + offered.join(', ') + ' (or default for the model default).';
  }

  /** `/model [role] effort [level|default]`: change or show only the current model's effort. */
  private async setCurrentEffort(
    registry: ServiceRegistry,
    role: 'ally' | 'service' | 'vision',
    effort?: string
  ): Promise<CommandResult> {
    try {
      const config = registry.getRequired('config_manager').getConfig();
      const target = currentTarget(config, role);
      if (!target) return this.createError('No model is selected. Choose one with /model first.');
      if (!effort) {
        const found = (await listProviderModels(requireConnection(config, target.connection))).models.find(
          m => m.name === target.model
        );
        const offered = await offeredEfforts(requireConnection(config, target.connection), target.model, found);
        const now = modelEffort(config, target);
        return this.createResponse(
          target.model + ' on ' + target.connection + ' · reasoning effort ' + effortLabel(now ?? MODEL_DEFAULT_EFFORT) +
            (offered.length ? '\nOffered: ' + [MODEL_DEFAULT_EFFORT, ...offered].join(', ') : '\nThis model has no reasoning effort setting.')
        );
      }
      const invalid = await this.invalidEffort(config, target, effort);
      if (invalid) return this.createError(invalid);
      return this.createConfirmation(await setEffort(registry, role, effort));
    } catch (error) {
      return this.createError(formatError(error));
    }
  }

  /**
   * Format bytes into human-readable size
   */
  private formatSize(bytes: number): string {
    if (bytes < BYTE_CONVERSIONS.BYTES_PER_KB) return `${bytes}B`;
    if (bytes < BYTE_CONVERSIONS.BYTES_PER_MB)
      return `${(bytes / BYTE_CONVERSIONS.BYTES_PER_KB).toFixed(FORMATTING.FILE_SIZE_DECIMAL_PLACES)}KB`;
    if (bytes < BYTE_CONVERSIONS.BYTES_PER_GB)
      return `${(bytes / BYTE_CONVERSIONS.BYTES_PER_MB).toFixed(FORMATTING.FILE_SIZE_DECIMAL_PLACES)}MB`;
    return `${(bytes / BYTE_CONVERSIONS.BYTES_PER_GB).toFixed(FORMATTING.FILE_SIZE_DECIMAL_PLACES)}GB`;
  }
}
