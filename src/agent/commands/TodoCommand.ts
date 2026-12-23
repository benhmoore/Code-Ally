/**
 * TodoCommand - Manage session todo list
 *
 * Provides subcommands for adding, completing, and clearing todos.
 * Interactive sessions open the manager. /todo list prints the numbered list.
 */

import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, notice, open, report, type CommandResult } from './CommandResult.js';
import type { TodoManager } from '@services/TodoManager.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata, Interaction } from './types.js';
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
  };

  static {
    CommandRegistry.register(TodoCommand.metadata);
  }

  readonly name = TodoCommand.metadata.name;
  readonly description = TodoCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    serviceRegistry: ServiceRegistry,
    context?: Interaction,
  ): Promise<CommandResult> {
    if (!args.length && context?.interactive) {
      return open({ kind: 'todos' });
    }
    const argString = args.join(' ').trim();

    if (!argString || argString.toLowerCase() === 'list') {
      return await this.handleTodoShow(serviceRegistry);
    }

    // Parse subcommand
    const parts = argString.split(/\s+/);
    const subcommand = parts[0];

    if (!subcommand) {
      return failure('Invalid todo command');
    }

    // Get TodoManager
    const todoManager = serviceRegistry.get('todo_manager');

    if (!todoManager) {
      return failure('Todo manager not available.');
    }

    // Route to subcommand handlers
    switch (subcommand.toLowerCase()) {
      case 'add':
        return this.handleTodoAdd(todoManager, parts.slice(1).join(' '));

      case 'complete':
        if (parts.length !== 2) return failure('Usage: /todo complete <index>');
        return this.handleTodoComplete(todoManager, parts.length > 1 ? parts[1] : undefined);

      case 'clear': {
        if (parts.length > 2 || (parts[1] && parts[1].toLowerCase() !== 'all')) return failure('Usage: /todo clear [all]');
        const clearAll = parts.length > 1 && parts[1]?.toLowerCase() === 'all';
        return this.handleTodoClear(todoManager, clearAll, context);
      }

      default:
        return failure(`Unknown todo subcommand: ${subcommand}. Type /help for usage.`);
    }
  }

  /**
   * Show the todo list with in-progress, pending, and completed sections
   */
  private async handleTodoShow(serviceRegistry: ServiceRegistry): Promise<CommandResult> {
    const todoManager = serviceRegistry.get('todo_manager');

    if (!todoManager) {
      return failure('Todo manager not available.');
    }

    const todos = todoManager.getTodos();

    if (todos.length === 0) {
      return report('No todos. Use `/todo add <task>` to add one.');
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

    return report(output);
  }

  /**
   * Add a new todo to the list
   */
  private async handleTodoAdd(todoManager: TodoManager, task: string): Promise<CommandResult> {
    if (!task || task.trim() === '') {
      return failure('Task description required. Usage: /todo add <task>');
    }

    const newTodo = todoManager.createTodoItem(task.trim(), 'pending');
    const todos = todoManager.getTodos();
    todos.push(newTodo);
    todoManager.setTodos(todos);

    return notice(`Todo added: ${task.trim()}`);
  }

  /**
   * Complete a todo by index
   */
  private async handleTodoComplete(
    todoManager: TodoManager,
    indexStr: string | undefined
  ): Promise<CommandResult> {
    if (!indexStr) {
      return failure('Index required. Usage: /todo complete <index>');
    }

    const index = Number(indexStr);

    if (!/^\d+$/.test(indexStr) || !Number.isSafeInteger(index)) {
      return failure('Invalid index. Use /todo list to see indices.');
    }

    const completedTodo = todoManager.completeTodoByIndex(index);

    if (!completedTodo) {
      return failure(`No unfinished todo at index ${index}. Use /todo to see current list.`);
    }

    return notice(`Completed: ${completedTodo.task}`);
  }

  /**
   * Clear completed or all todos
   */
  private async handleTodoClear(
    todoManager: TodoManager,
    clearAll: boolean,
    context?: Interaction,
  ): Promise<CommandResult> {
    const todos = clearAll ? todoManager.getTodos() : todoManager.getCompletedTodos();
    if (!todos.length) return notice(clearAll ? 'No todos to clear' : 'No completed todos to clear');
    const unfinished = todos.filter(todo => todo.status !== 'completed').length;
    return this.askFirst(context, {
      question: clearAll ? 'Clear all todos?' : 'Clear completed todos?',
      effect: `${plural(todos.length, 'todo')} will be removed from the list${unfinished ? `, ${unfinished} of them unfinished` : ''}.`,
      verb: 'Clear',
      details: { text: todos.map(todo => `${todo.status === 'completed' ? GLYPHS.todoDone : GLYPHS.todo} ${todo.task}`).join('\n') },
    }, async () => notice(`Cleared ${plural(todoManager.clearTodos(clearAll), 'todo')}`));
  }
}
