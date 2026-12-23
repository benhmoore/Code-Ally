import { chooseWithDetails, currentTarget, notifySelection, setEffort, setVision } from '@services/ModelConnections.js';
import { discover, groupModels } from '@services/modelCatalog.js';
import { modelEffort, requireConnection, settings, type Target } from '@config/modelConnections.js';
import { MODEL_DEFAULT_EFFORT } from '@config/constants.js';
import { EFFORT_LEVELS, effortLabel, parseEffortInput } from '@config/reasoningEffort.js';
import type { Config } from '@shared/index.js';
/**
 * ModelCommand - Change AI model
 *
 * Handles model selection for the primary and background models.
 * - No args: Opens the list of models
 * - "service <name>": Sets the background model
 * - "<name>": Sets the primary model
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, open, report, type CommandResult } from './CommandResult.js';
import { formatError } from '@utils/errorUtils.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';
import { listProviderModels, offeredEfforts } from '@llm/ProviderAdapter.js';
import { fileSize } from '@ui/theme/format.js';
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

/** Use another model of the one configured endpoint. */
export async function switchModel(
  registry: ServiceRegistry,
  model: string,
  role: 'ally' | 'service',
  ownsRequest?: () => boolean,
): Promise<CommandResult> {
  const outcome = await createModelConfigCoordinator(registry).switchModel(model, role, ownsRequest);
  if (outcome.configUpdate) notifySelection(registry, outcome.configUpdate);
  const content = outcome.messages.join('\n');
  if (outcome.status === 'switched') return outcome.confirmation ? notice(outcome.confirmation) : report(content);
  if (outcome.status === 'superseded') return notice('A newer model selection replaced this one');
  return failure(content || 'Model selection unavailable. Run /config setup.');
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
  };

  static {
    CommandRegistry.register(ModelCommand.metadata);
  }

  readonly name = ModelCommand.metadata.name;
  readonly description = ModelCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    const configManager = serviceRegistry.get('config_manager');

    if (!configManager) {
      return failure('Configuration manager not available');
    }

    const parsed = parseModelArgs(args);
    if (parsed.error) return failure(parsed.error);
    const { role: modelType, model: modelName, effort } = parsed;
    const saved = configManager.getConfig();
    if (parsed.effortOnly || (effort !== undefined && !modelName && !parsed.connection))
      return this.setCurrentEffort(serviceRegistry, modelType, effort);
    if (!modelName && !parsed.connection && context?.interactive) return open({ kind: 'model', role: modelType });
    // Without saved connections the single endpoint is the only possible target.
    const connection = parsed.connection ?? (effort && !saved.model_connections ? settings(saved).primary : undefined);
    if (connection && !modelName) return failure('Specify a model before --connection.');
    if (modelType === 'vision' || connection || saved.model_connections) {
      try {
        if (modelType === 'vision' && modelName === '--reset' && !connection)
          return notice(await setVision(serviceRegistry));
        const catalog = connection ? [] : groupModels(await discover(saved));
        if (!modelName)
          return report(
            catalog.map(([name, sources]) => name + ' · ' + sources.join(', ')).join('\n') || 'No available models.'
          );
        const matches = catalog.find(([name]) => name === modelName)?.[1] ?? [];
        if (!connection && matches.length !== 1)
          return failure(
            (matches.length ? 'Available on ' + matches.join(', ') : 'Model not discovered') +
              '. Specify --connection <name> or use /model.'
          );
        const target = { connection: connection ?? matches[0]!, model: modelName };
        const invalid = effort && (await this.invalidEffort(saved, target, effort));
        if (invalid) return failure(invalid);
        const result = await chooseWithDetails(serviceRegistry, modelType, target, [], effort);
        return result.confirmation ? notice(result.confirmation) : report(result.message);
      } catch (error) {
        return failure(formatError(error));
      }
    }

    // Direct model name provided - set it immediately
    if (modelName) return switchModel(serviceRegistry, modelName, modelType);

    try {
      const configKey = modelType === 'service' ? 'service_model' : 'model';
      const currentModel = configManager.getValue(configKey);
      const config = configManager.getConfig();
      const discovery = await listProviderModels(config);
      const directCommand = `/model${modelType === 'service' ? ' service' : ''} <name>`;
      if (discovery.error) {
        return failure(
          `Failed to fetch models from the configured provider (${discovery.error}). Check /config setup or use ${directCommand} to set the exact identifier.`
        );
      }

      if (!discovery.supported) {
        return report(
          `This provider does not support model discovery. Use ${directCommand} to set the exact model identifier.`
        );
      }
      const models = [...discovery.models]
        .sort((left, right) => left.name.localeCompare(right.name))
        .map(m => ({
          name: m.name,
          size: m.size ? fileSize(m.size) : undefined,
        }));

      if (models.length === 0) {
        const providerName = config.provider ?? 'ollama';
        return report(
          `No models were reported by ${providerName}. Use ${directCommand} to set one directly.`
        );
      }

      const typeName = modelType === 'service' ? 'background model' : 'primary model';
      let output = `Current ${typeName}: ${currentModel || 'not set'}\n\nAvailable models:\n`;
      models.forEach(m => {
        output += `  - ${m.name}${m.size ? ` (${m.size})` : ''}\n`;
      });
      output += `\nUse /model ${modelType === 'service' ? 'service ' : ''}<name> to switch.`;

      return report(output);
    } catch (error) {
      return failure(`Error fetching models: ${formatError(error)}`);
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
      if (!target) return failure('No model is selected. Choose one with /model first.');
      if (!effort) {
        const found = (await listProviderModels(requireConnection(config, target.connection))).models.find(
          m => m.name === target.model
        );
        const offered = await offeredEfforts(requireConnection(config, target.connection), target.model, found);
        const now = modelEffort(config, target);
        return report(
          target.model + ' on ' + target.connection + ' · reasoning effort ' + effortLabel(now ?? MODEL_DEFAULT_EFFORT) +
            (offered.length ? '\nOffered: ' + [MODEL_DEFAULT_EFFORT, ...offered].join(', ') : '\nThis model has no reasoning effort setting.')
        );
      }
      const invalid = await this.invalidEffort(config, target, effort);
      if (invalid) return failure(invalid);
      return notice(await setEffort(registry, role, effort));
    } catch (error) {
      return failure(formatError(error));
    }
  }
}
