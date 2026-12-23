import { ConnectionsCommand } from './commands/ConnectionsCommand.js';
import { CommandRegistry, CommandRegistryClass } from './commands/CommandRegistry.js';
import { Agent } from './Agent.js';
import { ServiceRegistry } from '../services/ServiceRegistry.js';
import { Message } from '../types/index.js';
import { Command } from './commands/Command.js';
import { UndoCommand } from './commands/UndoCommand.js';
import { ClearCommand } from './commands/ClearCommand.js';
import { DebugCommand } from './commands/DebugCommand.js';
import { FocusCommand } from './commands/FocusCommand.js';
import { DefocusCommand } from './commands/DefocusCommand.js';
import { ConfigCommand } from './commands/ConfigCommand.js';
import { ModelCommand } from './commands/ModelCommand.js';
import { ProjectCommand } from './commands/ProjectCommand.js';
import { TodoCommand } from './commands/TodoCommand.js';
import { MarketplaceCommand } from './commands/MarketplaceCommand.js';
import { MCPCommand } from './commands/MCPCommand.js';
import { MemoryCommand } from './commands/MemoryCommand.js';
import { InstructionsCommand } from './commands/InstructionsCommand.js';
import { RenameCommand } from './commands/RenameCommand.js';
import { ResumeCommand } from './commands/ResumeCommand.js';
import { PromptCommand } from './commands/PromptCommand.js';
import { TaskCommand } from './commands/TaskCommand.js';
import { HelpCommand } from './commands/HelpCommand.js';
import { CompactCommand } from './commands/CompactCommand.js';
import { RewindCommand } from './commands/RewindCommand.js';
import { ExitCommand } from './commands/ExitCommand.js';
import { InitCommand } from './commands/InitCommand.js';
import { AddDirCommand } from './commands/AddDirCommand.js';
import { RemoveDirCommand } from './commands/RemoveDirCommand.js';
import { ListDirsCommand } from './commands/ListDirsCommand.js';
import { OpenCommand } from './commands/OpenCommand.js';
import { SkillCommand } from './commands/SkillCommand.js';
import { ScheduleCommand } from './commands/ScheduleCommand.js';
import { HistoryCommand } from './commands/HistoryCommand.js';
import { RunCommand } from './commands/RunCommand.js';
import { failure, type CommandResult } from './commands/CommandResult.js';
import type { CommandExecutionContext } from './commands/types.js';

export class CommandHandler {
  readonly registry = new CommandRegistryClass();
  private readonly dynamic = new Set<string>();
  private commands: Map<string, Command> = new Map();

  constructor(
    _agent: Agent | null,
    private serviceRegistry: ServiceRegistry,
    private readonly interactive = false,
  ) {

    // Register class-based commands
    this.registerCommand(new AddDirCommand());
    this.registerCommand(new ClearCommand());
    this.registerCommand(new CompactCommand());
    this.registerCommand(new ConfigCommand());
    this.registerCommand(new DebugCommand());
    this.registerCommand(new DefocusCommand());
    this.registerCommand(new ExitCommand());
    this.registerCommand(new FocusCommand());
    this.registerCommand(new HelpCommand(this.registry));
    this.registerCommand(new HistoryCommand());
    this.registerCommand(new RunCommand());
    this.registerCommand(new InitCommand());
    this.registerCommand(new ListDirsCommand());
    this.registerCommand(new MCPCommand());
    this.registerCommand(new ConnectionsCommand());
    this.registerCommand(new MemoryCommand());
    this.registerCommand(new ModelCommand());
    this.registerCommand(new OpenCommand());
    this.registerCommand(new MarketplaceCommand());
    this.registerCommand(new InstructionsCommand());
    this.registerCommand(new ProjectCommand());
    this.registerCommand(new PromptCommand());
    this.registerCommand(new RenameCommand());
    this.registerCommand(new RemoveDirCommand());
    this.registerCommand(new ResumeCommand());
    this.registerCommand(new RewindCommand());
    this.registerCommand(new ScheduleCommand());
    this.registerCommand(new SkillCommand());
    this.registerCommand(new TaskCommand());
    this.registerCommand(new TodoCommand());
    this.registerCommand(new UndoCommand());

    // Auto-register dynamic plugin commands stored during CLI init
    const pluginCommands = this.serviceRegistry.get('plugin_commands');
    if (pluginCommands) {
      for (const cmd of pluginCommands) {
        this.registerDynamicCommand(cmd);
      }
    }
  }

  /**
   * Register a command instance
   */
  private registerCommand(command: Command): void {
    const name = command.name.slice(1).toLowerCase();
    const meta = CommandRegistry.get(name);
    if (!meta) throw new Error('Missing command metadata for ' + name);
    this.commands.set(name, command);
    this.registry.register({ ...meta, scope: command.scope });
  }

  /** A plugin may only add a new single-token command to this handler. */
  registerDynamicCommand(command: Command): boolean {
    const name = command.name.replace(/^\//, '').toLowerCase();
    if (!name || /[\s/\p{Cc}]/u.test(name) || this.commands.has(name)) return false;
    this.commands.set(name, command);
    this.dynamic.add(name);
    this.registry.register({ name, description: command.description, helpCategory: 'Plugins', scope: command.scope });
    return true;
  }

  /** Run a slash command. The result is undefined when the input is not one. */
  async handleCommand(
    input: string,
    messages: Message[],
    context: CommandExecutionContext,
  ): Promise<CommandResult | undefined> {
    const parsed = this.parseCommand(input);
    if (!parsed) return undefined;
    const { command, args } = parsed;
    const instance = this.commands.get(command);
    if (!instance) return failure(`Unknown command: /${command}. Type /help for available commands.`);
    if (context.route.kind === 'child' && instance.scope === 'primary-conversation') {
      return failure(`/${command} applies to the primary conversation. Return to main before running it.`);
    }
    return instance.execute(args, messages, this.serviceRegistry, {
      ...context, interactive: context.interactive ?? this.interactive,
    });
  }

  /**
   * Parse command input
   *
   * @param input - Raw input
   * @returns Parsed command and args, or null if not a command
   */
  private parseCommand(input: string): { command: string; args: string[] } | null {
    const trimmed = input.trim();

    if (!trimmed.startsWith('/')) {
      return null;
    }

    // Remove leading slash
    const withoutSlash = trimmed.slice(1);

    // Split on first space to separate command from args
    const spaceIndex = withoutSlash.search(/\s/);

    if (spaceIndex === -1) {
      return { command: withoutSlash.toLowerCase(), args: [] };
    }

    const command = withoutSlash.slice(0, spaceIndex).toLowerCase();
    const argsString = withoutSlash.slice(spaceIndex + 1).trim();

    // Split args on whitespace to get individual arguments
    return { command, args: argsString ? argsString.split(/\s+/) : [] };
  }

  /**
   * Unregister a dynamic command (e.g., when a plugin is uninstalled).
   * Does not allow removing built-in commands that were registered in the constructor.
   */
  unregisterDynamicCommand(commandName: string): boolean {
    const name = commandName.replace(/^\//, '').toLowerCase();
    if (!this.dynamic.delete(name)) return false;
    this.registry.unregister(name);
    return this.commands.delete(name);
  }
}
