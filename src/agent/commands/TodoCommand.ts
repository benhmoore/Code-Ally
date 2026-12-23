/**
 * TodoCommand - Manage session todo list
 *
 * Provides subcommands for adding, completing, and clearing todos.
 * Interactive sessions open the manager. /todo list prints the numbered list.
 */

import { Command } from './Command.js';
import { ActivityEventType, type Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { CommandResult } from '../CommandHandler.js';
import type { TodoManager } from '@services/TodoManager.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandExecutionContext, CommandMetadata } from './types.js';
import { plural } from '@ui/theme/format.js';
import { GLYPHS, SPINNERS } from '@ui/theme/glyphs.js';

export class TodoCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/todo',
    description: 'Manage todo list',
    helpCategory: 'Todos',
    subcommands: [
      { name: 'list', description: 'List todos with their completion numbers' },
      { name: 'add', description: 'Add a todo', args: '<task>' },
      { name: 'complete', description: 'Complete a todo', args: '<n>' },
      { name: 'clear', destructive: true, description: 'Clear completed todos' },
      { name: 'clear all', destructive: true, description: 'Clear all todos' },
    ],
    useYellowOutput: true,
  };

  static {
    CommandRegistry.register(TodoCommand.metadata);
  }

  readonly name = TodoCommand.metadata.name;
  readonly description = TodoCommand.metadata.description;
  protected readonly useYellowOutput = TodoCommand.metadata.useYellowOutput ?? false;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context?: CommandExecutionContext,
  ): Promise<CommandResult> {
    if (!args.length && context?.interactive) {
      return this.emitActivityEvent(serviceRegistry, ActivityEventType.COMMAND_MENU_REQUEST, { menu: 'todo' });
    }
    const argString = args.join(' ').trim();

    if (!argString || argString.toLowerCase() === 'list') {
      return await this.handleTodoShow(serviceRegistry);
    }

    // Parse subcommand
    const parts = argString.split(/\s+/);
    const subcommand = parts[0];

    if (!subcommand) {
      return this.createError('Invalid todo command');
    }

    // Get TodoManager
    const todoManager = serviceRegistry.get('todo_manager');

    if (!todoManager) {
      return this.createError('Todo manager not available.');
    }

    // Route to subcommand handlers
    switch (subcommand.toLowerCase()) {
      case 'add':
        return this.handleTodoAdd(todoManager, parts.slice(1).join(' '));

      case 'complete':
        if (parts.length !== 2) return this.createError('Usage: /todo complete <index>');
        return this.handleTodoComplete(todoManager, parts.length > 1 ? parts[1] : undefined);

      case 'clear': {
        if (parts.length > 2 || (parts[1] && parts[1].toLowerCase() !== 'all')) return this.createError('Usage: /todo clear [all]');
        const clearAll = parts.length > 1 && parts[1]?.toLowerCase() === 'all';
        return this.handleTodoClear(todoManager, clearAll);
      }

      default:
        return this.createError(`Unknown todo subcommand: ${subcommand}. Type /help for usage.`);
    }
  }

  /**
   * Show the todo list with in-progress, pending, and completed sections
   */
  private async handleTodoShow(serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    const todoManager = serviceRegistry.get('todo_manager');

    if (!todoManager) {
      return this.createError('Todo manager not available.');
    }

    const todos = todoManager.getTodos();

    if (todos.length === 0) {
      // Not using yellow output for this message (it's not a status update)
      return {
        handled: true,
        response: 'No todos. Use `/todo add <task>` to add one.',
      };
    }

    // Use the same ordering as completeTodoByIndex, including in-progress items.
    const unfinished = todos.filter(todo => todo.status !== 'completed');
    const completed = todoManager.getCompletedTodos();
    let output = '**Todos**\n\n';
    unfinished.forEach((todo, index) => {
      output += "`" + index + "` " + (todo.status === 'in_progress' ? SPINNERS.arc[0] : GLYPHS.todo) + ' ' + todo.task + '\n';
    });

    // Show completed tasks
    if (completed.length > 0) {
      output += '**Completed**\n';
      completed.forEach(todo => {
        output += `${GLYPHS.todoDone} ${todo.task}\n`;
      });
    }

    // Multi-line display should not use yellow output
    return {
      handled: true,
      response: output,
    };
  }

  /**
   * Add a new todo to the list
   */
  private async handleTodoAdd(todoManager: TodoManager, task: string): Promise<CommandResult> {
    if (!task || task.trim() === '') {
      return this.createError('Task description required. Usage: /todo add <task>');
    }

    const newTodo = todoManager.createTodoItem(task.trim(), 'pending');
    const todos = todoManager.getTodos();
    todos.push(newTodo);
    todoManager.setTodos(todos);

    return this.createConfirmation(`Todo added: ${task.trim()}`);
  }

  /**
   * Complete a todo by index
   */
  private async handleTodoComplete(
    todoManager: TodoManager,
    indexStr: string | undefined
  ): Promise<CommandResult> {
    if (!indexStr) {
      return this.createError('Index required. Usage: /todo complete <index>');
    }

    const index = Number(indexStr);

    if (!/^\d+$/.test(indexStr) || !Number.isSafeInteger(index)) {
      return this.createError('Invalid index. Use /todo list to see indices.');
    }

    const completedTodo = todoManager.completeTodoByIndex(index);

    if (!completedTodo) {
      return this.createError(`No unfinished todo at index ${index}. Use /todo to see current list.`);
    }

    return this.createConfirmation(`Completed: ${completedTodo.task}`);
  }

  /**
   * Clear completed or all todos
   */
  private async handleTodoClear(
    todoManager: TodoManager,
    clearAll: boolean
  ): Promise<CommandResult> {
    const cleared = todoManager.clearTodos(clearAll);

    if (cleared === 0) {
      return this.createConfirmation(clearAll ? 'No todos to clear.' : 'No completed todos to clear.');
    }

    return this.createConfirmation(`Cleared ${plural(cleared, 'todo')}`);
  }
}
