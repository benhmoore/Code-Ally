/** The command line: one description per option gives its parsing, its type and its line in `ally --help`. */
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import { validateConfigValue } from '../config/defaults.js';
import { MODEL_PROVIDERS } from '../config/providers.js';
import { PERMISSION_MODES } from '../security/PermissionMode.js';
import type { Config } from '../types/index.js';
import { UserError } from '../utils/UserError.js';
import { VERSION } from '../utils/version.js';

export const OUTPUT_FORMATS = ['text', 'json', 'stream-json'] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];
export const INPUT_FORMATS = ['text', 'stream-json'] as const;
export type InputFormat = (typeof INPUT_FORMATS)[number];

interface OptionSpec<T> {
  /** `<name>` when it is required, `[name]` when it can be left out. */
  argument?: string;
  description: string;
  parse?: (text: string) => T;
  short?: string;
  /** What `--no-<option>` does, which gives the option the value false. */
  negated?: string;
  hidden?: boolean;
}

type Extras = Pick<OptionSpec<unknown>, 'short' | 'negated' | 'hidden'>;

const flag = (description: string, extras: Extras = {}): OptionSpec<boolean> => ({ description, ...extras });

const optionalValue = (argument: string, description: string): OptionSpec<string | true> => ({ argument, description });

const value = <T = string>(argument: string, description: string, parse?: (text: string) => T): OptionSpec<T> =>
  ({ argument, description, parse });

function oneOf<const T extends readonly string[]>(allowed: T) {
  return (text: string): T[number] => {
    if (!allowed.includes(text)) throw new InvalidArgumentError(`Choose one of: ${allowed.join(', ')}`);
    return text;
  };
}

/** What the setting of this name accepts. */
function setting<K extends keyof Config>(key: K) {
  return (text: string): NonNullable<Config[K]> => {
    const { valid, coercedValue, error } = validateConfigValue(key, text);
    if (!valid) throw new InvalidArgumentError(error ?? `This is not a value of ${key}`);
    return coercedValue;
  };
}

const list = (text: string): string[] => text.split(',').map(entry => entry.trim()).filter(Boolean);

const MODEL_OPTIONS = {
  model: value('<name>', 'The model to use'),
  provider: value('<name>', `What serves it: ${MODEL_PROVIDERS.map(provider => provider.value).join(', ')}`, setting('provider')),
  endpoint: value('<url>', 'The address of the model server', setting('endpoint')),
  temperature: value('<number>', 'From 0 to 2; a higher one gives more varied answers', setting('temperature')),
  contextSize: value('<tokens>', 'How much the model can take in', setting('context_size')),
  maxTokens: value('<tokens>', 'The longest answer', setting('max_tokens')),
  reasoningEffort: value('<level>', 'For models without a saved choice: low, medium, high, xhigh or max', setting('reasoning_effort')),
};

const SESSION_OPTIONS = {
  resume: optionalValue('[id]', 'Go on with a session, or choose one from a list'),
  session: { ...value<string | false>('<name>', 'Go on with the session of this name, or start it'), negated: 'Do not save the session' },
  sessionList: flag('List the sessions of this project'),
  sessionDelete: value('<id>', 'Delete a session'),
};

const PERMISSION_OPTIONS = {
  permissionMode: value('<mode>', 'manual asks, auto has a reviewer decide, allow-all does not ask', oneOf(PERMISSION_MODES)),
  autoConfirm: flag('Old name of --permission-mode allow-all', { negated: 'Old name of --permission-mode manual' }),
  allowedTools: value('<names>', 'Tools to use without asking, with commas between them. * stands for any text', list),
  disallowedTools: value('<names>', 'Tools that are never used', list),
  settings: value('<file>', 'JSON file with a hooks key, for this run only'),
  durableObjective: flag('Go on until the objective is reported complete or blocked'),
};

const SCRIPT_OPTIONS = {
  once: { ...value('<message>', 'Answer one message and exit'), short: '-1' },
  outputFormat: value('<format>', 'text, json or stream-json', oneOf(OUTPUT_FORMATS)),
  inputFormat: value('<format>', 'text, or stream-json to read messages from standard input', oneOf(INPUT_FORMATS)),
  jsonSchema: value('<schema>', 'What the final answer has to look like: JSON Schema, or @file'),
  sessionId: value('<id>', 'Save the run under this id'),
  readyFile: value('<path>', 'Write this file once a message can be typed'),
  scheduledTask: { ...value('<id>', 'Run with the permissions of a scheduled task'), hidden: true },
};

const SETTING_OPTIONS = {
  init: flag('Set up a model server, key and model'),
  configShow: optionalValue('[setting]', 'Show one setting or all of them'),
  configSet: value('<setting=value>', 'Change a setting'),
  configReset: optionalValue('[setting]', 'Put one setting or all of them back to the default'),
  yes: flag('Do not ask before --config-reset'),
};

const PROFILE_OPTIONS = {
  profile: value('<name>', 'Use this profile. Each has settings, plugins and prompts of its own'),
  profileList: flag('List the profiles'),
  profileInfo: value('<name>', 'Show a profile'),
  profileCreate: value('<name>', 'Create a profile'),
  profileFrom: value('<name>', 'With --profile-create: start as a copy of this one'),
  profileDelete: value('<name>', 'Delete a profile'),
  profileDeleteForce: flag('With --profile-delete: also when it has settings, plugins or prompts'),
};

