import { choose, currentTarget, setEffort, setVision } from '@services/ModelConnections.js';
import { discoverConnection, doubtAbout, enabledConnections, type Discovery } from '@services/modelCatalog.js';
import { MODEL_DEFAULT_EFFORT } from '@config/constants.js';
import { modelEffort, requireConnection, settings, type ModelRole } from '@config/modelConnections.js';
import { EFFORT_LEVELS, effortLabel, parseEffortInput } from '@config/reasoningEffort.js';
import { offeredEfforts } from '@llm/ProviderAdapter.js';
import type { Question } from '@shared/surface.js';
import { ask, failure, notice, open, report, type CommandResult } from './CommandResult.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

/** Asked once before a model is used that may not be there. */
export const doubtfulModelQuestion = (model: string, doubt: string): Question =>
  ({ question: `Use "${model}" anyway?`, effect: doubt, verb: 'Use it', danger: false });

interface ModelArgs {
  model?: string;
  connection?: string;
  effort?: string;
}

const EFFORT = { name: 'level', complete: 'effort' } as const;
const CHOICE = {
  args: [{ name: 'model', optional: true, complete: 'model' }],
  flags: { connection: { name: 'name', complete: 'connection' }, effort: EFFORT },
} as const;

/** Choose the model for a kind of work, change only its effort, or show what there is to choose from. */
async function selectModel(role: ModelRole, { model, connection, effort: typed }: ModelArgs, context: CommandContext): Promise<CommandResult> {
  const effort = typed && parseEffortInput(typed);
  if (typed && !effort) return unknownEffort(typed);
  if (!model) {
    if (connection) return failure('Name a model to use on this connection');
    return effort ? changeEffort(role, effort, context) : open({ kind: 'model', role });
  }

  const config = service(context, 'config_manager', 'The settings').getConfig();
  const asked = connection ? [requireConnection(config, connection)] : enabledConnections(config);
  const results = await Promise.all(asked.map(entry => discoverConnection(entry)));
  const listed = results.filter(({ models }) => models.some(({ name }) => name === model));
  if (listed.length > 1) {
    return failure(`"${model}" is on ${listed.map(({ entry }) => entry.name).join(' and ')}. Add --connection <name>, or choose with /model.`);
  }
  // A model that nothing lists runs where the one in use does.
  const here = currentTarget(config, role)?.connection ?? settings(config).primary;
  const found = listed[0] ?? results.find(({ entry }) => entry.name === here) ?? results[0]!;
  const problem = effort && await effortProblem(found, model, effort);
  if (problem) return failure(problem);
  const adopt = async (): Promise<CommandResult> => {
    const { confirmation, message } = await choose(context.registry, role, { connection: found.entry.name, model }, [], effort);
    return confirmation ? notice(confirmation) : report(message);
  };
  const doubt = doubtAbout(found, model);
  return doubt ? ask(doubtfulModelQuestion(model, doubt), adopt) : adopt();
}

const unknownEffort = (typed: string): CommandResult =>
  failure(`Unknown reasoning effort "${typed}". Use ${[MODEL_DEFAULT_EFFORT, ...EFFORT_LEVELS].join(', ')}.`);

const offeredBy = ({ entry, models }: Discovery, model: string) =>
  offeredEfforts(entry, model, models.find(({ name }) => name === model));

/** Why an effort cannot be used with a model, if it cannot. */
async function effortProblem(found: Discovery, model: string, effort: string): Promise<string | undefined> {
  if (effort === MODEL_DEFAULT_EFFORT) return undefined;
  const offered = await offeredBy(found, model);
  const where = `${model} on ${found.entry.name}`;
  if (!offered.length) return `${where} has no reasoning effort to set. Use default to clear a saved choice.`;
  return offered.includes(effort) ? undefined : `${where} offers ${offered.join(', ')}, or default for what the model decides`;
}

/** The effort of the model in use. Without a new one, say what it is. */
async function changeEffort(role: ModelRole, effort: string | undefined, context: CommandContext): Promise<CommandResult> {
  const config = service(context, 'config_manager', 'The settings').getConfig();
  const target = currentTarget(config, role);
  if (!target) return failure('No model is chosen. Choose one with /model first.');
  const found = await discoverConnection(requireConnection(config, target.connection));
  if (!effort) {
    const offered = await offeredBy(found, target.model);
    return report([
      `Reasoning effort of ${target.model} on ${target.connection}: ${effortLabel(modelEffort(config, target) ?? MODEL_DEFAULT_EFFORT)}`,
      offered.length ? `Offered: ${[MODEL_DEFAULT_EFFORT, ...offered].join(', ')}` : 'This model has no reasoning effort to set.',
    ].join('\n\n'));
  }
  const problem = await effortProblem(found, target.model, effort);
  return problem ? failure(problem) : notice(await setEffort(context.registry, role, effort));
}

export const modelCommand: CommandSpec = {
  name: 'model',
  description: 'Choose the primary, background or vision model',
  category: 'Core',
  scope: 'primary-conversation',
  actions: [
    action({ ...CHOICE, description: 'Choose the primary model', run: (args, context) => selectModel('ally', args, context) }),
    action({ ...CHOICE, name: 'primary', description: 'Choose the model you talk to', run: (args, context) => selectModel('ally', args, context) }),
    action({ ...CHOICE, name: 'background', description: 'Choose the model for titles and summaries', run: (args, context) => selectModel('service', args, context) }),
    action({
      ...CHOICE,
      name: 'vision',
      description: 'Choose the model that describes images',
      flags: { ...CHOICE.flags, reset: true },
      run: async ({ reset, ...args }, context) => reset ? notice(await setVision(context.registry)) : selectModel('vision', args, context),
    }),
    action({
      name: 'effort',
      description: 'Set the reasoning effort of the primary model',
      args: [{ ...EFFORT, optional: true }],
      run({ level }, context) {
        const effort = level && parseEffortInput(level);
        return level && !effort ? unknownEffort(level) : changeEffort('ally', effort, context);
      },
    }),
  ],
};
