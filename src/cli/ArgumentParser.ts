/**
 * ArgumentParser - Comprehensive CLI argument parsing
 *
 * Handles all command-line flags and options for Code Ally,
 * matching the functionality of the Python version.
 */

import { Command, InvalidArgumentError } from 'commander';
import { MODEL_PROVIDERS, type ModelProvider } from '../config/providers.js';
import { PERMISSION_MODES, type PermissionMode } from '../security/PermissionMode.js';

export const OUTPUT_FORMATS = ['text', 'json', 'stream-json'] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];
export const INPUT_FORMATS = ['text', 'stream-json'] as const;
export type InputFormat = (typeof INPUT_FORMATS)[number];

function oneOf<T extends readonly string[]>(allowed: T) {
  return (value: string): T[number] => {
    if (!(allowed as readonly string[]).includes(value)) {
      throw new InvalidArgumentError(`Expected one of: ${allowed.join(', ')}`);
    }
    return value;
  };
}

function commaList(value: string): string[] {
  return value.split(',').map((v) => v.trim()).filter(Boolean);
}

/**
 * CLI options interface - matches all Python argparse flags
 */
export interface CLIOptions {
  // Model settings
  model?: string;
  provider?: ModelProvider;
  endpoint?: string;
  temperature?: number;
  contextSize?: number;
  maxTokens?: number;
  reasoningEffort?: string;

  // Configuration management
  init?: boolean;
  configs?: boolean;
  configShow?: string;
  configSet?: string;
  configReset?: string;

  // Logging
  verbose?: boolean;
  debug?: boolean;

  // Session management
  session?: string;
  sessions?: boolean;
  sessionList?: boolean;
  sessionDelete?: string;
  once?: string;
  noSession?: boolean;
  resume?: string | boolean;
  scheduledTask?: string;
  readyFile?: string;
  sessionId?: string;

  // Headless protocol
  outputFormat?: OutputFormat;
  inputFormat?: InputFormat;
  jsonSchema?: string;

  // Hooks and run authorization
  settings?: string;
  allowedTools?: string[];
  disallowedTools?: string[];

  // Advanced settings
  autoConfirm?: boolean;
  permissionMode?: PermissionMode;
  durableObjective?: boolean;

  // Profile options
  profile?: string;
  profiles?: boolean;
  profileCreate?: string;
  profileFrom?: string;
  profileList?: boolean;
  profileInfo?: string;
  profileDelete?: string;
  profileDeleteForce?: boolean;
}

/**
 * ArgumentParser class
 *
 * Provides comprehensive CLI argument parsing with all flags
 * from the Python version.
 */
export class ArgumentParser {
  private program: Command;

  constructor() {
    this.program = new Command();
    this.setupArguments();
  }