const LOG_OPTIONS = {
  verbose: flag('Say more about what happens', { short: '-v' }),
  debug: flag('Print every log message, and details of an error'),
};

const OPTION_GROUPS: Record<string, Record<string, OptionSpec<unknown>>> = {
  'Sessions:': SESSION_OPTIONS,
  'Model:': MODEL_OPTIONS,
  'Permissions:': PERMISSION_OPTIONS,
  'Scripts:': SCRIPT_OPTIONS,
  'Settings:': SETTING_OPTIONS,
  'Profiles:': PROFILE_OPTIONS,
  'Logging:': LOG_OPTIONS,
};

type Specs = typeof SESSION_OPTIONS & typeof MODEL_OPTIONS & typeof PERMISSION_OPTIONS & typeof SCRIPT_OPTIONS
  & typeof SETTING_OPTIONS & typeof PROFILE_OPTIONS & typeof LOG_OPTIONS;

export type CLIOptions = { [K in keyof Specs]?: Specs[K] extends OptionSpec<infer T> ? T : never };

export type SchedulerRequest =
  | { action: 'install' | 'uninstall' | 'status' | 'tick' }
  | { action: 'list'; all: boolean }
  | { action: 'run'; taskId: string };

export interface Invocation {
  options: CLIOptions;
  scheduler?: SchedulerRequest;
}

const AFTER_HELP = `
Examples:
  ally                                      Start a conversation
  ally --resume                             Choose a session to go on with
  ally --once "explain src/cli.ts"          Answer one message and exit
  ally --config-set context_size=65536      Change a setting
  ally --profile-create work --profile-from default

Settings are kept in ~/.ally/profiles/<profile>, sessions in ~/.ally/projects/<project>.
In a conversation, /help lists the commands.`;

/** Each listed the options of one group, which `--help` now does for all. */
const FOLDED_INTO_HELP = /'(--(?:configs|sessions|profiles))'/;

function addOptions(program: Command): void {
  for (const [heading, options] of Object.entries(OPTION_GROUPS)) {
    for (const [name, spec] of Object.entries(options)) {
      const long = name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);
      const option = new Option([spec.short && `${spec.short},`, `--${long}`, spec.argument].filter(Boolean).join(' '), spec.description);
      if (spec.parse) option.argParser(spec.parse);
      program.addOption(option.helpGroup(heading).hideHelp(spec.hidden ?? false));
      if (spec.negated) program.addOption(new Option(`--no-${long}`, spec.negated).helpGroup(heading));
    }
  }
}

function addScheduler(program: Command, request: (scheduler: SchedulerRequest) => void): void {
  const scheduler = program.command('scheduler').description('Scheduled tasks, and the system job that starts them');
  scheduler.action(() => scheduler.help());
  scheduler.command('status').description('Show whether the job is installed').action(() => request({ action: 'status' }));
  scheduler.command('install').description('Install the job').action(() => request({ action: 'install' }));
  scheduler.command('uninstall').description('Uninstall the job').action(() => request({ action: 'uninstall' }));
  scheduler.command('list').description('List the tasks of this project').option('--all', 'Those of every project')
    .action(({ all = false }: { all?: boolean }) => request({ action: 'list', all }));
  scheduler.command('run').description('Run a task now').argument('<task-id>')
    .action((taskId: string) => request({ action: 'run', taskId }));
  scheduler.command('tick').description('Run the tasks that are due, as the job does').action(() => request({ action: 'tick' }));
}

/** The message of commander in one line, and without the prefix that every other message lacks. */
function usageError({ code, message }: CommanderError): UserError {
  const folded = message.match(FOLDED_INTO_HELP)?.[1];
  if (folded) return new UserError(`${folded} is now a part of --help`);
  if (code === 'commander.excessArguments') return new UserError(`Unexpected: ${message.replace(/^.*but got \d+: (.*)\.$/, '$1')}. See ally --help.`);
  const text = message.replace(/^error: /, '').replace(/\s*\n\s*/g, ' ');
  return new UserError(text.charAt(0).toUpperCase() + text.slice(1));
}

/** Undefined when the answer was printed already, as for `--help` and `--version`. */
export function parseArguments(argv: readonly string[]): Invocation | undefined {
  let scheduler: SchedulerRequest | undefined;
  const program = new Command('ally')
    .description('Pair programming with a model of your choice, in the terminal')
    .version(VERSION, '-V, --version', 'Show the version')
    .helpOption('-h, --help', 'Show this help')
    .addHelpText('after', AFTER_HELP)
    .exitOverride()
    .configureOutput({ writeErr: () => {} })
    .action(() => {});
  addOptions(program);
  addScheduler(program, request => { scheduler = request; });

  try {
    program.parse(argv);
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    if (error.exitCode === 0) return undefined;
    throw usageError(error);
  }
  const options = program.opts<CLIOptions>();
  if (options.permissionMode && options.autoConfirm !== undefined
    && options.permissionMode !== (options.autoConfirm ? 'allow-all' : 'manual')) {
    throw new UserError('--permission-mode and --auto-confirm contradict each other. Use --permission-mode alone.');
  }
  return { options, scheduler };
}
