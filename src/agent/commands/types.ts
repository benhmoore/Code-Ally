/**
 * Unified command metadata types
 *
 * Commands define their metadata once, which is then used for:
 * - /help command output
 * - Tab completion suggestions
 * - Command registration
 */

import type { ConversationRoute } from '../../services/ConversationRoute.js';

export type HelpCategory =
  | 'Input Modes'
  | 'Core'
  | 'Plugins'
  | 'Marketplace'
  | 'MCP'
  | 'Project'
  | 'Memory'
  | 'Todos'
  | 'Tasks'
  | 'Prompts';

export interface SubcommandEntry {
  aliases?: string[];
  destructive?: boolean;
  /** Subcommand name (e.g., "list", "show", "create") */
  name: string;
  /** Brief description for help and completion */
  description: string;
  /** Optional argument hint (e.g., "<name>", "<id>", "[path]") */
  args?: string;
  /** Completion behavior for Enter when this subcommand is highlighted */
  completion?: CommandCompletionOptions;
}

export type CommandCompletionEnterBehavior = 'insert' | 'submit';

export interface CommandCompletionOptions {
  /**
   * What Enter should do when this command completion is highlighted.
   * - "insert": complete the current component and keep editing.
   * - "submit": complete the current component and submit the command.
   */
  enterBehavior?: CommandCompletionEnterBehavior;
  /** The argument is a path, and to what. */
  path?: PathArgument;
}

export type PathArgument = 'directory' | 'any';

export interface CommandMetadata {
  scope?: CommandScope;
  destructive?: boolean;
  /** Full command name including slash (e.g., "/task") */
  name: string;
  /** Brief one-line description */
  description: string;
  /** Category for grouping in /help output */
  helpCategory: HelpCategory;
  /** Subcommands for commands with multiple actions */
  subcommands?: SubcommandEntry[];
  /** Completion behavior for Enter when this command is highlighted */
  completion?: CommandCompletionOptions;
}

export type CommandScope = 'application' | 'primary-conversation' | 'foreground-conversation';

export interface Interaction {
  /** Someone is at the terminal, to choose from a list or answer a question. */
  readonly interactive?: boolean;
}

export interface CommandExecutionContext extends Interaction {
  readonly route: ConversationRoute;
}