  /**
   * Set up all CLI arguments and options
   */
  private setupArguments(): void {
    this.program
      .name('ally')
      .description('Code Ally - Local LLM-powered pair programming assistant')
      .version('0.1.0')
      .addHelpText(
        'after',
        `
Interactive Commands (available once running):
  /help              - Show interactive command help
  /project init      - Create ALLY.md configuration
  /project view      - View ALLY.md contents
  /clear             - Clear conversation history
  /compact           - Compact conversation to reduce context
  /model             - Change AI model (interactive selector)
  /debug             - Debug commands (enable/disable/calls/errors/dump)

Use '/help' for complete interactive command reference.
        `
      );

    // Model Settings
    this.program
      .option('--model <name>', 'The model to use')
      .option('--provider <name>', 'Model provider', oneOf(MODEL_PROVIDERS.map(provider => provider.value)))
      .option(
        '--endpoint <url>',
        'The model provider base URL'
      )
      .option(
        '--temperature <float>',
        'Temperature override for text generation (0.0-2.0)',
        parseFloat
      )
      .option(
        '--context-size <int>',
        'Context size in tokens',
        (val) => parseInt(val, 10)
      )
      .option(
        '--max-tokens <int>',
        'Maximum tokens to generate',
        (val) => parseInt(val, 10)
      )
      .option(
        '--reasoning-effort <level>',
        'Default reasoning effort for models without a saved choice (low, medium, high, xhigh, max)'
      );

    // Configuration Management
    this.program
      .option('--init', 'Run interactive setup wizard')
      .option('--configs', 'Show configuration commands cheatsheet')
      .option('--config-show [field]', 'Show configuration (all or specific field)')
      .option('--config-set <field=value>', 'Set configuration value (e.g., model=llama3.2)')
      .option('--config-reset [field]', 'Reset configuration (all or specific field)');

    // Logging
    this.program
      .option('--verbose, -v', 'Enable verbose mode with detailed logging')
      .option(
        '--debug',
        'Enable debug mode with DEBUG level logging messages'
      );

    // Session Management
    this.program
      .option('--session <name>', 'Resume or create named session')
      .option('--sessions', 'Show session commands cheatsheet')
      .option('--session-list', 'List all available sessions')
      .option('--session-delete <name>', 'Delete a session')
      .option(
        '-1, --once <message>',
        'Single message to process in non-interactive mode'
      )
      .option(
        '--no-session',
        'Disable automatic session creation and persistence'
      )
      .option(
        '--resume [session]',
        'Resume a conversation from a session. If session ID provided, resume that session. If no ID provided, show interactive selection menu.'
      )
      .option('--scheduled-task <id>', 'Internal: run once under a scheduled task permission policy')
      .option('--ready-file <path>', 'Write a readiness marker when interactive input can accept messages')
      .option('--session-id <id>', 'Create the session for this run under a caller-chosen id');

    // Headless protocol
    this.program
      .option('--output-format <format>', 'Headless output: text, json, or stream-json', oneOf(OUTPUT_FORMATS))
      .option('--input-format <format>', 'Headless input: text, or stream-json on stdin', oneOf(INPUT_FORMATS))
      .option('--json-schema <schema>', 'JSON Schema the final answer must satisfy; inline JSON or @file');

    // Hooks and run authorization
    this.program
      .option('--settings <file>', 'JSON file whose hooks key is merged for this run')
      .option('--allowed-tools <list>', 'Comma-separated tool name globs approved without prompting', commaList)
      .option('--disallowed-tools <list>', 'Comma-separated tool name globs the model can never call', commaList);

    // Advanced Settings
    this.program
      .option('--permission-mode <mode>', 'Permissions: manual, auto (selective review), or allow-all', oneOf(PERMISSION_MODES))
      .option('--auto-confirm', 'Deprecated alias for --permission-mode allow-all')
      .option('--no-auto-confirm', 'Deprecated alias for --permission-mode manual')
      .option(
        '--durable-objective',
        'Keep an interactive objective running until complete-objective or block-objective is accepted'
      );

    // Profile Management
    this.program
      .option('--profile <name>', 'Launch with specific profile')
      .option('--profiles', 'Show profile commands cheatsheet')
      .option('--profile-create <name>', 'Create a new profile')
      .option('--profile-from <source>', 'Clone from existing profile (use with --profile-create)')
      .option('--profile-list', 'List all profiles')
      .option('--profile-info <name>', 'Show profile information')
      .option('--profile-delete <name>', 'Delete a profile')
      .option('--profile-delete-force', 'Force delete profile with data (use with --profile-delete)');
  }

  /**
   * Parse command-line arguments
   *
   * @param argv - Process arguments (defaults to process.argv)
   * @returns Parsed CLI options
   */
  parse(argv: string[] = process.argv): CLIOptions {
    this.program.parse(argv);
    const opts = this.program.opts();
    if (opts.permissionMode && opts.autoConfirm !== undefined
      && opts.permissionMode !== (opts.autoConfirm ? 'allow-all' : 'manual')) {
      throw new InvalidArgumentError('Conflicting permission flags. Use --permission-mode manual, auto, or allow-all.');
    }

    // Convert commander's camelCase to our preferred format
    return {
      // Model settings
      model: opts.model,
      provider: opts.provider,
      endpoint: opts.endpoint,
      temperature: opts.temperature,
      contextSize: opts.contextSize,
      maxTokens: opts.maxTokens,
      reasoningEffort: opts.reasoningEffort,

      // Configuration
      init: opts.init,
      configs: opts.configs,
      configShow: opts.configShow,
      configSet: opts.configSet,
      configReset: opts.configReset,

      // Logging
      verbose: opts.verbose,
      debug: opts.debug,

      // Session
      session: opts.session,
      sessions: opts.sessions,
      sessionList: opts.sessionList,
      sessionDelete: opts.sessionDelete,
      once: opts.once,
      noSession: opts.session === false,
      resume: opts.resume,
      scheduledTask: opts.scheduledTask,
      readyFile: opts.readyFile,
      sessionId: opts.sessionId,

      // Headless protocol
      outputFormat: opts.outputFormat,
      inputFormat: opts.inputFormat,
      jsonSchema: opts.jsonSchema,

      // Hooks and run authorization
      settings: opts.settings,
      allowedTools: opts.allowedTools,
      disallowedTools: opts.disallowedTools,

      // Advanced
      autoConfirm: opts.autoConfirm,
      permissionMode: opts.permissionMode,
      durableObjective: opts.durableObjective,

      // Profile
      profile: opts.profile,
      profiles: opts.profiles,
      profileCreate: opts.profileCreate,
      profileFrom: opts.profileFrom,
      profileList: opts.profileList,
      profileInfo: opts.profileInfo,
      profileDelete: opts.profileDelete,
      profileDeleteForce: opts.profileDeleteForce,
    };
  }

  /**
   * Show help text
   */
  showHelp(): void {
    this.program.help();
  }

  /**
   * Get usage information
   */
  getUsage(): string {
    return this.program.helpInformation();
  }
}
