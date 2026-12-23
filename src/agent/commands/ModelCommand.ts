import { chooseWithDetails, currentTarget, setEffort, setVision } from '@services/ModelConnections.js';
import { discover, discoverConnection, doubtAbout, enabledConnections, groupModels, problemOf, type Discovery } from '@services/modelCatalog.js';
import { modelEffort, requireConnection, settings, type ModelRole } from '@config/modelConnections.js';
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
import type { CommandMetadata, Interaction } from './types.js';
import { offeredEfforts } from '@llm/ProviderAdapter.js';
import type { Question } from '@ui/pages/page.js';

const USAGE = 'Usage: /model [service|vision] <model> [--connection <name>] [--effort <level|default>]';

export interface ParsedModelArgs {
  error?: string;
  role: ModelRole;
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

/** Asked once before a model is used that may not be there. */
export const doubtfulModelQuestion = (model: string, doubt: string): Question =>
  ({ question: `Use "${model}" anyway?`, effect: doubt, verb: 'Use it' });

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
    context?: Interaction,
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
    if (parsed.connection && !modelName) return failure('Specify a model before --connection.');
    try {
      if (modelType === 'vision' && modelName === '--reset' && !parsed.connection)
        return notice(await setVision(serviceRegistry));
      if (!modelName) return await this.listModels(saved, modelType);

      const asked = parsed.connection ? [requireConnection(saved, parsed.connection)] : enabledConnections(saved);
      const results = await Promise.all(asked.map(entry => discoverConnection(entry)));
      const listed = results.filter(({ models }) => models.some(({ name }) => name === modelName));
      if (listed.length > 1)
        return failure(`Available on ${listed.map(({ entry }) => entry.name).join(', ')}. Specify --connection <name> or use /model.`);
      // A model that nothing lists runs where the one in use does.
      const here = currentTarget(saved, modelType)?.connection ?? settings(saved).primary;
      const found = listed[0] ?? results.find(({ entry }) => entry.name === here) ?? results[0]!;
      const target = { connection: found.entry.name, model: modelName };
      const invalid = effort && (await this.invalidEffort(found, modelName, effort));
      if (invalid) return failure(invalid);
      const adopt = async (): Promise<CommandResult> => {
        try {
          const result = await chooseWithDetails(serviceRegistry, modelType, target, [], effort);
          return result.confirmation ? notice(result.confirmation) : report(result.message);
        } catch (error) {
          return failure(formatError(error));
        }
      };
      const doubt = doubtAbout(found, modelName);
      return doubt ? await this.askFirst(context, doubtfulModelQuestion(modelName, doubt), adopt) : await adopt();
    } catch (error) {
      return failure(formatError(error));
    }
  }

  private async listModels(config: Config, role: ModelRole): Promise<CommandResult> {
    const results = await discover(config);
    const problems = results.flatMap(result => problemOf(result) ?? []);
    const groups = groupModels(results);
    const direct = `/model ${role === 'ally' ? '' : `${role} `}<name>`;
    if (!groups.length) {
      if (problems.length) return failure(`${problems.join('\n')}\nCheck /connections, or name a model with ${direct}.`);
      return report(`${results.some(({ supported }) => supported) ? 'The server has no models' : 'The server does not list its models'}. Use ${direct} to name one.`);
    }
    return report([
      `Current ${{ ally: 'primary', service: 'background', vision: 'vision' }[role]} model: ${currentTarget(config, role)?.model ?? 'not set'}`,
      '',
      'Available models:',
      ...groups.map(([name, on]) => `  - ${[name, results.length > 1 && on.join(', ')].filter(Boolean).join(' · ')}`),
      ...problems,
      '',
      `Use ${direct} to switch.`,
    ].join('\n'));
  }

  /** Why an effort cannot be used with this model, or undefined when it can. */
  private async invalidEffort({ entry, models }: Discovery, model: string, effort: string): Promise<string | undefined> {
    if (effort === MODEL_DEFAULT_EFFORT) return undefined;
    const offered = await offeredEfforts(entry, model, models.find(({ name }) => name === model));
    const where = model + ' on ' + entry.name;
    if (!offered.length) return where + ' has no reasoning effort setting. Use default to clear a saved choice.';
    return offered.includes(effort)
      ? undefined
      : where + ' offers ' + offered.join(', ') + ' (or default for the model default).';
  }

  /** `/model [role] effort [level|default]`: change or show only the current model's effort. */
  private async setCurrentEffort(
    registry: ServiceRegistry,
    role: ModelRole,
    effort?: string
  ): Promise<CommandResult> {
    try {
      const config = registry.getRequired('config_manager').getConfig();
      const target = currentTarget(config, role);
      if (!target) return failure('No model is selected. Choose one with /model first.');
      const found = await discoverConnection(requireConnection(config, target.connection));
      if (!effort) {
        const offered = await offeredEfforts(found.entry, target.model, found.models.find(({ name }) => name === target.model));
        const now = modelEffort(config, target);
        return report(
          target.model + ' on ' + target.connection + ' · reasoning effort ' + effortLabel(now ?? MODEL_DEFAULT_EFFORT) +
            (offered.length ? '\nOffered: ' + [MODEL_DEFAULT_EFFORT, ...offered].join(', ') : '\nThis model has no reasoning effort setting.')
        );
      }
      const invalid = await this.invalidEffort(found, target.model, effort);
      if (invalid) return failure(invalid);
      return notice(await setEffort(registry, role, effort));
    } catch (error) {
      return failure(formatError(error));
    }
  }
}
